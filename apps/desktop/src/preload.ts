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
import type { AvatarFetchInput, AvatarFetchResult } from "./modules/avatars/index.js";
import type { AppearancePush, ThemeMode } from "./modules/system/system.js";
import type { AppStatePush } from "./modules/appState/index.js";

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
    // Server-owned in canonical mode: these stubs exist only as override-seam
    // wrap targets and never execute while the T3 bridge is active.
    detect: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    status: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    diff: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    content: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    files: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    branches: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    branchCompare: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    log: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    remotes: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    repoState: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    commit: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    fetch: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    pull: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    push: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    createBranch: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    deleteBranch: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    checkoutCarrying: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    fastForward: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    setUpstream: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    renameBranch: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    mergeBranch: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    continueOperation: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    abortOperation: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    commitDetail: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    commitDiff: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    stashes: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    stashPush: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    stashApply: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    stashDrop: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    worktrees: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    worktreeAdd: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    worktreeRemove: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    worktreePrune: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    readme: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    identity: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    logo: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    image: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    contributors: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    github: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    clone: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    cancelClone: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    create: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    watchStatus: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    stage: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    unstage: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    discard: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    checkout: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    onCloneProgress: (): (() => void) => () => {},
    generateCommitMessage: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    runStackedAction: (): Promise<never> => Promise.reject(new Error("git moved server-side")),
    onActionProgress: (): (() => void) => () => {},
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
    visualDocumentUrl: (): Promise<never> => Promise.reject(new Error("visuals moved server-side")),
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
    // Server-owned in canonical mode: wrap-target stubs only — the routing
    // credential lives on the server now, so no client-local implementation remains.
    status: (): Promise<never> => Promise.reject(new Error("jev routing moved server-side")),
    route: (): Promise<never> => Promise.reject(new Error("jev routing moved server-side")),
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
