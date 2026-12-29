import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeTheme, net, protocol, shell } from "electron";
import { z } from "zod";

import { getAgentService, prepareQuitResumeForQuit, registerAgentIpc, shutdownAgents } from "./agent/agent-ipc.js";
import { getConversationStore } from "@kone/agent-core/ConversationStore.js";
import { setUserDataDir } from "@kone/agent-core/userDataDir.js";
import { resolveAppProtocolPath } from "./appProtocol.js";
import { installMainLog } from "./mainLog.js";
import { resolveAttachmentProtocolPath } from "./attachmentProtocol.js";
import { createLocalImageGrants } from "./localImageProtocol.js";
import { serveVisual } from "./visualProtocol.js";
import { isRendererOriginNavigation, parseSafeExternalUrl } from "./lib/safeExternalUrl.js";
import { titleBarOptions } from "./chrome.js";
import { registerFsIpc } from "./modules/fs/fs.js";
import { cancelAllClones, registerGitIpc } from "./modules/git/index.js";
import { registerSystemIpc } from "./modules/system/system.js";
import { registerStudioIpc } from "./modules/studio/index.js";
import { registerRosterIpc } from "./modules/roster/index.js";
import { registerAvatarsIpc } from "./modules/avatars/index.js";
import { registerPresetsIpc } from "./modules/presets/index.js";
import { registerAppStateIpc } from "./modules/appState/index.js";
import { registerScratchpadIpc } from "./modules/scratchpad/index.js";
import { registerJevIpc } from "./modules/jev/index.js";
import { registerTerminalIpc, shutdownTerminals } from "./modules/terminal/index.js";
import {
  bindWindowChromeEvents,
  registerWindowControlsIpc,
} from "./windowControls.js";
import {
  createRendererRecoveryGate,
  getInitialWindowState,
  manageWindowState,
  RENDERER_RECOVERY_MAX_ATTEMPTS,
  RENDERER_RECOVERY_RELOAD_DELAY_MS,
  RENDERER_RECOVERY_WINDOW_MS,
} from "./windowState.js";

// The agent layer takes its state directory by injection rather than importing
// electron itself, so main resolves it once here — before any store is touched.
// (`userData` is available pre-`whenReady`.)
setUserDataDir(app.getPath("userData"));
// Before anything else can log: what the main process prints is otherwise
// kept nowhere, and a failure in it leaves nothing to read afterwards.
installMainLog({ dir: path.join(app.getPath("userData"), "logs") });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = process.env.KONE_DEV === "1";
const devServerUrl = process.env.KONE_DEV_SERVER_URL ?? "http://localhost:3001";
/** Upper bound for the quit teardown (agent CLIs, terminals, …). If a provider
 *  child refuses to die in time, the app quits anyway — escalation, in the
 */
const QUIT_TEARDOWN_TIMEOUT_MS = 3_000;

// Linux shell identity + sandbox, applied before `app.whenReady()`.
// Chromium caches its portal/WM identity at startup, so this must run at
// module scope — anything async would lose the race and leave the window
// grouped under the hosting binary's name in the taskbar.
function configureLinuxShell(): void {
  if (process.platform !== "linux") return;
  // Deterministic WM_CLASS so the window groups under Kone instead of the
  // hosting Electron binary's name (matters most for run-from-source dev,
  // where the binary is stock Electron). NOTE: no setDesktopName() here —
  // that call registers the app with xdg-desktop-portal, and with no
  // matching .desktop entry installed the portal leaves Chromium's
  // renderer sandbox unable to allocate shared memory (exit 133 on first
  // paint). setDesktopName is only safe alongside installing that entry;
  // kone has no external URL scheme to register, so WM_CLASS alone is the
  // safe subset.
  // NOTE: `--no-sandbox` is deliberately NOT appended here — see
  // scripts/dev.ts `resolveLinuxSandboxArgs` for the rationale (in-process
  // flags arrive too late for the zygote/GPU spawn).
  if (!app.commandLine.hasSwitch("class")) {
    app.commandLine.appendSwitch("class", isDev ? "kone-dev" : "kone");
  }
  // Containers often mount /dev/shm tiny or unreadable; Chromium's renderer
  // then dies on first paint (exit 133, "Unable to access /dev/shm").
  // Detect it up front and fall back to /tmp-backed shared memory.
  // KONE_DISABLE_DEV_SHM=1 forces the fallback (restricted sandboxes where
  // the main-process probe passes but the renderer still fails);
  // KONE_DISABLE_DEV_SHM=0 forces it off.
  const shmOverride = process.env.KONE_DISABLE_DEV_SHM?.trim();
  if (
    !app.commandLine.hasSwitch("disable-dev-shm-usage") &&
    (shmOverride === "1" || (shmOverride !== "0" && !isDevShmUsable()))
  ) {
    console.warn(
      "[main] /dev/shm unusable — falling back to /tmp shared memory " +
        "(KONE_DISABLE_DEV_SHM overrides). For best performance, mount /dev/shm with mode 1777.",
    );
    app.commandLine.appendSwitch("disable-dev-shm-usage");
  }
}

/** True when the renderer's /dev/shm shared-memory mount is writable. */
function isDevShmUsable(): boolean {
  try {
    fs.accessSync("/dev/shm", fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

configureLinuxShell();

// Production Content-Security-Policy for the packaged renderer (app://).
// No "unsafe-eval", no remote scripts: scripts/styles come from the bundle
// itself ("self"/app:), with "unsafe-inline" kept because Nuxt emits inline
// <script>/<style> (theme boot script, Vue SFC styles). Images/fonts may also
// come from attachment:, data:, blob: and https: (avatars, repo logos), and
// from local-image: (files on disk an agent's reply shows, each one vouched
// for by main before the renderer can name it).
// Dev (localhost:3001) intentionally gets no CSP — Vite HMR needs
// unsafe-eval/inline, and the dev warning is silenced via
// ELECTRON_DISABLE_SECURITY_WARNINGS in scripts/dev.ts instead.
const PROD_CSP = [
  "default-src 'self' app:",
  "script-src 'self' app: 'unsafe-inline'",
  "style-src 'self' app: 'unsafe-inline' https:",
  "img-src 'self' app: attachment: local-image: data: blob: https:",
  "font-src 'self' app: data: https:",
  "connect-src 'self' app: attachment: https:",
  "media-src 'self' app: attachment: data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self' app:",
  "form-action 'none'",
  // Agents' visuals, and nothing else: each runs sandboxed on its own scheme.
  "frame-src kone-visual:",
].join("; ");

let mainWindow: BrowserWindow | null = null;

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: "attachment",
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    // Images only: no fetch or CORS privileges, so a granted file can be
    // shown in an <img> but its bytes can't be read back by script.
    scheme: "local-image",
    privileges: {
      secure: true,
      standard: true,
    },
  },
  {
    // Standard and secure so a visual gets a real URL to resolve against and a
    // secure context for the APIs that need one; no fetch or CORS privileges,
    // since nothing is ever meant to read a visual but the frame showing it.
    scheme: "kone-visual",
    privileges: {
      secure: true,
      standard: true,
    },
  },
]);

function getResourcesPath(...segments: string[]) {
  if (isDev) {
    return path.resolve(__dirname, "..", "..", "..", ...segments);
  }

  return path.join(process.resourcesPath, ...segments);
}

function getRendererPath() {
  return getResourcesPath("renderer");
}

// Packaged builds carry the icon in the bundle itself (electron-builder writes
// it from `build.mac.icon` / `build.linux.icon`), so only a run from source
// needs to set one — otherwise dev shows Electron's own logo in the dock and
// the alt-tab switcher, which makes it hard to tell kone from any other
// Electron app you have open.
function getDevIconPath() {
  return isDev ? path.resolve(__dirname, "..", "icons", "icon.png") : null;
}

function registerAppProtocol() {
  const rendererRoot = getRendererPath();

  protocol.handle("app", async (request) => {
    const filePath = resolveAppProtocolPath(rendererRoot, request.url);

    if (filePath === null) {
      // 404 instead of fetching: a request we cannot prove resolves inside the
      // renderer must not be served.
      return new Response("Not found", { status: 404 });
    }

    const res = await net.fetch(pathToFileURL(filePath).toString());
    // Serve every renderer file with the production CSP.
    const headers = new Headers(res.headers);
    if (!headers.has("Content-Security-Policy")) {
      headers.set("Content-Security-Policy", PROD_CSP);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });
}

function registerAttachmentProtocol() {
  protocol.handle("attachment", async (request) => {
    const filePath = await resolveAttachmentProtocolPath(request.url);

    if (filePath === null) {
      return new Response("Not found", { status: 404 });
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });
}

const LocalImageGrantInput = z.object({
  path: z.string(),
  threadId: z.string().nullish(),
});
type LocalImageGrantInput = z.infer<typeof LocalImageGrantInput>;

function registerLocalImageProtocol() {
  const localImageGrants = createLocalImageGrants({
    threadCwd: (threadId) => {
      const store = getConversationStore();
      return store.threadWorkspace(threadId)?.worktreePath ?? store.threadProjectPath(threadId);
    },
  });

  protocol.handle("local-image", async (request) => {
    const filePath = await localImageGrants.resolve(request.url);

    if (filePath === null) {
      return new Response("Not found", { status: 404 });
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });

  ipcMain.handle("local-image:grant", async (_event, input: LocalImageGrantInput) => {
    // The type is the renderer's promise; the parse is what holds it to it.
    const parsed = LocalImageGrantInput.safeParse(input);
    if (!parsed.success) return null;
    const url = await localImageGrants.grant(parsed.data.path, parsed.data.threadId);
    return url === null ? null : { url };
  });
}

function registerVisualProtocol() {
  protocol.handle("kone-visual", (request) => serveVisual(request.url));
}

// One kone at a time. A second launch must not open a fresh process: every
// fresh process runs the conversation store's recovery pass on its first DB
// open, which seals the first instance's live turns as orphaned
// (ConversationStore.handle → sealOrphanedTurns) — the second window would
// quietly kill the first's sessions. The loser quits immediately; the winner
// focuses the existing window instead (second-instance below).
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function registerIpc() {
  ipcMain.handle("t3:websocket-ticket", async () => {
    const serverUrl = process.env.KONE_T3_SERVER_URL?.trim();
    const token = process.env.KONE_BACKEND === "t3" ? process.env.KONE_T3_DIRECT_TOKEN?.trim() : "";
    if (!serverUrl || !token) return null;
    const response = await net.fetch(new URL("/api/auth/websocket-ticket/rpc", serverUrl).toString(), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`T3 websocket ticket mint failed (${response.status})`);
    // SAFETY: T3 owns the ticket endpoint response shape `{ ticket, expiresAt }`.
    const body = await response.json() as { ticket?: unknown };
    const ticket = body.ticket?.constructor === String ? String(body.ticket) : "";
    return ticket || null;
  });

  // Directory browsing for the in-app folder picker.
  registerFsIpc();

  // Git inspection (recognize repos, read status / branches / commits).
  registerGitIpc();

  // Host-machine facts (the signed-in account's username, …).
  registerSystemIpc();

  // Agent layer: discover the user's installed agent CLIs and drive them
  // (Codex first). Streams runtime events on the "agent:event" channel.
  registerAgentIpc();

  // Integrated terminal: node-pty shells, streamed on "terminal:event".
  registerTerminalIpc();

  // Per-project scratchpad documents (markdown notes).
  registerScratchpadIpc();

  // Jev: the router that picks which agent answers a request.
  registerJevIpc();

  // The studio plane: one row of panes per project (order, kinds, widths, focus).
  registerStudioIpc();

  // The roster: the agents you can hand work to, and each project's team.
  registerRosterIpc();

  // Preset sub-agents: reusable definitions a spawn is cut from.
  registerPresetsIpc();

  // What the renderer knows about itself and the main process does not — the
  // resolved agent roster and the thread strip's settings — mirrored so the
  // agent gateway can read the app the user is actually looking at.
  registerAppStateIpc();

  // Pictures for agents: one network read the renderer isn't allowed to do.
  registerAvatarsIpc();

  // Window chrome: minimize/maximize/close for the renderer's caption buttons.
  registerWindowControlsIpc(() => mainWindow);
}

async function createWindow() {
  const windowState = getInitialWindowState();
  // Windows and Linux take the icon per-window; macOS takes it on the dock.
  const devIcon = getDevIconPath();

  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    width: windowState.width,
    height: windowState.height,
    x: windowState.x,
    y: windowState.y,
    minWidth: 960,
    minHeight: 640,
    show: false,
    ...titleBarOptions(process.platform),
    title: "Kone",
    // Created before the renderer paints — give the frame the scheme-correct
    // ground so a fresh window never flashes the opposite theme.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#070708" : "#f6f5f3",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Boot unthrottled: the window starts hidden (show: false) and Chromium
      // throttles hidden renderers (timers coalesce, rAF stops), which stalls
      // first paint. Re-enabled on first reveal below so a hidden or
      // minimized window goes back to being cheap after it has shown once.
      backgroundThrottling: false,
    },
  };
  if (devIcon && process.platform !== "darwin") windowOptions.icon = devIcon;

  mainWindow = new BrowserWindow(windowOptions);

  // Remember size / position between launches.
  if (windowState.isMaximized) {
    mainWindow.maximize();
  }
  // Pass persistEnabled: when restore centered the window because the saved
  // coordinates sat on an unplugged display, close must not rewrite those
  // coordinates until the user actually moves the window — otherwise plugging
  // the monitor back in can never restore the original placement.
  manageWindowState(mainWindow, { persistEnabled: windowState.persistEnabled });

  // Push maximize/fullscreen transitions to the renderer's caption buttons.
  bindWindowChromeEvents(mainWindow);

  // Renderer crash (usually V8 OOM on long sessions) recovery: reload after a
  // short delay, bounded to 3 attempts per rolling 60s window (gate in
  // windowState.ts) so a renderer that dies on boot cannot reload-loop. The
  // agent layer and terminal PTYs live in this process and survive the
  // renderer's death, so a reload rehydrates the UI from state that never
  // died — no user action needed.
  const win = mainWindow;
  const rendererRecovery = createRendererRecoveryGate();
  win.webContents.on("render-process-gone", (_event, details) => {
    const recoverable =
      details.reason === "crashed" ||
      details.reason === "oom" ||
      details.reason === "abnormal-exit";
    const recovering =
      recoverable &&
      !win.isDestroyed() &&
      rendererRecovery.requestRecovery(Date.now());

    console.warn(
      `[main] renderer process gone (reason: ${details.reason}, exitCode: ${details.exitCode})` +
        (recovering
          ? ` — reloading in ${RENDERER_RECOVERY_RELOAD_DELAY_MS}ms` +
            ` (at most ${RENDERER_RECOVERY_MAX_ATTEMPTS} attempts per ${RENDERER_RECOVERY_WINDOW_MS}ms)`
          : recoverable
            ? " — recovery exhausted for this window, not reloading"
            : " — not a recoverable crash"),
    );
    if (!recovering) return;

    setTimeout(() => {
      if (!win.isDestroyed()) {
        void win.webContents.reload();
      }
    }, RENDERER_RECOVERY_RELOAD_DELAY_MS);
  });

  // First reveal once both `ready-to-show` and the page load have fired
  // (ready-to-show can fire before the renderer has actually painted on some
  // compositors; holding for the load event means the first frame is real
  // paint — a failed load still counts, so the window never stays hidden).
  // Hands the window back to normal
  // hidden-window throttling (see backgroundThrottling above), shows it,
  // and warms the agent layer a beat after first paint — not at IPC
  // registration. Registration runs before the window exists, so firing the
  // four CLI probes (`codex --version`, …) plus the app-server handshake
  // there made them compete with window creation and the renderer's first
  // frame for CPU and process slots, slowing first paint. Warming after show
  // leaves first paint and hydration the machine to themselves; the ~250ms
  // beat guarantees this no longer runs mid-paint. Fire-and-forget: `warm()`
  // dedupes and never rejects, and the renderer's own warmup
  // (`agent:surface` → `agent:warm`) coalesces onto this run, so nothing
  // waits on the send path.
  const loaded = Promise.race([
    once(mainWindow.webContents, "did-finish-load"),
    once(mainWindow.webContents, "did-fail-load"),
  ]);
  void Promise.all([once(mainWindow, "ready-to-show"), loaded]).then(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.setBackgroundThrottling(true);
    mainWindow.show();
    setTimeout(() => {
      void getAgentService().warm().catch(() => {});
    }, 250);
  });

  // Window-open and in-window navigations must use the same http(s)-only gate
  // as github.open. will-navigate also has to let the renderer's own origin
  // (dev server or app://) through so the initial loadURL and client routes
  // still work, while anything else is kept out of the BrowserWindow.
  const applicationUrl = isDev ? devServerUrl : "app://./";

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const externalUrl = parseSafeExternalUrl(url);
    if (externalUrl) void shell.openExternal(externalUrl);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isRendererOriginNavigation(applicationUrl, url)) return;
    event.preventDefault();
    const externalUrl = parseSafeExternalUrl(url);
    if (externalUrl) void shell.openExternal(externalUrl);
  });

  // An agent's visual stays the visual it was shown as: a frame on the visual
  // scheme that tries to go anywhere else is stopped, whatever the CSP in
  // force (dev has none). Links the reader clicks reach the browser through
  // the frame's own message, not by navigating.
  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return;
    if (event.frame?.url.startsWith("kone-visual:") && !event.url.startsWith("kone-visual:")) event.preventDefault();
  });

  if (isDev) {
    // A failed dev load (server not up yet, renderer died mid-load) must log,
    // not reject into an unhandled promise from the whenReady chain.
    try {
      await mainWindow.loadURL(devServerUrl);
    } catch (err) {
      console.error(`[main] failed to load dev renderer at ${devServerUrl}:`, err);
      return;
    }
    mainWindow.webContents.openDevTools({ mode: "detach" });
    return;
  }

  // Load the root path (not "/index.html") so Nuxt's client router matches the
  // home route. The app:// handler maps "/" to the index.html file on disk;
  // pointing the router at "/index.html" makes it 404 against its own routes.
  try {
    await mainWindow.loadURL("app://./");
  } catch (err) {
    console.error("[main] failed to load packaged renderer:", err);
  }
}

if (gotSingleInstanceLock) {
  // A second launch (or dock click on macOS while running) focuses the
  // existing window instead of starting a second instance.
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else {
      // All windows closed but the app still running (macOS convention) — the
      // launcher asked us to open again, so recreate the window.
      void createWindow();
    }
  });

  app.whenReady().then(async () => {
    // macOS keeps its global menu bar; everywhere else the default menu has
    // no home, so remove it once for the whole app.
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    if (!isDev) {
      registerAppProtocol();
    }
    registerAttachmentProtocol();
    registerLocalImageProtocol();
    registerVisualProtocol();

    const devIcon = getDevIconPath();
    if (devIcon) {
      app.dock?.setIcon(devIcon);
    }

    registerIpc();
    await createWindow();

    globalShortcut.register("CommandOrControl+E", () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send("assistant:toggle");
    });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow();
      }
    });
  });

  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  // Quit path: don't leave `git clone` processes running (each would keep a
  // half-written folder behind), and don't orphan agent CLI subprocesses or
  // terminal PTY shells. Every in-flight clone — one per window — must be
  // aborted, so this is the all-clones sweep, not a single slot. before-quit is the only hook that can
  // await: preventDefault, run the teardown, then quit again. A hard timeout
  // stops the app even if a provider child refuses to die. Re-entry guard: the
  // app.quit() below fires before-quit again, which must pass straight through.
  let teardownStarted = false;
  app.on("before-quit", (event) => {
    if (teardownStarted) return;
    event.preventDefault();
    teardownStarted = true;
    cancelAllClones();
    void (async () => {
      // Durable quit-resume first: snapshot genuinely in-flight turns to disk
      // so the next launch can continue them, then interrupt those turns. The
      // record must be durable before the process starts dying; a failed write
      // falls back to a plain interrupt-and-quit inside. Bounded by the same
      // hard stop as the teardown below.
      try {
        await prepareQuitResumeForQuit();
      } catch (err) {
        console.error("[main] quit-resume prepare failed:", err);
      }
      const teardown = Promise.allSettled([shutdownAgents(), shutdownTerminals()]);
      const hardStop = new Promise<void>((resolve) =>
        setTimeout(resolve, QUIT_TEARDOWN_TIMEOUT_MS),
      );
      await Promise.race([teardown, hardStop]);
    })().finally(() => app.quit());
  });
}

console.log(
  isDev
    ? `Kone desktop dev shell (renderer: ${devServerUrl})`
    : "Kone desktop shell",
);
