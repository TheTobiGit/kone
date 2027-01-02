// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof
// T3 projections are a versioned wire boundary. These pure conversions keep the
// turn-trace fields kone consumes while allowing unknown forward-compatible data through.

type Wire = any;

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const numberOrNull = (value: unknown): number | null => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};
const isoMs = (value: unknown, fallback = Date.now()): number => {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
};

/** kone's per-turn token trace over canonical T3 run attempts/provider turns.
 * Cost is intentionally null: canonical T3 records usage, not a kone price ledger. */
export function t3TurnTraces(
  projection: Wire,
  canonicalProvider: (instanceId: unknown) => string | undefined,
): Wire[] {
  const attempts = asArray(projection?.attempts);
  const providerTurns = asArray(projection?.providerTurns);
  return asArray(projection?.runs)
    .filter((run) => text(run.id))
    .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0))
    .map((run) => {
      const runAttempts = attempts
        .filter((attempt) => text(attempt.runId) === text(run.id))
        .sort((left, right) => (Number(left.attemptOrdinal) || 0) - (Number(right.attemptOrdinal) || 0));
      const attempt = runAttempts.at(-1);
      const providerTurn = providerTurns
        .filter((turn) =>
          (attempt?.providerTurnId && text(turn.id) === text(attempt.providerTurnId))
          || (attempt?.id && text(turn.runAttemptId) === text(attempt.id))
        )
        .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0))
        .at(-1);
      const usage = providerTurn?.turnTokenUsage;
      const inputTokens = numberOrNull(usage?.inputTokens);
      const outputTokens = numberOrNull(usage?.outputTokens);
      const otherInput = numberOrNull(usage?.otherUsage?.inputTokens) ?? 0;
      const otherOutput = numberOrNull(usage?.otherUsage?.outputTokens) ?? 0;
      return {
        turnId: text(run.id),
        inputTokens,
        outputTokens,
        totalTokens: inputTokens !== null && outputTokens !== null
          ? inputTokens + outputTokens + otherInput + otherOutput
          : null,
        cacheReadTokens: numberOrNull(usage?.cachedInputTokens) ?? 0,
        cacheCreationTokens: numberOrNull(usage?.cacheCreationTokens) ?? 0,
        reasoningTokens: numberOrNull(usage?.reasoningTokens ?? usage?.reasoningOutputTokens) ?? 0,
        provider: canonicalProvider(run.providerInstanceId) ?? (text(run.providerInstanceId) || null),
        model: text(providerTurn?.model) || text(asArray(usage?.models)[0]) || text(run.modelSelection?.model) || null,
        costUsd: null,
        at: isoMs(run.completedAt ?? run.startedAt ?? run.requestedAt),
      };
    });
}
