import { desktopBridge } from "~/utils/desktopBridge";
import { createT3KoneAgentApiParts, type T3BridgeClientOptions } from "~/utils/t3BridgeClient";
import { createT3DpopSession } from "~/utils/t3DpopSession";
import type { KoneAgentApi, KoneDesktopApi, KoneRosterApi, KoneScratchpadApi, KoneStudioApi } from "~/types/desktop";
import {
  deleteLocalScratchpad,
  readLocalScratchpads,
  saveLocalScratchpad,
} from "~/utils/scratchpadLocalStore";
import { readLocalStudioPlane, writeLocalStudioPlane } from "~/utils/studioLocalStore";
import { browserPresetFallback } from "~/utils/presetLocalStore";

// Browser-dev has no Electron roster to fall back to. In the frozen desktop
// shell no fallback is passed here deliberately: the preload dispatcher owns
// fallback there, because these overrides are registered inside its wrappers.
const browserRosterFallback: KoneRosterApi = {
  hydrate: async () => ({ agents: [], bindings: [], selectedAgentId: null }),
  create: async () => null,
  update: async () => null,
  delete: async () => false,
  duplicate: async () => null,
  team: async () => [],
  addToTeam: async () => false,
  removeFromTeam: async () => {},
  bind: async () => null,
  carry: async () => null,
  select: async () => {},
};

// Browser-dev's stock-T3 fallback is the pre-server localStorage pad. Electron
// keeps its original preload implementation instead, through the override seam.
const browserScratchpadFallback: KoneScratchpadApi = {
  list: async ({ projectPath }) => readLocalScratchpads(projectPath),
  save: async (input) => saveLocalScratchpad(input),
  delete: async ({ scratchpadId, projectPath }) => {
    if (projectPath) deleteLocalScratchpad(projectPath, scratchpadId);
  },
};

// Browser-dev's stock-T3 studio fallback is the same localStorage plane the
// composable used before the server-owned arrangement existed. Electron keeps
// its preload store through the override seam instead.
const browserStudioFallback: KoneStudioApi = {
  load: async () => readLocalStudioPlane(),
  save: async ({ layout }) => {
    writeLocalStudioPlane(layout);
    return { savedAt: Date.now() };
  },
};

// Feature-flagged backend seam: with the bridge enabled, the T3-backed agent
// facade replaces only the agent control-plane slice and leaves fs/git/terminal
// and every unmigrated agent domain on the existing desktop/dev bridge.
export default defineNuxtPlugin({
  name: "t3-bridge",
  dependsOn: ["dev-bridge"],
  async setup() {
    const config = useRuntimeConfig();
    if (config.public.koneBackend !== "t3") return;
    const base = desktopBridge();
    let projectAliases: Record<string, string> | undefined;
    try {
      const parsed: unknown = JSON.parse(config.public.t3ProjectAliasesJson || "{}");
      if (parsed && Object.getPrototypeOf(parsed) === Object.prototype) {
        projectAliases = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (value?.constructor === String) projectAliases[key] = String(value);
        }
      }
    } catch {
      projectAliases = undefined;
    }
    const clientOptions: T3BridgeClientOptions = {
      url: config.public.t3BridgeUrl || "http://127.0.0.1:4319",
      token: config.public.t3BridgeToken,
      serverUrl: config.public.t3ServerUrl?.trim() || undefined,
      replayAsCodex: config.public.t3Replay === true,
    };
    const shell = window.koneDesktop;
    const serverUrl = config.public.t3ServerUrl?.trim() || undefined;
    const dpopSession = serverUrl ? createT3DpopSession({ httpBaseUrl: serverUrl }) : undefined;
    if (dpopSession) {
      clientOptions.mintTicket = async () => {
        if (await dpopSession.hasSession().catch(() => false)) return dpopSession.mintTicket();
        throw new Error("T3 pairing required");
      };
      clientOptions.directActive = async () => await dpopSession.hasSession().catch(() => false);
      clientOptions.authorizedFetch = async (path) => {
        if (await dpopSession.hasSession().catch(() => false)) return dpopSession.authorizedFetch(path);
        throw new Error("T3 pairing required");
      };
    }
    if (projectAliases) clientOptions.projectAliases = projectAliases;
    // SAFETY: the dev stand-in exposes only its reach type, while a real shell
    // carries the full agent API; unmigrated methods are passed through when present.
    const {
      api: agent,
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
    } = createT3KoneAgentApiParts(
      base?.agent as KoneAgentApi | undefined,
      clientOptions,
      shell?.installAgentOverride ? undefined : browserRosterFallback,
      shell?.installAgentOverride ? undefined : browserScratchpadFallback,
      shell?.installAgentOverride ? undefined : browserStudioFallback,
      shell?.installAgentOverride ? undefined : browserPresetFallback,
      (base as { github?: never } | null)?.github,
      undefined,
      undefined,
      // In Electron the preload jev surface is the live fallback: the canonical
      // override falls through to it on a stock server. Browser-dev has no
      // client-local jev, so the inert answer is the honest fallback there.
      shell?.installAgentOverride
        ? (base as { jev?: never } | null)?.jev
        : {
            status: async () => ({ configured: false, model: "" }),
            route: async () => ({ agentId: null, confidence: 0, outcome: "unavailable" as const, probabilities: {} }),
          },
    );
    const noop = () => () => {};
    // Browser-dev has no native shell. These surfaces are outside the first T3
    // slice, so the facade installs inert answers there rather than letting a
    // partial `window.koneDesktop` masquerade as the full Electron preload.
    const inert = {
      setTheme: async () => {},
      setAppState: async () => {},
      system: {
        username: async () => null,
        reveal: async () => {},
      },
      jev: {
        status: async () => ({ configured: false, model: "" }),
        route: async () => ({ agentId: null, confidence: 0, outcome: "unavailable", probabilities: {} }),
      },
      studio: {
        load: async () => null,
        save: async () => null,
      },
      roster: browserRosterFallback,
      presets: {
        list: async () => [],
        create: async () => null,
        update: async () => null,
        delete: async () => false,
        nativeList: async () => [],
        nativeConfig: async () => null,
        modelPreferences: async () => [],
        saveModelPreferences: async () => null,
      },
      avatars: {
        fetch: async () => null,
      },
      localImage: {
        grant: async () => null,
      },
      window: {
        minimize: async () => {},
        toggleMaximize: async () => ({ isMaximized: false, isFullscreen: false }),
        close: async () => {},
        setZoom: () => {},
        getState: async () => ({ isMaximized: false, isFullscreen: false }),
        onState: noop,
        onAssistantToggle: noop,
      },
    };
    // SAFETY: the dev-bridge reach type does not name github, but a real
    // fallback surface carries it when present; absent is fine too.
    const mergedGithub = { ...(base as { github?: object } | null)?.github, ...github };
    // SAFETY: browser-dev has no native shell object; the composed object uses
    // real shell/dev-bridge surfaces when present and the explicit inert
    // browser-dev answers above for unmigrated domains.
    const composed = {
      ...inert,
      ...shell,
      ...base,
      platform: shell?.platform ?? "web",
      agent,
      roster,
      scratchpad,
      studio,
      presets,
      jev,
      github: mergedGithub,
      // SAFETY: the nested git.github handle is the same bridged surface as the
      // top-level one — the legacy type carries it in both places.
      git: { ...(base as { git?: object } | null)?.git, ...git, github: mergedGithub as never },
      fs: { ...(base as { fs?: object } | null)?.fs, ...fs },
      canonicalSignIn,
    } as KoneDesktopApi;
    let replaced = false;
    try {
      window.koneDesktop = composed;
      replaced = window.koneDesktop === composed;
    } catch {
      replaced = false;
    }
    if (!replaced) {
      const target = window.koneDesktop;
      if (!target?.installAgentOverride) {
        throw new Error("KONE_BACKEND=t3 requires a desktop shell with the agent override seam");
      }
      for (const [key, method] of Object.entries(overrides)) {
        if (!method) continue;
        // SAFETY: the dotted path carries the method's real contract; the shell
        // registration type is intentionally opaque because every path differs.
        target.installAgentOverride(key, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(historyOverrides)) {
        if (!method) continue;
        // SAFETY: same dotted-path contract as the top-level agent methods.
        target.installAgentOverride(`history.${key}`, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(rosterOverrides)) {
        if (!method) continue;
        // SAFETY: the roster override paths are registered under the roster root.
        target.installAgentOverride(`roster.${key}`, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(scratchpadOverrides)) {
        if (!method) continue;
        // SAFETY: the scratchpad override paths are registered under the scratchpad root.
        target.installAgentOverride(`scratchpad.${key}`, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(studioOverrides)) {
        if (!method) continue;
        // SAFETY: the studio override paths are registered under the studio root.
        target.installAgentOverride(`studio.${key}`, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(presetsOverrides)) {
        if (!method) continue;
        // SAFETY: the preset override paths are registered under the presets root.
        target.installAgentOverride(`presets.${key}`, method as (...args: never[]) => void);
      }
      for (const [key, method] of Object.entries(jevOverrides)) {
        if (!method) continue;
        // SAFETY: the jev override paths are registered under the jev root.
        target.installAgentOverride(`jev.${key}`, method as (...args: never[]) => void);
      }
    }
  },
});
