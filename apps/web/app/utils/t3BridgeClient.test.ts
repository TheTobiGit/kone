import { describe, expect, test } from "bun:test";

import type { KoneScratchpadApi, KoneStudioApi } from "~/types/desktop";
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
