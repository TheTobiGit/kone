// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread
// T3 projections are a versioned wire boundary. These pure conversions keep the
// queued-turn fields kone consumes while allowing unknown forward-compatible data through.

type Wire = any;

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const isoMs = (value: unknown, fallback = Date.now()): number => {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
};

const optionValue = (selection: Wire, ids: string[]): string | undefined => {
  for (const option of asArray(selection?.options)) {
    const id = text(option.id);
    if (ids.includes(id) && typeof option.value === "string" && option.value !== "default") return option.value;
  }
  return undefined;
};

/** kone's queue rows are a compatibility view over canonical T3 queued runs.
 * T3 owns ordering and promotion; kone-only metadata that has no canonical
 * representation is deliberately absent rather than invented. */
export function t3QueuedTurnRows(projection: Wire): Wire[] {
  const messages = new Map(asArray(projection?.messages).map((message) => [text(message.id), message]));
  return asArray(projection?.runs)
    .filter((run) => text(run.status) === "queued")
    .sort((left, right) =>
      (Number(left.queuePosition ?? left.ordinal) || 0) - (Number(right.queuePosition ?? right.ordinal) || 0)
      || (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0)
    )
    .map((run) => {
      const message = messages.get(text(run.userMessageId));
      const input = text(message?.context?.guest?.text) || text(message?.text);
      const effort = optionValue(run.modelSelection, ["effort", "reasoningEffort"]);
      const serviceTier = optionValue(run.modelSelection, ["serviceTier"]);
      const contextWindow = optionValue(run.modelSelection, ["contextWindow"]);
      return {
        queueId: text(run.id),
        threadId: text(run.threadId),
        userBlockId: text(run.userMessageId, text(run.id)),
        dispatchMode: run.steerWhenReadyRunId ? "steer" : "queue",
        state: "queued",
        input,
        ...(asArray(message?.attachments).length > 0 ? { attachments: message.attachments } : {}),
        ...(message?.followsThreadSelection !== true && text(run.modelSelection?.model)
          ? { model: text(run.modelSelection.model) }
          : {}),
        ...(effort ? { effort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        attemptCount: 0,
        ...(text(message?.role) === "user" ? { sender: { kind: "user" } } : {}),
        createdAt: isoMs(run.requestedAt),
        updatedAt: isoMs(run.requestedAt),
      };
    });
}
