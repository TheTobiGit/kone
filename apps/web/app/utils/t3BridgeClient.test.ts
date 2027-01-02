import { describe, expect, test } from "bun:test";

import type { KonePresetsApi, KoneScratchpadApi, KoneStudioApi } from "~/types/desktop";
import { browserPresetFallback } from "./presetLocalStore";
import { createT3KoneAgentApiParts } from "./t3BridgeClient";

describe("createT3KoneAgentApiParts scratchpads", () => {
  test("falls back to the local scratchpad surface when stock T3 lacks the additive RPCs", async () => {
    const originalFetch = globalThis.fetch;
    const fallbackCalls: string[] = [];
    const fallback: KoneScratchpadApi = {
      list: async () => {
        fallbackCalls.push("list");
        return [];
      },
      save: async () => {
        fallbackCalls.push("save");
        return { savedAt: 1, revision: 1 };
      },
      delete: async () => {
        fallbackCalls.push("delete");
      },
    };
    // SAFETY: the test double implements fetch's exact call shape; narrowing it
    // to typeof fetch only exposes the standard global type expected by callers.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      // SAFETY: this test owns every request body it parses below; only the
      // daemon method field is needed to shape the additive-unavailable error.
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      return new Response(JSON.stringify({
        ok: false,
        error: `T3 RPC failed: Unknown request tag: kone.scratchpads for ${body.method ?? "unknown"}`,
      }), { status: 500 });
    }) as typeof fetch;

    try {
      const parts = createT3KoneAgentApiParts(
        undefined,
        { url: "http://127.0.0.1:9", token: "test" },
        undefined,
        fallback,
      );
      expect(await parts.scratchpad.list({ projectPath: "/repo" })).toEqual([]);
      expect(await parts.scratchpad.save({
        scratchpadId: "pad-1",
        projectPath: "/repo",
        title: "Scratchpad",
        body: "local",
      })).toEqual({ savedAt: 1, revision: 1 });
      await parts.scratchpad.delete({ scratchpadId: "pad-1", projectPath: "/repo" });
      expect(fallbackCalls).toEqual(["list", "save", "delete"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("createT3KoneAgentApiParts studio", () => {
  test("falls back to the local studio surface when stock T3 lacks the additive RPCs", async () => {
    const originalFetch = globalThis.fetch;
    const fallbackCalls: string[] = [];
    const fallback: KoneStudioApi = {
      load: async () => {
        fallbackCalls.push("load");
        return { version: 2, rows: [], focusedRow: null };
      },
      save: async () => {
        fallbackCalls.push("save");
        return { savedAt: 2 };
      },
    };
    // SAFETY: the test double implements fetch's exact call shape; narrowing it
    // to typeof fetch only exposes the standard global type expected by callers.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      // SAFETY: this test owns every request body it parses below; only the
      // daemon method field is needed to shape the additive-unavailable error.
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      return new Response(JSON.stringify({
        ok: false,
        error: `T3 RPC failed: Unknown request tag: kone.studio for ${body.method ?? "unknown"}`,
      }), { status: 500 });
    }) as typeof fetch;

    try {
      const parts = createT3KoneAgentApiParts(
        undefined,
        { url: "http://127.0.0.1:9", token: "test" },
        undefined,
        undefined,
        fallback,
      );
      expect(await parts.studio.load()).toEqual({ version: 2, rows: [], focusedRow: null });
      expect(await parts.studio.save({
        layout: { version: 2, rows: [], focusedRow: null },
      })).toEqual({ savedAt: 2 });
      expect(fallbackCalls).toEqual(["load", "save"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("createT3KoneAgentApiParts presets", () => {
  test("falls back to the local preset surface when stock T3 lacks the additive RPCs", async () => {
    const originalFetch = globalThis.fetch;
    const fallbackCalls: string[] = [];
    const fallback: KonePresetsApi = {
      list: async () => {
        fallbackCalls.push("list");
        return [];
      },
      create: async () => {
        fallbackCalls.push("create");
        return null;
      },
      update: async () => {
        fallbackCalls.push("update");
        return null;
      },
      delete: async () => {
        fallbackCalls.push("delete");
        return true;
      },
      nativeList: async () => {
        fallbackCalls.push("nativeList");
        return [];
      },
      nativeConfig: async () => {
        fallbackCalls.push("nativeConfig");
        return null;
      },
      modelPreferences: async () => {
        fallbackCalls.push("modelPreferences");
        return [];
      },
      saveModelPreferences: async () => {
        fallbackCalls.push("saveModelPreferences");
        return [];
      },
    };
    // SAFETY: the test double implements fetch's exact call shape; narrowing it
    // to typeof fetch only exposes the standard global type expected by callers.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      // SAFETY: this test owns every request body it parses below; only the
      // daemon method field is needed to shape the additive-unavailable error.
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      return new Response(JSON.stringify({
        ok: false,
        error: `T3 RPC failed: Unknown request tag: kone.presets for ${body.method ?? "unknown"}`,
      }), { status: 500 });
    }) as typeof fetch;

    try {
      const parts = createT3KoneAgentApiParts(
        undefined,
        { url: "http://127.0.0.1:9", token: "test" },
        undefined,
        undefined,
        undefined,
        fallback,
      );
      await parts.presets.list();
      await parts.presets.create({ name: "Worker" });
      await parts.presets.update({ presetId: "preset-1", patch: { instructions: null } });
      await parts.presets.delete({ presetId: "preset-1" });
      await parts.presets.nativeList();
      await parts.presets.nativeConfig({ presetId: "builtin-worker", patch: { enabled: false } });
      await parts.presets.modelPreferences();
      await parts.presets.saveModelPreferences({ preferences: [] });
      expect(fallbackCalls).toEqual([
        "list",
        "create",
        "update",
        "delete",
        "nativeList",
        "nativeConfig",
        "modelPreferences",
        "saveModelPreferences",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("browserPresetFallback", () => {
  test("keeps built-in model rules and refuses unknown native presets", async () => {
    const model = { provider: "codex" as const, model: "showcase" };
    const saved = await browserPresetFallback.saveModelPreferences({
      preferences: [{ kind: "custom-kind", label: "Custom", hint: "", model, effort: null, enabled: true }],
    });
    expect(saved?.length).toBe(9);
    expect(saved?.[0]?.kind).toBe("custom-kind");
    expect(saved?.some((row) => row.kind === "quick-fix")).toBe(true);
    expect(await browserPresetFallback.nativeConfig({ presetId: "custom-native", patch: { enabled: false } })).toBeNull();
    const native = await browserPresetFallback.nativeConfig({ presetId: "builtin-worker", patch: { enabled: false } });
    expect(native?.enabled).toBe(false);
    expect((await browserPresetFallback.nativeList()).length).toBe(5);
  });
});

describe("createT3KoneAgentApiParts provider settings", () => {
  function harness(canonicalRead: Record<string, { binaryPath: string; homeDir: string; enabled: boolean; hiddenModels?: string[]; env?: { name: string; value: string }[] }>) {
    const daemonCalls: { method: string; args: unknown[] }[] = [];
    const legacyCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    // SAFETY: the test double implements fetch's exact call shape; narrowing it
    // to typeof fetch only exposes the standard global type expected by callers.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      // SAFETY: this test owns every request body it parses below; the daemon
      // method and args fields shape the canned response per call.
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; args?: unknown[] };
      daemonCalls.push({ method: body.method ?? "", args: body.args ?? [] });
      if (body.method === "agent.providerSettings.read") {
        return new Response(JSON.stringify({ ok: true, result: canonicalRead }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 });
    }) as typeof fetch;
    const fallback = {
      getSettingsSnapshot: async () => {
        legacyCalls.push("getSettingsSnapshot");
        return {
          revision: 3,
          legacyImportPending: false,
          settings: {
            codex: { binaryPath: "/legacy/codex", hiddenModels: ["gpt-5"], showInPicker: true },
            droid: { enabled: false },
          },
        };
      },
      patchSettings: async () => {
        legacyCalls.push("patchSettings");
        return { revision: 4, legacyImportPending: false, settings: {} };
      },
    };
    return { daemonCalls, legacyCalls, fallback, restore: () => { globalThis.fetch = originalFetch; } };
  }

  test("merges canonical trio over the legacy store in snapshots", async () => {
    const h = harness({ codex: { binaryPath: "/canonical/codex", homeDir: "/canon/home", enabled: false, hiddenModels: ["gpt-5-canon"], env: [] } });
    try {
      // SAFETY: the partial fallback double covers exactly the provider-settings
      // surface under test; the merge only reads those methods off it.
      const parts = createT3KoneAgentApiParts(h.fallback as never, { url: "http://127.0.0.1:9", token: "test" });
      const snapshot = await parts.api.getSettingsSnapshot();
      expect(snapshot.settings.codex?.binaryPath).toBe("/canonical/codex");
      expect(snapshot.settings.codex?.homeDir).toBe("/canon/home");
      expect(snapshot.settings.codex?.enabled).toBe(false);
      // hiddenModels is canonical too: the server array shadows the legacy one.
      expect(snapshot.settings.codex?.hiddenModels).toEqual(["gpt-5-canon"]);
      // kone-only fields merge through from the legacy store underneath.
      expect(snapshot.settings.codex?.showInPicker).toBe(true);
      // providers with no canonical instance keep their legacy values.
      expect(snapshot.settings.droid?.enabled).toBe(false);
    } finally {
      h.restore();
    }
  });

  test("patchSettings splits the canonical trio from kone-only fields", async () => {
    const h = harness({});
    try {
      // SAFETY: same partial-double reasoning as the merge test above.
      const parts = createT3KoneAgentApiParts(h.fallback as never, { url: "http://127.0.0.1:9", token: "test" });
      await parts.api.patchSettings("codex", { binaryPath: "/new/codex", enabled: true, hiddenModels: ["x"], showInPicker: false });
      const write = h.daemonCalls.find((call) => call.method === "agent.providerSettings.patch");
      expect(write?.args).toEqual(["codex", { binaryPath: "/new/codex", enabled: true, hiddenModels: ["x"] }]);
      // only the kone-only remainder reaches the legacy store.
      expect(h.legacyCalls).toContain("patchSettings");
    } finally {
      h.restore();
    }
  });

  test("non-canonical providers write only to the legacy store", async () => {
    const h = harness({});
    try {
      // SAFETY: same partial-double reasoning as the merge test above.
      const parts = createT3KoneAgentApiParts(h.fallback as never, { url: "http://127.0.0.1:9", token: "test" });
      await parts.api.patchSettings("droid", { enabled: false });
      expect(h.daemonCalls.some((call) => call.method === "agent.providerSettings.patch")).toBe(false);
      expect(h.legacyCalls).toContain("patchSettings");
    } finally {
      h.restore();
    }
  });
});

