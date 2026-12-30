import { expect, test } from "bun:test";

import { T3KoneBackend } from "./koneBackend.js";

type Wire = any;

const project = { id: "project-1", workspaceRoot: "/repo" };
const now = new Date().toISOString();
const parent = {
  id: "11111111-1111-4111-8111-111111111111",
  projectId: project.id,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "showcase" },
  createdAt: now,
  updatedAt: now,
  lineage: {},
};
const child = {
  ...parent,
  id: "22222222-2222-4222-8222-222222222222",
  title: "Auth contract",
  lineage: { relationshipToParent: "subagent", parentThreadId: parent.id },
  status: "completed",
  latestRunId: "run-1",
};
const terms = {
  name: "Rowan",
  role: "Frontend auth specialist",
  instructions: "Keep components small.",
  scope: "Only auth screens.",
  deliverable: "A patched flow.",
  doneCriteria: "Focused tests pass.",
};

function backendWithContract(): T3KoneBackend {
  const rpc = {
    async call(tag: string, payload: Wire) {
      if (tag === "orchestration.getThreadProjection") {
        const thread = payload.threadId === child.id ? child : parent;
        return { thread, messages: [], visibleTurnItems: [], turnItems: [], subagents: [], runs: [], checkpoints: [] };
      }
      if (tag === "orchestration.getThreadFamily") return { threads: [parent, child] };
      if (tag === "kone.contractsGet") {
        return payload.threadIds.includes(child.id)
          ? [{ threadId: child.id, ...terms, closedAt: 20, closedReason: "delivered" }]
          : [];
      }
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [project], threads: [parent, child], archivedThreads: [] } }]);
      }
      return tag;
    },
  };
  return new T3KoneBackend(rpc, { replayAsCodex: true });
}

test("attaches server-owned contract terms to thread and spawned-child surfaces", async () => {
  const backend = backendWithContract();
  const page = await backend.threadPage(child.id);
  expect(page?.meta.contract).toEqual(terms);
  expect(page?.meta.contractClosed).toEqual({ at: 20, reason: "delivered" });

  const children = await backend.spawnChildren(parent.id);
  expect(children[0]?.handOff).toBe("contract");
  expect(children[0]?.agentName).toBe("Rowan");

  const paged = await backend.spawnChildrenPage(parent.id);
  expect(paged.items[0]?.contract).toEqual(terms);
  expect(paged.items[0]?.contractClosed).toEqual({ at: 20, reason: "delivered" });

  const history = await backend.historyList("/repo");
  const historyRow = history.find((row) => row.threadId === child.id);
  expect(historyRow?.contract).toEqual(terms);
  expect(historyRow?.contractClosed).toEqual({ at: 20, reason: "delivered" });
});
