import { describe, expect, it } from "bun:test";
import { formatSpawnResult, isSpawnToolName, parseSpawnRecords, spawnWhy, type SpawnRecord } from "./spawnRecord";

const record: SpawnRecord = { threadId: "child-1", title: "Fix tests", provider: "codex", why: "it's slow" };

describe("spawn results", () => {
  it("round-trips every thread a result recorded, in order", () => {
    const second: SpawnRecord = { ...record, threadId: "child-2", agent: "Ada", agentId: "agent-ada" };
    const text = formatSpawnResult({ spawns: [record, second], summary: "Spawned 2 threads." });
    expect(parseSpawnRecords(text)).toEqual([record, second]);
  });

  it("still reads the bare single record an earlier build wrote", () => {
    const text = JSON.stringify({ ...record, summary: 'Spawned "Fix tests".' });
    expect(parseSpawnRecords(text)).toEqual([record]);
  });

  it("records nothing for a refusal sentence, an empty envelope or no text", () => {
    expect(parseSpawnRecords("1 spawn failed: item 0: No preset.")).toEqual([]);
    expect(parseSpawnRecords(formatSpawnResult({ spawns: [], summary: "none" }))).toEqual([]);
    expect(parseSpawnRecords(undefined)).toEqual([]);
  });
});

describe("canonical server results", () => {
  const canonicalWorker = {
    childThreadId: "thread:child-1",
    title: "Map indexer gaps",
    providerInstanceId: "codex",
    why: "the scan is slow",
    model: "gpt-test",
    presetName: "Scout",
  };

  it("reads a single canonical worker result as one spawn", () => {
    expect(parseSpawnRecords(JSON.stringify(canonicalWorker))).toEqual([
      {
        threadId: "thread:child-1",
        title: "Map indexer gaps",
        provider: "codex",
        why: "the scan is slow",
        model: "gpt-test",
        preset: "Scout",
      },
    ]);
  });

  it("reads canonical delegation and contract names", () => {
    const delegation = { ...canonicalWorker, presetName: null, agentName: "Ada", agentId: "agent-ada" };
    const contract = { ...canonicalWorker, presetName: null, contractor: "Theo", contractorRole: "Reviewer" };
    expect(parseSpawnRecords(JSON.stringify(delegation))[0]?.agent).toBe("Ada");
    expect(parseSpawnRecords(JSON.stringify(delegation))[0]?.agentId).toBe("agent-ada");
    expect(parseSpawnRecords(JSON.stringify(contract))[0]?.contractor).toBe("Theo");
    expect(parseSpawnRecords(JSON.stringify(contract))[0]?.contractorRole).toBe("Reviewer");
  });

  it("reads each opened item of a canonical batch and skips refusals", () => {
    const batch = {
      items: [
        { index: 0, ok: true, result: canonicalWorker, error: null },
        { index: 1, ok: false, result: null, error: { code: "invalid_request", message: "No preset." } },
        { index: 2, ok: true, result: { ...canonicalWorker, childThreadId: "thread:child-2", title: "Second" }, error: null },
      ],
    };
    const records = parseSpawnRecords(JSON.stringify(batch));
    expect(records.map((row) => row.threadId)).toEqual(["thread:child-1", "thread:child-2"]);
  });

  it("records nothing for a canonical result missing its working title", () => {
    const { title: _title, ...untitled } = canonicalWorker;
    expect(parseSpawnRecords(JSON.stringify(untitled))).toEqual([]);
  });
});

describe("canonical transport details", () => {
  const canonicalWorker = {
    childThreadId: "thread:child-1",
    title: "Map indexer gaps",
    providerInstanceId: "codex",
    why: null,
  };

  it("names spawn tools under the canonical MCP namespaces", () => {
    expect(isSpawnToolName("mcp__t3-code__worker_start")).toBe(true);
    expect(isSpawnToolName("mcp__t3_code__worker_start")).toBe(true);
    expect(isSpawnToolName("mcp__t3-code__agent_delegate")).toBe(true);
    expect(isSpawnToolName("mcp__t3-code__agent_followup")).toBe(false);
  });

  it("unwraps the MCP content envelope a provider stores around the result", () => {
    const enveloped = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(canonicalWorker) }],
    });
    expect(parseSpawnRecords(enveloped)).toEqual([
      { threadId: "thread:child-1", title: "Map indexer gaps", provider: "codex", why: null },
    ]);
  });
});

describe("spawnWhy", () => {
  it("keeps the clause after because, without the model's own because or full stop", () => {
    expect(spawnWhy("  Because the suite is slow. ")).toBe("the suite is slow");
    expect(spawnWhy("the suite is slow")).toBe("the suite is slow");
  });

  it("is null when no reason is left", () => {
    expect(spawnWhy(undefined)).toBeNull();
    expect(spawnWhy("  . ")).toBeNull();
  });
});

describe("isSpawnToolName", () => {
  it("names only the tools that open threads", () => {
    expect(isSpawnToolName("worker_start")).toBe(true);
    expect(isSpawnToolName("worker_start_batch")).toBe(true);
    expect(isSpawnToolName("agent_delegate")).toBe(true);
    expect(isSpawnToolName("agent_followup")).toBe(false);
  });

  it("still reads the names results were stored under before the rename", () => {
    expect(isSpawnToolName("agent_spawn")).toBe(true);
    expect(isSpawnToolName("agent_spawn_preset")).toBe(true);
    expect(isSpawnToolName("agent_spawn_batch")).toBe(true);
    expect(isSpawnToolName("agent_ask")).toBe(false);
  });
});
