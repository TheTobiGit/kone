// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread
// T3 projections are a versioned wire boundary. These pure conversions keep the
// fields kone consumes while allowing unknown forward-compatible data through.

type Wire = any;

const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

const isoMs = (value: unknown, fallback = Date.now()): number => {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
};
const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const asObject = (value: unknown): Wire => (typeof value === "object" && value !== null ? value : {});

export function t3ItemStatus(status: unknown): string {
  const value = text(status);
  if (value === "completed") return "completed";
  if (value === "failed" || value === "cancelled" || value === "interrupted") return "failed";
  return "in-progress";
}

export function t3InternalPreparationItem(item: Wire): boolean {
  if (item.type !== "command_execution") return false;
  const label = `${text(item.title)} ${text(item.input)}`;
  return label.includes("Preparing workspace") || label.includes("Workspace ready");
}

export function t3RuntimeItem(item: Wire): Wire | null {
  const status = t3ItemStatus(item.status);
  const base = { itemId: text(item.id), status };
  switch (text(item.type)) {
    case "assistant_message":
      return { ...base, kind: "assistant_text", text: text(item.text) };
    case "reasoning":
      return { ...base, kind: "reasoning_text", text: text(item.text) };
    case "todo_list":
      return {
        ...base,
        kind: "plan_text",
        text: text(item.explanation),
        tasks: asArray(item.steps).map((step, index) => ({
          id: text(step.id, `${index}`),
          content: text(step.text),
          status: step.status === "completed" ? "completed" : step.status === "running" ? "in-progress" : "pending",
        })),
      };
    case "proposed_plan":
      return { ...base, kind: "plan_text", text: text(item.markdown) };
    case "command_execution":
      return {
        ...base,
        kind: "tool_call",
        name: "command",
        text: text(item.title) || text(item.input),
        detail: text(item.output),
      };
    case "file_change":
      return {
        ...base,
        kind: "tool_call",
        name: "file-change",
        text: text(item.title) || text(item.fileName),
        detail: text(item.diffStr) || text(item.newStr),
      };
    case "dynamic_tool":
    case "dynamic_tool_call":
    case "mcp_tool_call":
    case "collab_agent_tool_call":
      return {
        ...base,
        kind: "tool_call",
        name: text(item.toolName) || text(item.name) || "tool",
        text: text(item.title) || text(item.input) || text(item.toolName) || text(item.name) || "Tool call",
        detail: typeof item.output === "string" ? item.output : item.output === undefined ? text(item.result) : JSON.stringify(item.output, null, 2),
      };
    case "web_search":
      return {
        ...base,
        kind: "tool_call",
        name: "web-search",
        text: asArray(item.patterns).map((pattern) => text(pattern)).filter(Boolean).join(", ") || text(item.title) || "Web search",
        detail: asArray(item.results).map((result) => `${text(result.title)}\n${text(result.url)}\n${text(result.snippet)}`).join("\n\n"),
      };
    case "file_search":
      return {
        ...base,
        kind: "tool_call",
        name: "file-search",
        text: text(item.pattern) || text(item.title) || "File search",
        detail: asArray(item.results).map((result) => text(result.fileName)).join("\n"),
      };
    case "system_notice":
      return { ...base, kind: "assistant_text", text: text(item.message) };
    case "error":
      return { ...base, kind: "assistant_text", text: text(asObject(item.failure).message) || text(item.message) || "The provider turn failed." };
    default:
      return null;
  }
}


export function t3CompactionRecords(projection: Wire): Wire[] {
  const source = asArray(projection?.visibleTurnItems).length > 0
    ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
    : asArray(projection?.turnItems);
  return source
    .filter((item) => text(item.type) === "compaction" && text(item.status) === "completed")
    .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0))
    .map((item) => ({
      threadId: text(projection?.thread?.id),
      at: isoMs(item.completedAt ?? item.updatedAt ?? item.startedAt),
      beforeTokens: typeof item.beforeTokenCount === "number" ? item.beforeTokenCount : null,
      afterTokens: typeof item.afterTokenCount === "number" ? item.afterTokenCount : null,
    }));
}

export function t3ProjectionBlocks(projection: Wire): Wire[] {
  const visible = asArray(projection.visibleTurnItems);
  const source = visible.length > 0
    ? [...visible]
      .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0))
      .map((row) => row.item ?? row)
    : asArray(projection.turnItems);
  const items = visible.length > 0
    ? source
    : [...source].sort((a, b) => (Number(a.ordinal) || 0) - (Number(b.ordinal) || 0));
  const runs = new Map(asArray(projection.runs).map((run) => [text(run.id), run]));
  const blocks: Wire[] = [];
  const assistantByRun = new Map<string, Wire>();
  for (const item of items) {
    if (text(item.type) === "user_message") {
      blocks.push({
        id: text(item.messageId, text(item.id)),
        role: "user",
        text: text(item.text),
        at: isoMs(item.createdAt ?? item.startedAt ?? item.updatedAt),
        ...(asArray(item.attachments).length > 0 ? { attachments: item.attachments } : {}),
        steered: text(item.inputIntent) === "steer",
      });
      continue;
    }
    if (t3InternalPreparationItem(item)) continue;
    const runtime = t3RuntimeItem(item);
    if (!runtime) continue;
    const runId = text(item.runId, "unknown");
    let block = assistantByRun.get(runId);
    if (!block) {
      const run = runs.get(runId);
      const runStatus = text(run?.status);
      block = {
        id: runId,
        role: "assistant",
        turnId: runId,
        items: [],
        state: !run
          ? "completed"
          : runStatus === "completed"
            ? "completed"
            : runStatus === "failed" || runStatus === "cancelled" || runStatus === "rolled_back"
              ? "failed"
              : runStatus === "interrupted"
                ? "interrupted"
                : "running",
        at: isoMs(run?.requestedAt ?? item.startedAt ?? item.updatedAt),
        ...(run?.completedAt ? { endedAt: isoMs(run.completedAt) } : {}),
      };
      assistantByRun.set(runId, block);
      blocks.push(block);
    }
    if (!block.items.some((existing: Wire) => existing.itemId === runtime.itemId)) block.items.push(runtime);
  }
  for (const run of asArray(projection.runs)) {
    const runId = text(run.id);
    if (!runId || assistantByRun.has(runId) || !LIVE_RUN_STATUSES.has(text(run.status))) continue;
    const block = {
      id: runId,
      role: "assistant",
      turnId: runId,
      items: [],
      state: "running",
      at: isoMs(run.requestedAt ?? run.startedAt ?? run.updatedAt),
    };
    const userIndex = blocks.findIndex(
      (candidate) => candidate.role === "user" && text(candidate.id) === text(run.userMessageId),
    );
    if (userIndex === -1) blocks.push(block);
    else blocks.splice(userIndex + 1, 0, block);
  }
  return blocks;
}
