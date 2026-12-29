// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread
// T3 thread shells are a versioned wire boundary. These pure conversions keep
// the spawned-child fields kone consumes while allowing forward-compatible data through.

import { canonicalT3Provider } from "./providerSurface.js";

type Wire = any;

const SUMMARY_CAP = 16_000;
const SUMMARY_MARKER =
  "\n— the rest of the reply is in the child's thread; read it whole with agent_read —";

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const isoMs = (value: unknown, fallback = Date.now()): number => {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
};
const optionalIsoMs = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const optionValue = (selection: Wire, ids: string[]): string | undefined => {
  for (const option of asArray(selection?.options)) {
    const id = text(option.id);
    if (ids.includes(id) && typeof option.value === "string" && option.value !== "default") return option.value;
  }
  return undefined;
};

const LIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function spawnedStatus(shell: Wire) {
  const pending = shell.pendingRuntimeRequest;
  if (pending) {
    const status = text(pending.kind) === "user_input" ? "waiting-for-user-input" : "waiting-for-approval";
    return { status, terminal: false };
  }
  const status = text(shell.status);
  const activity = text(shell.activityRunStatus);
  if (shell.activeRunId || LIVE_STATUSES.has(activity) || LIVE_STATUSES.has(status)) {
    return { status: status === "queued" || status === "preparing" || status === "starting" ? "starting" : "working", terminal: false };
  }
  if (status === "failed") return { status: "failed", terminal: true };
  if (status === "interrupted" || status === "cancelled" || status === "rolled_back") {
    return { status: "interrupted", terminal: true };
  }
  if (!text(shell.latestRunId)) return { status: "stillborn", terminal: true };
  return { status: "completed", terminal: true };
}

/** Convert one canonical T3 subagent shell into kone's spawned-child row.
 * Canonical shells carry the rollup but not kone-only roster/handoff metadata;
 * those fields are deliberately absent rather than invented. */
export function t3SpawnedThread(shell: Wire, replayAsCodex: boolean): Wire | undefined {
  if (text(shell.lineage?.relationshipToParent) !== "subagent" || !text(shell.lineage?.parentThreadId)) return undefined;
  const provider = canonicalT3Provider(shell.providerInstanceId, replayAsCodex) ?? "codex";
  const state = spawnedStatus(shell);
  const startedAt = optionalIsoMs(shell.latestRunStartedAt ?? shell.activityRunStartedAt);
  const completedAt = optionalIsoMs(shell.latestRunCompletedAt);
  const summaryText = text(shell.latestVisibleMessage?.role) === "assistant"
    ? text(shell.latestVisibleMessage.text).trim()
    : "";
  const effort = optionValue(shell.modelSelection, ["effort", "reasoningEffort"]);
  const row: Wire = {
    threadId: text(shell.id),
    parentThreadId: text(shell.lineage.parentThreadId),
    title: text(shell.title, "Subagent"),
    provider,
    ...(text(shell.modelSelection?.model) ? { model: text(shell.modelSelection.model) } : {}),
    ...(effort ? { effort } : {}),
    status: state.status,
    terminal: state.terminal,
    createdAt: isoMs(shell.createdAt),
    updatedAt: isoMs(shell.updatedAt),
    ...(startedAt !== null ? { elapsedMs: Math.max(0, (completedAt ?? Date.now()) - startedAt) } : {}),
    ...(summaryText
      ? {
          summary: summaryText.length > SUMMARY_CAP
            ? `${summaryText.slice(0, SUMMARY_CAP)}${SUMMARY_MARKER}`
            : summaryText,
        }
      : {}),
    ...(state.status === "failed" && text(shell.lastError) ? { detail: text(shell.lastError) } : {}),
  };
  return row;
}

/** Convert the same shell into the stored metadata shape kone's paged child
 * list consumes. */
export function t3SpawnedThreadMeta(shell: Wire, projectPath: string, replayAsCodex: boolean): Wire | undefined {
  if (!t3SpawnedThread(shell, replayAsCodex)) return undefined;
  const provider = canonicalT3Provider(shell.providerInstanceId, replayAsCodex) ?? "codex";
  const effort = optionValue(shell.modelSelection, ["effort", "reasoningEffort"]);
  const serviceTier = optionValue(shell.modelSelection, ["serviceTier"]);
  const contextWindow = optionValue(shell.modelSelection, ["contextWindow"]);
  const mode = text(shell.runtimeMode) === "approval-required"
    ? "ask"
    : text(shell.runtimeMode) === "auto-accept-edits"
      ? "accept-edits"
      : text(shell.runtimeMode) === "full-access"
        ? "full-access"
        : "";
  return {
    threadId: text(shell.id),
    projectPath,
    provider,
    ...(text(shell.modelSelection?.model) ? { model: text(shell.modelSelection.model) } : {}),
    createdAt: isoMs(shell.createdAt),
    updatedAt: isoMs(shell.updatedAt),
    branch: shell.branch ?? null,
    envMode: shell.worktreePath ? "worktree" : "local",
    worktreePath: shell.worktreePath ?? null,
    ...(effort || serviceTier || contextWindow || mode
      ? { selection: { ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}), ...(contextWindow ? { contextWindow } : {}), ...(mode ? { mode } : {}) } }
      : {}),
    isPinned: shell.pinnedAt != null,
    pinnedAt: optionalIsoMs(shell.pinnedAt),
    archivedAt: optionalIsoMs(shell.archivedAt),
    lastActivityAt: isoMs(shell.latestVisibleMessage?.updatedAt ?? shell.updatedAt),
    parentThreadId: text(shell.lineage?.parentThreadId) || undefined,
    relationshipToParent: text(shell.lineage?.relationshipToParent) || null,
    doneAt: optionalIsoMs(shell.settledAt),
    lastVisitedAt: optionalIsoMs(shell.lastVisitedAt),
  };
}

export function t3UserInputQuestions(item: Wire): Wire[] {
  return asArray(item.questions).map((question) => ({
    id: text(question.id),
    header: text(question.header),
    question: text(question.question),
    options: asArray(question.options).map((option) => ({
      label: text(option.label),
      ...(text(option.description) ? { description: text(option.description) } : {}),
    })),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    fixedChoice: question.allowCustomAnswer === false,
  }));
}

/** Recover the full parked gate payload for a shell's pending request summary
 * from the child projection's recent items. */
export function t3PendingGate(projection: Wire, requestId: string): Wire | undefined {
  const source = asArray(projection?.visibleTurnItems).length > 0
    ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
    : asArray(projection?.turnItems);
  const item = source.find((candidate) => text(candidate.requestId) === requestId);
  if (!item) return undefined;
  if (text(item.type) === "user_input_request") {
    return { kind: "user-input", requestId, questions: t3UserInputQuestions(item) };
  }
  if (text(item.type) !== "approval_request") return undefined;
  const requestKind = text(item.requestKind);
  return {
    kind: "approval",
    requestId,
    approval: {
      kind: requestKind === "command" || requestKind === "file-read" || requestKind === "file-change" || requestKind === "permission" ? requestKind : "tool",
      title: text(item.prompt) || text(item.title) || text(item.input) || "Approval requested",
      ...(text(item.reason) ? { detail: text(item.reason) } : {}),
    },
  };
}

const encodeCursor = (createdAt: number, threadId: string): string =>
  btoa(`${createdAt}\n${threadId}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
const decodeCursor = (cursor: unknown): { createdAt: number; threadId: string } | null => {
  if (typeof cursor !== "string" || !cursor) return null;
  try {
    const normalized = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const decoded = atob(normalized);
    const newline = decoded.indexOf("\n");
    if (newline <= 0) return null;
    const createdAt = Number(decoded.slice(0, newline));
    const threadId = decoded.slice(newline + 1);
    return Number.isFinite(createdAt) && threadId ? { createdAt, threadId } : null;
  } catch {
    return null;
  }
};

/** Apply kone's keyset paging contract to canonical child rows already filtered
 * to one parent. The cursor remains the existing createdAt/thread-id format so
 * renderer callers do not need to know which backend produced it. */
export function t3SpawnedChildrenPage(items: Wire[], options: Wire = {}): Wire {
  const limit = Math.max(1, Math.min(100, Number.isFinite(options.limit) ? Math.floor(options.limit ?? 50) : 50));
  const after = decodeCursor(options.cursor);
  if (options.cursor && !after) return { items: [], total: 0, nextCursor: null };
  const sorted = [...items].sort((left, right) =>
    (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0)
    || text(left.threadId).localeCompare(text(right.threadId)));
  const pageSource = after
    ? sorted.filter((item) =>
        (Number(item.createdAt) || 0) > after.createdAt
        || ((Number(item.createdAt) || 0) === after.createdAt && text(item.threadId) > after.threadId))
    : sorted;
  const visible = pageSource.slice(0, limit);
  const last = visible.at(-1);
  return {
    items: visible,
    total: items.length,
    nextCursor: pageSource.length > limit && last ? encodeCursor(Number(last.createdAt) || 0, text(last.threadId)) : null,
  };
}
