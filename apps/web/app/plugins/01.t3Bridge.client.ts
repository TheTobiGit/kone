import { desktopBridge } from "~/utils/desktopBridge";
import { createT3KoneAgentApi } from "~/utils/t3BridgeClient";
import type { KoneAgentApi, KoneDesktopApi } from "~/types/desktop";

// Feature-flagged backend seam: with the bridge enabled, the T3-backed agent
// facade replaces only the agent control-plane slice and leaves fs/git/terminal
// and every unmigrated agent domain on the existing desktop/dev bridge.
export default defineNuxtPlugin({
  name: "t3-bridge",
  dependsOn: ["dev-bridge"],
  setup() {
    const config = useRuntimeConfig();
    if (config.public.koneBackend !== "t3") return;
    const base = desktopBridge();
    // SAFETY: the dev stand-in exposes only its reach type, while a real shell
    // carries the full agent API; unmigrated methods are passed through when present.
    const agent = createT3KoneAgentApi(base?.agent as KoneAgentApi | undefined, {
      url: config.public.t3BridgeUrl || "http://127.0.0.1:4319",
      token: config.public.t3BridgeToken || "dev-kone-t3-bridge",
    });
    const shell = window.koneDesktop;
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
        onState: noop(),
        onAssistantToggle: noop(),
      },
    };
    // SAFETY: browser-dev has no native shell object; the composed object uses
    // real shell/dev-bridge surfaces when present and the explicit inert
    // browser-dev answers above for unmigrated domains.
    window.koneDesktop = {
      ...inert,
      ...shell,
      ...base,
      platform: shell?.platform ?? "web",
      agent,
    } as KoneDesktopApi;
  },
});
