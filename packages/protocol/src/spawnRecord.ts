// The record a worker spawn leaves behind, written and read in one place.
//
// A spawn opens a second thread, which the parent's transcript cannot see. What
// survives the call in the parent is its tool result — stored against the item,
// re-read by the agent resuming the thread and by the thread's own UI long after
// the spawn itself. That makes the result a contract between two packages:
// agent-core writes it, the renderer reads it back to say, in the reply, who was
// handed what and why.
//
// Both halves live here so neither can be changed alone. The result text is a
// JSON envelope — every thread the call opened, plus the human sentence the
// model reads — the same shape of contract the appearance tools keep in
// themeSummary.ts. A single spawn is an envelope of one.

import { z } from "zod";

/** The tools that open threads and leave a spawn result behind. The gateway
 *  registers them under these names and the renderer reads their results by
 *  them, so a rename lands on both sides at once. */
export const SPAWN_TOOL_NAMES = [
  "worker_start",
  "worker_start_batch",
  "agent_delegate",
  "agent_contract",
] as const;

export type SpawnToolName = (typeof SPAWN_TOOL_NAMES)[number];

/** The names the same tools were served under before workers had tools of
 *  their own. Their results are still stored in threads from then, and still
 *  read as the hand-offs they recorded. */
export const LEGACY_SPAWN_TOOL_NAMES = [
  "agent_spawn",
  "agent_spawn_preset",
  "agent_spawn_batch",
] as const;

const SPAWN_TOOL_NAME_SET: ReadonlySet<string> = new Set([...SPAWN_TOOL_NAMES, ...LEGACY_SPAWN_TOOL_NAMES]);

/** The namespaces canonical T3 threads record their in-thread MCP tools under:
 *  providers mangle the server name differently, but both spellings prefix the
 *  same bare tool name. */
const MCP_NAMESPACE_PATTERN = /^mcp__t3[-_]code__/;

/** Whether a tool call by this name left a spawn record behind — under its
 *  current name, one it used to have, or the MCP namespace a canonical T3
 *  thread records it under. */
export function isSpawnToolName(name: string): boolean {
  return SPAWN_TOOL_NAME_SET.has(name) || SPAWN_TOOL_NAME_SET.has(name.replace(MCP_NAMESPACE_PATTERN, ""));
}

/** The longest reason a dispatch accepts. The tool input refuses anything
 *  longer, so a record never holds more. */
export const SPAWN_WHY_MAX_CHARS = 280;

const SpawnRecordSchema = z.object({
  /** The child thread's kone id — also the seed its agent's face and name are
   *  derived from. */
  threadId: z.string().min(1),
  /** The worker's working title — what it was given. */
  title: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  /** The preset the worker was cut from, by name — absent for a worker the
   *  parent briefed from scratch. */
  preset: z.string().min(1).optional(),
  /** The project teammate the work was delegated to, by name — the child runs
   *  as that agent rather than as an anonymous worker. */
  agent: z.string().min(1).optional(),
  /** That teammate's roster id — what the thread draws their face from, so a
   *  renamed teammate still reads as themselves. */
  agentId: z.string().min(1).optional(),
  /** The contractor the work went to, by name, when the parent made one up
   *  for the job — an agent with an identity, but none the roster holds. */
  contractor: z.string().min(1).optional(),
  /** That contractor's one-line role. */
  contractorRole: z.string().min(1).optional(),
  /** Why the parent handed this off, as the clause that follows "because" —
   *  already cleaned by spawnWhy, or null when it gave no reason. */
  why: z.string().min(1).nullable(),
});

export type SpawnRecord = z.infer<typeof SpawnRecordSchema>;

/** A dispatch's result: every thread that opened, in item order, plus the
 *  sentence for the model — which for a batch also names the items that were
 *  refused. */
export type SpawnResult = {
  spawns: SpawnRecord[];
  summary: string;
};

/** The reason as a record keeps it: the clause after "because", so a model
 *  that wrote its own "because" or closed on a full stop reads the same as one
 *  that didn't. Null when nothing is left. */
export function spawnWhy(text: string | null | undefined): string | null {
  const clause = (text ?? "")
    .trim()
    .replace(/^because\s+/i, "")
    .replace(/[.\s]+$/, "");
  return clause || null;
}

/** Encode a dispatch as the tool result text the item stores. */
export function formatSpawnResult(result: SpawnResult): string {
  return JSON.stringify(result);
}

// Canonical T3-server results for the same tools are the structured objects
// the additive koneAgents contracts return — not the legacy envelope. Their
// keys differ only in spelling: the child is `childThreadId`, the provider is
// `providerInstanceId`, and the preset or teammate name carries a suffix. A
// batch nests them under `items[].result`, one per item that opened.
const CanonicalSpawnResultSchema = z.object({
  childThreadId: z.string().min(1),
  title: z.string().min(1),
  providerInstanceId: z.string().min(1),
  why: z.string().min(1).nullable(),
  model: z.string().min(1).nullable().optional(),
  presetName: z.string().min(1).nullable().optional(),
  agentName: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  contractor: z.string().min(1).optional(),
  contractorRole: z.string().min(1).optional(),
});

function canonicalRecord(result: z.infer<typeof CanonicalSpawnResultSchema>): SpawnRecord {
  const record: SpawnRecord = {
    threadId: result.childThreadId,
    title: result.title,
    provider: result.providerInstanceId,
    why: result.why,
  };
  if (result.model) record.model = result.model;
  if (result.presetName) record.preset = result.presetName;
  if (result.agentName) record.agent = result.agentName;
  if (result.agentId) record.agentId = result.agentId;
  if (result.contractor) record.contractor = result.contractor;
  if (result.contractorRole) record.contractorRole = result.contractorRole;
  return record;
}

const CanonicalSpawnsSchema = z.union([
  CanonicalSpawnResultSchema.transform((result) => [canonicalRecord(result)]),
  z
    .object({
      items: z.array(
        z.object({
          ok: z.boolean(),
          result: CanonicalSpawnResultSchema.nullable(),
        }),
      ),
    })
    .transform((batch) =>
      batch.items.flatMap((item) => (item.ok && item.result !== null ? [canonicalRecord(item.result)] : [])),
    ),
]);

// Read keyed on `spawns`. A bare record is the single-spawn text an earlier
// build wrote before every result was an envelope — still stored in threads
// from then, so it still reads as one spawn.
const StoredSpawnsSchema = z.union([
  z.object({ spawns: z.array(SpawnRecordSchema).min(1) }).transform((result) => result.spawns),
  SpawnRecordSchema.transform((record) => [record]),
]);

/** Every thread a result text records, in item order — none for anything that
 *  records none: a refusal, a sentence written before results carried data, or
 *  an in-progress input dump. Reads data only: the sentence inside is never
 *  interpreted. */
// Non-text blocks parse to empty objects here, so only text blocks contribute
// to the joined payload.
const McpContentEnvelopeSchema = z.object({
  content: z.array(z.object({ text: z.string().optional() })),
});

export function parseSpawnRecords(text: string | null | undefined): SpawnRecord[] {
  if (!text) return [];
  // The stored shape is the raw result object, or the MCP content envelope a
  // provider namespaces its tool results into — text blocks whose joined text
  // is the real payload. Both are candidates here; every one is unvalidated
  // until the zod schemas below accept it.
  const candidates: unknown[] = [];
  try {
    // SAFETY: JSON.parse yields whatever the text held; the zod schemas below
    // are the only gate before a value is trusted.
    candidates.push(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
  const envelope = McpContentEnvelopeSchema.safeParse(candidates[0]);
  if (envelope.success) {
    const joined = envelope.data.content.map((block) => block.text ?? "").join("");
    if (joined) {
      try {
        // SAFETY: same boundary as the outer parse — the schemas below gate it.
        candidates.push(JSON.parse(joined) as unknown);
      } catch {
        // The envelope's text was not JSON; only the outer candidate remains.
      }
    }
  }
  for (const candidate of candidates) {
    const parsed = StoredSpawnsSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    const canonical = CanonicalSpawnsSchema.safeParse(candidate);
    if (canonical.success) return canonical.data;
  }
  return [];
}
