// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof
// T3 worktree setup snapshots are a versioned wire boundary. These pure
// conversions keep the fields kone consumes while allowing forward-compatible data through.

type Wire = any;

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const isoMs = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** kone's staged worktree snapshot is intentionally the same stage model as
 * canonical T3, with ISO timestamps rendered as epoch milliseconds. */
export function t3WorktreeSetupSnapshot(snapshot: Wire): Wire {
  return {
    threadId: text(snapshot.threadId),
    phase: text(snapshot.phase, "running"),
    startedAt: isoMs(snapshot.startedAt) ?? Date.now(),
    endedAt: isoMs(snapshot.endedAt),
    branch: snapshot.branch ?? null,
    baseRef: snapshot.baseRef ?? null,
    worktreePath: snapshot.worktreePath ?? null,
    setupScript: text(snapshot.setupScript?.command) ? { command: text(snapshot.setupScript.command) } : null,
    stages: asArray(snapshot.stages).map((stage) => ({
      id: text(stage.id),
      status: text(stage.status, "pending"),
      startedAt: isoMs(stage.startedAt),
      endedAt: isoMs(stage.endedAt),
      percent: typeof stage.percent === "number" ? stage.percent : null,
      detail: stage.detail ?? null,
      tail: asArray(stage.tail).map((line) => text(line)).filter(Boolean),
    })),
    error: snapshot.error ?? null,
    sequence: Number(snapshot.sequence) || 0,
  };
}

/** The coarse four-row stepper kone already renders. T3's richer stages do
 * not have kone's old private-file link phase, so submodule materialization is
 * the closest canonical occupant of that row. */
export function t3WorkspaceStep(stageId: unknown): "fetch" | "create" | "link" | "start" | null {
  switch (text(stageId)) {
    case "fetch":
      return "fetch";
    case "checkout":
      return "create";
    case "submodules":
      return "link";
    case "setup-script":
    case "agent":
      return "start";
    default:
      return null;
  }
}
