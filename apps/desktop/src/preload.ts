import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from "electron";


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
import type { JevRouteInput, JevRouteResult, JevStatus } from "./modules/jev/index.js";
import type { AvatarFetchInput, AvatarFetchResult } from "./modules/avatars/index.js";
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
    // Server-owned in canonical mode: wrap-target stubs only, never executed
    // while the T3 bridge is active.
    listDir: (): Promise<never> => Promise.reject(new Error("file browsing moved server-side")),
    listProjectDir: (): Promise<never> => Promise.reject(new Error("project files moved server-side")),
    readProjectFile: (): Promise<never> => Promise.reject(new Error("project files moved server-side")),
    writeProjectFile: (): Promise<never> => Promise.reject(new Error("project files moved server-side")),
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
    // The control plane is server-owned in canonical mode. These methods are
    // wrap-target stubs for the override seam: bridged implementations install
    // over them, and anything still uncovered fails loudly rather than silently
    // drifting onto legacy behavior.
    surface: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    warm: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    discover: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    onProvidersChanged: (): (() => void) => () => {},
    onModelsChanged: (): (() => void) => () => {},
    models: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    getSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    setSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    patchSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    patchGlobalSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    checkProviderBinary: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    refreshModels: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    checkProvider: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    getSettingsSnapshot: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    importLegacySettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    onSettingsChanged: (): (() => void) => () => {},
    maintenance: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    updateProvider: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    startSession: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    cancelWorkspace: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    uploadAttachment: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    discardAttachment: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    getAttachmentUrl: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    getAttachmentPath: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    showAttachmentInFolder: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    readVisualSource: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    sendTurn: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    compactThread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    createSideChat: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    createHandoff: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    handIn: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    forkThreadAtBlock: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    rewindConversationOnly: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    interrupt: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    stop: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    stopChain: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    stopSession: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    respond: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    respondUserInput: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    stopSubagent: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    steerSubagent: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    inboxList: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    inboxHistory: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    boardsList: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    taskList: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    queuedTurns: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    cancelQueuedTurn: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    reorderQueuedTurns: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    editQueuedTurn: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    sendQueuedTurnNow: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    steerTurn: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    interruptStepWaitNow: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    turnCheckpoints: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    previewTurnCheckpoint: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    revertTurnCheckpoint: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    spawnChildren: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    spawnChildrenPage: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    setThreadSelection: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    setPendingSelection: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    providerModelOptions: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    setProviderModelOptions: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    renameThread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    regenerateThreadTitle: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    linkThreadPullRequest: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    unlinkThreadPullRequest: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    threadPullRequestLink: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    getProjectScript: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    setProjectScript: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    worktreeSetup: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    moveThreadToWorktree: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    pickExportPath: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    exportThread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    onEvent: (): (() => void) => () => {},
    history: {
      latest: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      thread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      compactions: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      turnTraces: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      continuationsFromSource: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      handInsForThread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      modelChangesForThread: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      threadPage: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      list: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      search: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      archive: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      remove: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      setPinned: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      listThreadReferences: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      attachThreadReference: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      detachThreadReference: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      setDone: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      setVisited: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      profileStats: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    },
    usage: {
      report: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    },
    quota: {
      detect: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      fetch: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    },
    inventory: {
      scan: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      readSkill: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
    },
    skills: {
      listInvokable: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      readState: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      writeState: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      readInternalSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      writeInternalSettings: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      setSkillInternalState: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      setPluginInternalState: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      editFrontmatter: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
      remove: (): Promise<never> => Promise.reject(new Error("agent control plane moved server-side")),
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
  scratchpad: {
    // Server-owned in canonical mode: these stubs exist only as override-seam
    // wrap targets and never execute while the T3 bridge is active.
    list: (): Promise<never> => Promise.reject(new Error("scratchpad storage moved server-side")),
    save: (): Promise<never> => Promise.reject(new Error("scratchpad storage moved server-side")),
    delete: (): Promise<never> => Promise.reject(new Error("scratchpad storage moved server-side")),
  },
  jev: {
    status: (): Promise<JevStatus> => ipcRenderer.invoke("jev:status"),
    route: (input: JevRouteInput): Promise<JevRouteResult> =>
      ipcRenderer.invoke("jev:route", input),
  },
  studio: {
    // Server-owned in canonical mode: wrap-target stubs only, never executed
    // while the T3 bridge is active.
    load: (): Promise<never> => Promise.reject(new Error("studio layout moved server-side")),
    save: (): Promise<never> => Promise.reject(new Error("studio layout moved server-side")),
  },
  roster: {
    // Server-owned in canonical mode: wrap-target stubs only, never executed
    // while the T3 bridge is active.
    hydrate: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    create: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    update: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    delete: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    duplicate: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    team: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    addToTeam: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    removeFromTeam: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    bind: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    carry: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
    select: (): Promise<never> => Promise.reject(new Error("roster moved server-side")),
  },
  presets: {
    // Server-owned in canonical mode: wrap-target stubs only, never executed
    // while the T3 bridge is active.
    list: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    create: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    update: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    delete: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    nativeList: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    nativeConfig: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    modelPreferences: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
    saveModelPreferences: (): Promise<never> => Promise.reject(new Error("presets moved server-side")),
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
