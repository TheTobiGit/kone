import { desktopBridge } from "~/utils/desktopBridge";
import { createT3KoneAgentApiParts, type T3BridgeClientOptions } from "~/utils/t3BridgeClient";
import { createT3DpopSession } from "~/utils/t3DpopSession";
import type { KoneAgentApi, KoneDesktopApi } from "~/types/desktop";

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
    let brokerMint: (() => Promise<string>) | undefined;
    if (shell?.t3DirectConfigured && shell.mintT3WebSocketTicket) {
      brokerMint = async () => {
        const ticket = await shell.mintT3WebSocketTicket?.();
        if (!ticket) throw new Error("T3 websocket ticket broker failed");
        return ticket;
      };
    } else if (!shell && config.public.t3DirectBrokerConfigured) {
      brokerMint = async () => {
        const response = await fetch("/api/kone-t3/websocket-ticket", { method: "POST" });
        if (!response.ok) throw new Error(`T3 websocket ticket broker failed (${response.status})`);
        // SAFETY: the local Nitro broker owns this small `{ ticket }` response contract.
        const body = (await response.json()) as { ticket?: unknown };
        const ticket = body.ticket?.constructor === String ? String(body.ticket) : "";
        if (!ticket) throw new Error("T3 websocket ticket broker response was malformed");
        return ticket;
      };
    }
    if (dpopSession) {
      const paired = await dpopSession.hasSession().catch(() => false);
      if (paired || brokerMint) {
        clientOptions.mintTicket = async () => {
          if (await dpopSession.hasSession().catch(() => false)) return dpopSession.mintTicket();
          if (brokerMint) return brokerMint();
          throw new Error("T3 pairing required");
        };
      }
    }
    if (projectAliases) clientOptions.projectAliases = projectAliases;
    // SAFETY: the dev stand-in exposes only its reach type, while a real shell
    // carries the full agent API; unmigrated methods are passed through when present.
    const { api: agent, overrides, historyOverrides } = createT3KoneAgentApiParts(base?.agent as KoneAgentApi | undefined, clientOptions);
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
      scratchpad: {
        list: async () => [],
        save: async () => null,
        delete: async () => {},
      },
      jev: {
        status: async () => ({ configured: false, model: "" }),
        route: async () => ({ agentId: null, confidence: 0, outcome: "unavailable", probabilities: {} }),
      },
      studio: {
        load: async () => null,
        save: async () => null,
      },
      roster: {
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
      },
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
    // SAFETY: browser-dev has no native shell object; the composed object uses
    // real shell/dev-bridge surfaces when present and the explicit inert
    // browser-dev answers above for unmigrated domains.
    const composed = {
      ...inert,
      ...shell,
      ...base,
      platform: shell?.platform ?? "web",
      agent,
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
    }
  },
});
