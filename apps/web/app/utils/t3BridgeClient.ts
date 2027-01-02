import { t3ProviderSurface } from "@kone/t3-client/providerSurface";
import type {
  ApprovalDecision,
  DirListing,
  ProjectDirListing,
  ProjectFileText,
  ChatAttachment,
  CompactThreadResult,
  KoneFsApi,
  KoneJevApi,
  KoneAgentApi,
  KoneAgentHistoryApi,
  AgentInventory,
  SkillStateQuery,
  SkillStateResult,
  WritableSkillState,
  StateWriteResult,
  SkillFrontmatterEdit,
  ProfileStats,
  SkillMutateResult,
  KoneAgentInventoryApi,
  KoneAgentSkillsApi,
  KoneAgentQuotaApi,
  KoneAgentUsageApi,
  KoneRosterApi,
  KoneScratchpadApi,
  KoneStudioApi,
  KonePresetsApi,
  KoneGithubApi,
  KoneGitApi,
  CommitMessageGenerationResult,
  GitActionProgressEvent,
  GitBranch,
  GitBranchCompare,
  GitCommit,
  GitCommitDetail,
  GitContributors,
  GitFileContent,
  GitFileDiff,
  GitIdentity,
  GitLogo,
  GitReadme,
  GitRemote,
  GitRepoState,
  GitRunStackedActionResult,
  GitStashEntry,
  GitStatus,
  GitWorktree,
  GitHubPullRequest,
  GitHubPullRequestDetail,
  GitHubIssue,
  GitHubIssueDetail,
  GitHubIssueCreateResult,
  AgentUsageReport,
  QuotaCapableProvider,
  ModelDescriptor,
  ProviderConfig,
  ProviderKind,
  ProviderMaintenance,
  ProviderUpdateOutcome,
  ProviderUpdateResult,
  ProviderSettingsMap,
  ProviderSettingsSnapshot,
  ProviderStatus,
  RuntimeEvent,
  SkillDetail,
  SendTurnInput,
  SessionStartInput,
  TurnStartResult,
  UserInputAnswers,
  UserInputAnswerAttachments,
  CanonicalAuthInteraction,
  CanonicalAuthState,
  CanonicalSignInApi,
} from "~/types/desktop";
import { createT3DirectRpcClient, type T3DirectTicketMint } from "~/utils/t3DirectRpcClient";
import { mergeStudioLocalState, studioClientId } from "~/utils/studioLocalStore";
import type { StudioLayout } from "~/types/studio";
import {
  T3KoneBackend,
  isKoneBoardsUnavailable,
  isKoneIdentityUnavailable,
  isKoneInboxUnavailable,
  isKonePresetsUnavailable,
  isKoneSkillSettingsUnavailable,
  isKoneScratchpadsUnavailable,
  isKoneStudioUnavailable,
  isKoneUsageAttributionUnavailable,
} from "@kone/t3-client/koneBackend";

export type T3BridgeClientOptions = {
  url: string;
  token: string;
  serverUrl?: string;
  mintTicket?: () => Promise<T3DirectTicketMint>;
  authorizedFetch?: (path: string) => Promise<Response>;
  /** Whether canonical T3 is currently usable. Pairing can flip this without a reload. */
  directActive?: () => Promise<boolean>;
  replayAsCodex?: boolean;
  projectAliases?: Record<string, string>;
};

type Wire = any;
type UsageReportInput = Parameters<KoneAgentUsageApi["report"]>[0];
type JsonResult = { ok: true; result: unknown } | { ok: false; error?: string };

export type T3KoneAgentApiParts = {
  api: KoneAgentApi;
  canonicalSignIn: CanonicalSignInApi;
  overrides: Partial<KoneAgentApi>;
  historyOverrides: Partial<KoneAgentHistoryApi>;
  roster: KoneRosterApi;
  rosterOverrides: Partial<KoneRosterApi>;
  scratchpad: KoneScratchpadApi;
  scratchpadOverrides: Partial<KoneScratchpadApi>;
  studio: KoneStudioApi;
  studioOverrides: Partial<KoneStudioApi>;
  presets: KonePresetsApi;
  presetsOverrides: Partial<KonePresetsApi>;
  jev: KoneJevApi;
  jevOverrides: Partial<KoneJevApi>;
  github: ReturnType<typeof createT3GithubApi>;
  git: ReturnType<typeof createT3GitApi>;
  fs: ReturnType<typeof createT3FsApi>;
};


/** Browser/dev client for the local T3 bridge daemon. The daemon is loopback-only;
 * production packaging still needs a stronger bootstrap/secret story. */
function emptyUsageReport(input: UsageReportInput): AgentUsageReport {
  const now = new Date();
  const until = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const count = input.range === "all" ? 1 : input.range === "1d" ? 1 : input.range === "7d" ? 7 : 30;
  const days = [];
  for (let index = count - 1; index >= 0; index -= 1) {
    const day = new Date(until);
    day.setUTCDate(day.getUTCDate() - index);
    days.push({
      date: day.toISOString().slice(0, 10),
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      prompts: 0,
      costUsd: 0,
      byProvider: [],
    });
  }
  return {
    generatedAt: Date.now(),
    range: input.range,
    scope: input.projectPath ? "project" : "global",
    projectPath: input.projectPath ?? null,
    totals: {
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      prompts: 0,
      threads: 0,
      costUsd: 0,
    },
    days,
    models: [],
    providers: [],
    projects: [],
  };
}

/** Canonical-first GitHub surface: pull-request reads, detail and comments ride the
 * server's hosting integration when the project's repository identity resolves, and
 * every failure — unresolved identity, stock server, host outage — falls back to the
 * legacy gh-CLI implementation the caller passes in. The fallback is a feature, not a
 * mask: the gh path is an independent working implementation of the same operations. */
type GithubBridgedKeys =
  | "prs"
  | "prDetail"
  | "prComment"
  | "issues"
  | "issuesEnabled"
  | "issueDetail"
  | "issueComment"
  | "issueAction"
  | "createIssue";
type GithubFallback = Pick<KoneGithubApi, GithubBridgedKeys> | undefined;

export function createT3GithubApi(
  fallback: GithubFallback,
  directBackend: T3KoneBackend | undefined,
  call: <T>(method: string, args: unknown[]) => Promise<T>,
  directOrDaemon: <T>(direct: () => Promise<T>, daemon: () => Promise<T>) => Promise<T>,
): Pick<KoneGithubApi, GithubBridgedKeys> {
  return {
    prs: async (dir, opts) => {
      const attempt = (): Promise<GitHubPullRequest[]> =>
        directBackend
          ? directOrDaemon(
              // SAFETY: koneBackend.prs maps canonical PullRequestSummary rows into the
              // exact kone GitHubPullRequest shape at the wire boundary.
              async () => (await directBackend.prs(dir, opts)) as GitHubPullRequest[],
              () => call("github.prs", [dir, opts]),
            )
          : call("github.prs", [dir, opts]);
      if (!fallback?.prs) return attempt();
      return attempt().catch(() => fallback.prs!(dir, opts));
    },
    prDetail: async (dir, num, section) => {
      const attempt = (): Promise<GitHubPullRequestDetail | null> =>
        directBackend
          ? directOrDaemon(
              // SAFETY: koneBackend.prDetail maps the canonical detail payload into the
              // exact kone GitHubPullRequestDetail shape at the wire boundary.
              async () => (await directBackend.prDetail(dir, num)) as GitHubPullRequestDetail | null,
              () => call("github.prDetail", [dir, num, section]),
            )
          : call("github.prDetail", [dir, num, section]);
      if (!fallback?.prDetail) return attempt();
      return attempt().catch(() => fallback.prDetail!(dir, num, section));
    },
    prComment: async (dir, num, body) => {
      const attempt = (): Promise<void> =>
        directBackend
          ? directOrDaemon(
              () => directBackend.prComment(dir, num, body),
              () => call("github.prComment", [dir, num, body]),
            )
          : call("github.prComment", [dir, num, body]);
      if (!fallback?.prComment) return attempt();
      return attempt().catch(() => fallback.prComment!(dir, num, body));
    },
    issues: async (dir, opts) => {
      const attempt = (): Promise<GitHubIssue[]> =>
        directBackend
          ? directOrDaemon(
              // SAFETY: koneBackend.issues maps canonical IssueListEntry rows into the
              // exact kone GitHubIssue shape at the wire boundary.
              async () => (await directBackend.issues(dir, opts)) as GitHubIssue[],
              () => call("github.issues", [dir, opts]),
            )
          : call("github.issues", [dir, opts]);
      if (!fallback?.issues) return attempt();
      return attempt().catch(() => fallback.issues!(dir, opts));
    },
    issuesEnabled: async (dir) => {
      const attempt = (): Promise<boolean> =>
        directBackend
          ? directOrDaemon(
              () => directBackend.issuesEnabled(dir),
              () => call("github.issuesEnabled", [dir]),
            )
          : call("github.issuesEnabled", [dir]);
      if (!fallback?.issuesEnabled) return attempt();
      return attempt().catch(() => fallback.issuesEnabled!(dir));
    },
    issueDetail: async (dir, num) => {
      const attempt = (): Promise<GitHubIssueDetail | null> =>
        directBackend
          ? directOrDaemon(
              // SAFETY: koneBackend.issueDetail maps the canonical detail payload into
              // the exact kone GitHubIssueDetail shape at the wire boundary.
              async () => (await directBackend.issueDetail(dir, num)) as GitHubIssueDetail | null,
              () => call("github.issueDetail", [dir, num]),
            )
          : call("github.issueDetail", [dir, num]);
      if (!fallback?.issueDetail) return attempt();
      return attempt().catch(() => fallback.issueDetail!(dir, num));
    },
    issueComment: async (dir, num, body) => {
      const attempt = (): Promise<void> =>
        directBackend
          ? directOrDaemon(
              () => directBackend.issueComment(dir, num, body),
              () => call("github.issueComment", [dir, num, body]),
            )
          : call("github.issueComment", [dir, num, body]);
      if (!fallback?.issueComment) return attempt();
      return attempt().catch(() => fallback.issueComment!(dir, num, body));
    },
    issueAction: async (dir, num, action, reason) => {
      const attempt = (): Promise<void> =>
        directBackend
          ? directOrDaemon(
              () => directBackend.issueAction(dir, num, action),
              () => call("github.issueAction", [dir, num, action]),
            )
          : call("github.issueAction", [dir, num, action]);
      if (!fallback?.issueAction) return attempt();
      return attempt().catch(() => fallback.issueAction!(dir, num, action, reason));
    },
    createIssue: async (dir, opts) => {
      const attempt = (): Promise<GitHubIssueCreateResult> =>
        directBackend
          ? directOrDaemon(
              // SAFETY: koneBackend.createIssue maps the canonical create result into
              // kone's number/url shape at the wire boundary.
              async () => (await directBackend.createIssue(dir, opts)) as GitHubIssueCreateResult,
              () => call("github.createIssue", [dir, opts]),
            )
          : call("github.createIssue", [dir, opts]);
      if (!fallback?.createIssue) return attempt();
      return attempt().catch(() => fallback.createIssue!(dir, opts));
    },
  };
}

/** Canonical-first git workspace surface: the additive kone.vcs server module mirrors
 * kone's git-core shapes exactly, so canonical answers pass through untransformed and any
 * failure — stock server, unreachable host — hands the operation to the legacy git-core
 * implementation, an independent working path. Write operations translate the server's
 * ok:false mutation result back into the thrown error legacy callers already handle. */
type GitBridgedKeys =
  | "status"
  | "branches"
  | "log"
  | "diff"
  | "content"
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "push"
  | "commitDetail"
  | "commitDiff"
  | "branchCompare"
  | "contributors"
  | "remotes"
  | "checkoutCarrying"
  | "setUpstream"
  | "mergeBranch"
  | "fastForward"
  | "renameBranch"
  | "deleteBranch"
  | "continueOperation"
  | "abortOperation"
  | "repoState"
  | "stashes"
  | "stashPush"
  | "stashApply"
  | "stashDrop"
  | "checkout"
  | "pull"
  | "fetch"
  | "createBranch"
  | "readme"
  | "identity"
  | "logo"
  | "clone"
  | "cancelClone"
  | "onCloneProgress"
  | "create"
  | "generateCommitMessage"
  | "runStackedAction"
  | "onActionProgress"
  | "detect"
  | "image"
  | "worktrees"
  | "worktreeAdd"
  | "worktreeRemove"
  | "worktreePrune"
  | "files"
  | "watchStatus";
type GitFallback = Pick<KoneGitApi, GitBridgedKeys> | undefined;

export function createT3GitApi(
  fallback: GitFallback,
  directBackend: T3KoneBackend | undefined,
  call: <T>(method: string, args: unknown[]) => Promise<T>,
  directOrDaemon: <T>(direct: () => Promise<T>, daemon: () => Promise<T>) => Promise<T>,
): Pick<KoneGitApi, GitBridgedKeys> {
  const cloneProgressListeners = new Set<(p: { progress: number; stage: string }) => void>();
  const actionProgressListeners = new Set<(event: GitActionProgressEvent) => void>();
  const emitActionProgress = (event: Wire): void => {
    // SAFETY: the backend maps canonical phase events into kone's progress-event shape.
    const mapped = event as GitActionProgressEvent;
    for (const cb of actionProgressListeners) cb(mapped);
  };
  const cloneInFlight = new Map<string, string>();
  const CLONE_STAGE_CAPTIONS: Record<string, string> = {
    connecting: "Connecting\u2026",
    counting: "Counting objects\u2026",
    receiving: "Receiving objects\u2026",
    resolving: "Resolving deltas\u2026",
    checkout: "Checking out\u2026",
  };
  const emitCloneProgress = (snapshot: Wire): void => {
    // SAFETY: canonical projectClone snapshots carry percent/stage per the wire contracts.
    const snap = snapshot as { percent?: number | null; stage?: string };
    const percent = snap.percent ?? 0;
    const event = {
      progress: Math.max(0, Math.min(1, percent / 100)),
      stage: CLONE_STAGE_CAPTIONS[snap.stage ?? "connecting"] ?? "Cloning\u2026",
    };
    for (const cb of cloneProgressListeners) cb(event);
  };

  const route = <T>(
    method: string,
    args: unknown[],
    direct: (() => Promise<T>) | undefined,
    legacy: (() => Promise<T>) | undefined,
  ): Promise<T> => {
    const attempt = (): Promise<T> => {
      if (directBackend && direct) return directOrDaemon(direct, () => call(method, args));
      return call(method, args);
    };
    if (!legacy) return attempt();
    return attempt().catch(() => legacy());
  };
  /** Server mutations answer {ok:false, detail} where legacy throws — rethrow so callers
   * keep one failure shape, and fall through to legacy only when the call itself fails. */
  const mutation = async (
    method: string,
    args: unknown[],
    direct: (() => Promise<{ ok?: boolean; detail?: string }>) | undefined,
    legacy: (() => Promise<void>) | undefined,
  ): Promise<void> => {
    const attempt = async (): Promise<void> => {
      const raw = directBackend && direct ? await directOrDaemon(direct, () => call(method, args)) : await call(method, args);
      // SAFETY: kone.vcs mutations answer the contracted {ok, detail} result shape.
      const result = raw as { ok?: boolean; detail?: string } | null;
      if (result !== null && result.ok === false) {
        throw new Error(result.detail || "git operation failed");
      }
    };
    if (!legacy) return attempt();
    return attempt().catch(() => legacy());
  };
  return {
    status: async (dir) =>
      route(
        "git.status",
        [dir],
        // SAFETY: the server module emits kone's exact GitStatus shape by design.
        directBackend ? async () => (await directBackend.vcsStatus(dir)) as GitStatus | null : undefined,
        fallback?.status ? () => fallback.status!(dir) : undefined,
      ),
    branches: async (dir) =>
      route(
        "git.branches",
        [dir],
        // SAFETY: the server module emits kone's exact GitBranch shape by design.
        directBackend ? async () => (await directBackend.vcsBranches(dir)) as GitBranch[] : undefined,
        fallback?.branches ? () => fallback.branches!(dir) : undefined,
      ),
    log: async (dir, limit, skip) =>
      route(
        "git.log",
        [dir, limit, skip],
        // SAFETY: the server module emits kone's exact GitCommit shape by design.
        directBackend ? async () => (await directBackend.vcsLog(dir, limit, skip)) as GitCommit[] : undefined,
        fallback?.log ? () => fallback.log!(dir, limit, skip) : undefined,
      ),
    diff: async (dir, path, staged) =>
      route(
        "git.diff",
        [dir, path, staged],
        // SAFETY: the server module emits kone's exact GitFileDiff shape by design.
        directBackend ? async () => (await directBackend.vcsDiff(dir, path, staged)) as GitFileDiff | null : undefined,
        fallback?.diff ? () => fallback.diff!(dir, path, staged) : undefined,
      ),
    content: async (dir, path) =>
      route(
        "git.content",
        [dir, path],
        // SAFETY: the server module emits kone's exact GitFileContent shape by design.
        directBackend ? async () => (await directBackend.vcsContent(dir, path)) as GitFileContent | null : undefined,
        fallback?.content ? () => fallback.content!(dir, path) : undefined,
      ),
    stage: async (dir, paths) =>
      mutation(
        "git.stage",
        [dir, paths],
        directBackend ? () => directBackend.vcsStage(dir, paths) : undefined,
        fallback?.stage ? () => fallback.stage!(dir, paths) : undefined,
      ),
    unstage: async (dir, paths) =>
      mutation(
        "git.unstage",
        [dir, paths],
        directBackend ? () => directBackend.vcsUnstage(dir, paths) : undefined,
        fallback?.unstage ? () => fallback.unstage!(dir, paths) : undefined,
      ),
    discard: async (dir, paths) =>
      mutation(
        "git.discard",
        [dir, paths],
        directBackend ? () => directBackend.vcsDiscard(dir, paths) : undefined,
        fallback?.discard ? () => fallback.discard!(dir, paths) : undefined,
      ),
    commit: async (dir, opts) =>
      mutation(
        "git.commit",
        [dir, opts],
        directBackend ? () => directBackend.vcsCommit(dir, opts) : undefined,
        fallback?.commit ? () => fallback.commit!(dir, opts) : undefined,
      ),
    push: async (dir, opts) =>
      mutation(
        "git.push",
        [dir, opts],
        directBackend ? () => directBackend.vcsPush(dir, opts) : undefined,
        fallback?.push ? () => fallback.push!(dir, opts) : undefined,
      ),
    commitDetail: async (dir, hash) =>
      route(
        "git.commitDetail",
        [dir, hash],
        // SAFETY: the server module emits kone's exact GitCommitDetail shape by design.
        directBackend ? async () => (await directBackend.vcsCommitDetail(dir, hash)) as GitCommitDetail | null : undefined,
        fallback?.commitDetail ? () => fallback.commitDetail!(dir, hash) : undefined,
      ),
    commitDiff: async (dir, hash, path) =>
      route(
        "git.commitDiff",
        [dir, hash, path],
        // SAFETY: the server module emits kone's exact GitFileDiff shape by design.
        directBackend ? async () => (await directBackend.vcsCommitDiff(dir, hash, path)) as GitFileDiff | null : undefined,
        fallback?.commitDiff ? () => fallback.commitDiff!(dir, hash, path) : undefined,
      ),
    branchCompare: async (dir, name, remote) =>
      route(
        "git.branchCompare",
        [dir, name, remote],
        // SAFETY: the server module emits kone's exact GitBranchCompare shape by design.
        directBackend ? async () => (await directBackend.vcsBranchCompare(dir, name, remote)) as GitBranchCompare | null : undefined,
        fallback?.branchCompare ? () => fallback.branchCompare!(dir, name, remote) : undefined,
      ),
    contributors: async (dir) => {
      // The server answers the slim wire shape ({name, email, commits} rows); both
      // transport paths map it onto GitContributors here, after routing, so the
      // daemon and direct paths cannot drift apart.
      type ContributorsWire = { people?: Array<{ name: string; email: string | null; commits: number }>; total?: number };
      const fromWire = (wire: ContributorsWire): GitContributors => {
        return {
          source: "git",
          // git's own shortlog list carries no GitHub identity — logins and
          // avatars stay null exactly like the legacy git-sourced list.
          people: (wire.people ?? []).map((person) => ({ ...person, login: null, avatarDataUrl: null })),
          total: wire.total ?? 0,
        };
      };
      // SAFETY: both canonical transport paths answer the contracted
      // kone.vcsContributors {people, total} wire shape; the daemon forwards the
      // server response unmodified.
      const serverRead = () =>
        route<ContributorsWire>(
          "git.contributors",
          [dir],
          directBackend ? async () => (await directBackend.vcsContributors(dir)) as ContributorsWire : undefined,
          undefined,
        );
      if (!fallback?.contributors) return fromWire(await serverRead());
      try {
        return fromWire(await serverRead());
      } catch {
        return fallback.contributors(dir);
      }
    },
    remotes: async (dir) =>
      route(
        "git.remotes",
        [dir],
        // SAFETY: the server module emits kone's exact GitRemote shape by design.
        directBackend ? async () => (await directBackend.vcsRemotes(dir)) as GitRemote[] : undefined,
        fallback?.remotes ? () => fallback.remotes!(dir) : undefined,
      ),
    checkoutCarrying: async (dir, branch) =>
      mutation(
        "git.checkoutCarrying",
        [dir, branch],
        directBackend ? () => directBackend.vcsCheckoutCarrying(dir, branch) : undefined,
        fallback?.checkoutCarrying ? () => fallback.checkoutCarrying!(dir, branch) : undefined,
      ),
    setUpstream: async (dir, name, upstream) =>
      mutation(
        "git.setUpstream",
        [dir, name, upstream],
        directBackend ? () => directBackend.vcsSetUpstream(dir, name, upstream) : undefined,
        fallback?.setUpstream ? () => fallback.setUpstream!(dir, name, upstream) : undefined,
      ),
    mergeBranch: async (dir, name, opts) =>
      mutation(
        "git.mergeBranch",
        [dir, name, opts],
        directBackend ? () => directBackend.vcsMerge(dir, name, opts?.noFf) : undefined,
        fallback?.mergeBranch ? () => fallback.mergeBranch!(dir, name, opts) : undefined,
      ),
    fastForward: async (dir, name) =>
      mutation(
        "git.fastForward",
        [dir, name],
        directBackend ? () => directBackend.vcsFastForward(dir, name) : undefined,
        fallback?.fastForward ? () => fallback.fastForward!(dir, name) : undefined,
      ),
    renameBranch: async (dir, from, to) =>
      mutation(
        "git.renameBranch",
        [dir, from, to],
        directBackend ? () => directBackend.vcsRenameBranch(dir, from, to) : undefined,
        fallback?.renameBranch ? () => fallback.renameBranch!(dir, from, to) : undefined,
      ),
    deleteBranch: async (dir, name, opts) =>
      mutation(
        "git.deleteBranch",
        [dir, name, opts],
        directBackend ? () => directBackend.vcsDeleteBranch(dir, name, opts) : undefined,
        fallback?.deleteBranch ? () => fallback.deleteBranch!(dir, name, opts) : undefined,
      ),
    continueOperation: async (dir) =>
      mutation(
        "git.continueOperation",
        [dir],
        directBackend ? () => directBackend.vcsContinueOperation(dir) : undefined,
        fallback?.continueOperation ? () => fallback.continueOperation!(dir) : undefined,
      ),
    abortOperation: async (dir) =>
      mutation(
        "git.abortOperation",
        [dir],
        directBackend ? () => directBackend.vcsAbortOperation(dir) : undefined,
        fallback?.abortOperation ? () => fallback.abortOperation!(dir) : undefined,
      ),
    repoState: async (dir) =>
      route(
        "git.repoState",
        [dir],
        // SAFETY: the server module emits kone's exact GitRepoState shape by design.
        directBackend ? async () => (await directBackend.vcsRepoState(dir)) as GitRepoState | null : undefined,
        fallback?.repoState ? () => fallback.repoState!(dir) : undefined,
      ),
    stashes: async (dir) =>
      route(
        "git.stashes",
        [dir],
        // SAFETY: the server module emits kone's exact GitStashEntry shape by design.
        directBackend ? async () => (await directBackend.vcsStashes(dir)) as GitStashEntry[] : undefined,
        fallback?.stashes ? () => fallback.stashes!(dir) : undefined,
      ),
    stashPush: async (dir, opts) =>
      mutation(
        "git.stashPush",
        [dir, opts],
        directBackend ? () => directBackend.vcsStashPush(dir, opts) : undefined,
        fallback?.stashPush ? () => fallback.stashPush!(dir, opts) : undefined,
      ),
    stashApply: async (dir, index, opts) =>
      mutation(
        "git.stashApply",
        [dir, index, opts],
        directBackend ? () => directBackend.vcsStashApply(dir, index, opts?.pop) : undefined,
        fallback?.stashApply ? () => fallback.stashApply!(dir, index, opts) : undefined,
      ),
    stashDrop: async (dir, index) =>
      mutation(
        "git.stashDrop",
        [dir, index],
        directBackend ? () => directBackend.vcsStashDrop(dir, index) : undefined,
        fallback?.stashDrop ? () => fallback.stashDrop!(dir, index) : undefined,
      ),
    checkout: async (dir, branch) =>
      mutation(
        "git.checkout",
        [dir, branch],
        directBackend ? () => directBackend.vcsCheckout(dir, branch) : undefined,
        fallback?.checkout ? () => fallback.checkout!(dir, branch) : undefined,
      ),
    pull: async (dir, opts) =>
      mutation(
        "git.pull",
        [dir, opts],
        directBackend ? () => directBackend.vcsPull(dir, opts) : undefined,
        fallback?.pull ? () => fallback.pull!(dir, opts) : undefined,
      ),
    fetch: async (dir, remote) =>
      mutation(
        "git.fetch",
        [dir, remote],
        directBackend ? () => directBackend.vcsFetch(dir, remote) : undefined,
        fallback?.fetch ? () => fallback.fetch!(dir, remote) : undefined,
      ),
    createBranch: async (dir, name, opts) =>
      mutation(
        "git.createBranch",
        [dir, name, opts],
        directBackend ? () => directBackend.vcsCreateBranch(dir, name, opts) : undefined,
        fallback?.createBranch ? () => fallback.createBranch!(dir, name, opts) : undefined,
      ),
    readme: async (dir) =>
      route(
        "git.readme",
        [dir],
        // SAFETY: the server module emits kone's exact GitReadme shape by design.
        directBackend ? async () => (await directBackend.vcsReadme(dir)) as GitReadme | null : undefined,
        fallback?.readme ? () => fallback.readme!(dir) : undefined,
      ),
    identity: async (dir) =>
      route(
        "git.identity",
        [dir],
        // SAFETY: the server module emits kone's exact GitIdentity shape by design.
        directBackend ? async () => (await directBackend.vcsIdentity(dir)) as GitIdentity : undefined,
        fallback?.identity ? () => fallback.identity!(dir) : undefined,
      ),
    logo: async (dir) =>
      route(
        "git.logo",
        [dir],
        // SAFETY: the server module emits kone's exact GitLogo shape by design.
        directBackend ? async () => (await directBackend.vcsLogo(dir)) as GitLogo | null : undefined,
        fallback?.logo ? () => fallback.logo!(dir) : undefined,
      ),
    // Live invalidation is direct-only: callbacks cannot stream through the daemon's
    // request/response transport. Without a direct backend the legacy Electron fs
    // watcher (or the browser's no-op) keeps its current behavior unchanged.
    runStackedAction: async (dir, input) => {
      const attempt = async (): Promise<GitRunStackedActionResult> => {
        const result = directBackend
          ? await directOrDaemon(
              () => directBackend.runStackedAction({ ...input, dir }, emitActionProgress),
              () => call<Wire>("git.runStackedAction", [dir, input]),
            )
          : await call<Wire>("git.runStackedAction", [dir, input]);
        // SAFETY: the backend maps canonical step results into kone's result shape.
        return result as GitRunStackedActionResult;
      };
      if (fallback?.runStackedAction) {
        return await attempt().catch(() => fallback.runStackedAction!(dir, input));
      }
      return await attempt();
    },
    onActionProgress: (cb) => {
      actionProgressListeners.add(cb);
      return () => {
        actionProgressListeners.delete(cb);
      };
    },
    files: async (dir, query) =>
      route(
        "git.files",
        [dir, query ?? ""],
        directBackend ? async () => await directBackend.vcsFiles(dir, query ?? "") : undefined,
        fallback?.files ? () => fallback.files!(dir, query) : undefined,
      ),
    worktrees: async (dir) =>
      route(
        "git.worktrees",
        [dir],
        directBackend
          ? async () => {
              const result = await directBackend.vcsWorktrees(dir);
              // SAFETY: the additive module emits kone's exact GitWorktree shape by design.
              return result;
            }
          : undefined,
        fallback?.worktrees ? () => fallback.worktrees!(dir) : undefined,
      ),
    worktreeAdd: async (dir, input) => {
      const attempt = async (): Promise<GitWorktree> => {
        const result = directBackend
          ? await directOrDaemon(
              () => directBackend.vcsWorktreeAdd(dir, input),
              () => call<Wire>("git.worktreeAdd", [dir, input]),
            )
          : await call<Wire>("git.worktreeAdd", [dir, input]);
        // SAFETY: server mutations answer {ok, detail}; a false answers as an error here.
        const mutationResult = result as { ok?: boolean; detail?: string };
        if (mutationResult.ok === false) throw new Error(mutationResult.detail ?? "Worktree add failed");
        const list = await (directBackend
          ? directOrDaemon(
              () => directBackend.vcsWorktrees(dir),
              () => call<Wire[]>("git.worktrees", [dir]),
            )
          : call<Wire[]>("git.worktrees", [dir])
        ).catch(() => []);
        // SAFETY: worktree list entries carry canonicalized absolute paths.
        const entries: GitWorktree[] = list;
        const match = entries.find((w) => w.path === input.path);
        return match ?? { path: input.path, head: null, branch: input.branch, detached: false, bare: false, main: false, locked: false, lockReason: null, prunableReason: null };
      };
      if (fallback?.worktreeAdd) {
        return await attempt().catch(() => fallback.worktreeAdd!(dir, input));
      }
      return await attempt();
    },
    worktreeRemove: async (dir, input) =>
      mutation(
        "git.worktreeRemove",
        [dir, input],
        directBackend ? async () => await directBackend.vcsWorktreeRemove(dir, input) : undefined,
        fallback?.worktreeRemove ? () => fallback.worktreeRemove!(dir, input) : undefined,
      ),
    worktreePrune: async (dir) =>
      route(
        "git.worktreePrune",
        [dir],
        directBackend ? async () => await directBackend.vcsWorktreePrune(dir) : undefined,
        fallback?.worktreePrune ? () => fallback.worktreePrune!(dir) : undefined,
      ),
    detect: async (dir) =>
      route(
        "git.detect",
        [dir],
        directBackend
          ? async () => {
              const status = await directBackend.vcsStatus(dir);
              if (status === null) return null;
              // SAFETY: the additive module emits kone's rich status shape plus root.
              const rich = status as {
                root: string;
                branch: string | null;
                detached: boolean;
                ahead: number;
                behind: number;
                staged: number;
                unstaged: number;
                untracked: number;
                clean: boolean;
              };
              return {
                root: rich.root,
                name: rich.root.split("/").filter(Boolean).pop() ?? rich.root,
                branch: rich.branch,
                detached: rich.detached,
                ahead: rich.ahead,
                behind: rich.behind,
                changeCount: rich.staged + rich.unstaged + rich.untracked,
                clean: rich.clean,
                added: 0,
                removed: 0,
              };
            }
          : undefined,
        fallback?.detect ? () => fallback.detect!(dir) : undefined,
      ),
    image: async (dir, path) =>
      route(
        "git.readImage",
        [dir, path],
        directBackend ? async () => await directBackend.vcsReadImage(dir, path) : undefined,
        fallback?.image ? () => fallback.image!(dir, path) : undefined,
      ),
    generateCommitMessage: async (dir, opts) => {
      const branch = opts?.branch ?? null;
      const attempt = async (): Promise<CommitMessageGenerationResult> => {
        const result = directBackend
          ? await directOrDaemon(
              () => directBackend.vcsGenerateCommitMessage(dir, branch),
              () => call<Wire>("git.generateCommitMessage", [dir, opts ?? {}]),
            )
          : await call<Wire>("git.generateCommitMessage", [dir, opts ?? {}]);
        if (result === null) throw new Error("Nothing staged to commit");
        // SAFETY: the additive module emits {subject, body} per the contracts.
        return result as CommitMessageGenerationResult;
      };
      if (fallback?.generateCommitMessage) {
        return await attempt().catch(() => fallback.generateCommitMessage!(dir, opts));
      }
      return await attempt();
    },
    create: async (opts) => {
      const publish = async (root: string): Promise<void> => {
        if (!directBackend) throw new Error("Creating a remote repository needs a direct server connection");
        // kone only ever published to GitHub; the canonical flow owns the rest.
        await directBackend.publishRepository({
          cwd: root,
          provider: "github",
          repository: opts.repoName?.trim() || opts.name,
          visibility: opts.visibility === "public" ? "public" : "private",
        });
      };
      const attempt = async (): Promise<Awaited<ReturnType<KoneGitApi["create"]>>> => {
        const result = directBackend
          ? await directOrDaemon(
              async () => {
                // SAFETY: CreateProjectOptions matches the additive module's input shape by design.
                const created = await directBackend.vcsCreateProject(opts as Wire);
                if (opts.remote) {
                  // SAFETY: the additive module emits {root, name} per the contracts.
                  const createdProject = created as { root: string };
                  await publish(createdProject.root);
                }
                return created;
              },
              () => call<Wire>("git.create", [opts]),
            )
          : await call<Wire>("git.create", [opts]);
        // SAFETY: the additive module emits {root, name} per the contracts.
        return result as Awaited<ReturnType<KoneGitApi["create"]>>;
      };
      if (fallback?.create) {
        // A remote request with no direct backend keeps the legacy gh path: the
        // daemon cannot reach the canonical publish flow.
        if (opts.remote && !directBackend) return await fallback.create(opts);
        return await attempt().catch(() => fallback.create!(opts));
      }
      return await attempt();
    },
    clone: async (url, dest) => {
      if (!directBackend) {
        // Daemon mode carries the wait but not the progress stream.
        if (fallback?.clone) {
          try {
            return await call<Awaited<ReturnType<KoneGitApi["clone"]>>>("git.clone", [url, dest]);
          } catch {
            return await fallback.clone(url, dest);
          }
        }
        return await call("git.clone", [url, dest]);
      }
      const tail = url.replace(/\/+$/, "").split("/").pop() ?? "repository";
      const title = tail.replace(/\.git$/, "") || "repository";
      const projectId = crypto.randomUUID();
      cloneInFlight.set("active", projectId);
      try {
        const snapshot = await directBackend.cloneAndWait(
          {
            projectId,
            title,
            createdAt: new Date().toISOString(),
            remoteUrl: url,
            destinationPath: dest,
          },
          (progress) => emitCloneProgress(progress),
        );
        // SAFETY: canonical projectClone snapshots carry destinationPath per the contracts.
        const snap = snapshot as { destinationPath?: string };
        return {
          root: snap.destinationPath ?? dest,
          name: title,
        };
      } catch (error) {
        if (fallback?.clone) {
          const detail = error instanceof Error ? error.message : "";
          // A canonical server refusal (stock server, unreachable host) falls back; a
          // real clone failure surfaces, since legacy would fail the same way.
          if (/not implemented|unknown method|unavailable/i.test(detail)) return await fallback.clone(url, dest);
        }
        throw error;
      } finally {
        cloneInFlight.delete("active");
      }
    },
    cancelClone: async () => {
      const activeClone = cloneInFlight.get("active");
      if (directBackend && activeClone) {
        await directBackend.projectCloneCancel(activeClone).catch(() => {});
        return;
      }
      if (fallback?.cancelClone) {
        try {
          await call("git.cancelClone", []);
        } catch {
          await fallback.cancelClone();
        }
        return;
      }
      await call("git.cancelClone", []);
    },
    onCloneProgress: (cb) => {
      cloneProgressListeners.add(cb);
      return () => {
        cloneProgressListeners.delete(cb);
      };
    },
    watchStatus: (dir, cb) => {
      if (!directBackend) return fallback?.watchStatus ? fallback.watchStatus(dir, cb) : () => {};
      return directBackend.watchVcsStatus(dir, (status) => {
        if (status !== null) {
          // SAFETY: the server module emits kone's exact GitStatus shape by design.
          cb(status as GitStatus);
        }
      });
    },
  };
}

export function createT3KoneAgentApiParts(
  fallback: KoneAgentApi | undefined,
  options: T3BridgeClientOptions,
  rosterFallback?: KoneRosterApi,
  scratchpadFallback?: KoneScratchpadApi,
  studioFallback?: KoneStudioApi,
  presetsFallback?: KonePresetsApi,
  githubFallback?: Parameters<typeof createT3GithubApi>[0],
  gitFallback?: Parameters<typeof createT3GitApi>[0],
  fsFallback?: KoneFsApi,
  jevFallback?: KoneJevApi,
): T3KoneAgentApiParts {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  let socket: WebSocket | undefined;

  const connectEvents = () => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    const wsUrl = new URL("/events", options.url);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    wsUrl.searchParams.set("token", options.token);
    socket = new WebSocket(wsUrl);
    socket.onmessage = (message) => {
      try {
        // SAFETY: the daemon owns the event-frame shape; malformed frames are discarded below.
        const frame = JSON.parse(String(message.data)) as { type?: string; event?: RuntimeEvent };
        if (frame.type !== "event" || !frame.event) return;
        for (const listener of listeners) listener(frame.event);
      } catch {
        // A malformed frame is transport noise; the stream remains authoritative.
      }
    };
    socket.onclose = () => {
      socket = undefined;
      window.setTimeout(connectEvents, 1000);
    };
  };

  const call = async <T>(method: string, args: unknown[] = []): Promise<T> => {
    const response = await fetch(new URL("/call", options.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify({ method, args }),
    });
    // SAFETY: the daemon owns the small `{ ok, result/error }` response envelope.
    const body = (await response.json()) as JsonResult;
    if (!response.ok || !body.ok) {
      throw new Error(body.ok ? `T3 bridge call failed (${response.status})` : body.error || "T3 bridge call failed");
    }
    // SAFETY: the daemon's JSON boundary is structural; each bridge method's
    // caller already owns the narrower kone contract it asked for.
    return body.result as T;
  };

  const direct = options.serverUrl && options.mintTicket
    ? createT3DirectRpcClient({ httpUrl: options.serverUrl, mintTicket: options.mintTicket })
    : undefined;
  const directBackendOptions = {
    replayAsCodex: options.replayAsCodex === true,
    projectAliases: options.projectAliases,
    authorizedFetch: options.authorizedFetch,
  };
  const directBackend = direct ? new T3KoneBackend(direct, directBackendOptions) : undefined;
  const useDirect = async (): Promise<boolean> => {
    if (!direct || !directBackend) return false;
    if (!options.directActive) return true;
    return await options.directActive().catch(() => false);
  };
  const directOrDaemon = async <T>(directCall: () => Promise<T>, daemonCall: () => Promise<T>): Promise<T> =>
    await useDirect() ? directCall() : daemonCall();

  let directConfigCache: { at: number; value: object } | undefined;
  const directConfig = async (force = false): Promise<object> => {
    if (!direct) throw new Error("T3 direct server transport is not configured");
    if (!force && directConfigCache && Date.now() - directConfigCache.at < 5_000) return directConfigCache.value;
    const value = await direct.call("server.getConfig", {});
    directConfigCache = { at: Date.now(), value };
    ensureProviderConfigStream();
    return value;
  };
  const directSurface = async (force = false) => {
    const surface = t3ProviderSurface(await directConfig(force), options.replayAsCodex === true);
    return {
      // SAFETY: t3ProviderSurface is the shared converter daemon methods already
      // use for these exact kone contracts; its wire output is structural there.
      statuses: surface.statuses as ProviderStatus[],
      // SAFETY: same shared converter contract as the status rows above.
      models: surface.models as Partial<Record<ProviderKind, ModelDescriptor[]>>,
    };
  };

  const providerListeners = new Set<(statuses: ProviderStatus[]) => void>();
  const modelListeners = new Set<(provider: ProviderKind, models: ModelDescriptor[]) => void>();
  let providerConfigStream: Promise<number> | undefined;
  let lastProviderFingerprint = "";
  const lastModelFingerprints = new Map<string, string>();
  const stable = (value: Wire): string => JSON.stringify(value);
  const emitCanonicalProviderSurface = (config: Wire): void => {
    const surface = t3ProviderSurface(config, options.replayAsCodex === true);
    // SAFETY: t3ProviderSurface is the shared canonical converter used for
    // exactly this kone status contract by both transports.
    const statuses = surface.statuses as ProviderStatus[];
    const providerFingerprint = stable(statuses);
    if (providerFingerprint !== lastProviderFingerprint) {
      lastProviderFingerprint = providerFingerprint;
      for (const listener of providerListeners) listener(statuses);
    }
    for (const [provider, models] of Object.entries(surface.models)) {
      // SAFETY: t3ProviderSurface emits kone model descriptors for picker rows.
      const rows = models as ModelDescriptor[];
      const fingerprint = stable(rows);
      if (lastModelFingerprints.get(provider) === fingerprint) continue;
      lastModelFingerprints.set(provider, fingerprint);
      // SAFETY: surface.models is keyed by the same kone provider union used
      // by the picker listener contract.
      const koneProvider = provider as ProviderKind;
      for (const listener of modelListeners) listener(koneProvider, rows);
    }
  };
  const ensureProviderConfigStream = (): void => {
    if (!direct || providerConfigStream) return;
    providerConfigStream = (async () => {
      if (!(await useDirect())) throw new Error("T3 direct transport is not active");
      return await direct.subscribe(
        "subscribeServerConfig",
        {
          omitKeybindings: true,
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          usageLimitsCommand: true,
        },
        (values: Wire[]) => {
          for (const value of values) {
            // SAFETY: the canonical config stream is a versioned wire boundary;
            // the fields consumed here are validated by shape before use.
            const event = value as { type?: string; config?: Wire; payload?: { providers?: unknown[] } };
            if ((event.type === "snapshot" || event.type === "compactSnapshot") && event.config) {
              directConfigCache = { at: Date.now(), value: event.config };
              emitCanonicalProviderSurface(event.config);
            } else if (event.type === "providerStatuses" && Array.isArray(event.payload?.providers)) {
              const config = { ...directConfigCache?.value, providers: event.payload.providers };
              directConfigCache = { at: Date.now(), value: config };
              emitCanonicalProviderSurface(config);
            }
          }
        },
      );
    })();
    providerConfigStream.catch(() => {
      providerConfigStream = undefined;
    });
  };
  const onCanonicalProvidersChanged = (cb: (statuses: ProviderStatus[]) => void): (() => void) => {
    providerListeners.add(cb);
    ensureProviderConfigStream();
    return () => providerListeners.delete(cb);
  };
  const onCanonicalModelsChanged = (cb: (provider: ProviderKind, models: ModelDescriptor[]) => void): (() => void) => {
    modelListeners.add(cb);
    ensureProviderConfigStream();
    return () => modelListeners.delete(cb);
  };

  const canonicalProfileStats = async (): Promise<ProfileStats> => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    try {
      const raw = directBackend
        ? await directOrDaemon(
            () => directBackend.profileStats({ timeZone }),
            () => call("history.profileStats", [timeZone]),
          )
        : await call("history.profileStats", [timeZone]);
      // SAFETY: the server encodes answers through the KoneProfileStats wire
      // schema, which mirrors this shape field-for-field by construction;
      // provider strings are the canonical UsageProviderKind literals.
      const stats = raw as {
        generatedAt: number;
        totals: ProfileStats["totals"];
        streak: ProfileStats["streak"];
        activity: ProfileStats["activity"];
        hours: ProfileStats["hours"];
        mostActiveHour: number | null;
        providers: ProfileStats["providers"];
        models: ProfileStats["models"];
        projects: Array<{ projectId: string; name: string; prompts: number }>;
      };
      return {
        generatedAt: stats.generatedAt,
        totals: stats.totals,
        streak: stats.streak,
        activity: stats.activity,
        hours: stats.hours,
        mostActiveHour: stats.mostActiveHour,
        providers: stats.providers,
        models: stats.models,
        reasoning: [],
        projects: stats.projects.map((entry) => ({
          path: entry.projectId,
          name: entry.name,
          prompts: entry.prompts,
        })),
      };
    } catch (error) {
      const unavailable = error instanceof Error && error.message.includes("Unknown request tag: kone.profileStats");
      if (!unavailable || !fallback?.history?.profileStats) throw error;
      return await fallback.history.profileStats();
    }
  };
  const historyOverrides: Partial<KoneAgentHistoryApi> = {
    profileStats: canonicalProfileStats,
    latest: directBackend
      ? (projectPath) => directOrDaemon(
          async () => (await directBackend.historyList(projectPath))[0] ?? null,
          () => call("agent.history.latest", [projectPath]),
        )
      : (projectPath) => call("agent.history.latest", [projectPath]),
    thread: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.storedThread(threadId),
          () => call("agent.history.thread", [threadId]),
        )
      : (threadId) => call("agent.history.thread", [threadId]),
    threadPage: directBackend
      ? (threadId, options) => directOrDaemon(
          () => directBackend.threadPage(threadId, options),
          () => call("agent.history.threadPage", [threadId, options]),
        )
      : (threadId, options) => call("agent.history.threadPage", [threadId, options]),
    list: directBackend
      ? (projectPath, options) => directOrDaemon(
          () => directBackend.historyList(projectPath, options),
          () => call("agent.history.list", [projectPath, options]),
        )
      : (projectPath, options) => call("agent.history.list", [projectPath, options]),
    archive: directBackend
      ? (threadId, archived) => directOrDaemon(
          async () => {
            await directBackend.dispatchSimple(archived ? "thread.archive" : "thread.unarchive", { threadId });
            return { ok: true, threadIds: [threadId] };
          },
          () => call("agent.history.archive", [threadId, archived]),
        )
      : (threadId, archived) => call("agent.history.archive", [threadId, archived]),
    remove: directBackend
      ? (threadId) => directOrDaemon(
          async () => {
            await directBackend.dispatchSimple("thread.delete", { threadId });
          },
          () => call<void>("agent.history.remove", [threadId]),
        )
      : (threadId) => call("agent.history.remove", [threadId]),
    setPinned: directBackend
      ? (threadId, pinned) => directOrDaemon(
          async () => {
            if (pinned) await directBackend.dispatchSimple("thread.pin", { threadId, orderKey: "kone" });
            else await directBackend.dispatchSimple("thread.unpin", { threadId });
          },
          () => call<void>("agent.history.setPinned", [threadId, pinned]),
        )
      : (threadId, pinned) => call("agent.history.setPinned", [threadId, pinned]),
    setDone: directBackend
      ? (threadId, done) => directOrDaemon(
          async () => {
            if (done) await directBackend.dispatchSimple("thread.settle", { threadId });
            else await directBackend.dispatchSimple("thread.unsettle", { threadId, reason: "user" });
          },
          () => call<void>("agent.history.setDone", [threadId, done]),
        )
      : (threadId, done) => call("agent.history.setDone", [threadId, done]),
    setVisited: directBackend
      ? (threadId, at) => directOrDaemon(
          () => directBackend.visitThread(threadId, at),
          () => call<void>("agent.history.setVisited", [threadId, at]),
        )
      : (threadId, at) => call("agent.history.setVisited", [threadId, at]),
    handInsForThread: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.handInsForThread(threadId),
          () => call("agent.history.handInsForThread", [threadId]),
        )
      : (threadId) => call("agent.history.handInsForThread", [threadId]),
    continuationsFromSource: directBackend
      ? (sourceThreadId) => directOrDaemon(
          () => directBackend.continuationsFromSource(sourceThreadId),
          () => call("agent.history.continuationsFromSource", [sourceThreadId]),
        )
      : (sourceThreadId) => call("agent.history.continuationsFromSource", [sourceThreadId]),
    compactions: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.compactions(threadId),
          () => call("agent.history.compactions", [threadId]),
        )
      : (threadId) => call("agent.history.compactions", [threadId]),
    turnTraces: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.turnTraces(threadId),
          () => call("agent.history.turnTraces", [threadId]),
        )
      : (threadId) => call("agent.history.turnTraces", [threadId]),
    search: directBackend
      ? (query, options) => directOrDaemon(
          () => directBackend.search(query, options),
          () => call("agent.history.search", [query, options]),
        )
      : (query, options) => call("agent.history.search", [query, options]),
  };

  const daemonOnEvent = (cb: (event: RuntimeEvent) => void): (() => void) => {
    connectEvents();
    listeners.add(cb);
    return () => listeners.delete(cb);
  };

  const eventSubscribers = new Set<(event: RuntimeEvent) => void>();
  let unsubscribeDirectEvents: (() => void) | undefined;
  let unsubscribeDaemonEvents: (() => void) | undefined;
  let unsubscribeFallbackEvents: (() => void) | undefined;
  let pairingListenerInstalled = false;
  const seenCanonicalEvents = new Set<string>();
  const forwardEvent = (event: RuntimeEvent): void => {
    // SAFETY: only this file's two T3 translators attach the optional canonical key;
    // it is stripped again before the event reaches kone consumers.
    const wire = event as RuntimeEvent & { t3EventKey?: string };
    const canonicalKey = wire.t3EventKey ? `${wire.t3EventKey}:${event.type}` : undefined;
    if (canonicalKey) {
      if (seenCanonicalEvents.has(canonicalKey)) return;
      seenCanonicalEvents.add(canonicalKey);
      if (seenCanonicalEvents.size > 5_000) {
        const oldest = seenCanonicalEvents.keys().next().value;
        if (oldest) seenCanonicalEvents.delete(oldest);
      }
      const { t3EventKey: _t3EventKey, ...forwarded } = wire;
      for (const subscriber of eventSubscribers) subscriber(forwarded);
      return;
    }
    for (const subscriber of eventSubscribers) subscriber(event);
  };
  const syncEventSource = async (): Promise<void> => {
    if (eventSubscribers.size === 0) return;
    if ((await useDirect()) && directBackend) {
      unsubscribeDirectEvents ??= directBackend.onEvent(forwardEvent);
    } else {
      unsubscribeDaemonEvents ??= daemonOnEvent(forwardEvent);
    }
  };
  const subscribeEvents = (cb: (event: RuntimeEvent) => void): (() => void) => {
    eventSubscribers.add(cb);
    // Stock fallback inboxes still live in the shell when a server lacks the
    // additive RPCs. Their change events are outside T3's runtime stream, so
    // keep the shell subscription alive beside whichever canonical source owns
    // thread events.
    unsubscribeFallbackEvents ??= fallback?.onEvent?.(forwardEvent);
    if (!pairingListenerInstalled) {
      pairingListenerInstalled = true;
      window.addEventListener("kone:t3-pairing-changed", () => void syncEventSource());
    }
    void syncEventSource();
    return () => {
      eventSubscribers.delete(cb);
      if (eventSubscribers.size > 0) return;
      unsubscribeDirectEvents?.();
      unsubscribeDirectEvents = undefined;
      unsubscribeDaemonEvents?.();
      unsubscribeDaemonEvents = undefined;
      unsubscribeFallbackEvents?.();
      unsubscribeFallbackEvents = undefined;
    };
  };

  const overrides: Partial<KoneAgentApi> = {
    surface: direct
      ? () => directOrDaemon(
          async () => ({ version: 1, savedAt: Date.now(), ...(await directSurface()) }),
          () => call("agent.surface"),
        )
      : () => call("agent.surface"),
    warm: direct
      ? () => directOrDaemon(
          async () => {
            await directConfig(true);
          },
          () => call("agent.warm"),
        )
      : () => call("agent.warm"),
    discover: direct
      ? () => directOrDaemon(
          async () => (await directSurface(true)).statuses,
          () => call("agent.discover"),
        )
      : () => call("agent.discover"),
    models: direct
      ? (provider: ProviderKind) => directOrDaemon(
          async () => (await directSurface(true)).models[provider] ?? [],
          () => call("agent.models", [provider]),
        )
      : (provider: ProviderKind) => call("agent.models", [provider]),
    onProvidersChanged: direct ? onCanonicalProvidersChanged : () => () => {},
    onModelsChanged: direct ? onCanonicalModelsChanged : () => () => {},
    startSession: directBackend
      ? (input: SessionStartInput) => directOrDaemon(
          () => directBackend.startSession(input),
          () => call("agent.startSession", [input]),
        )
      : (input: SessionStartInput) => call("agent.startSession", [input]),
    sendTurn: directBackend
      ? (input: SendTurnInput) => directOrDaemon(
          () => directBackend.sendTurn(input),
          () => call<TurnStartResult>("agent.sendTurn", [input]),
        )
      : (input: SendTurnInput) => call<TurnStartResult>("agent.sendTurn", [input]),
    // Canonical T3 steers through the orchestrator itself, so kone's local
    // step-wait escape hatch has no row to interrupt in this backend.
    interruptStepWaitNow: async () => false,
    steerTurn: directBackend
      ? (input: SendTurnInput) => directOrDaemon(
          () => directBackend.sendTurn({ ...input, dispatchMode: "steer" }),
          () => call<TurnStartResult>("agent.steerTurn", [input]),
        )
      : (input: SendTurnInput) => call<TurnStartResult>("agent.steerTurn", [input]),
    stop: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.stop(threadId),
          () => call("agent.stop", [threadId]),
        )
      : (threadId) => call("agent.stop", [threadId]),
    stopChain: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.stopChain(threadId),
          () => call("agent.stopChain", [threadId]),
        )
      : (threadId) => call("agent.stopChain", [threadId]),
    stopSubagent: directBackend
      ? (threadId, toolUseId) => directOrDaemon(
          () => directBackend.stopSubagent(threadId, toolUseId),
          () => call<void>("agent.stopSubagent", [threadId, toolUseId]),
        )
      : (threadId, toolUseId) => call<void>("agent.stopSubagent", [threadId, toolUseId]),
    steerSubagent: directBackend
      ? (threadId, toolUseId, message) => directOrDaemon(
          () => directBackend.steerSubagent(threadId, toolUseId, message),
          () => call<void>("agent.steerSubagent", [threadId, toolUseId, message]),
        )
      : (threadId, toolUseId, message) => call<void>("agent.steerSubagent", [threadId, toolUseId, message]),
    interrupt: directBackend
      ? (threadId) => directOrDaemon(
          async () => {
            await directBackend.interrupt(threadId);
          },
          () => call<void>("agent.interrupt", [threadId]),
        )
      : (threadId) => call("agent.interrupt", [threadId]),
    stopSession: directBackend
      ? (threadId) => directOrDaemon(
          async () => {
            await directBackend.interrupt(threadId);
          },
          () => call<void>("agent.stopSession", [threadId]),
        )
      : (threadId) => call("agent.stopSession", [threadId]),
    worktreeSetup: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.worktreeSetup(threadId),
          () => call("agent.worktreeSetup", [threadId]),
        )
      : (threadId) => call("agent.worktreeSetup", [threadId]),
    moveThreadToWorktree: directBackend
      ? (threadId, branch) => directOrDaemon(
          () => directBackend.moveThreadToWorktree(threadId, branch),
          () => call("agent.moveThreadToWorktree", [threadId, branch]),
        )
      : (threadId, branch) => call("agent.moveThreadToWorktree", [threadId, branch]),
    cancelWorkspace: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.cancelWorkspace(threadId),
          () => call<void>("agent.cancelWorkspace", [threadId]),
        )
      : (threadId) => call("agent.cancelWorkspace", [threadId]),
    getProjectScript: directBackend
      ? (projectPath, kind) => directOrDaemon(
          () => directBackend.getProjectScript(projectPath, kind),
          () => call<string | null>("agent.getProjectScript", [projectPath, kind]),
        )
      : (projectPath, kind) => call<string | null>("agent.getProjectScript", [projectPath, kind]),
    setProjectScript: directBackend
      ? (projectPath, kind, command) => directOrDaemon(
          () => directBackend.setProjectScript(projectPath, kind, command),
          () => call<string | null>("agent.setProjectScript", [projectPath, kind, command]),
        )
      : (projectPath, kind, command) => call<string | null>("agent.setProjectScript", [projectPath, kind, command]),

    linkThreadPullRequest: directBackend
      ? (threadId, link) => directOrDaemon(
          () => directBackend.linkThreadPullRequest(threadId, link),
          () => call("agent.linkThreadPullRequest", [threadId, link]),
        )
      : (threadId, link) => call("agent.linkThreadPullRequest", [threadId, link]),
    unlinkThreadPullRequest: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.unlinkThreadPullRequest(threadId),
          () => call("agent.unlinkThreadPullRequest", [threadId]),
        )
      : (threadId) => call("agent.unlinkThreadPullRequest", [threadId]),
    threadPullRequestLink: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.threadPullRequestLink(threadId),
          () => call("agent.threadPullRequestLink", [threadId]),
        )
      : (threadId) => call("agent.threadPullRequestLink", [threadId]),
    setThreadSelection: directBackend
      ? (threadId, selection) => directOrDaemon(
          () => directBackend.setThreadSelection(threadId, selection),
          () => call("agent.setThreadSelection", [threadId, selection]),
        )
      : (threadId, selection) => call("agent.setThreadSelection", [threadId, selection]),
    createHandoff: directBackend
      ? (input) => directOrDaemon(
          () => directBackend.createHandoff(input),
          () => call("agent.createHandoff", [input]),
        )
      : (input) => call("agent.createHandoff", [input]),
    regenerateThreadTitle: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.regenerateThreadTitle(threadId),
          () => call("agent.regenerateThreadTitle", [threadId]),
        )
      : (threadId) => call("agent.regenerateThreadTitle", [threadId]),
    renameThread: directBackend
      ? (threadId, title) => directOrDaemon(
          () => directBackend.renameThread(threadId, title),
          () => call("agent.renameThread", [threadId, title]),
        )
      : (threadId, title) => call("agent.renameThread", [threadId, title]),
    handIn: directBackend
      ? (input) => directOrDaemon(
          () => directBackend.handIn(input),
          () => call("agent.handIn", [input]),
        )
      : (input) => call("agent.handIn", [input]),
    forkThreadAtBlock: directBackend
      ? (input) => directOrDaemon(
          () => directBackend.forkThreadAtBlock(input),
          () => call("agent.forkThreadAtBlock", [input]),
        )
      : (input) => call("agent.forkThreadAtBlock", [input]),
    rewindConversationOnly: directBackend
      ? (input) => directOrDaemon(
          () => directBackend.rewindConversationOnly(input),
          () => call("agent.rewindConversationOnly", [input]),
        )
      : (input) => call("agent.rewindConversationOnly", [input]),
    createSideChat: directBackend
      ? (input) => directOrDaemon(
          () => directBackend.createSideChat(input),
          () => call("agent.createSideChat", [input]),
        )
      : (input) => call("agent.createSideChat", [input]),
    compactThread: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.compactThread(threadId),
          () => call<CompactThreadResult>("agent.compactThread", [threadId]),
        )
      : (threadId) => call<CompactThreadResult>("agent.compactThread", [threadId]),
    respond: directBackend
      ? (threadId, requestId, decision: ApprovalDecision) => directOrDaemon(
          () => directBackend.respond(threadId, requestId, decision),
          () => call("agent.respond", [threadId, requestId, decision]),
        )
      : (threadId, requestId, decision: ApprovalDecision) => call("agent.respond", [threadId, requestId, decision]),
    respondUserInput: directBackend
      ? (threadId, requestId, answers: UserInputAnswers, attachments?: UserInputAnswerAttachments) =>
          directOrDaemon(
            () => directBackend.respondUserInput(threadId, requestId, answers, attachments),
            () => call("agent.respondUserInput", [threadId, requestId, answers, attachments]),
          )
      : (threadId, requestId, answers: UserInputAnswers, attachments?: UserInputAnswerAttachments) =>
          call("agent.respondUserInput", [threadId, requestId, answers, attachments]),
    uploadAttachment: directBackend && options.serverUrl
      ? (input) => directOrDaemon(
          () => directBackend.uploadAttachment(input, options.serverUrl ?? ""),
          () => call<ChatAttachment>("agent.uploadAttachment", [input]),
        )
      : (input) => call<ChatAttachment>("agent.uploadAttachment", [input]),
    discardAttachment: direct
      ? (threadId, attachmentId) => directOrDaemon(
          async () => {
            await direct.call("attachments.delete", { attachmentId });
            return true;
          },
          () => call("agent.discardAttachment", [threadId, attachmentId]),
        )
      : (threadId, attachmentId) => call("agent.discardAttachment", [threadId, attachmentId]),
    getAttachmentUrl: directBackend && options.serverUrl
      ? (attachmentId) => directOrDaemon(
          () => directBackend.attachmentUrl(attachmentId, options.serverUrl ?? ""),
          () => call("agent.getAttachmentUrl", [attachmentId]),
        )
      : (attachmentId) => call("agent.getAttachmentUrl", [attachmentId]),
    // Export writes through the local daemon even when direct transport owns the thread:
    // browsers cannot write the picked path, and canonical rows must not fall back to kone's old store.
    exportThread: (threadId, format, filePath) => call("agent.exportThread", [threadId, format, filePath]),
    getAttachmentPath: (attachmentId) => call("agent.getAttachmentPath", [attachmentId]),
    showAttachmentInFolder: (attachmentId) => call("agent.showAttachmentInFolder", [attachmentId]),
    readVisualSource: directBackend && options.serverUrl
      ? (attachmentId) => directOrDaemon(
          () => directBackend.readVisualSource(attachmentId, options.serverUrl ?? ""),
          () => call("agent.readVisualSource", [attachmentId]),
        )
      : (attachmentId) => call("agent.readVisualSource", [attachmentId]),
    visualDocumentUrl: directBackend && options.serverUrl
      ? (attachmentId, title) => directOrDaemon(
          () => directBackend.visualDocumentUrl(attachmentId, title, options.serverUrl ?? ""),
          () => call("agent.visualDocumentUrl", [attachmentId, title]),
        )
      : (attachmentId, title) => call("agent.visualDocumentUrl", [attachmentId, title]),
    inboxList: async (threadId) => {
      try {
        if (directBackend) {
          return await directOrDaemon(
            () => directBackend.inboxList(threadId),
            () => call("agent.inboxList", [threadId]),
          );
        }
        return await call("agent.inboxList", [threadId]);
      } catch (error) {
        if (isKoneInboxUnavailable(error) && fallback?.inboxList) return await fallback.inboxList(threadId);
        throw error;
      }
    },
    inboxHistory: async (threadId, limit) => {
      try {
        if (directBackend) {
          return await directOrDaemon(
            () => directBackend.inboxHistory(threadId, limit),
            () => call("agent.inboxHistory", [threadId, limit]),
          );
        }
        return await call("agent.inboxHistory", [threadId, limit]);
      } catch (error) {
        if (isKoneInboxUnavailable(error) && fallback?.inboxHistory) return await fallback.inboxHistory(threadId, limit);
        throw error;
      }
    },
    boardsList: async (projectPath) => {
      try {
        if (directBackend) {
          return await directOrDaemon(
            () => directBackend.boardsList(projectPath),
            () => call("agent.boardsList", [projectPath]),
          );
        }
        return await call("agent.boardsList", [projectPath]);
      } catch (error) {
        if (isKoneBoardsUnavailable(error) && fallback?.boardsList) return await fallback.boardsList(projectPath);
        throw error;
      }
    },
    taskList: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.taskList(threadId),
          () => call("agent.tasks.get", [threadId]),
        )
      : (threadId) => call("agent.tasks.get", [threadId]),
    queuedTurns: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.queuedTurns(threadId),
          () => call("agent.queuedTurns", [threadId]),
        )
      : (threadId) => call("agent.queuedTurns", [threadId]),
    cancelQueuedTurn: directBackend
      ? (threadId, queueId) => directOrDaemon(
          () => directBackend.cancelQueuedTurn(threadId, queueId),
          () => call("agent.cancelQueuedTurn", [threadId, queueId]),
        )
      : (threadId, queueId) => call("agent.cancelQueuedTurn", [threadId, queueId]),
    reorderQueuedTurns: directBackend
      ? (threadId, queueIds) => directOrDaemon(
          () => directBackend.reorderQueuedTurns(threadId, queueIds),
          () => call("agent.reorderQueuedTurns", [threadId, queueIds]),
        )
      : (threadId, queueIds) => call("agent.reorderQueuedTurns", [threadId, queueIds]),
    editQueuedTurn: directBackend
      ? (threadId, queueId, patch) => directOrDaemon(
          () => directBackend.editQueuedTurn(threadId, queueId, patch),
          () => call("agent.editQueuedTurn", [threadId, queueId, patch]),
        )
      : (threadId, queueId, patch) => call("agent.editQueuedTurn", [threadId, queueId, patch]),
    sendQueuedTurnNow: directBackend
      ? (threadId, queueId) => directOrDaemon(
          () => directBackend.sendQueuedTurnNow(threadId, queueId),
          () => call("agent.sendQueuedTurnNow", [threadId, queueId]),
        )
      : (threadId, queueId) => call("agent.sendQueuedTurnNow", [threadId, queueId]),
    turnCheckpoints: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.turnCheckpoints(threadId),
          () => call("agent.turnCheckpoints", [threadId]),
        )
      : (threadId) => call("agent.turnCheckpoints", [threadId]),
    previewTurnCheckpoint: directBackend
      ? (threadId, turnId) => directOrDaemon(
          () => directBackend.previewTurnCheckpoint(threadId, turnId),
          () => call("agent.previewTurnCheckpoint", [threadId, turnId]),
        )
      : (threadId, turnId) => call("agent.previewTurnCheckpoint", [threadId, turnId]),
    revertTurnCheckpoint: directBackend
      ? (threadId, turnId, force) => directOrDaemon(
          () => directBackend.revertTurnCheckpoint(threadId, turnId, force),
          () => call("agent.revertTurnCheckpoint", [threadId, turnId, force]),
        )
      : (threadId, turnId, force) => call("agent.revertTurnCheckpoint", [threadId, turnId, force]),
    spawnChildren: directBackend
      ? (threadId) => directOrDaemon(
          () => directBackend.spawnChildren(threadId),
          () => call("agent.spawnChildren", [threadId]),
        )
      : (threadId) => call("agent.spawnChildren", [threadId]),
    spawnChildrenPage: directBackend
      ? (threadId, options) => directOrDaemon(
          () => directBackend.spawnChildrenPage(threadId, options),
          () => call("agent.spawnChildrenPage", [threadId, options]),
        )
      : (threadId, options) => call("agent.spawnChildrenPage", [threadId, options]),
    onEvent: subscribeEvents,
  };

  // SAFETY: an absent browser-dev fallback behaves as an empty object here; the
  // overrides below are the complete implemented T3 slice.
  const base = fallback ?? ({} as KoneAgentApi);
  // SAFETY: the fallback is the full kone history surface in production and the
  // dev stand-in's narrower object in browser dev; T3 overrides the core slice.
  const history = {
    ...fallback?.history,
    ...historyOverrides,
  } as KoneAgentHistoryApi;
  const legacySkills = fallback?.skills;
  /** Roaming skill toggles go to the additive server module; stock T3 reports
   *  the namespace as unknown, and the shell keeps its local file-backed store
   *  in that case — the same fallback seam presets use. */
  const canonicalSkillSettingsCall = async <T>(
    canonical: () => Promise<{ disabled: string[]; disabledPlugins: string[] }>,
    daemonMethod: string,
    args: unknown[],
    legacy: (() => Promise<T>) | undefined,
  ): Promise<T> => {
    try {
      const settings = directBackend
        ? await directOrDaemon(canonical, async () => await call<{ disabled: string[]; disabledPlugins: string[] }>(daemonMethod, args))
        : await call<{ disabled: string[]; disabledPlugins: string[] }>(daemonMethod, args);
      // SAFETY: T is the internal-settings shape callers declare; the canonical
      // and daemon payloads both carry exactly disabled/disabledPlugins, and the
      // caller's own type governs how the result is consumed.
      return settings as T;
    } catch (error) {
      if (!isKoneSkillSettingsUnavailable(error) || !legacy) throw error;
      return await legacy();
    }
  };
  const skillSettingsOverrides = {
    readInternalSettings: () => canonicalSkillSettingsCall(
      () => directBackend!.skillsReadInternalSettings(),
      "agent.skills.internalRead",
      [],
      legacySkills?.readInternalSettings?.bind(legacySkills),
    ),
    writeInternalSettings: (patch: { disabled?: string[]; disabledPlugins?: string[] }) => canonicalSkillSettingsCall(
      () => directBackend!.skillsWriteInternalSettings(patch),
      "agent.skills.internalWrite",
      [patch],
      legacySkills?.writeInternalSettings ? () => legacySkills.writeInternalSettings!(patch) : undefined,
    ),
    setSkillInternalState: (skill: { path?: string; name: string }, enabled: boolean) => canonicalSkillSettingsCall(
      () => directBackend!.skillsSetSkillInternalState(skill, enabled),
      "agent.skills.setSkill",
      [skill, enabled],
      legacySkills?.setSkillInternalState ? () => legacySkills.setSkillInternalState!(skill, enabled) : undefined,
    ),
    setPluginInternalState: (pluginIdOrDir: string, enabled: boolean) => canonicalSkillSettingsCall(
      () => directBackend!.skillsSetPluginInternalState(pluginIdOrDir, enabled),
      "agent.skills.setPlugin",
      [pluginIdOrDir, enabled],
      legacySkills?.setPluginInternalState ? () => legacySkills.setPluginInternalState!(pluginIdOrDir, enabled) : undefined,
    ),
  };
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the daemon's error channel is untyped by definition; instanceof narrowing is the parse.
  const skillRpcUnavailable = (error: unknown): boolean =>
    error instanceof Error && /Unknown request tag: kone\.skill(StateRead|StateWrite|Mutate)/.test(error.message);
  const skillStateOverrides = {
    readState: async (query: SkillStateQuery): Promise<SkillStateResult> => {
      try {
        if (directBackend) {
          // SAFETY: the server encodes answers through the KoneSkillStateResult wire
          // schema, which mirrors this type field-for-field by construction.
          return (await directOrDaemon(
            () => directBackend.skillStateRead(query),
            () => call("agent.skills.readState", [query]),
          )) as SkillStateResult;
        }
        // SAFETY: same wire-schema mirror as the direct path above.
        return (await call("agent.skills.readState", [query])) as SkillStateResult;
      } catch (error) {
        if (!skillRpcUnavailable(error) || !legacySkills?.readState) throw error;
        return await legacySkills.readState(query);
      }
    },
    writeState: async (query: SkillStateQuery, state: WritableSkillState): Promise<StateWriteResult> => {
      try {
        if (directBackend) {
          // SAFETY: the server encodes answers through the KoneStateWriteResult wire
          // schema, which mirrors this type field-for-field by construction.
          return (await directOrDaemon(
            () => directBackend.skillStateWrite(query, state),
            () => call("agent.skills.writeState", [query, state]),
          )) as StateWriteResult;
        }
        // SAFETY: same wire-schema mirror as the direct path above.
        return (await call("agent.skills.writeState", [query, state])) as StateWriteResult;
      } catch (error) {
        if (!skillRpcUnavailable(error) || !legacySkills?.writeState) throw error;
        return await legacySkills.writeState(query, state);
      }
    },
    editFrontmatter: async (
      skillMdPath: string,
      edits: SkillFrontmatterEdit[],
    ): Promise<SkillMutateResult> => {
      try {
        if (directBackend) {
          // SAFETY: the server encodes answers through the KoneSkillMutateResult wire
          // schema, which mirrors this type field-for-field by construction.
          return (await directOrDaemon(
            () => directBackend.skillMutate({ action: "edit", skillMdPath, edits }),
            () => call("agent.skills.editFrontmatter", [skillMdPath, edits]),
          )) as SkillMutateResult;
        }
        // SAFETY: same wire-schema mirror as the direct path above.
        return (await call("agent.skills.editFrontmatter", [skillMdPath, edits])) as SkillMutateResult;
      } catch (error) {
        if (!skillRpcUnavailable(error) || !legacySkills?.editFrontmatter) throw error;
        return await legacySkills.editFrontmatter(skillMdPath, edits);
      }
    },
    remove: async (skillDir: string): Promise<SkillMutateResult> => {
      try {
        if (directBackend) {
          // SAFETY: same wire-schema mirror as editFrontmatter above.
          return (await directOrDaemon(
            () => directBackend.skillMutate({ action: "trash", skillDir }),
            () => call("agent.skills.remove", [skillDir]),
          )) as SkillMutateResult;
        }
        // SAFETY: same wire-schema mirror as editFrontmatter above.
        return (await call("agent.skills.remove", [skillDir])) as SkillMutateResult;
      } catch (error) {
        if (!skillRpcUnavailable(error) || !legacySkills?.remove) throw error;
        return await legacySkills.remove(skillDir);
      }
    },
  };
  // SAFETY: every override satisfies its slot in KoneAgentSkillsApi by the wire
  // schema mirrors documented at each method; the rest passes through from the
  // fallback unchanged.
  const skills = {
    ...fallback?.skills,
    ...skillSettingsOverrides,
    ...skillStateOverrides,
    listInvokable: directBackend
      ? (provider: ProviderKind, cwd: string | null) => directOrDaemon(
          () => directBackend.listInvokableSkills(provider, cwd),
          () => call("agent.skills.listInvokable", [provider, cwd]),
        )
      : (provider: ProviderKind, cwd: string | null) => call("agent.skills.listInvokable", [provider, cwd]),
  } as KoneAgentSkillsApi;

  /* The skill detail read ports client-side onto canonical file RPCs: the file
   * and its sibling resources come from projects.readFile/listEntries and the
   * frontmatter parse is dependency-free scalar work. Degradation: canonical
   * listings carry no mtime, so modifiedAt is 0 and the detail pane shows no
   * date — documented in the design doc. Never throws, matching the legacy
   * contract, so a bad path resolves null. */
  const SKILL_BODY_CAP = 20_000;
  const SKILL_RESOURCES_CAP = 60;
  const SKILL_FRONTMATTER_BLOCK = /^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/;
  const parseSkillFrontmatter = (markdown: string): Record<string, string> => {
    const normalized = markdown.replace(/\r\n/g, "\n");
    const match = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(normalized);
    if (!match) return {};
    const record: Record<string, string> = {};
    for (const line of (match[1] ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const separator = trimmed.indexOf(":");
      if (separator <= 0) continue;
      const key = trimmed.slice(0, separator).trim();
      let value = trimmed.slice(separator + 1).trim();
      if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1).trim();
      }
      if (key) record[key] = value;
    }
    return record;
  };
  const canonicalReadSkill = async (skillMdPath: string): Promise<SkillDetail | null> => {
    const normalized = skillMdPath.replace(/\\/g, "/");
    if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) return null;
    if (!normalized.endsWith("/SKILL.md")) return null;
    const directory = normalized.slice(0, normalized.length - "/SKILL.md".length);
    const read = async (input: Wire): Promise<Wire> =>
      directBackend
        ? await directOrDaemon(
            () => directBackend.projectReadFile(input),
            () => call("fs.readFile", [input]),
          )
        : await call<Wire>("fs.readFile", [input]);
    const list = async (input: Wire): Promise<Wire> =>
      directBackend
        ? await directOrDaemon(
            () => directBackend.projectListEntries(input),
            () => call("fs.listEntries", [input]),
          )
        : await call<Wire>("fs.listEntries", [input]);
    try {
      const file = await read({ cwd: directory, relativePath: "SKILL.md" });
      // SAFETY: projects.readFile validates contents as a string at the wire boundary.
      const raw = (file.contents ?? "") as string;
      if (!raw) return null;
      const frontmatter = parseSkillFrontmatter(raw);
      let body = raw.replace(/\r\n/g, "\n").replace(SKILL_FRONTMATTER_BLOCK, "").trim();
      const bodyTruncated = body.length > SKILL_BODY_CAP;
      if (bodyTruncated) body = body.slice(0, SKILL_BODY_CAP);
      const entries: SkillDetail["resources"] = [];
      try {
        const listing = await list({ cwd: directory });
        const rows = Array.isArray(listing.entries) ? listing.entries : [];
        for (const entry of rows) {
          // SAFETY: projects.listEntries validates path as a non-empty string per entry.
          const entryPath = (entry?.path ?? "") as string;
          const name = entryPath.split("/").pop() ?? "";
          if (!name || name === "SKILL.md" || name.startsWith(".")) continue;
          entries.push({ name, kind: entry.kind === "directory" ? "directory" : "file" });
          if (entries.length >= SKILL_RESOURCES_CAP) break;
        }
        entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1));
      } catch {
        // Sibling resources are a bonus the detail view can do without.
      }
      return {
        path: skillMdPath,
        directory,
        // SAFETY: projects.readFile validates byteLength as a non-negative integer.
        bytes: (file.byteLength ?? raw.length) as number,
        modifiedAt: 0,
        frontmatter,
        body,
        bodyTruncated,
        resources: entries,
      };
    } catch {
      return null;
    }
  };
  // SAFETY: readSkill satisfies the inventory detail contract; scan and the
  // rest pass through from the fallback unchanged.
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the daemon's error channel is untyped by definition; instanceof narrowing is the parse.
  const inventoryUnavailable = (error: unknown): boolean =>
    error instanceof Error && error.message.includes("Unknown request tag: kone.inventoryScan");
  const canonicalScan = async (projectPath: string | string[] | null): Promise<AgentInventory> => {
    const projectPaths = Array.isArray(projectPath) ? projectPath : projectPath ? [projectPath] : [];
    try {
      if (directBackend) {
        // SAFETY: the server encodes answers through the KoneAgentInventory wire
        // schema, which mirrors this type field-for-field by construction.
        return (await directOrDaemon(
          () => directBackend.inventoryScan({ projectPaths }),
          () => call("inventory.scan", [projectPath]),
        )) as AgentInventory;
      }
      // SAFETY: same wire-schema mirror as the direct path above.
      return (await call("inventory.scan", [projectPath])) as AgentInventory;
    } catch (error) {
      if (!inventoryUnavailable(error) || !fallback?.inventory?.scan) throw error;
      return await fallback.inventory.scan(projectPath);
    }
  };
  // SAFETY: scan and readSkill satisfy the inventory contract canonical-first;
  // every other member passes through from the fallback unchanged.
  const inventory = {
    ...fallback?.inventory,
    scan: canonicalScan,
    readSkill: async (skillMdPath: string): Promise<SkillDetail | null> => {
      const detail = await canonicalReadSkill(skillMdPath);
      if (detail) return detail;
      if (fallback?.inventory?.readSkill) return await fallback.inventory.readSkill(skillMdPath);
      return null;
    },
  } as KoneAgentInventoryApi;

  // SAFETY: the fallback owns no canonical quota implementation; these two
  // methods map T3's server-side usage-limit probe while preserving kone's UI contract.
  const quota = {
    ...fallback?.quota,
    detect: directBackend
      ? (provider: QuotaCapableProvider) => directOrDaemon(
          () => directBackend.detectQuota(provider),
          () => call("agent.quota.detect", [provider]),
        )
      : (provider: QuotaCapableProvider) => call("agent.quota.detect", [provider]),
    fetch: directBackend
      ? (provider: QuotaCapableProvider, options?: { allowKeychain?: boolean; force?: boolean }) => directOrDaemon(
          () => directBackend.fetchQuota(provider, options),
          () => call("agent.quota.fetch", [provider, options]),
        )
      : (provider: QuotaCapableProvider, options?: { allowKeychain?: boolean; force?: boolean }) => call("agent.quota.fetch", [provider, options]),
  } as KoneAgentQuotaApi;

  const fallbackUsageReport = fallback?.usage?.report?.bind(fallback.usage);
  // SAFETY: canonical T3 owns usage when its additive kone attribution module is
  // present. Stock T3 cannot answer project-scoped usage, so that one case keeps
  // kone's legacy local accounting as the explicit compatibility fallback.
  const usage = {
    ...fallback?.usage,
    report: async (input: UsageReportInput) => {
      try {
        if (directBackend) {
          return await directOrDaemon(
            () => directBackend.usageReport(input),
            () => call("agent.usage.report", [input]),
          );
        }
        return await call("agent.usage.report", [input]);
      } catch (error) {
        if (!isKoneUsageAttributionUnavailable(error)) throw error;
        if (fallbackUsageReport) return await fallbackUsageReport(input);
        return emptyUsageReport(input);
      }
    },
  } as KoneAgentUsageApi;

  const legacyRoster = rosterFallback;
  const requireLegacyRoster = (): KoneRosterApi => {
    if (!legacyRoster) throw new Error("legacy roster unavailable");
    return legacyRoster;
  };
  const canonicalRosterCall = async <T>(
    canonical: () => Promise<T>,
    daemonMethod: string,
    args: unknown[],
    legacy: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (directBackend) {
        return await directOrDaemon(canonical, async () => await call<T>(daemonMethod, args));
      }
      return await call<T>(daemonMethod, args);
    } catch (error) {
      if (!isKoneIdentityUnavailable(error) || !legacyRoster) throw error;
      return await legacy();
    }
  };
  // SAFETY: canonical T3 owns roster state when its additive kone identity
  // module is present. Stock T3 reports the additive tags as unknown, and these
  // methods then keep the shell's existing local roster as the compatibility path.
  const rosterOverrides: KoneRosterApi = {
    hydrate: (input) => canonicalRosterCall(
      () => directBackend!.rosterHydrate(input),
      "roster.hydrate",
      [input],
      () => requireLegacyRoster().hydrate(input),
    ),
    create: (input) => canonicalRosterCall(
      () => directBackend!.rosterCreate(input),
      "roster.create",
      [input],
      () => requireLegacyRoster().create(input),
    ),
    update: (input) => canonicalRosterCall(
      () => directBackend!.rosterUpdate(input),
      "roster.update",
      [input],
      () => requireLegacyRoster().update(input),
    ),
    delete: (input) => canonicalRosterCall(
      () => directBackend!.rosterDelete(input),
      "roster.delete",
      [input],
      () => requireLegacyRoster().delete(input),
    ),
    duplicate: (input) => canonicalRosterCall(
      () => directBackend!.rosterDuplicate(input),
      "roster.duplicate",
      [input],
      () => requireLegacyRoster().duplicate(input),
    ),
    team: (input) => canonicalRosterCall(
      () => directBackend!.rosterTeam(input),
      "roster.team",
      [input],
      () => requireLegacyRoster().team(input),
    ),
    addToTeam: (input) => canonicalRosterCall(
      () => directBackend!.rosterAddToTeam(input),
      "roster.addToTeam",
      [input],
      () => requireLegacyRoster().addToTeam(input),
    ),
    removeFromTeam: (input) => canonicalRosterCall(
      () => directBackend!.rosterRemoveFromTeam(input),
      "roster.removeFromTeam",
      [input],
      () => requireLegacyRoster().removeFromTeam(input),
    ),
    bind: (input) => canonicalRosterCall(
      () => directBackend!.rosterBind(input),
      "roster.bind",
      [input],
      () => requireLegacyRoster().bind(input),
    ),
    carry: (input) => canonicalRosterCall(
      () => directBackend!.rosterCarry(input),
      "roster.carry",
      [input],
      () => requireLegacyRoster().carry(input),
    ),
    select: (input) => canonicalRosterCall(
      () => directBackend!.rosterSelect(input),
      "roster.select",
      [input],
      () => requireLegacyRoster().select(input),
    ),
  };
  const roster = rosterOverrides;

  const legacyScratchpad = scratchpadFallback;
  const requireLegacyScratchpad = (): KoneScratchpadApi => {
    if (!legacyScratchpad) throw new Error("legacy scratchpad unavailable");
    return legacyScratchpad;
  };
  const canonicalScratchpadCall = async <T>(
    canonical: () => Promise<T>,
    daemonMethod: string,
    args: unknown[],
    legacy: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (directBackend) {
        return await directOrDaemon(canonical, async () => await call<T>(daemonMethod, args));
      }
      return await call<T>(daemonMethod, args);
    } catch (error) {
      if (!isKoneScratchpadsUnavailable(error) || !legacyScratchpad) throw error;
      return await legacy();
    }
  };
  // SAFETY: canonical T3 owns project scratchpads when its additive kone module
  // is present. Stock T3 reports the additive tags as unknown, and these methods
  // then keep the shell's existing local pad as the compatibility path.
  const scratchpadOverrides: KoneScratchpadApi = {
    list: (input) => canonicalScratchpadCall(
      () => directBackend!.scratchpadList(input.projectPath),
      "scratchpad.list",
      [input],
      () => requireLegacyScratchpad().list(input),
    ),
    save: (input) => canonicalScratchpadCall(
      () => directBackend!.scratchpadSave(input),
      "scratchpad.save",
      [input],
      () => requireLegacyScratchpad().save(input),
    ),
    delete: (input) => canonicalScratchpadCall(
      () => directBackend!.scratchpadDelete(input),
      "scratchpad.delete",
      [input],
      () => requireLegacyScratchpad().delete(input),
    ),
  };
  const scratchpad = scratchpadOverrides;

  const legacyStudio = studioFallback;
  const requireLegacyStudio = (): KoneStudioApi => {
    if (!legacyStudio) throw new Error("legacy studio unavailable");
    return legacyStudio;
  };
  const canonicalStudioCall = async <T>(
    canonical: () => Promise<T>,
    daemonMethod: string,
    args: unknown[],
    legacy: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (directBackend) {
        return await directOrDaemon(canonical, async () => await call<T>(daemonMethod, args));
      }
      return await call<T>(daemonMethod, args);
    } catch (error) {
      if (!isKoneStudioUnavailable(error) || !legacyStudio) throw error;
      return await legacy();
    }
  };
  const mergeCanonicalStudioLayout = (layout: Wire): StudioLayout | null => {
    if (!layout) return null;
    // SAFETY: T3KoneBackend normalizes canonical studio rows back to this exact
    // kone plane shape, including project paths and client-local-null focus.
    return mergeStudioLocalState(layout as StudioLayout);
  };
  // SAFETY: canonical T3 owns only arrangement/order/anchors/widths. The merge
  // helper keeps focus and zen on this install, and the backend strips blank
  // composer panes plus terminal restore hints before saving.
  const studioOverrides: KoneStudioApi = {
    load: () => canonicalStudioCall(
      async () => mergeCanonicalStudioLayout(await directBackend!.studioLoad()),
      "studio.load",
      [],
      () => requireLegacyStudio().load(),
    ),
    save: (input) => canonicalStudioCall(
      async () => {
        const result = await directBackend!.studioSave({ ...input, clientId: studioClientId() });
        // SAFETY: the backend returns kone's small acknowledged-save shape or null.
        return result as { savedAt: number } | null;
      },
      "studio.save",
      [{ ...input, clientId: studioClientId() }],
      () => requireLegacyStudio().save(input),
    ),
  };
  const studio = studioOverrides;

  const legacyPresets = presetsFallback;
  const requireLegacyPresets = (): KonePresetsApi => {
    if (!legacyPresets) throw new Error("legacy presets unavailable");
    return legacyPresets;
  };
  const canonicalPresetCall = async <T>(
    canonical: () => Promise<T>,
    daemonMethod: string,
    args: unknown[],
    legacy: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (directBackend) {
        return await directOrDaemon(canonical, async () => await call<T>(daemonMethod, args));
      }
      return await call<T>(daemonMethod, args);
    } catch (error) {
      if (!isKonePresetsUnavailable(error) || !legacyPresets) throw error;
      return await legacy();
    }
  };
  // SAFETY: server-owned presets and model routing are delegation behavior.
  // Stock T3 reports the additive namespace as unknown, and the shell keeps
  // its local compatibility preset store in that case.
  const presetsOverrides: KonePresetsApi = {
    list: () => canonicalPresetCall(
      () => directBackend!.presetsList(),
      "presets.list",
      [],
      () => requireLegacyPresets().list(),
    ),
    create: (input) => canonicalPresetCall(
      () => directBackend!.presetsCreate(input),
      "presets.create",
      [input],
      () => requireLegacyPresets().create(input),
    ),
    update: (input) => canonicalPresetCall(
      () => directBackend!.presetsUpdate(input),
      "presets.update",
      [input],
      () => requireLegacyPresets().update(input),
    ),
    delete: (input) => canonicalPresetCall(
      () => directBackend!.presetsDelete(input),
      "presets.delete",
      [input],
      () => requireLegacyPresets().delete(input),
    ),
    nativeList: () => canonicalPresetCall(
      () => directBackend!.presetsNativeList(),
      "presets.nativeList",
      [],
      () => requireLegacyPresets().nativeList(),
    ),
    nativeConfig: (input) => canonicalPresetCall(
      () => directBackend!.presetsNativeConfig(input),
      "presets.nativeConfig",
      [input],
      () => requireLegacyPresets().nativeConfig(input),
    ),
    modelPreferences: () => canonicalPresetCall(
      () => directBackend!.presetsModelPreferences(),
      "presets.modelPreferences",
      [],
      () => requireLegacyPresets().modelPreferences(),
    ),
    saveModelPreferences: (input) => canonicalPresetCall(
      () => directBackend!.presetsSaveModelPreferences(input),
      "presets.saveModelPreferences",
      [input],
      () => requireLegacyPresets().saveModelPreferences(input),
    ),
  };
  const presets = presetsOverrides;

  /* jev routing rides the server's own classification credential — the key
   * never reaches the renderer. Stock T3 reports the additive namespace as
   * unknown, and the shell falls back to its client-local jev there. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the daemon's error channel is untyped by definition; instanceof narrowing is the parse.
  const jevUnavailable = (error: unknown): boolean =>
    error instanceof Error && error.message.includes("Unknown request tag: kone.jev");
  const canonicalJevCall = async <T>(
    canonical: () => Promise<T>,
    daemonMethod: string,
    args: unknown[],
    legacy: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (directBackend) {
        return await directOrDaemon(canonical, async () => await call<T>(daemonMethod, args));
      }
      return await call<T>(daemonMethod, args);
    } catch (error) {
      if (!jevUnavailable(error) || !legacyJev) throw error;
      return await legacy();
    }
  };
  const legacyJev = jevFallback;
  const requireLegacyJev = (): KoneJevApi => {
    if (!legacyJev) throw new Error("legacy jev unavailable");
    return legacyJev;
  };
  const jevOverrides: KoneJevApi = {
    route: (input) => canonicalJevCall(
      () => directBackend!.jevRoute(input),
      "jev.route",
      [input],
      () => requireLegacyJev().route(input),
    ),
    status: () => canonicalJevCall(
      () => directBackend!.jevStatus(),
      "jev.status",
      [],
      () => requireLegacyJev().status(),
    ),
  };
  const jev = jevOverrides;

  /* Canonical provider settings cover the fields T3's server owns — binaryPath,
   *  homeDir (canonical homePath) and enabled — for the providers both sides share.
   *  server.getSettings/updateSettings are core canonical RPCs present on every T3
   *  server, so the trio has no stock-server fallback in canonical mode; kone-only
   *  fields (picker preferences, env passthrough, handoff cap) stay on the legacy
   *  store and merge underneath. Every merged snapshot carries a fresh monotonic
   *  revision so the renderer's newer-wins ordering always applies it regardless of
   *  which store produced the write. Cross-client canonical writes do not push —
   *  canonical T3 exposes no provider-settings event — the accepted gap this round. */
  const CANONICAL_PROVIDER_SETTINGS = new Set(["codex", "claudeAgent", "cursor", "opencode", "antigravity"]);
  let providerSettingsClock = 0;

  const canonicalProviderSettingsRead = async (): Promise<Record<string, { binaryPath: string; homeDir: string; enabled: boolean; hiddenModels: string[]; env: { name: string; value: string }[] }>> =>
    directBackend
      ? await directOrDaemon(
          () => directBackend.providerSettingsRead(),
          () => call("agent.providerSettings.read", []),
        )
      : await call("agent.providerSettings.read", []);

  const legacyProviderSnapshot = async (): Promise<ProviderSettingsSnapshot | null> => {
    if (!fallback?.getSettingsSnapshot) return null;
    try {
      return await fallback.getSettingsSnapshot();
    } catch {
      return null;
    }
  };

  const mergedProviderSnapshot = async (): Promise<ProviderSettingsSnapshot> => {
    const [canonical, legacy] = await Promise.all([canonicalProviderSettingsRead(), legacyProviderSnapshot()]);
    providerSettingsClock += 1;
    const settings: ProviderSettingsMap = { ...(legacy?.settings ?? {}) };
    for (const [provider, entry] of Object.entries(canonical)) {
      // SAFETY: the canonical read is keyed by the provider kinds the backend
      // itself enumerates, so every key is a valid ProviderKind.
      const key = provider as ProviderKind;
      const base = settings[key] ?? {};
      const merged = { ...base, ...entry };
      // env is the exception to canonical-shadows-legacy: entries carry user data
      // in both stores, so they union by name with canonical winning conflicts
      // rather than the legacy half silently vanishing underneath an empty list.
      const legacyEnv = Array.isArray(base.env) ? base.env : [];
      // A stale daemon from before env bridging omits the key entirely; the union
      // then degrades to the legacy list rather than crashing the merge.
      const canonicalEnv = Array.isArray(entry.env) ? entry.env : [];
      const canonicalNames = new Set(canonicalEnv.map((variable) => variable.name));
      merged.env = [
        ...canonicalEnv,
        ...legacyEnv.filter((variable) => variable && !canonicalNames.has(variable.name)),
      ];
      settings[key] = merged;
    }
    const snapshot: ProviderSettingsSnapshot = {
      revision: providerSettingsClock,
      settings,
      legacyImportPending: legacy?.legacyImportPending ?? false,
    };
    if (legacy?.providerOrder) snapshot.providerOrder = [...legacy.providerOrder];
    if (legacy?.healthCheckIntervalSec !== undefined) snapshot.healthCheckIntervalSec = legacy.healthCheckIntervalSec;
    return snapshot;
  };

  const canonicalProviderPatch = (provider: ProviderKind, patch: ProviderConfig): Wire => {
    const canonical: Wire = {};
    if (!CANONICAL_PROVIDER_SETTINGS.has(provider)) return canonical;
    if ("binaryPath" in patch) canonical.binaryPath = patch.binaryPath ?? "";
    if ("homeDir" in patch) canonical.homeDir = patch.homeDir ?? "";
    if ("enabled" in patch) canonical.enabled = patch.enabled !== false;
    if ("hiddenModels" in patch) canonical.hiddenModels = Array.isArray(patch.hiddenModels) ? [...patch.hiddenModels] : [];
    if ("env" in patch && Array.isArray(patch.env)) {
      canonical.env = patch.env
        .filter((variable) => variable && variable.secret !== true)
        .map((variable) => ({ name: variable.name, value: variable.value }));
    }
    return canonical;
  };

  const writeCanonicalProviderSettings = async (provider: ProviderKind, canonical: Wire): Promise<void> => {
    if (Object.keys(canonical).length === 0) return;
    if (directBackend) {
      await directOrDaemon(
        () => directBackend.providerSettingsPatch(provider, canonical),
        () => call("agent.providerSettings.patch", [provider, canonical]),
      );
      return;
    }
    await call("agent.providerSettings.patch", [provider, canonical]);
  };

  const providerSettingsOverrides = {
    getSettings: async (): Promise<ProviderSettingsMap> => (await mergedProviderSnapshot()).settings,
    getSettingsSnapshot: async (): Promise<ProviderSettingsSnapshot> => await mergedProviderSnapshot(),
    patchSettings: async (provider: ProviderKind, patch: ProviderConfig): Promise<ProviderSettingsSnapshot> => {
      const canonical = canonicalProviderPatch(provider, patch);
      const rest: ProviderConfig = { ...patch };
      if (CANONICAL_PROVIDER_SETTINGS.has(provider)) {
        delete rest.binaryPath;
        delete rest.homeDir;
        delete rest.enabled;
        delete rest.hiddenModels;
        // Only secret-flagged env entries stay legacy: they store just a name the
        // shell inherits, a concept canonical servers do not carry. Non-secret
        // entries already crossed over. No secret entries means no legacy write.
        const secretEnv = Array.isArray(patch.env) ? patch.env.filter((variable) => variable?.secret === true) : [];
        if (secretEnv.length > 0) rest.env = secretEnv;
        else delete rest.env;
      }
      const writes: Promise<unknown>[] = [writeCanonicalProviderSettings(provider, canonical)];
      if (Object.keys(rest).length > 0 && fallback?.patchSettings) writes.push(fallback.patchSettings(provider, rest));
      await Promise.all(writes);
      return await mergedProviderSnapshot();
    },
    setSettings: async (provider: ProviderKind, config: ProviderConfig): Promise<ProviderSettingsMap> => {
      // Whole-entry replace semantics: absent canonical keys clear server-side.
      const canonical: Wire = CANONICAL_PROVIDER_SETTINGS.has(provider)
        ? {
            binaryPath: config.binaryPath ?? "",
            homeDir: config.homeDir ?? "",
            enabled: config.enabled ?? true,
            hiddenModels: Array.isArray(config.hiddenModels) ? [...config.hiddenModels] : [],
            env: Array.isArray(config.env)
              ? config.env
                  .filter((variable) => variable && variable.secret !== true)
                  .map((variable) => ({ name: variable.name, value: variable.value }))
              : [],
          }
        : {};
      const rest: ProviderConfig = { ...config };
      if (CANONICAL_PROVIDER_SETTINGS.has(provider)) {
        delete rest.binaryPath;
        delete rest.homeDir;
        delete rest.enabled;
        delete rest.hiddenModels;
        const secretEnv = Array.isArray(config.env) ? config.env.filter((variable) => variable?.secret === true) : [];
        if (secretEnv.length > 0) rest.env = secretEnv;
        else delete rest.env;
      }
      const writes: Promise<unknown>[] = [writeCanonicalProviderSettings(provider, canonical)];
      if (fallback?.setSettings) writes.push(fallback.setSettings(provider, rest));
      await Promise.all(writes);
      return (await mergedProviderSnapshot()).settings;
    },
    patchGlobalSettings: async (patch: Wire): Promise<ProviderSettingsSnapshot> => {
      // Provider order and the health-check interval are kone-only (the latter
      // obsolete canonically): legacy store only, merged view on top.
      if (fallback?.patchGlobalSettings) await fallback.patchGlobalSettings(patch);
      return await mergedProviderSnapshot();
    },
    importLegacySettings: async (legacyImport: Wire): Promise<ProviderSettingsSnapshot> => {
      if (fallback?.importLegacySettings) await fallback.importLegacySettings(legacyImport);
      return await mergedProviderSnapshot();
    },
    /* Canonical owns probing: server.refreshProviders is the manual trigger and
     * its refreshModels flag forces model rediscovery. After the refresh the
     * fresh config snapshot re-reads through the same converter the daemon uses,
     * so direct and daemon modes agree on the shape. */
    refreshModels: async (provider: ProviderKind): Promise<{ provider: ProviderKind; models: ModelDescriptor[]; error?: string }> => {
      const refreshInput = { instanceId: provider, refreshModels: true, fresh: true };
      try {
        if (directBackend) {
          await directOrDaemon(
            () => directBackend.serverRefreshProviders(refreshInput),
            () => call("agent.refreshProviders", [refreshInput]),
          );
        } else {
          await call("agent.refreshProviders", [refreshInput]);
        }
      } catch (error) {
        return { provider, models: [], error: error instanceof Error ? error.message : String(error) };
      }
      const config = directBackend
        ? await directOrDaemon(
            () => directBackend.serverConfig(),
            () => call("agent.providerConfig", []),
          )
        : await call<Wire>("agent.providerConfig", []);
      const surface = t3ProviderSurface(config, options.replayAsCodex === true);
      return { provider, models: surface.models[provider] ?? [] };
    },
    checkProvider: async (provider: ProviderKind): Promise<ProviderStatus> => {
      const refreshInput = { instanceId: provider, fresh: true };
      if (directBackend) {
        await directOrDaemon(
          () => directBackend.serverRefreshProviders(refreshInput),
          () => call("agent.refreshProviders", [refreshInput]),
        );
      } else {
        await call("agent.refreshProviders", [refreshInput]);
      }
      const config = directBackend
        ? await directOrDaemon(
            () => directBackend.serverConfig(),
            () => call("agent.providerConfig", []),
          )
        : await call<Wire>("agent.providerConfig", []);
      const surface = t3ProviderSurface(config, options.replayAsCodex === true);
      const row = surface.statuses.find((status) => status.provider === provider);
      if (!row) throw new Error(`Provider ${provider} is not available on this server`);
      // SAFETY: t3ProviderSurface emits kone ProviderStatus rows for this contract.
      return row as ProviderStatus;
    },
    onSettingsChanged: (cb: (snapshot: ProviderSettingsSnapshot) => void): (() => void) => {
      if (!fallback?.onSettingsChanged) return () => {};
      return fallback.onSettingsChanged(() => {
        void mergedProviderSnapshot().then(cb).catch(() => {});
      });
    },

    /* Canonical T3 owns provider maintenance end to end: version advisories ride
     * the instance snapshots and server.updateProvider runs the update through
     * the channel canonical itself detected. What does not cross over is kone's
     * install-source detection (npm/bun/homebrew chips) — canonical derives the
     * update command without exposing the channel, so rows report it unknown.
     * A stock T3 server still answers these RPCs: both are core canonical
     * surface, not additive-module work, so there is no legacy fallback. */
    maintenance: async (): Promise<ProviderMaintenance[]> => {
      const config = directBackend
        ? await directOrDaemon(
            () => directBackend.serverConfig(),
            () => call("agent.providerConfig", []),
          )
        : await call<Wire>("agent.providerConfig", []);
      return canonicalMaintenanceRows(config);
    },
    updateProvider: async (provider: ProviderKind): Promise<ProviderUpdateResult> => {
      // Canonical answers an unsupported provider with a domain error rather than
      // a failed update state; kone's pane expects a result row either way.
      const updated = await (directBackend
        ? directOrDaemon(
            () => directBackend.serverUpdateProvider({ provider }),
            () => call("agent.providerUpdate", [{ provider }]),
          )
        : call<Wire>("agent.providerUpdate", [{ provider }])
      ).catch((error) => ({ __updateError: error instanceof Error ? error.message : String(error) }));
      if (updated.__updateError) {
        return {
          provider,
          outcome: "failed",
          message: updated.__updateError,
          output: null,
          maintenance: canonicalMaintenanceRow(provider, {}),
          statuses: [],
        };
      }
      const config = { providers: updated.providers ?? [] };
      const rows = canonicalMaintenanceRows(config);
      // SAFETY: the update input names a kone provider kind, and canonical keys
      // maintenance rows by the matching driver kind.
      const row = rows.find((entry) => entry.provider === provider) ?? canonicalMaintenanceRow(provider, {});
      const state = updated.providers?.find?.((entry: Wire) => entry?.driver === provider)?.updateState;
      const status = state?.status ?? "failed";
      const outcome: ProviderUpdateOutcome =
        status === "succeeded" ? "succeeded" : status === "unchanged" ? "unchanged" : "failed";
      const surface = t3ProviderSurface(config, options.replayAsCodex === true);
      return {
        provider,
        outcome,
        message: state?.message ?? null,
        output: state?.output ?? null,
        maintenance: row,
        // SAFETY: t3ProviderSurface is the shared converter whose statuses the
        // daemon already emits for this exact kone contract.
        statuses: surface.statuses as ProviderStatus[],
      };
    },
  };

  const canonicalMaintenanceRow = (provider: ProviderKind, instance: Wire): ProviderMaintenance => {
    const advisory = instance?.versionAdvisory;
    const standing = advisory?.status === "behind_latest" ? "behind" : advisory?.status === "current" ? "current" : "unknown";
    return {
      provider,
      installSource: "unknown",
      binary: null,
      resolvedPath: null,
      realPath: null,
      packageName: null,
      currentVersion: advisory?.currentVersion ?? null,
      latestVersion: advisory?.latestVersion ?? null,
      latestKnowable: advisory != null,
      standing,
      updateCommand: advisory?.updateCommand ?? null,
      canUpdate: advisory?.canUpdate === true,
      checkedAt: advisory?.checkedAt ? Date.parse(advisory.checkedAt) : null,
    };
  };

  const canonicalMaintenanceRows = (config: Wire): ProviderMaintenance[] => {
    const rows: ProviderMaintenance[] = [];
    const byDriver = new Map<string, Wire>();
    const entries = Array.isArray(config?.providers) ? config.providers : [];
    for (const instance of entries) {
      // SAFETY: canonical server config validates driver as a branded slug at
      // the wire boundary, so a present value is already a non-empty string.
      const driver = instance?.driver as string | undefined;
      if (!driver) continue;
      const existing = byDriver.get(driver);
      // One row per driver; an enabled instance wins so the row reflects the copy in use.
      if (!existing || (instance.enabled === true && existing.enabled !== true)) byDriver.set(driver, instance);
    }
    for (const [driver, instance] of byDriver) {
      // SAFETY: canonical driver kinds match kone provider kinds for the shared
      // providers; foreign drivers simply surface as their own rows, which the
      // settings pane already tolerates.
      rows.push(canonicalMaintenanceRow(driver as ProviderKind, instance));
    }
    return rows;
  };

  /* Canonical provider sign-in driver. The auth state machine lives server-side:
   * subscribe streams ProviderAuthState per instance, start/respond/complete/
   * cancel drive it, and interactions arrive inside the state. Kone provider
   * kinds map 1:1 onto canonical instance ids for the shared providers. The
   * wire states are parsed here once so the composable consumes typed shapes. */
  /* Wire parsing for canonical auth states. The server encodes answers through
   * the canonical ProviderAuthState schema, so the shapes below are
   * schema-mirrored field-for-field by construction — the SAFETY assertions
   * carry exactly that boundary contract, matching how the rest of this file
   * reads wire data. */
  const parseAuthInteraction = (raw: Wire): CanonicalAuthInteraction | null => {
    if (!raw || raw.constructor !== Object) return null;
    // SAFETY: canonical interaction variants are discriminated on `type` with
    // the variant-specific fields the server schema guarantees per variant.
    const id = raw.id as string;
    if (!id) return null;
    if (raw.type === "browser") {
      // SAFETY: browser interactions carry url/requiresConsent/acceptsCallback
      // per the canonical schema's browser variant.
      return {
        type: "browser",
        id,
        url: raw.url as string,
        requiresConsent: raw.requiresConsent === true,
        acceptsCallback: raw.acceptsCallback === true,
        callbackKind: raw.callbackKind === "url" ? "url" : raw.callbackKind === "code" ? "code" : null,
      };
    }
    if (raw.type === "deviceCode") {
      // SAFETY: device-code interactions carry url/userCode per the canonical
      // schema's deviceCode variant.
      return { type: "deviceCode", id, url: raw.url as string, userCode: raw.userCode as string };
    }
    if (raw.type === "terminal") {
      // SAFETY: terminal interactions carry accumulated output per the
      // canonical schema's terminal variant; absent output reads as empty.
      return { type: "terminal", id, output: (raw.output as string | undefined) ?? "" };
    }
    if (raw.type === "credentials") {
      // SAFETY: credential interactions carry the fields array per the
      // canonical schema's credentials variant; each field validates
      // name/label/secret.
      const rawFields = (raw.fields as Wire[] | undefined) ?? [];
      return {
        type: "credentials",
        id,
        fields: rawFields.flatMap((field: Wire) => {
          if (!field || field.constructor !== Object) return [];
          if (!field.name || !field.label) return [];
          // SAFETY: field entries carry name/label strings and a secret flag
          // per the canonical schema.
          return [{ name: field.name as string, label: field.label as string, secret: field.secret === true }];
        }),
      };
    }
    if (raw.type === "plaintextStorage") return { type: "plaintextStorage", id };
    return null;
  };

  const parseAuthState = (raw: Wire): CanonicalAuthState => {
    const phase = raw?.phase;
    const valid =
      phase === "idle" || phase === "starting" || phase === "waiting" || phase === "verifying" ||
      phase === "succeeded" || phase === "failed" || phase === "cancelled";
    return {
      // SAFETY: the phase string is validated against the canonical union
      // immediately above; anything else reads as idle, the safe default.
      phase: valid ? (phase as CanonicalAuthState["phase"]) : "idle",
      // SAFETY: flowId is an optional string per the canonical schema; absent
      // or empty reads as null.
      flowId: (raw?.flowId as string | undefined) || null,
      // SAFETY: authorizationUrl is an optional string per the canonical schema.
      authorizationUrl: (raw?.authorizationUrl as string | undefined) || null,
      // SAFETY: message is an optional string per the canonical schema.
      message: (raw?.message as string | undefined) || null,
      // SAFETY: methods arrive as the canonical ProviderAuthMethod array when
      // the flow offers a choice; each entry carries id/name per the schema.
      methods: ((raw?.methods as Wire[] | undefined) ?? []).flatMap((method: Wire) => {
        if (!method || method.constructor !== Object || !method.id) return [];
        // SAFETY: each method entry carries id/name/description/type per the
        // canonical ProviderAuthMethod schema; name/type fall back to the id
        // and "agent" when the server omits the optional fields.
        return [{
          id: method.id as string,
          name: (method.name as string | undefined) ?? (method.id as string),
          description: (method.description as string | undefined) ?? null,
          type: (method.type as string | undefined) ?? "agent",
        }];
      }),
      interaction: parseAuthInteraction(raw?.interaction),
    };
  };

  const canonicalSignIn: CanonicalSignInApi = {
    start: async (instanceId, methodId) =>
      parseAuthState(
        await (directBackend
          ? directOrDaemon(
              () => directBackend.providerAuthStart(methodId ? { instanceId, methodId } : { instanceId }),
              () => call("providerSignIn.authStart", [methodId ? { instanceId, methodId } : { instanceId }]),
            )
          : call("providerSignIn.authStart", [methodId ? { instanceId, methodId } : { instanceId }])),
      ),
    respond: async (input) =>
      parseAuthState(
        await (directBackend
          ? directOrDaemon(
              () => directBackend.providerAuthRespond(input),
              () => call("providerSignIn.authRespond", [input]),
            )
          : call("providerSignIn.authRespond", [input])),
      ),
    complete: async (input) =>
      parseAuthState(
        await (directBackend
          ? directOrDaemon(
              () => directBackend.providerAuthComplete(input),
              () => call("providerSignIn.authComplete", [input]),
            )
          : call("providerSignIn.authComplete", [input])),
      ),
    cancel: async (input) =>
      parseAuthState(
        await (directBackend
          ? directOrDaemon(
              () => directBackend.providerAuthCancel(input),
              () => call("providerSignIn.authCancel", [input]),
            )
          : call("providerSignIn.authCancel", [input])),
      ),
    /** Direct mode streams server-side. Daemon mode has no stream relay for
     *  this surface — but daemon mode is the desktop shell, where the legacy
     *  PTY sign-in still works, so the modal falls back there instead. Null
     *  means "use the legacy driver". */
    subscribe: (instanceId, onState) => {
      if (!directBackend) return null;
      return directBackend.providerAuthSubscribe(instanceId, (raw) => {
        onState(parseAuthState(raw));
      });
    },
    /** Whether the canonical driver can run here at all: direct mode only. */
    available: directBackend != null,
  };

  // SAFETY: every method not overridden here is deliberately still served by
  // the existing bridge while the migration is feature-flagged.
  const api = {
    ...base,
    ...overrides,
    ...providerSettingsOverrides,
    history,
    skills,
    quota,
    usage,
    inventory,
  } as KoneAgentApi;
  const github = createT3GithubApi(githubFallback, directBackend, call, directOrDaemon);
  const git = createT3GitApi(gitFallback, directBackend, call, directOrDaemon);
  const fs = createT3FsApi(fsFallback, directBackend, call, directOrDaemon);

  return {
    api,
    canonicalSignIn,
    overrides,
    historyOverrides,
    roster,
    rosterOverrides,
    scratchpad,
    scratchpadOverrides,
    studio,
    studioOverrides,
    presets,
    presetsOverrides,
    jev,
    jevOverrides,
    github,
    git,
    fs,
  };
}

export function createT3KoneAgentApi(
  fallback: KoneAgentApi | undefined,
  options: T3BridgeClientOptions,
): KoneAgentApi {
  return createT3KoneAgentApiParts(fallback, options).api;
}


/* Canonical T3 reads and writes project files server-side (projects.listEntries,
 * projects.readFile, projects.writeFile) — the same machinery its own file
 * viewer uses — so kone's Files tab and folder browser bridge mechanically.
 * Gaps against the Electron implementation, both documented in the design doc:
 * generic listDir rows always report repo: false (canonical entries carry no
 * per-directory git fact and probing each row would be a status call per row),
 * and binary detection costs a second read since canonical fails binary text
 * reads rather than reporting the kind up front. */
export function createT3FsApi(
  fallback: KoneFsApi | undefined,
  directBackend: T3KoneBackend | undefined,
  call: <T>(method: string, args: unknown[]) => Promise<T>,
  directOrDaemon: <T>(direct: () => Promise<T>, daemon: () => Promise<T>) => Promise<T>,
): Pick<KoneFsApi, "home" | "listDir" | "listProjectDir" | "readProjectFile" | "writeProjectFile"> {
  const basename = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? path;
  const parentOf = (path: string): string | null => {
    const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
    const index = trimmed.lastIndexOf("/");
    if (index <= 0) return null;
    return trimmed.slice(0, index);
  };
  const listEntries = async (cwd: string, directoryPath?: string): Promise<Wire> => {
    const input: Wire = { cwd };
    if (directoryPath) input.directoryPath = directoryPath;
    if (directBackend) {
      return await directOrDaemon(
        () => directBackend.projectListEntries(input),
        () => call("fs.listEntries", [input]),
      );
    }
    return await call<Wire>("fs.listEntries", [input]);
  };
  const legacyOr = async <T>(attempt: () => Promise<T>, legacy: (() => Promise<T>) | undefined): Promise<T> => {
    if (!legacy) return await attempt();
    try {
      return await attempt();
    } catch {
      return await legacy();
    }
  };
  return {
    home: async () => {
      const readDaemon = async (): Promise<string | null> => {
        // SAFETY: the daemon answers fs.home with the server's home string or null.
        return (await call("fs.home", []).catch(() => null)) as string | null;
      };
      const home = directBackend
        ? await directOrDaemon(() => directBackend.serverHomeDirectory(), readDaemon).catch(() => null)
        : await readDaemon();
      if (home) return home;
      if (fallback?.home) return await fallback.home();
      throw new Error("The server's home directory is unavailable.");
    },
    listDir: async (dir) =>
      await legacyOr(
        async () => {
          const result = await listEntries(dir);
          const entries = Array.isArray(result.entries) ? result.entries : [];
          const listing: DirListing = {
            path: dir,
            name: basename(dir),
            parent: parentOf(dir),
            repo: false,
            entries: entries
              .filter((entry: Wire) => entry?.kind === "directory")
              .map((entry: Wire) => ({
                name: basename(entry.path ?? ""),
                path: entry.path ?? "",
                repo: false,
              })),
          };
          return listing;
        },
        fallback?.listDir ? () => fallback.listDir(dir) : undefined,
      ),
    listProjectDir: async (root, dir) =>
      await legacyOr(
        async () => {
          const result = await listEntries(root, dir || undefined);
          const entries = Array.isArray(result.entries) ? result.entries : [];
          // SAFETY: canonical entry kinds are the file/directory literal pair the
          // contract declares; the kone row kind renames directory to dir.
          const listing: ProjectDirListing = {
            dir,
            entries: entries.map((entry: Wire) => ({
              name: basename(entry.path ?? ""),
              path: entry.path ?? "",
              kind: entry.kind === "directory" ? ("dir" as const) : ("file" as const),
            })),
            truncated: result.truncated === true,
          };
          return listing;
        },
        fallback?.listProjectDir ? () => fallback.listProjectDir(root, dir) : undefined,
      ),
    readProjectFile: async (root, path) => {
      const read = async (encoding?: string): Promise<Wire> => {
        const input: Wire = { cwd: root, relativePath: path };
        if (encoding) input.encoding = encoding;
        if (directBackend) {
          return await directOrDaemon(
            () => directBackend.projectReadFile(input),
            () => call("fs.readFile", [input]),
          );
        }
        return await call<Wire>("fs.readFile", [input]);
      };
      const attempt = async (): Promise<ProjectFileText> => {
        try {
          const result = await read();
          return {
            text: result.contents ?? null,
            binary: false,
            truncated: result.truncated === true,
            size: result.byteLength ?? 0,
          };
        } catch (error) {
          // Canonical refuses binary bytes in a text read; a base64 retry proves
          // the kind rather than guessing from the extension.
          if (!(error instanceof Error) || !/binary/i.test(error.message)) throw error;
          const encoded = await read("base64");
          return {
            text: null,
            binary: true,
            truncated: encoded.truncated === true,
            size: encoded.byteLength ?? 0,
          };
        }
      };
      return await legacyOr(attempt, fallback?.readProjectFile ? () => fallback.readProjectFile(root, path) : undefined);
    },
    writeProjectFile: async (root, path, content) => {
      const attempt = async (): Promise<void> => {
        const input: Wire = { cwd: root, relativePath: path, contents: content };
        if (directBackend) {
          await directOrDaemon(
            () => directBackend.projectWriteFile(input),
            () => call("fs.writeFile", [input]),
          );
          return;
        }
        await call("fs.writeFile", [input]);
      };
      await legacyOr(attempt, fallback?.writeProjectFile ? () => fallback.writeProjectFile(root, path, content) : undefined);
    },
  };
}
