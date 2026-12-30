import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from "electron";

import type { QueuedTurnEditPatch } from "@kone/agent-core/conversationStoreTypes.js";

import type {
  AgentRecord,
  ConversationSearchHit,
  ConversationSearchOptions,
  QueuedTurnRow,
  ScratchpadRecord,
  StoredStudioLayout,
  StoredThreadPage,
  SubagentPresetRecord,
  NativeSubagentConfig,
  ThreadAgentBinding,
  TurnCheckpointRecord,
} from "@kone/agent-core/ConversationStore.js";
import type { AgentInventory, InvokableSkill } from "@kone/agent-core/inventory/types.js";
import type { SkillDetail } from "@kone/agent-core/inventory/skillDetail.js";
import type { FrontmatterEdit, MutateResult } from "@kone/agent-core/inventory/skillMutate.js";
import type {
  SkillStateQuery,
  SkillStateResult,
  StateWriteResult,
  WritableSkillState,
} from "@kone/agent-core/inventory/skillState.js";
import type { InternalSkillsSettings } from "@kone/agent-core/skillsSettings.js";
import type { QuotaCapableProvider } from "@kone/agent-core/quota/index.js";
import type { QuotaProviderReport } from "@kone/agent-core/quota/types.js";
import type { AgentUsageReport, UsageRange } from "@kone/agent-core/usage/report.js";
import type { ThreadExportOutcome } from "@kone/agent-core/threadExport.js";
import type {
  RegenerateThreadTitleResult,
  SetThreadPullRequestResult,
} from "@kone/agent-core/AgentService.js";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestLinkInput,
} from "@kone/agent-core/threadPullRequest.js";
import type { WorktreeSetupSnapshot } from "@kone/agent-core/worktreeSetup.js";
import type { InboxEntry } from "@kone/agent-core/inboxView.js";
import type { BoardView } from "@kone/agent-core/boardView.js";
import type { TurnTraceRecord } from "@kone/agent-core/turnTraces.js";
import type { KoneTaskList } from "@kone/protocol/kone-tasks";
import type {
  ThreadExportDialogResult,
  ThreadExportFormat,
} from "@kone/protocol/thread-export";
import type { StudioSaveInput } from "./modules/studio/index.js";
import type {
  ApprovalDecision,
  ChatAttachment,
  CompactThreadResult,
  CompactionRecord,
  ContinuationLink,
  CreateHandoffInput,
  CreateHandoffResult,
  CreateSideChatInput,
  CreateSideChatResult,
  ForkThreadAtBlockInput,
  ForkThreadAtBlockResult,
  ForkThreadAtTurnResult,
  HandInInput,
  HandInRecord,
  HandInResult,
  InteractionMode,
  GlobalProviderSettingsPatch,
  LegacyRendererProviderSettings,
  ModelDescriptor,
  PreviewTurnCheckpointResult,
  ProfileStats,
  ProviderBinaryCheckResult,
  ProviderSurfaceSnapshot,
  ProviderConfig,
  ProviderKind,
  ProviderMaintenance,
  ProviderModelsRefreshResult,
  ProviderSettingsMap,
  ProviderSettingsSnapshot,
  ProviderSignInCommand,
  ProviderSignInStartInput,
  ProviderStatus,
  ProviderUpdateResult,
  RevertTurnCheckpointResult,
  RewindConversationOnlyInput,
  RuntimeEvent,
  SendTurnInput,
  Session,
  SessionStartInput,
  SpawnedThread,
  StoredThread,
  StoredThreadMeta,
  ThreadArchiveResult,
  TurnStartResult,
  UploadAttachmentInput,
  UserInputAnswers,
  UserInputAnswerAttachments,
  UserInputRespondResult,
} from "@kone/agent-core/index.js";
import type { AgentEventFrame } from "@kone/agent-core/eventSubscriptions.js";
import type { TurnSelection } from "@kone/agent-core/selection.js";
import type { ProviderModelOptionsRecord } from "@kone/agent-core/store/providerModelOptions.js";
import type { ModelChangeRecord } from "@kone/agent-core/store/modelChanges.js";
import type {
  TerminalAckInput,
  TerminalCloseInput,
  TerminalEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "./modules/terminal/index.js";
import type { ProviderSignInStart } from "./agent/providerSignInIpc.js";
import type {
  ScratchpadDeleteInput,
  ScratchpadListInput,
  ScratchpadSaveInput,
  ScratchpadSaveResult,
} from "./modules/scratchpad/index.js";
import type { JevRouteInput, JevRouteResult, JevStatus } from "./modules/jev/index.js";
import type {
  RosterBindInput,
  RosterCarryInput,
  RosterCreateInput,
  RosterDeleteInput,
  RosterDuplicateInput,
  RosterHydrateInput,
  RosterSelectInput,
  RosterSnapshot,
  RosterTeamInput,
  RosterTeamMemberInput,
  RosterUpdateInput,
} from "./modules/roster/index.js";
import type {
  PresetCreateInput,
  PresetDeleteInput,
  ModelPreferencesResult,
  ModelPreferencesSaveInput,
  PresetNativeConfigInput,
  PresetNativeConfigResult,
  PresetUpdateInput,
} from "./modules/presets/index.js";
import type { AvatarFetchInput, AvatarFetchResult } from "./modules/avatars/index.js";
import type { DirListing, ProjectDirListing, ProjectFileText } from "./modules/fs/fs.js";
import type { AppearancePush, ThemeMode } from "./modules/system/system.js";
import type { AppStatePush } from "./modules/appState/index.js";
import type {
  CloneProgress,
  CloneResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  CreateProjectOptions,
  CreateProjectResult,
  GitActionProgressEvent,
  GitBranch,
  GitBranchCompare,
  GitCommit,
  GitCommitAuthors,
  GitCommitDetail,
  GitCommitOptions,
  GitContributors,
  GitFileContent,
  GitFileDiff,
  GitIdentity,
  GitLogo,
  GitProjectFile,
  GitPullOptions,
  GitPushOptions,
  GitReadme,
  GitRemote,
  GitRepo,
  GitRepoState,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStashEntry,
  GitStatus,
  GitWorktree,
  CreateWorktreeOptions,
  GitHubIssue,
  GitHubIssueCloseReason,
  GitHubIssueCreateOptions,
  GitHubIssueCreateResult,
  GitHubIssueDetail,
  GitHubMergeMethod,
  GitHubPrAction,
  GitHubPrCreateOptions,
  GitHubPrCreateResult,
  GitHubPullRequest,
  GitHubPullRequestDetail,
  GitHubPullRequestSection,
  GitHubRepoInfo,
  GitHubStatus,
  GitHubUser,
} from "./modules/git/index.js";

// One ipcRenderer listener for the agent event stream, fanned out to a JS
// set of callbacks. Many subscribers share one renderer — one thread per
// ConversationThread plus singletons — so per-consumer ipcRenderer.on would
// trip the default max-listener warning and cost a subscribe round-trip each.
// A set keeps the fan-out local: one subscribe on the first callback, one
// unsubscribe on the last removal.
type AgentEventCallback = (event: RuntimeEvent) => void;
const agentEventCallbacks = new Set<AgentEventCallback>();
let agentEventListening = false;
function ensureAgentEventListening(): void {
  if (agentEventListening) return;
  agentEventListening = true;
  ipcRenderer.on("agent:event", (_event: IpcRendererEvent, frame: AgentEventFrame) => {
    const callbacks = [...agentEventCallbacks];
    if (Array.isArray(frame)) {
      for (const event of frame) {
        for (const cb of callbacks) cb(event);
      }
    } else {
      for (const cb of callbacks) cb(frame);
    }
  });
  void ipcRenderer.invoke("agent:subscribe");
}

// The terminal event stream gets the same fan-out contract. It matters more
// here: unsubscribing on ANY detach tells the main process to stop sending to
// the whole renderer, so a second listener (the sign-in modal) detaching would
// silently kill the project terminal strip's stream. One renderer listener,
// subscribed on the first callback and released on the last.
type TerminalEventCallback = (event: TerminalEvent) => void;
const terminalEventCallbacks = new Set<TerminalEventCallback>();
let terminalEventListening = false;
function ensureTerminalEventListening(): void {
  if (terminalEventListening) return;
  terminalEventListening = true;
  ipcRenderer.on("terminal:event", (_event: IpcRendererEvent, event: TerminalEvent) => {
    const callbacks = [...terminalEventCallbacks];
    for (const cb of callbacks) cb(event);
  });
  void ipcRenderer.invoke("terminal:subscribe");
}

const api = {
  platform: process.platform,
  fs: {
    home: (): Promise<string> => ipcRenderer.invoke("fs:home"),
    listDir: (dir: string): Promise<DirListing> =>
      ipcRenderer.invoke("fs:list-dir", dir),
    listProjectDir: (root: string, dir: string): Promise<ProjectDirListing> =>
      ipcRenderer.invoke("fs:project-list", root, dir),
    readProjectFile: (root: string, path: string): Promise<ProjectFileText> =>
      ipcRenderer.invoke("fs:project-read", root, path),
    writeProjectFile: (root: string, path: string, content: string): Promise<void> =>
      ipcRenderer.invoke("fs:project-write", root, path, content),
  },
  git: {
    detect: (dir: string): Promise<GitRepo | null> =>
      ipcRenderer.invoke("git:detect", dir),
    status: (dir: string): Promise<GitStatus | null> =>
      ipcRenderer.invoke("git:status", dir),
    diff: (
      dir: string,
      path: string,
      staged: boolean,
    ): Promise<GitFileDiff | null> =>
      ipcRenderer.invoke("git:diff", dir, path, staged),
    content: (dir: string, path: string): Promise<GitFileContent | null> =>
      ipcRenderer.invoke("git:content", dir, path),
    files: (dir: string, query?: string): Promise<GitProjectFile[]> =>
      ipcRenderer.invoke("git:files", dir, query),
    branches: (dir: string): Promise<GitBranch[]> =>
      ipcRenderer.invoke("git:branches", dir),
    /** A branch against the default branch, with its own commits. */
    branchCompare: (dir: string, name: string, remote: boolean): Promise<GitBranchCompare | null> =>
      ipcRenderer.invoke("git:branch-compare", dir, name, remote),
    log: (dir: string, limit?: number, skip?: number): Promise<GitCommit[]> =>
      ipcRenderer.invoke("git:log", dir, limit, skip),
    // ── Git Space surface (spec §5.2) ──────────────────────────────────────
    /** Configured remotes, origin first. */
    remotes: (dir: string): Promise<GitRemote[]> =>
      ipcRenderer.invoke("git:remotes", dir),
    /** Mid-operation state (merge/rebase/…) + conflicted paths. */
    repoState: (dir: string): Promise<GitRepoState | null> =>
      ipcRenderer.invoke("git:repo-state", dir),
    /** Commit staged changes (optionally amend / skip hooks). */
    commit: (dir: string, opts: GitCommitOptions): Promise<void> =>
      ipcRenderer.invoke("git:commit", dir, opts),
    fetch: (dir: string, remote?: string): Promise<void> =>
      ipcRenderer.invoke("git:fetch", dir, remote),
    pull: (dir: string, opts?: GitPullOptions): Promise<void> =>
      ipcRenderer.invoke("git:pull", dir, opts),
    push: (dir: string, opts?: GitPushOptions): Promise<void> =>
      ipcRenderer.invoke("git:push", dir, opts),
    createBranch: (
      dir: string,
      name: string,
      opts?: { from?: string; checkout?: boolean },
    ): Promise<void> => ipcRenderer.invoke("git:create-branch", dir, name, opts),
    deleteBranch: (
      dir: string,
      name: string,
      opts?: { force?: boolean; remote?: boolean },
    ): Promise<void> => ipcRenderer.invoke("git:delete-branch", dir, name, opts),
    /** Switch, bringing uncommitted work along through a stash. */
    checkoutCarrying: (dir: string, branch: string): Promise<void> =>
      ipcRenderer.invoke("git:checkout-carrying", dir, branch),
    /** Move a branch you're not on up to its upstream. */
    fastForward: (dir: string, name: string): Promise<void> =>
      ipcRenderer.invoke("git:fast-forward", dir, name),
    setUpstream: (dir: string, name: string, upstream: string): Promise<void> =>
      ipcRenderer.invoke("git:set-upstream", dir, name, upstream),
    renameBranch: (dir: string, from: string, to: string): Promise<void> =>
      ipcRenderer.invoke("git:rename-branch", dir, from, to),
    mergeBranch: (
      dir: string,
      name: string,
      opts?: { noFf?: boolean },
    ): Promise<void> => ipcRenderer.invoke("git:merge-branch", dir, name, opts),
    /** Continue / abort whatever repoState() reports. */
    continueOperation: (dir: string): Promise<void> =>
      ipcRenderer.invoke("git:continue-operation", dir),
    abortOperation: (dir: string): Promise<void> =>
      ipcRenderer.invoke("git:abort-operation", dir),
    commitDetail: (dir: string, hash: string): Promise<GitCommitDetail | null> =>
      ipcRenderer.invoke("git:commit-detail", dir, hash),
    commitDiff: (dir: string, hash: string, path: string): Promise<GitFileDiff | null> =>
      ipcRenderer.invoke("git:commit-diff", dir, hash, path),
    stashes: (dir: string): Promise<GitStashEntry[]> =>
      ipcRenderer.invoke("git:stashes", dir),
    stashPush: (
      dir: string,
      opts?: { message?: string; includeUntracked?: boolean },
    ): Promise<void> => ipcRenderer.invoke("git:stash-push", dir, opts),
    /** `pop: true` removes the entry after applying. */
    stashApply: (dir: string, index: number, opts?: { pop?: boolean }): Promise<void> =>
      ipcRenderer.invoke("git:stash-apply", dir, index, opts),
    stashDrop: (dir: string, index: number): Promise<void> =>
      ipcRenderer.invoke("git:stash-drop", dir, index),
    // ── Worktrees ──────────────────────────────────────────────────────────
    /** Every checkout of this repository, the primary one first. */
    worktrees: (dir: string): Promise<GitWorktree[]> =>
      ipcRenderer.invoke("git:worktrees", dir),
    /** Create a worktree on a new branch. Rejects with a classified error when
     *  the branch or the path is already taken. */
    worktreeAdd: (dir: string, input: CreateWorktreeOptions): Promise<GitWorktree> =>
      ipcRenderer.invoke("git:worktree-add", dir, input),
    /** `force: true` discards uncommitted work; it does not override a lock. */
    worktreeRemove: (
      dir: string,
      input: { path: string; force?: boolean },
    ): Promise<void> => ipcRenderer.invoke("git:worktree-remove", dir, input),
    /** Unregister worktrees whose directories are gone; returns their paths. */
    worktreePrune: (dir: string): Promise<string[]> =>
      ipcRenderer.invoke("git:worktree-prune", dir),
    // ── About section ──────────────────────────────────────────────────────
    /** Repo README markdown, or null when the repo has none. */
    readme: (dir: string): Promise<GitReadme | null> =>
      ipcRenderer.invoke("git:readme", dir),
    /** The name/email git attributes work to in this repo. */
    identity: (dir: string): Promise<GitIdentity> =>
      ipcRenderer.invoke("git:identity", dir),
    /** Repo logo as a data URL, or null when nothing qualifies. */
    logo: (dir: string): Promise<GitLogo | null> =>
      ipcRenderer.invoke("git:logo", dir),
    /** One repo-relative image as a data URL, or null when it can't be read. */
    image: (dir: string, path: string): Promise<string | null> =>
      ipcRenderer.invoke("git:image", dir, path),
    /** The repo's contributors, from git — always available, no network. */
    contributors: (dir: string): Promise<GitContributors> =>
      ipcRenderer.invoke("git:contributors", dir),
    github: {
      status: (): Promise<GitHubStatus> => ipcRenderer.invoke("github:status"),
      /** The repo's public GitHub surface, or null when there's no GitHub info. */
      repo: (dir: string): Promise<GitHubRepoInfo | null> =>
        ipcRenderer.invoke("github:repo", dir),
      /** The repo's GitHub contributors (with avatars), or null when there's no GitHub info. */
      contributors: (dir: string): Promise<GitContributors | null> =>
        ipcRenderer.invoke("github:contributors", dir),
      /** The signed-in GitHub user (with avatar data URL), or null. */
      me: (): Promise<GitHubUser | null> => ipcRenderer.invoke("github:me"),
      prs: (
        dir: string,
        opts?: { state?: "open" | "all"; limit?: number },
      ): Promise<GitHubPullRequest[]> => ipcRenderer.invoke("github:prs", dir, opts),
      createPr: (dir: string, opts: GitHubPrCreateOptions): Promise<GitHubPrCreateResult> =>
        ipcRenderer.invoke("github:create-pr", dir, opts),
      checkoutPr: (dir: string, number: number): Promise<void> =>
        ipcRenderer.invoke("github:checkout-pr", dir, number),
      prAction: (
        dir: string,
        number: number,
        action: GitHubPrAction,
        method?: GitHubMergeMethod,
        headOid?: string,
      ): Promise<void> => ipcRenderer.invoke("github:pr-action", dir, number, action, method, headOid),
      prComment: (dir: string, number: number, body: string): Promise<void> =>
        ipcRenderer.invoke("github:pr-comment", dir, number, body),
      issues: (dir: string, opts?: { state?: "open" | "all"; limit?: number }): Promise<GitHubIssue[]> =>
        ipcRenderer.invoke("github:issues", dir, opts),
      issuesEnabled: (dir: string): Promise<boolean> => ipcRenderer.invoke("github:issues-enabled", dir),
      issueDetail: (dir: string, number: number): Promise<GitHubIssueDetail | null> =>
        ipcRenderer.invoke("github:issue-detail", dir, number),
      issueAction: (
        dir: string,
        number: number,
        action: "close" | "reopen",
        reason?: GitHubIssueCloseReason,
      ): Promise<void> => ipcRenderer.invoke("github:issue-action", dir, number, action, reason),
      issueComment: (dir: string, number: number, body: string): Promise<void> =>
        ipcRenderer.invoke("github:issue-comment", dir, number, body),
      createIssue: (dir: string, opts: GitHubIssueCreateOptions): Promise<GitHubIssueCreateResult> =>
        ipcRenderer.invoke("github:create-issue", dir, opts),
      prDetail: (dir: string, number: number, section?: GitHubPullRequestSection): Promise<GitHubPullRequestDetail | null> =>
        ipcRenderer.invoke("github:pr-detail", dir, number, section),
      prDiff: (dir: string, number: number): Promise<GitFileDiff[]> =>
        ipcRenderer.invoke("github:pr-diff", dir, number),
      commitAuthors: (dir: string): Promise<GitCommitAuthors | null> =>
        ipcRenderer.invoke("github:commit-authors", dir),
      open: (url: string): Promise<void> => ipcRenderer.invoke("github:open", url),
    },
    clone: (url: string, dest: string): Promise<CloneResult> =>
      ipcRenderer.invoke("git:clone", url, dest),
    // Abort the clone currently in flight (its git.clone() invoke then rejects).
    cancelClone: (): Promise<void> => ipcRenderer.invoke("git:cancel-clone"),
    create: (opts: CreateProjectOptions): Promise<CreateProjectResult> =>
      ipcRenderer.invoke("git:create", opts),
    // Live status: watch the repo and receive a fresh GitStatus whenever it moves
    // on disk (edit, terminal `git add`, commit, branch switch). Returns an
    // unsubscribe fn that also stops the watcher in the main process.
    watchStatus: (dir: string, cb: (status: GitStatus) => void): (() => void) => {
      // Pushes are tagged with the dir they belong to, so several watchers can
      // share the one channel — the open project and every launcher folder —
      // each firing its callback only for its own repo.
      const listener = (_event: IpcRendererEvent, pushedDir: string, status: GitStatus) => {
        if (pushedDir === dir) cb(status);
      };
      ipcRenderer.on("git:status-changed", listener);
      void ipcRenderer.invoke("git:watch", dir);
      return () => {
        ipcRenderer.removeListener("git:status-changed", listener);
        void ipcRenderer.invoke("git:unwatch", dir);
      };
    },
    // Working-tree mutations. They resolve once git has run; the open project's
    // watcher then pushes the resulting status.
    stage: (dir: string, paths: string[]): Promise<void> =>
      ipcRenderer.invoke("git:stage", dir, paths),
    unstage: (dir: string, paths: string[]): Promise<void> =>
      ipcRenderer.invoke("git:unstage", dir, paths),
    discard: (dir: string, paths: string[]): Promise<void> =>
      ipcRenderer.invoke("git:discard", dir, paths),
    // Switch the working tree to a local branch. Rejects (with git's message)
    // when the checkout is blocked; the open project's watcher pushes the new
    // status on success.
    checkout: (dir: string, branch: string): Promise<void> =>
      ipcRenderer.invoke("git:checkout", dir, branch),
    // Subscribe to clone progress; returns an unsubscribe fn. Only meaningful
    // while a git.clone() invoke is in flight.
    onCloneProgress: (cb: (p: CloneProgress) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, p: CloneProgress) => cb(p);
      ipcRenderer.on("git:clone-progress", listener);
      return () => ipcRenderer.removeListener("git:clone-progress", listener);
    },
    // AI commit message generation
    generateCommitMessage: (
      dir: string,
      opts?: Partial<CommitMessageGenerationInput>,
    ): Promise<CommitMessageGenerationResult> =>
      ipcRenderer.invoke("git:generate-commit-message", dir, opts),
    // Multi-stage stacked action (branch -> stage -> commit -> push -> pr)
    runStackedAction: (
      dir: string,
      input: GitRunStackedActionInput,
    ): Promise<GitRunStackedActionResult> =>
      ipcRenderer.invoke("git:run-stacked-action", dir, input),
    // Stream stacked action progress
    onActionProgress: (cb: (event: GitActionProgressEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, event: GitActionProgressEvent) => cb(event);
      ipcRenderer.on("git:action-progress", listener);
      return () => ipcRenderer.removeListener("git:action-progress", listener);
    },
  },

  system: {
    username: (): Promise<string | null> =>
      ipcRenderer.invoke("system:username"),
    reveal: (target: string): Promise<void> =>
      ipcRenderer.invoke("system:reveal", target),
  },
  // Appearance: "light" | "dark" | "system". The main process applies it to
  // nativeTheme so the OS chrome and the window follow the same choice, and
  // mirrors `state` so the agent gateway can report the theme actually on
  // screen and offer the themes this install actually holds.
  setTheme: (mode: ThemeMode, state?: AppearancePush): Promise<void> =>
    ipcRenderer.invoke("theme:set", mode, state),
  // The other half of the same mirror: what the renderer knows about itself and
  // the main process cannot derive — the resolved agent roster, and the thread
  // strip's settings. The agent gateway reads it back to describe those surfaces
  // and to change them.
  setAppState: (state: AppStatePush): Promise<void> =>
    ipcRenderer.invoke("app:state", state),
  // Window chrome for the renderer's caption buttons. getState/toggleMaximize
  // return live maximized/fullscreen flags; onState pushes each transition.
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke("window:minimize"),
    toggleMaximize: (): Promise<{ isMaximized: boolean; isFullscreen: boolean }> =>
      ipcRenderer.invoke("window:toggle-maximize"),
    close: (): Promise<void> => ipcRenderer.invoke("window:close"),
    // The interface scale. The renderer sizes its text in pixels, so scaling
    // the interface means zooming the page, not moving the root font size.
    setZoom: (factor: number): void => webFrame.setZoomFactor(factor),
    getState: (): Promise<{ isMaximized: boolean; isFullscreen: boolean }> =>
      ipcRenderer.invoke("window:get-state"),
    onState: (cb: (state: { isMaximized: boolean; isFullscreen: boolean }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: { isMaximized: boolean; isFullscreen: boolean }) => cb(state);
      ipcRenderer.on("window:state", listener);
      return () => ipcRenderer.removeListener("window:state", listener);
    },
    onAssistantToggle: (cb: () => void): (() => void) => {
      const listener = () => cb();
      ipcRenderer.on("assistant:toggle", listener);
      return () => ipcRenderer.removeListener("assistant:toggle", listener);
    },
  },
  agent: {
    // The last known provider surface off the main process's disk cache — no
    // CLI is spawned, so this resolves immediately and lets the picker be real
    // at app open instead of merely populated.
    surface: (): Promise<ProviderSurfaceSnapshot> => ipcRenderer.invoke("agent:surface"),
    // Ask the main process to re-probe everything in the background.
    warm: (): Promise<void> => ipcRenderer.invoke("agent:warm"),
    // Probe which agent CLIs are installed + logged in on this machine.
    discover: (): Promise<ProviderStatus[]> => ipcRenderer.invoke("agent:discover"),
    // Provider health that changed on its own — a background re-probe, a CLI the
    // user just signed into. Push-only and machine-wide, so unlike onEvent there
    // is no subscribe round-trip: the main process sends to every window.
    onProvidersChanged: (cb: (statuses: ProviderStatus[]) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, statuses: ProviderStatus[]) => cb(statuses);
      ipcRenderer.on("agent:providers-changed", listener);
      return () => ipcRenderer.removeListener("agent:providers-changed", listener);
    },
    onModelsChanged: (cb: (provider: ProviderKind, models: ModelDescriptor[]) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, provider: ProviderKind, models: ModelDescriptor[]) => cb(provider, models);
      ipcRenderer.on("agent:models-changed", listener);
      return () => ipcRenderer.removeListener("agent:models-changed", listener);
    },
    models: (provider: ProviderKind): Promise<ModelDescriptor[]> =>
      ipcRenderer.invoke("agent:models", provider),
    // Per-provider install settings (custom CLI binary path, …). Read once on
    // app open; writing one provider persists the whole map and re-points its
    // live adapter, and resolves to the updated full map.
    getSettings: (): Promise<ProviderSettingsMap> => ipcRenderer.invoke("agent:get-settings"),
    setSettings: (provider: ProviderKind, config: ProviderConfig): Promise<ProviderSettingsMap> =>
      ipcRenderer.invoke("agent:set-settings", provider, config),
    /** Merge only the given fields onto the provider's current entry in main;
     *  an `undefined` value clears that field. */
    patchSettings: (provider: ProviderKind, patch: ProviderConfig): Promise<ProviderSettingsSnapshot> =>
      ipcRenderer.invoke("agent:patch-settings", provider, patch),
    patchGlobalSettings: (patch: GlobalProviderSettingsPatch): Promise<ProviderSettingsSnapshot> =>
      ipcRenderer.invoke("agent:patch-global-settings", patch),
    checkProviderBinary: (provider: ProviderKind, binaryPath?: string): Promise<ProviderBinaryCheckResult> =>
      ipcRenderer.invoke("agent:check-provider-binary", provider, binaryPath),
    refreshModels: (provider: ProviderKind): Promise<ProviderModelsRefreshResult> =>
      ipcRenderer.invoke("agent:refresh-models", provider),
    checkProvider: (provider: ProviderKind): Promise<ProviderStatus> =>
      ipcRenderer.invoke("agent:check-provider", provider),
    /** The whole settings store plus its revision — the renderer mirrors this
     *  instead of keeping a copy of its own. */
    getSettingsSnapshot: (): Promise<ProviderSettingsSnapshot> =>
      ipcRenderer.invoke("agent:settings-snapshot"),
    /** Hand the store the values the old renderer kept in localStorage; it
     *  imports them once and resolves to the resulting snapshot. */
    importLegacySettings: (
      legacy: LegacyRendererProviderSettings,
    ): Promise<ProviderSettingsSnapshot> =>
      ipcRenderer.invoke("agent:import-legacy-settings", legacy),
    /** Settings changed in the main process — this window's write or another
     *  window's. Machine-wide push; returns an unsubscribe fn. */
    onSettingsChanged: (
      cb: (snapshot: ProviderSettingsSnapshot) => void,
    ): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: ProviderSettingsSnapshot) =>
        cb(snapshot);
      ipcRenderer.on("agent:settings-changed", listener);
      return () => ipcRenderer.removeListener("agent:settings-changed", listener);
    },
    /** The provider's handoff history cap in tokens (its own getter/setter so a
     *  settings surface can read/write just the number; the setter merges). */
    getHandoffBudget: (provider: ProviderKind): Promise<number> =>
      ipcRenderer.invoke("agent:get-handoff-budget", provider),
    setHandoffBudget: (provider: ProviderKind, cap: number): Promise<ProviderSettingsMap> =>
      ipcRenderer.invoke("agent:set-handoff-budget", provider, cap),
    // How each provider's CLI is installed, and whether a newer one exists.
    // `checkLatest` is the network half — the settings pane asks for it when the
    // user is looking; nothing else in the app does.
    maintenance: (options?: {
      checkLatest?: boolean;
      force?: boolean;
    }): Promise<ProviderMaintenance[]> => ipcRenderer.invoke("agent:provider-maintenance", options),
    // Run the update through whichever channel installed the CLI, then re-probe.
    updateProvider: (provider: ProviderKind): Promise<ProviderUpdateResult> =>
      ipcRenderer.invoke("agent:update-provider", provider),
    // Run the thread-retention sweep now instead of waiting for its timer —
    // the inbox asks for one when it opens, so quiet threads settle while
    // someone is looking. Resolves when the pass ends.
    sweepRetention: (): Promise<void> => ipcRenderer.invoke("agent:retention-sweep"),
    // Days an unused worktree is kept before cleanup removes it; null is off.
    worktreeCleanupDays: (): Promise<number | null> =>
      ipcRenderer.invoke("agent:worktree-cleanup-days"),
    setWorktreeCleanupDays: (days: number | null): Promise<number | null> =>
      ipcRenderer.invoke("agent:set-worktree-cleanup-days", days),
    // Session lifecycle — these resolve when the turn is *accepted*; the actual
    // output arrives on the agent:event stream (subscribe via onEvent).
    startSession: (input: SessionStartInput): Promise<Session> =>
      ipcRenderer.invoke("agent:start-session", input),
    /** Back out of a worktree still being built. Does not interrupt git — what
     *  the creation produces is removed once it finishes. */
    cancelWorkspace: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("agent:cancel-workspace", threadId),
    // Persist an attachment's bytes to disk; resolves to the bytes-free
    // ChatAttachment the composer then carries on its next turn.
    uploadAttachment: (input: UploadAttachmentInput): Promise<ChatAttachment> =>
      ipcRenderer.invoke("agent:upload-attachment", input),
    /** Forget an uploaded file that was never sent with an answer. */
    discardAttachment: (threadId: string, attachmentId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:discard-attachment", threadId, attachmentId),
    // T3-backed attachments can mint a remote byte URL; the original local
    // attachment store has no remote URL, so its fallback is simply null.
    getAttachmentUrl: (): Promise<string | null> => Promise.resolve(null),
    getAttachmentPath: (attachmentId: string): Promise<string | null> =>
      ipcRenderer.invoke("agent:get-attachment-path", attachmentId),
    showAttachmentInFolder: (attachmentId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:show-attachment-in-folder", attachmentId),
    readVisualSource: (attachmentId: string): Promise<string | null> =>
      ipcRenderer.invoke("agent:read-visual-source", attachmentId),
    sendTurn: (input: SendTurnInput): Promise<TurnStartResult> =>
      ipcRenderer.invoke("agent:send-turn", input),
    // Trigger context compaction for a thread; resolves once the provider has
    // compacted and the "compacted" boundary has been observed (or
    // synthesized) — output flows through onEvent.
    compactThread: (threadId: string): Promise<CompactThreadResult> =>
      ipcRenderer.invoke("agent:compact-thread", threadId),
    // Fork a side chat off a source thread (docs/side-chat-design.md). The
    // renderer mints the thread id; a replayed id resolves "exists".
    createSideChat: (input: CreateSideChatInput): Promise<CreateSideChatResult> =>
      ipcRenderer.invoke("agent:create-side-chat", input),
    // Hand a thread to another provider/model. The renderer mints the thread
    // id; a replayed id resolves "exists".
    createHandoff: (input: CreateHandoffInput): Promise<CreateHandoffResult> =>
      ipcRenderer.invoke("agent:create-handoff", input),
    // Hand a live thread to another provider/model without leaving it — the
    // thread id and transcript survive; only the session underneath changes.
    handIn: (input: HandInInput): Promise<HandInResult> =>
      ipcRenderer.invoke("agent:hand-in", input),
    // Edit-and-resend of an earlier user message: fork the thread at that
    // block (the source is never mutated) and dispatch the fork's first turn
    // from the edited text. The renderer mints the fork's ids; a replayed
    // creation resolves "exists" without dispatching twice.
    forkThreadAtBlock: (input: ForkThreadAtBlockInput): Promise<ForkThreadAtBlockResult> =>
      ipcRenderer.invoke("agent:fork-thread-at-block", input),
    // Conversation-only rewind: continue a finished turn in a new thread
    // without touching files and without starting a session — the new thread
    // waits for the user's first message. The renderer mints the ids; a
    // replayed creation resolves "exists".
    rewindConversationOnly: (
      input: RewindConversationOnlyInput,
    ): Promise<ForkThreadAtTurnResult> =>
      ipcRenderer.invoke("agent:rewind-conversation-only", input),
    interrupt: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("agent:interrupt", threadId),
    // The user's Stop: an interrupt that also settles the work the thread
    // handed off (its workers stop; its working delegates await its decision).
    stop: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("agent:stop", threadId),
    // Stop a thread and everything working under it, asking no decisions —
    // the "Stop everything" choice next to an ordinary stop.
    stopChain: (threadId: string): Promise<string[]> =>
      ipcRenderer.invoke("agent:stop-chain", threadId),
    stopSession: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("agent:stop-session", threadId),
    respond: (
      threadId: string,
      requestId: string,
      decision: ApprovalDecision,
    ): Promise<void> => ipcRenderer.invoke("agent:respond-approval", threadId, requestId, decision),
    respondUserInput: (
      threadId: string,
      requestId: string,
      answers: UserInputAnswers,
      attachments?: UserInputAnswerAttachments,
    ): Promise<UserInputRespondResult> =>
      ipcRenderer.invoke("agent:respond-user-input", threadId, requestId, answers, attachments),
    stopSubagent: (threadId: string, toolUseId: string): Promise<void> =>
      ipcRenderer.invoke("agent:stop-subagent", threadId, toolUseId),
    steerSubagent: (threadId: string, toolUseId: string, message: string): Promise<void> =>
      ipcRenderer.invoke("agent:steer-subagent", threadId, toolUseId, message),
    // Durable turn queue + steering: a follow-up sent while a turn runs is
    // durably enqueued and auto-promoted on settlement. List the thread's
    // active queue, drop one entry (cancels with reason "user"), or steer a
    // mid-turn message into the live turn (falls back to the queue when the
    // provider has no live-steer channel).
    // An agent's inbox: what waits for it, and what it has seen (newest
    // first). thread.inbox-changed on the event stream says when to re-read.
    inboxList: (threadId: string): Promise<InboxEntry[]> => ipcRenderer.invoke("agent:inbox:list", threadId),
    inboxHistory: (threadId: string, limit?: number): Promise<InboxEntry[]> =>
      ipcRenderer.invoke("agent:inbox:history", threadId, limit),
    // A project's crew boards (brief, members, live rules, status rows).
    // board.updated on the event stream says when to re-read.
    boardsList: (projectPath: string): Promise<BoardView[]> => ipcRenderer.invoke("agent:boards:list", projectPath),
    // A thread's kone task list. thread.tasks-updated carries later changes.
    taskList: (threadId: string): Promise<KoneTaskList | null> => ipcRenderer.invoke("agent:tasks:get", threadId),
    queuedTurns: (threadId: string): Promise<QueuedTurnRow[]> =>
      ipcRenderer.invoke("agent:queued-turns", threadId),
    cancelQueuedTurn: (threadId: string, queueId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:queue-cancel", threadId, queueId),
    reorderQueuedTurns: (threadId: string, queueIds: string[]): Promise<boolean> =>
      ipcRenderer.invoke("agent:queue-reorder", threadId, queueIds),
    // Edit a waiting row in place; position is kept. The new words come back on
    // turn.queued-updated.
    editQueuedTurn: (
      threadId: string,
      queueId: string,
      patch: QueuedTurnEditPatch,
    ): Promise<boolean> => ipcRenderer.invoke("agent:queue-edit", threadId, queueId, patch),
    // Deliver one queued row now with the settings it was queued with; the
    // row stays in the queue unless the provider takes it.
    sendQueuedTurnNow: (threadId: string, queueId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:queue-send-now", threadId, queueId),
    steerTurn: (input: SendTurnInput): Promise<TurnStartResult> =>
      ipcRenderer.invoke("agent:steer-turn", input),
    // Interrupt now: end the turn a steer is waiting on without waiting for
    // its tool call to finish.
    interruptStepWaitNow: (threadId: string, waitId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:steer-interrupt-now", threadId, waitId),
    // Pre-turn repository snapshots for a thread (oldest first); the preview
    // names what restoring one would change; the revert restores it — refusing
    // with `dirty` plus the exact file lists unless `force` confirms them.
    turnCheckpoints: (threadId: string): Promise<TurnCheckpointRecord[]> =>
      ipcRenderer.invoke("agent:turn-checkpoints", threadId),
    previewTurnCheckpoint: (
      threadId: string,
      turnId: string,
    ): Promise<PreviewTurnCheckpointResult> =>
      ipcRenderer.invoke("agent:preview-turn-checkpoint", threadId, turnId),
    revertTurnCheckpoint: (
      threadId: string,
      turnId: string,
      force?: boolean,
    ): Promise<RevertTurnCheckpointResult> =>
      ipcRenderer.invoke("agent:revert-turn-checkpoint", threadId, turnId, force),
    spawnChildren: (threadId: string): Promise<SpawnedThread[]> =>
      ipcRenderer.invoke("agent:spawn-children", threadId),
    spawnChildrenPage: (
      threadId: string,
      options?: { limit?: number; cursor?: string | null },
    ): Promise<{ items: StoredThreadMeta[]; total: number; nextCursor: string | null }> =>
      ipcRenderer.invoke("agent:spawn-children-page", threadId, options),
    // Persisted conversation history (read-only): rehydrate a project's last
    // thread on open, or list past ones. Null when nothing is stored yet.
    history: {
      latest: (projectPath: string): Promise<StoredThreadMeta | null> =>
        ipcRenderer.invoke("agent:history-latest", projectPath),
      thread: (threadId: string): Promise<StoredThread | null> =>
        ipcRenderer.invoke("agent:history-thread", threadId),
      compactions: (threadId: string): Promise<CompactionRecord[]> =>
        ipcRenderer.invoke("agent:history-compactions", threadId),
      // Every turn's trace on a thread, oldest first: tokens, cost and who
      // answered.
      turnTraces: (threadId: string): Promise<TurnTraceRecord[]> =>
        ipcRenderer.invoke("agent:history-turn-traces", threadId),
      // Continuation links leaving a source thread, oldest first — the
      // timeline's "Handed to" markers.
      continuationsFromSource: (sourceThreadId: string): Promise<ContinuationLink[]> =>
        ipcRenderer.invoke("agent:history-continuations", sourceThreadId),
      // Every time this thread changed hands, oldest first — the timeline's
      // "changed hands" markers.
      handInsForThread: (threadId: string): Promise<HandInRecord[]> =>
        ipcRenderer.invoke("agent:history-hand-ins", threadId),
      // Same-provider model/knob changes between turns, oldest first — the
      // timeline's model-change marks.
      modelChangesForThread: (threadId: string): Promise<ModelChangeRecord[]> =>
        ipcRenderer.invoke("agent:history-model-changes", threadId),
      // Windowed thread read (user-anchored keyset pages): first page when no
      // cursor is given; pass `nextCursor` back verbatim for the next strictly
      // older page. Null when the thread is missing. The renderer treats the
      // cursor as opaque.
      threadPage: (
        threadId: string,
        options?: { limit?: number; cursor?: string },
      ): Promise<StoredThreadPage | null> =>
        ipcRenderer.invoke("agent:history-thread-page", threadId, options),
      list: (
        projectPath: string,
        options?: { archived?: boolean },
      ): Promise<StoredThreadMeta[]> =>
        ipcRenderer.invoke("agent:history-list", projectPath, options),
      // Full-text search over stored conversation text (user prompts + turn
      // items), ranked with a snippet per hit. Global, or scoped to one
      // thread via options.threadId. Empty input answers empty.
      search: (query: string, options?: ConversationSearchOptions): Promise<ConversationSearchHit[]> =>
        ipcRenderer.invoke("agent:search-conversations", query, options),
      // Hide a thread from the recent list (recoverable), or destroy it outright.
      // Hides (or restores) a thread and its spawned subtree. Returns the
      // store's outcome — a busy refusal (a spawned descendant mid-turn) comes
      // back so the surface that asked can keep its row instead of guessing.
      archive: (threadId: string, archived: boolean): Promise<ThreadArchiveResult> =>
        ipcRenderer.invoke("agent:history-archive", threadId, archived),
      remove: (threadId: string): Promise<void> =>
        ipcRenderer.invoke("agent:history-delete", threadId),
      // Pin state lives in the DB (not browser localStorage) — a pinned thread
      // follows the thread across profiles.
      setPinned: (threadId: string, pinned: boolean): Promise<void> =>
        ipcRenderer.invoke("agent:set-pinned", threadId, pinned),
      listThreadReferences: (ownerThreadId: string): Promise<string[]> =>
        ipcRenderer.invoke("agent:thread-reference-list", ownerThreadId),
      attachThreadReference: (ownerThreadId: string, targetThreadId: string): Promise<boolean> =>
        ipcRenderer.invoke("agent:thread-reference-attach", ownerThreadId, targetThreadId),
      detachThreadReference: (ownerThreadId: string, targetThreadId: string): Promise<boolean> =>
        ipcRenderer.invoke("agent:thread-reference-detach", ownerThreadId, targetThreadId),
      // Mark a thread done, or take the mark off. Done state lives in the DB
      // beside pins for the same reason. It says you are finished with the
      // thread's claim on you — not that the work ended, and not that the
      // thread is put away.
      setDone: (threadId: string, done: boolean): Promise<void> =>
        ipcRenderer.invoke("agent:set-done", threadId, done),
      // Record that the user has just had this thread in front of them —
      // what makes a reply "seen". Stored in the DB beside pins and done, so
      // it survives a restart and follows the thread across profiles.
      setVisited: (threadId: string, at: number, force?: boolean): Promise<void> =>
        ipcRenderer.invoke("agent:set-visited", threadId, at, force),
      // Lifetime, fully-local usage stats aggregated across every project, for
      // the standalone profile board.
      profileStats: (): Promise<ProfileStats> =>
        ipcRenderer.invoke("agent:profile-stats"),
    },
    // The Agents space's three reads. Usage is local SQL over the same per-turn
    // rows history is built from, bounded to a window and optionally to one
    // project. Quota reaches a provider's own usage API — only for a provider
    // the user connected, and `allowKeychain` only on a user-initiated action.
    // Inventory is a read-only walk of the CLIs' config roots, plus one
    // single-file detail read for the skill detail view.
    usage: {
      report: (options: {
        range: UsageRange;
        projectPath?: string | null;
        forceRefresh?: boolean;
        providers?: readonly string[];
      }): Promise<AgentUsageReport> => ipcRenderer.invoke("agent:usage-report", options),
    },
    quota: {
      detect: (provider: QuotaCapableProvider): Promise<boolean> =>
        ipcRenderer.invoke("agent:quota-detect", provider),
      fetch: (
        provider: QuotaCapableProvider,
        options?: { allowKeychain?: boolean; force?: boolean },
      ): Promise<QuotaProviderReport> =>
        ipcRenderer.invoke("agent:quota-fetch", provider, options),
    },
    inventory: {
      scan: (projectPath: string | string[] | null): Promise<AgentInventory> =>
        ipcRenderer.invoke("agent:inventory-scan", projectPath),
      readSkill: (skillMdPath: string): Promise<SkillDetail | null> =>
        ipcRenderer.invoke("agent:skill-read", skillMdPath),
    },
    // Invoking a skill (the composer's picker), and managing one: state,
    // frontmatter edits and removal.
    skills: {
      listInvokable: (provider: ProviderKind, cwd: string | null): Promise<InvokableSkill[]> =>
        ipcRenderer.invoke("agent:skills-list-invokable", provider, cwd),
      readState: (query: SkillStateQuery): Promise<SkillStateResult> =>
        ipcRenderer.invoke("agent:skill-state-read", query),
      writeState: (query: SkillStateQuery, state: WritableSkillState): Promise<StateWriteResult> =>
        ipcRenderer.invoke("agent:skill-state-write", query, state),
      readInternalSettings: (): Promise<InternalSkillsSettings> =>
        ipcRenderer.invoke("agent:skill-internal-read"),
      writeInternalSettings: (
        patch: Partial<InternalSkillsSettings>,
      ): Promise<InternalSkillsSettings> =>
        ipcRenderer.invoke("agent:skill-internal-write", patch),
      setSkillInternalState: (
        skill: { path?: string; name: string },
        enabled: boolean,
      ): Promise<InternalSkillsSettings> =>
        ipcRenderer.invoke("agent:skill-internal-set-skill", skill, enabled),
      setPluginInternalState: (
        pluginIdOrDir: string,
        enabled: boolean,
      ): Promise<InternalSkillsSettings> =>
        ipcRenderer.invoke("agent:skill-internal-set-plugin", pluginIdOrDir, enabled),
      editFrontmatter: (skillMdPath: string, edits: FrontmatterEdit[]): Promise<MutateResult> =>
        ipcRenderer.invoke("agent:skill-edit-frontmatter", skillMdPath, edits),
      remove: (skillDir: string): Promise<MutateResult> =>
        ipcRenderer.invoke("agent:skill-remove", skillDir),
    },
    // Persist the user's per-thread picker selection (model/effort/serviceTier/
    // contextWindow/mode) so a reopened thread restores the picker exactly.
    setThreadSelection: (
      threadId: string,
      selection: {
        model?: string;
        effort?: string;
        serviceTier?: string;
        contextWindow?: string;
        mode?: InteractionMode;
      },
    ): Promise<void> => ipcRenderer.invoke("agent:set-thread-selection", threadId, selection),
    // A pick made while a turn runs with nothing queued: stored and applied at
    // the next turn end, with no turn of its own. Returns what the thread now
    // holds.
    setPendingSelection: (
      threadId: string,
      selection: TurnSelection,
    ): Promise<TurnSelection | null> =>
      ipcRenderer.invoke("agent:set-pending-selection", threadId, selection),
    // The knobs remembered per provider+model, newest first, and the setter
    // that replaces one pair's.
    providerModelOptions: (): Promise<ProviderModelOptionsRecord[]> =>
      ipcRenderer.invoke("agent:provider-model-options"),
    setProviderModelOptions: (input: {
      provider: ProviderKind;
      model: string;
      knobs: {
        effort?: string;
        serviceTier?: string;
        contextWindow?: string;
        mode?: InteractionMode;
      };
      at?: number;
    }): Promise<ProviderModelOptionsRecord | null> =>
      ipcRenderer.invoke("agent:set-provider-model-options", input),
    // User-initiated rename. Resolves true when the title changed. Does not
    // touch recency ordering; the title.updated event follows on the stream.
    renameThread: (threadId: string, title: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:rename-thread", threadId, title),
    // Regenerate a thread's title from its whole conversation. Refuses a
    // manually-named title (reason manual_title) rather than overwriting it.
    regenerateThreadTitle: (threadId: string): Promise<RegenerateThreadTitleResult> =>
      ipcRenderer.invoke("agent:regenerate-thread-title", threadId),
    // The PR linked to a thread, and link/unlink. The link is durable and is
    // what the settle-on-merge sweep reads.
    linkThreadPullRequest: (
      threadId: string,
      link: ThreadPullRequestLinkInput,
    ): Promise<SetThreadPullRequestResult> =>
      ipcRenderer.invoke("agent:link-thread-pr", threadId, link),
    unlinkThreadPullRequest: (threadId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:unlink-thread-pr", threadId),
    threadPullRequestLink: (threadId: string): Promise<ThreadPullRequestLink | null> =>
      ipcRenderer.invoke("agent:thread-pr", threadId),
    // Per-project setup / settle scripts (app_state, keyed by project path).
    getProjectScript: (projectPath: string, kind: "setup" | "settle"): Promise<string | null> =>
      ipcRenderer.invoke("agent:get-project-script", projectPath, kind),
    setProjectScript: (
      projectPath: string,
      kind: "setup" | "settle",
      command: string | null,
    ): Promise<string | null> =>
      ipcRenderer.invoke("agent:set-project-script", projectPath, kind, command),
    // The live worktree-setup snapshot for a thread (null when none is
    // tracked). The thread.worktree.setup events carry later changes.
    worktreeSetup: (threadId: string): Promise<WorktreeSetupSnapshot | null> =>
      ipcRenderer.invoke("agent:worktree-setup", threadId),
    // Move a local thread into a worktree of its own (rebinds + restarts the
    // session). Refused while a turn runs.
    moveThreadToWorktree: (
      threadId: string,
      branch?: string,
    ): Promise<
      | { ok: true; worktreePath: string }
      | { ok: false; reason: "unknown" | "busy" | "restoring" | "stop-unconfirmed" | "failed"; detail?: string }
    > => ipcRenderer.invoke("agent:move-thread-to-worktree", threadId, branch),
    // Native save dialog for a thread export — the main process owns the
    // dialog, the renderer only suggests a file name. A dismissal resolves
    // `{ canceled: true }`, distinct from the export outcome below.
    pickExportPath: (
      suggestedName: string,
      format: ThreadExportFormat,
    ): Promise<ThreadExportDialogResult> =>
      ipcRenderer.invoke("agent:export-thread-dialog", suggestedName, format),
    // Write the thread's Markdown/JSON transcript to a caller-supplied
    // absolute path (usually one just picked above). Errors resolve as data,
    // never a rejection, so the caller renders them instead of catching.
    exportThread: (
      threadId: string,
      format: ThreadExportFormat,
      filePath: string,
    ): Promise<ThreadExportOutcome> =>
      ipcRenderer.invoke("agent:export-thread", threadId, format, filePath),
    // The ONE runtime event stream. Frames arrive singly or batched (see
    // AgentEventFrame): a batch is fanned out to the local callback set, so
    // every consumer keeps its single-event shape and the batching stays a
    // transport detail. One ipcRenderer listener for the whole renderer —
    // subscribing registers the renderer once, unsubscribing on the last
    // removal.
    onEvent: (cb: AgentEventCallback): (() => void) => {
      ensureAgentEventListening();
      agentEventCallbacks.add(cb);
      return () => {
        agentEventCallbacks.delete(cb);
        if (agentEventCallbacks.size === 0) {
          agentEventListening = false;
          ipcRenderer.removeAllListeners("agent:event");
          void ipcRenderer.invoke("agent:unsubscribe");
        }
      };
    },
  },
  terminal: {
    open: (input: TerminalOpenInput): Promise<TerminalSessionSnapshot> =>
      ipcRenderer.invoke("terminal:open", input),
    write: (input: TerminalWriteInput): Promise<void> =>
      ipcRenderer.invoke("terminal:write", input),
    resize: (input: TerminalResizeInput): Promise<void> =>
      ipcRenderer.invoke("terminal:resize", input),
    close: (input: TerminalCloseInput): Promise<void> =>
      ipcRenderer.invoke("terminal:close", input),
    restart: (input: TerminalRestartInput): Promise<TerminalSessionSnapshot> =>
      ipcRenderer.invoke("terminal:restart", input),
    // Renderer flow-control: report consumed output bytes so the main process
    // can pause/resume the PTY (backpressure).
    ack: (input: TerminalAckInput): Promise<void> =>
      ipcRenderer.invoke("terminal:ack", input),
    onEvent: (cb: (event: TerminalEvent) => void): (() => void) => {
      ensureTerminalEventListening();
      terminalEventCallbacks.add(cb);
      return () => {
        terminalEventCallbacks.delete(cb);
        if (terminalEventCallbacks.size === 0) {
          terminalEventListening = false;
          ipcRenderer.removeAllListeners("terminal:event");
          void ipcRenderer.invoke("terminal:unsubscribe");
        }
      };
    },
  },
  providerSignIn: {
    // The renderer names a provider; the main process resolves the CLI's own
    // login command. Nothing here can name a command or carry a credential.
    // The sign-in PTY id is minted in main and returned by `start`; any id the
    // renderer sends is ignored. `check` is the dialog's confirmation step, so
    // a ready answer also retires what the previous sign-in left behind.
    command: (provider: ProviderKind): Promise<ProviderSignInCommand | null> =>
      ipcRenderer.invoke("provider-signin:command", provider),
    start: (input: ProviderSignInStartInput): Promise<ProviderSignInStart> =>
      ipcRenderer.invoke("provider-signin:start", input),
    check: (provider: ProviderKind): Promise<ProviderStatus> =>
      ipcRenderer.invoke("provider-signin:check", provider),
  },
  scratchpad: {
    list: (input: ScratchpadListInput): Promise<ScratchpadRecord[]> =>
      ipcRenderer.invoke("scratchpad:list", input),
    save: (input: ScratchpadSaveInput): Promise<ScratchpadSaveResult> =>
      ipcRenderer.invoke("scratchpad:save", input),
    delete: (input: ScratchpadDeleteInput): Promise<void> =>
      ipcRenderer.invoke("scratchpad:delete", input),
  },
  jev: {
    status: (): Promise<JevStatus> => ipcRenderer.invoke("jev:status"),
    route: (input: JevRouteInput): Promise<JevRouteResult> =>
      ipcRenderer.invoke("jev:route", input),
  },
  studio: {
    load: (): Promise<StoredStudioLayout | null> => ipcRenderer.invoke("studio:load"),
    save: (input: StudioSaveInput): Promise<{ savedAt: number } | null> =>
      ipcRenderer.invoke("studio:save", input),
  },
  roster: {
    hydrate: (input: RosterHydrateInput): Promise<RosterSnapshot> =>
      ipcRenderer.invoke("roster:hydrate", input),
    create: (input: RosterCreateInput): Promise<AgentRecord | null> =>
      ipcRenderer.invoke("roster:create", input),
    update: (input: RosterUpdateInput): Promise<AgentRecord | null> =>
      ipcRenderer.invoke("roster:update", input),
    delete: (input: RosterDeleteInput): Promise<boolean> =>
      ipcRenderer.invoke("roster:delete", input),
    duplicate: (input: RosterDuplicateInput): Promise<AgentRecord | null> =>
      ipcRenderer.invoke("roster:duplicate", input),
    team: (input: RosterTeamInput): Promise<AgentRecord[]> =>
      ipcRenderer.invoke("roster:team", input),
    addToTeam: (input: RosterTeamMemberInput): Promise<boolean> =>
      ipcRenderer.invoke("roster:team-add", input),
    removeFromTeam: (input: RosterTeamMemberInput): Promise<void> =>
      ipcRenderer.invoke("roster:team-remove", input),
    bind: (input: RosterBindInput): Promise<ThreadAgentBinding | null> =>
      ipcRenderer.invoke("roster:bind", input),
    carry: (input: RosterCarryInput): Promise<ThreadAgentBinding | null> =>
      ipcRenderer.invoke("roster:carry", input),
    select: (input: RosterSelectInput): Promise<void> =>
      ipcRenderer.invoke("roster:select", input),
  },
  presets: {
    list: (): Promise<SubagentPresetRecord[]> => ipcRenderer.invoke("presets:list"),
    create: (input: PresetCreateInput): Promise<SubagentPresetRecord | null> =>
      ipcRenderer.invoke("presets:create", input),
    update: (input: PresetUpdateInput): Promise<SubagentPresetRecord | null> =>
      ipcRenderer.invoke("presets:update", input),
    delete: (input: PresetDeleteInput): Promise<boolean> =>
      ipcRenderer.invoke("presets:delete", input),
    nativeList: (): Promise<NativeSubagentConfig[]> =>
      ipcRenderer.invoke("presets:native-list"),
    nativeConfig: (input: PresetNativeConfigInput): Promise<PresetNativeConfigResult | null> =>
      ipcRenderer.invoke("presets:native-config", input),
    modelPreferences: (): Promise<ModelPreferencesResult> =>
      ipcRenderer.invoke("presets:model-prefs-list"),
    saveModelPreferences: (input: ModelPreferencesSaveInput): Promise<ModelPreferencesResult | null> =>
      ipcRenderer.invoke("presets:model-prefs-save", input),
  },
  avatars: {
    fetch: (input: AvatarFetchInput): Promise<AvatarFetchResult> =>
      ipcRenderer.invoke("avatars:fetch", input),
  },
  // Images on disk that an agent's reply shows. Main checks the file and
  // answers with an opaque local-image:// URL for it, or null — the renderer
  // never gets a URL that reads a path of its choosing.
  localImage: {
    grant: (input: { path: string; threadId?: string | null }): Promise<{ url: string } | null> =>
      ipcRenderer.invoke("local-image:grant", input),
  },
};

// oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening
// The contextBridge method-override seam is intentionally structural: function
// values cross worlds as opaque proxies, while each registered path keeps the
// statically typed method contract declared by the surrounding agent API.
type AgentOverride = (...args: unknown[]) => unknown;
const agentOverrides = new Map<string, AgentOverride>();

function isMethodContainer(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Wrap the agent surface in a method-dispatch layer while keeping the exposed
 *  object shape stable. Electron freezes context-bridge objects, so a renderer
 *  feature flag cannot replace `window.koneDesktop.agent`; it can only register
 *  individual methods through the callable seam below. Unregistered paths keep
 *  their original IPC implementations. */
function wrapAgentMethods<T>(source: T, path: string[] = []): T {
  if (typeof source === "function") {
    const key = path.join(".");
    // SAFETY: the wrapper preserves the method's runtime signature; unknown is
    // only the transport-level argument shape at this dynamic dispatch boundary.
    const original = source as unknown as AgentOverride;
    // SAFETY: T is the original function type; the wrapper is signature-compatible.
    return ((...args: unknown[]) => {
      const override = agentOverrides.get(key);
      if (!override) return original(...args);
      const additiveFallbackPath =
        key.startsWith("roster.") ||
        key.startsWith("scratchpad.") ||
        key.startsWith("studio.") ||
        key.startsWith("presets.");
      const fallbackWhenAdditiveMissing = (error: unknown): unknown => {
        const message = error instanceof Error ? error.message : String(error);
        const missingAdditive =
          (key.startsWith("roster.") &&
            (message.includes("KONE_IDENTITY_UNAVAILABLE") ||
              message.includes("Unknown request tag: kone.identity"))) ||
          (key.startsWith("scratchpad.") &&
            (message.includes("KONE_SCRATCHPADS_UNAVAILABLE") ||
              message.includes("Unknown request tag: kone.scratchpads"))) ||
          (key.startsWith("studio.") &&
            (message.includes("KONE_STUDIO_UNAVAILABLE") ||
              message.includes("Unknown request tag: kone.studio"))) ||
          (key.startsWith("presets.") &&
            (message.includes("KONE_PRESETS_UNAVAILABLE") ||
              message.includes("Unknown request tag: kone.presets")));
        if (additiveFallbackPath && missingAdditive) {
          return original(...args);
        }
        throw error;
      };
      if (additiveFallbackPath) {
        return Promise.resolve()
          .then(() => override(...args))
          .catch(fallbackWhenAdditiveMissing);
      }
      return override(...args);
    }) as T;
  }
  if (!isMethodContainer(source)) return source;
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    wrapped[key] = wrapAgentMethods(value, [...path, key]);
  }
  // SAFETY: every property is recursively preserved with the same shape.
  return wrapped as T;
}

api.agent = wrapAgentMethods(api.agent);
api.roster = wrapAgentMethods(api.roster, ["roster"]);
api.scratchpad = wrapAgentMethods(api.scratchpad, ["scratchpad"]);
api.studio = wrapAgentMethods(api.studio, ["studio"]);
api.presets = wrapAgentMethods(api.presets, ["presets"]);

const exposedApi = {
  ...api,
  installAgentOverride: (path: string, method: (...args: never[]) => unknown): void => {
    if (!path || typeof method !== "function") return;
    // SAFETY: contextBridge proxies callable arguments across the isolated
    // world; the dispatch wrapper supplies the runtime argument list.
    agentOverrides.set(path, method as AgentOverride);
  },
};

// oxlint-enable anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening
contextBridge.exposeInMainWorld("koneDesktop", exposedApi);
