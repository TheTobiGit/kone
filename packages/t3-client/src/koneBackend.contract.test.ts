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

test("reads server-owned inbox rows and forwards live invalidations", async () => {
  let inboxValues: ((values: Wire[]) => void) | undefined;
  const rpc = {
    async call(tag: string, payload: Wire) {
      if (tag === "kone.inboxList") {
        expect(payload.threadId).toBe(parent.id);
        return [{
          inboxId: "inbox_1",
          kind: "answer",
          urgent: false,
          rings: true,
          state: "unseen",
          uncertainAt: null,
          sender: { kind: "agent", threadId: child.id, relationship: "delegate", messageKind: "answer" },
          body: "yes",
          replyTo: "copy_1",
          answers: { inboxId: "copy_1", excerpt: "can you" },
          createdAt: 1,
          seenAt: null,
          seenVia: null,
          turnId: null,
          ackRequired: false,
        }];
      }
      if (tag === "kone.inboxHistory") {
        expect(payload).toEqual({ threadId: parent.id, limit: 20 });
        return [{ inboxId: "inbox_0", kind: "question", state: "seen", uncertainAt: 2, body: "done" }];
      }
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "kone.inboxSubscribe") inboxValues = onValues;
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });
  const events: Wire[] = [];
  backend.onEvent((event) => events.push(event));

  const waiting = await backend.inboxList(parent.id);
  const seen = await backend.inboxHistory(parent.id, 20);
  expect(waiting[0]?.about).toBeNull();
  expect(waiting[0]?.sender?.relationship).toBe("delegate");
  expect(seen[0]?.uncertain).toBe(true);

  inboxValues?.([{ type: "snapshot", threadId: parent.id }, { type: "changed", threadId: parent.id }]);
  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("thread.inbox-changed");
  expect(events[0]?.threadId).toBe(parent.id);
});

test("reads server-owned crew boards in kone's project-path shape and forwards invalidations", async () => {
  let boardValues: ((values: Wire[]) => void) | undefined;
  const rpc = {
    async call(tag: string, payload: Wire) {
      if (tag === "kone.boardsList") {
        expect(payload).toEqual({ projectId: project.id });
        return [{
          board: {
            boardId: "board_1",
            ownerThreadId: parent.id,
            projectId: project.id,
            title: "Release crew",
            brief: "Coordinate it.",
            revision: 2,
            createdAt: 1,
            updatedAt: 2,
          },
          ownerName: "Owner",
          members: [{ boardId: "board_1", threadId: child.id, name: "Member", access: "rows", grantedByThreadId: parent.id, rulesSeenRevision: 2 }],
          rules: [{ boardId: "board_1", ruleId: "r1", text: "Keep rows current.", version: 1, changedAtRevision: 2, retired: false, updatedAt: 2 }],
          rows: [{ boardId: "board_1", rowId: "w1", item: "Cut candidate", ownerThreadId: child.id, ownerName: "Member", branch: "release", commit: null, state: "building", nextStep: null, revision: 1, updatedAt: 2, updatedByThreadId: child.id }],
        }];
      }
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [project], threads: [parent], archivedThreads: [] } }]);
      }
      if (tag === "kone.boardsSubscribe") boardValues = onValues;
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });
  const events: Wire[] = [];
  backend.onEvent((event) => events.push(event));

  const boards = await backend.boardsList("/repo");
  expect(boards).toHaveLength(1);
  expect(boards[0]?.board.projectPath).toBe("/repo");
  expect(boards[0]?.board.projectId).toBeUndefined();
  expect(boards[0]?.ownerName).toBe("Owner");
  expect(boards[0]?.rows[0]?.ownerName).toBe("Member");

  boardValues?.([{ type: "snapshot", projectId: project.id }, { type: "changed", projectId: project.id, boardId: "board_1", part: "row", threadId: child.id }]);
  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("board.updated");
  expect(events[0]?.projectPath).toBe("/repo");
  expect(events[0]?.part).toBe("row");
  expect(events[0]?.threadId).toBe(child.id);
});

test("bridges server-owned scratchpads through canonical project ids and live saved events", async () => {
  let scratchpadValues: ((values: Wire[]) => void) | undefined;
  const rpcCalls: Array<{ tag: string; payload: Wire }> = [];
  const rpc = {
    async call(tag: string, payload: Wire) {
      rpcCalls.push({ tag, payload });
      if (tag === "kone.scratchpadsList") {
        return [{
          id: "pad-1",
          projectId: project.id,
          title: "Scratchpad",
          body: "server notes",
          createdAt: 10,
          updatedAt: 20,
          sortIndex: 0,
          revision: 2,
        }];
      }
      if (tag === "kone.scratchpadsSave") {
        return payload.expectedRevision === 2
          ? { conflict: 3 }
          : { savedAt: 30, revision: 3 };
      }
      if (tag === "kone.scratchpadsDelete") return true;
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [project], threads: [parent], archivedThreads: [] } }]);
      }
      if (tag === "kone.scratchpadsSubscribe") scratchpadValues = onValues;
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });
  const events: Wire[] = [];
  backend.onEvent((event) => events.push(event));

  const records = await backend.scratchpadList("/repo");
  expect(records).toEqual([{
    id: "pad-1",
    projectPath: "/repo",
    title: "Scratchpad",
    body: "server notes",
    createdAt: 10,
    updatedAt: 20,
    sortIndex: 0,
    revision: 2,
  }]);

  expect(await backend.scratchpadSave({
    scratchpadId: "pad-1",
    projectPath: "/repo",
    title: "Scratchpad",
    body: "updated",
  })).toEqual({ savedAt: 30, revision: 3 });
  expect(await backend.scratchpadSave({
    scratchpadId: "pad-1",
    projectPath: "/repo",
    title: "Scratchpad",
    body: "updated",
    expectedRevision: 2,
  })).toEqual({ conflict: 3 });
  await backend.scratchpadDelete({ scratchpadId: "pad-1" });

  expect(rpcCalls.map((call) => [call.tag, call.payload.projectId])).toEqual([
    ["kone.scratchpadsList", project.id],
    ["kone.scratchpadsSave", project.id],
    ["kone.scratchpadsSave", project.id],
    ["kone.scratchpadsDelete", project.id],
  ]);

  scratchpadValues?.([{
    type: "saved",
    projectId: project.id,
    scratchpadId: "pad-1",
    title: "Scratchpad",
    body: "agent notes",
    revision: 4,
    savedAt: 40,
    writer: { providerInstanceId: "codex", model: "showcase" },
  }]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: "scratchpad.updated",
    scratchpadId: "pad-1",
    projectPath: "/repo",
    body: "agent notes",
    revision: 4,
    savedAt: 40,
    writer: { provider: "codex", model: "showcase" },
  });
});

test("creates the canonical project before a first server-owned scratchpad save", async () => {
  const rpcCalls: Array<{ tag: string; payload: Wire }> = [];
  const rpc = {
    async call(tag: string, payload: Wire) {
      rpcCalls.push({ tag, payload });
      if (tag === "projects.mutate") return { ...project, id: payload.projectId, workspaceRoot: payload.workspaceRoot };
      if (tag === "kone.scratchpadsSave") return { savedAt: 10, revision: 1 };
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [], threads: [], archivedThreads: [] } }]);
      }
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });

  expect(await backend.scratchpadList("/new-repo")).toEqual([]);
  expect(await backend.scratchpadSave({
    scratchpadId: "pad-new",
    projectPath: "/new-repo",
    title: "Scratchpad",
    body: "first note",
  })).toEqual({ savedAt: 10, revision: 1 });

  const mutate = rpcCalls.find((call) => call.tag === "projects.mutate");
  const save = rpcCalls.find((call) => call.tag === "kone.scratchpadsSave");
  expect(mutate?.payload.workspaceRoot).toBe("/new-repo");
  expect(save?.payload.projectId).toBe(mutate?.payload.projectId);
});


test("bridges server-owned studio arrangement through canonical ids while stripping client-local state", async () => {
  let studioValues: ((values: Wire[]) => void) | undefined;
  const rpcCalls: Array<{ tag: string; payload: Wire }> = [];
  const serverRows = [{
    projectId: project.id,
    panes: [
      { id: "pane-thread", kind: "thread", anchor: { kind: "thread", threadId: parent.id }, width: 1 },
      { id: "pane-terminal", kind: "terminal", anchor: { kind: "terminal" }, width: 0 },
      { id: "pane-pad", kind: "scratchpad", anchor: { kind: "scratchpad", scratchpadId: null }, width: 2 },
    ],
  }];
  const rpc = {
    async call(tag: string, payload: Wire) {
      rpcCalls.push({ tag, payload });
      if (tag === "kone.studioGet") {
        return { version: 2, rows: serverRows, revision: 2, updatedAt: 10 };
      }
      if (tag === "kone.studioSave") return { savedAt: 20, revision: 3 };
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [project], threads: [parent], archivedThreads: [] } }]);
      }
      if (tag === "kone.studioSubscribe") studioValues = onValues;
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });
  const events: Wire[] = [];
  backend.onEvent((event) => events.push(event));

  const loaded = await backend.studioLoad();
  expect(loaded).toEqual({
    version: 2,
    focusedRow: null,
    rows: [{
      projectPath: "/repo",
      focusedId: null,
      panes: [
        { id: "pane-thread", kind: "thread", anchor: { kind: "thread", threadId: parent.id }, width: 1 },
        { id: "pane-terminal", kind: "terminal", anchor: { kind: "terminal", terminalId: null }, width: 0 },
        { id: "pane-pad", kind: "scratchpad", anchor: { kind: "scratchpad", scratchpadId: null }, width: 2 },
      ],
    }],
  });

  const saved = await backend.studioSave({
    clientId: "client-a",
    layout: {
      version: 2,
      focusedRow: "/repo",
      rows: [{
        projectPath: "/repo",
        focusedId: "pane-blank",
        panes: [
          { id: "pane-thread", kind: "thread", anchor: { kind: "thread", threadId: parent.id }, width: 1, zen: true },
          { id: "pane-blank", kind: "thread", anchor: { kind: "thread", threadId: null }, width: 0 },
          { id: "pane-terminal", kind: "terminal", anchor: { kind: "terminal", terminalId: "host-pty" }, width: 0 },
          { id: "pane-pad", kind: "scratchpad", anchor: { kind: "scratchpad", scratchpadId: null }, width: 2 },
        ],
      }],
    },
  });
  expect(saved).toEqual({ savedAt: 20 });
  const save = rpcCalls.find((call) => call.tag === "kone.studioSave");
  expect(save?.payload).toEqual({
    rows: serverRows,
    expectedRevision: 2,
    clientId: "client-a",
  });

  studioValues?.([{
    type: "saved",
    layout: { version: 2, rows: serverRows, revision: 3, updatedAt: 20 },
    savedAt: 20,
    clientId: "client-b",
  }]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: "studio.updated",
    revision: 3,
    savedAt: 20,
    clientId: "client-b",
  });
  expect(events[0]?.layout.rows[0]?.projectPath).toBe("/repo");
});

test("bridges server-owned presets and model rules and forwards invalidations", async () => {
  let presetValues: ((values: Wire[]) => void) | undefined;
  const rpcCalls: Array<{ tag: string; payload: Wire }> = [];
  const rpc = {
    async call(tag: string, payload: Wire) {
      rpcCalls.push({ tag, payload });
      if (tag === "kone.presetsList") {
        return {
          presets: [{
            presetId: "preset-1",
            name: "Reviewer",
            instructions: "Read the diff.",
            model: { provider: "codex", model: "showcase" },
            modelFallbacks: [],
            sortOrder: 0,
            createdAt: 10,
            updatedAt: 20,
          }],
          nativeConfigs: [],
          modelPreferences: [],
          revision: 4,
        };
      }
      if (tag === "kone.presetsNativeList") {
        return [{
          presetId: "builtin-worker",
          enabled: false,
          model: null,
          modelFallbacks: null,
          updatedAt: 30,
        }];
      }
      if (tag === "kone.presetsModelPreferences") {
        return [{
          kind: "frontend",
          label: "Frontend work",
          hint: "UI work",
          model: { provider: "codex", model: "showcase" },
          effort: "high",
          enabled: true,
        }];
      }
      if (tag === "kone.presetsSaveModelPreferences") return payload.preferences;
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "kone.presetsSubscribe") presetValues = onValues;
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });
  const events: Wire[] = [];
  backend.onEvent((event) => events.push(event));

  expect(await backend.presetsList()).toEqual([{
    presetId: "preset-1",
    name: "Reviewer",
    instructions: "Read the diff.",
    model: { provider: "codex", model: "showcase" },
    modelFallbacks: [],
    sortOrder: 0,
    createdAt: 10,
    updatedAt: 20,
  }]);
  expect(await backend.presetsNativeList()).toEqual([{
    presetId: "builtin-worker",
    enabled: false,
    model: null,
    modelFallbacks: null,
    updatedAt: 30,
  }]);
  expect(await backend.presetsModelPreferences()).toEqual([{
    kind: "frontend",
    label: "Frontend work",
    hint: "UI work",
    model: { provider: "codex", model: "showcase" },
    effort: "high",
    enabled: true,
  }]);
  expect(await backend.presetsSaveModelPreferences({ preferences: [] })).toEqual([]);
  expect(rpcCalls.map((call) => call.tag)).toEqual([
    "kone.presetsList",
    "kone.presetsNativeList",
    "kone.presetsModelPreferences",
    "kone.presetsSaveModelPreferences",
  ]);

  presetValues?.([{ type: "snapshot", snapshot: { revision: 4 } }, { type: "changed", revision: 5 }]);
  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("presets.updated");
  expect(events[0]?.revision).toBe(5);
});

test("maps kone setup and settle scripts onto canonical project scripts", async () => {
  const scriptedProject = {
    ...project,
    scripts: [
      {
        id: "lint",
        name: "Lint",
        command: "bun run lint",
        icon: "lint",
        runOnWorktreeCreate: false,
      },
      {
        id: "existing-setup",
        name: "Install",
        command: "bun install",
        icon: "configure",
        runOnWorktreeCreate: true,
      },
    ],
  };
  const mutations: Wire[] = [];
  const rpc = {
    async call(tag: string, payload: Wire) {
      if (tag === "projects.mutate") {
        mutations.push(payload);
        return { ...scriptedProject, scripts: payload.scripts };
      }
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [scriptedProject], threads: [], archivedThreads: [] } }]);
      }
      return tag;
    },
  };
  const backend = new T3KoneBackend(rpc, { replayAsCodex: true });

  expect(await backend.getProjectScript("/repo", "setup")).toBe("bun install");
  expect(await backend.getProjectScript("/repo", "settle")).toBeNull();
  expect(mutations).toHaveLength(0);

  expect(await backend.setProjectScript("/repo", "settle", " docker compose down ")).toBe("docker compose down");
  expect(mutations).toHaveLength(1);
  expect(mutations[0]?.type).toBe("project.update");
  expect(mutations[0]?.projectId).toBe(project.id);
  expect(mutations[0]?.scripts).toHaveLength(3);
  expect(mutations[0]?.scripts[0]?.command).toBe("bun run lint");
  expect(mutations[0]?.scripts[2]).toMatchObject({
    id: "kone-settle",
    command: "docker compose down",
    runOnWorktreeCreate: false,
    runOnSettle: true,
  });
  expect(await backend.getProjectScript("/repo", "settle")).toBe("docker compose down");

  expect(await backend.setProjectScript("/repo", "setup", null)).toBeNull();
  expect(mutations).toHaveLength(2);
  expect(mutations[1]?.scripts[1]).toMatchObject({
    id: "existing-setup",
    command: "bun install",
    runOnWorktreeCreate: false,
  });
  expect(await backend.getProjectScript("/repo", "setup")).toBeNull();
});

function backendWithSubagent(childThreadId: string | null, sent: Wire[]): T3KoneBackend {
  const rpc = {
    async call(tag: string, payload: Wire) {
      if (tag === "orchestration.getThreadProjection") {
        return {
          thread: parent,
          messages: [],
          visibleTurnItems: [],
          turnItems: [],
          subagents: [childThreadId === null ? { id: "tool-use-1" } : { id: "tool-use-1", childThreadId }],
          runs: [],
          checkpoints: [],
        };
      }
      if (tag === "orchestration.dispatchCommand") {
        sent.push(payload);
        return {};
      }
      throw new Error(`unexpected ${tag}`);
    },
    async subscribe(tag: string, _payload: Wire, onValues: (values: Wire[]) => void) {
      if (tag === "orchestration.subscribeShell") {
        onValues([{ kind: "snapshot", snapshot: { projects: [project], threads: [parent], archivedThreads: [] } }]);
      }
      return tag;
    },
  };
  return new T3KoneBackend(rpc, { replayAsCodex: true });
}

test("steers a spawned child through a canonical steer dispatch on its thread", async () => {
  const sent: Wire[] = [];
  const backend = backendWithSubagent(child.id, sent);
  await backend.steerSubagent(parent.id, "tool-use-1", "Also cover the logout path.");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.type).toBe("message.dispatch");
  expect(sent[0]?.threadId).toBe(child.id);
  expect(sent[0]?.text).toBe("Also cover the logout path.");
  expect(sent[0]?.deliveryIntent).toBe("steer");
});

test("refuses to steer a provider-native subagent with no child thread", async () => {
  const sent: Wire[] = [];
  const backend = backendWithSubagent(null, sent);
  await expect(backend.steerSubagent(parent.id, "tool-use-1", "hello")).rejects.toThrow("read-only");
  expect(sent).toHaveLength(0);
});
