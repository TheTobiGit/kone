import { z } from "zod";

import type { TextReference } from "@kone/protocol/text-reference";
import type { WorktreeSetupSnapshot } from "./worktreeSetup.js";

// ── Agent provider data model ───────────────────────────────────────────────
// The load-bearing contract for kone's multi-provider agent layer. Everything
// here is flat and serializable — it all crosses the IPC boundary to the
// renderer. Mirror any change in apps/web/app/types/desktop.d.ts.
//
// The design: session control is request/ack — startSession/sendTurn/interrupt
// resolve as soon as the turn is
// *accepted* — and ALL streamed output flows through one normalized RuntimeEvent
// union. The renderer is written once against that union and never learns which
// CLI is underneath. Adding a provider is a new adapter, not a UI change.

/** A supported agent provider. `claudeAgent` drives Claude Code through the
 *  `@anthropic-ai/claude-agent-sdk` (which runs the user's own Claude login);
 *  `codex` drives `codex app-server`; `cursor` drives `cursor-agent acp`;
 *  `droid` drives Factory's `droid exec --output-format acp`; `cline` drives
 *  `cline --acp`; `antigravity` drives Google's `agy` CLI in print mode
 *  (transcript + capture-hook polling). Grows as adapters land. */
export type ProviderKind = "codex" | "claudeAgent" | "opencode" | "cursor" | "droid" | "cline" | "antigravity";

/** Every ProviderKind as a value, in one place. The union above and this tuple
 *  are one edit: every provider check and every provider schema derives from
 *  this, so adding a provider cannot leave a stale copy accepting the old set. */
export const PROVIDER_KIND_VALUES = [
  "codex",
  "claudeAgent",
  "opencode",
  "cursor",
  "droid",
  "cline",
  "antigravity",
] as const;

/** Runtime schema for a ProviderKind — the single gate for provider ids that
 *  crossed a process boundary. */
export const ProviderKindSchema = z.enum(PROVIDER_KIND_VALUES);

/** Whether a runtime string names a provider the runtime has an adapter for. */
export function isProviderKind(value: string): value is ProviderKind {
  for (const kind of PROVIDER_KIND_VALUES) {
    if (value === kind) return true;
  }
  return false;
}

// ── Discovery / health ───────────────────────────────────────────────────────

/** Whether the user's provider CLI is logged in (its own subscription/auth). */
export type AuthStatus = "authenticated" | "unauthenticated" | "unknown";

/** Rolled-up health for a provider row in the UI. */
export type ProviderReadiness = "ready" | "needs-login" | "not-installed" | "error" | "disabled";

/** The result of probing one provider on the user's machine. kone never holds
 *  provider credentials — this only *detects* an already-installed, already
 *  logged-in CLI. */
export type ProviderStatus = {
  provider: ProviderKind;
  /** Display name, e.g. "Codex". */
  label: string;
  /** Binary present on PATH and runnable. */
  available: boolean;
  authStatus: AuthStatus;
  readiness: ProviderReadiness;
  /** Whether this provider is enabled in app settings (default: true). */
  enabled?: boolean;
  /** CLI version string, when detected. */
  version?: string;
  /** How the CLI is authenticated, e.g. "ChatGPT Sign-In" / "API Key". */
  authLabel?: string;
  /** Human message — a hint to fix a not-ready provider (e.g. run `codex login`). */
  message?: string;
  /** Whether manual context compaction can be triggered on this provider
   *  (natively or through a provider-understood command fallback). Derived at
   *  read time from the adapter's compaction union — never probed, never
   *  persisted: every row the service returns carries a definite boolean,
   *  while rows built by adapters or decoded off disk may omit it and read
   *  as unsupported. The Compact control gates on `=== true`. */
  supportsThreadCompaction?: boolean;
  /** Set by an adapter when this row came from a probe that never reached a
   *  verdict (a timed-out CLI, not an answer). Internal to the discovery fold in
   *  providerHealth.ts, which consumes it and strips it — nothing downstream of
   *  AgentService.discover() ever sees it. */
  transient?: true;
};

/** A model the provider can run, from its own `list models` surface. */
export type ModelDescriptor = {
  /** Stable id passed back on a turn (what the CLI's --model flag expects). */
  custom?: boolean;
  id: string;
  label: string;
  /** Provider-reported native context capacity, when available. */
  contextWindowTokens?: number;
  /** Real reasoning-effort ids this model supports (Codex's `model/list`
   *  `supportedReasoningEfforts`), in the order the API returned them. Absent
   *  for a model with no reasoning-effort axis at all. */
  reasoningEfforts?: string[];
  /** Which of `reasoningEfforts` the provider itself defaults to. */
  defaultReasoningEffort?: string;
  /** Real speed/service tiers this model supports (Codex's `model/list`
   *  `serviceTiers`, falling back to the deprecated `additionalSpeedTiers` id
   *  list). Absent for a model with no speed-tier axis at all — most models
   *  don't have one; where it exists it's almost always just a "fast" tier. */
  serviceTiers?: { id: string; label: string; description?: string }[];
  /** The provider's own default service tier id for this model (Codex's
   *  `model/list` `defaultServiceTier`), when it has one configured. Lets the
   *  picker pre-set the fast-mode toggle to the provider's default instead of
   *  guessing. */
  defaultServiceTier?: string;
  /** The context-window sizes this model can run in, when it has a choice.
   *  For Claude this is the *auto-compact window* — the token budget Claude
   *  Code compacts the conversation at — not a raw model-capacity switch:
   *  current Claude models are natively 1M, so the real per-thread choice is
   *  whether to compact early at a safer 200k or run out to the full 1M.
   *  Absent for a model
   *  with a single fixed window (e.g. Haiku, 200k only). `tokens` is the raw
   *  budget the adapter applies; `id`/`label` drive the picker. */
  contextWindows?: { id: string; label: string; tokens: number; isDefault?: boolean }[];
};

// ── Session / turn IO ────────────────────────────────────────────────────────

/** The approval-policy ladder — how much the agent may do without asking,
 *  from most to least restrictive: `ask` always asks first (read-only
 *  sandbox); `accept-edits` auto-approves file edits but still asks before
 *  commands/other actions; `full-access` never prompts. See CodexAdapter.ts's
 *  mapModeTo*Overrides for the per-mode mapping. kone deliberately stops short
 *  of a 4th `auto` rung (an AI-reviewed middle ground) — it's brand-new and
 *  unshipped. This is also deliberately NOT the same axis as a provider's
 *  separate plan/build turn mode (`ProviderInteractionMode`) — kone doesn't
 *  have that second toggle yet. */
export type InteractionMode = "ask" | "accept-edits" | "full-access";

/**
 * The named agent a thread was handed to, reduced to what the model has to be
 * told (gateway/appContext renderAgentIdentity).
 *
 * The roster itself is the renderer's — an agent has a face, a place in a list,
 * a row in a drawer, and none of that means anything to a provider session. What
 * crosses this boundary is the name it answers to and its standing instructions
 * for how to work; the rest stays in the renderer.
 *
 * A thread the user didn't hand to anybody runs as a guest: `guest` is set and
 * `name` is the call sign rolled from its id. A guest is told the name other
 * agents know it by and nothing more — no standing orders, no "you are".
 */
export type AgentPersona = {
  /** The agent's name as the user has it. Renameable, so never assume the name
   *  the agent shipped with. */
  name: string;
  /** A guest's call sign rather than a named agent's: the name is the
   *  conversation's label, so the identity block only says that is how other
   *  agents address it. */
  guest?: true;
  /** The agent's standing instructions — how it should work, in its own words,
   *  rendered after the name in the identity block (renderAgentIdentity). Absent
   *  for an agent that is only a name. Behavioural only: it says how to act, not
   *  which provider/model/effort to run — those stay the thread's own picks. */
  instructions?: string;
};

/** A provider-native fork to perform when a fork thread's session first starts:
 *  the source conversation and the turn to fork at. Codex forks via
 *  `thread/fork` (`beforeTurnId` → `lastTurnId`); Claude via the SDK
 *  `forkSession` (`assistantUuid` → `upToMessageId`). */
export type NativeForkTarget = {
  /** The source thread's native conversation id (StoredThreadMeta.conversationId). */
  conversationId: string;
  /** Codex: continue after this provider turn id. */
  beforeTurnId?: string;
  /** Claude: the assistant message uuid to fork up to. */
  assistantUuid?: string;
};

export type SessionStartInput = {
  /** Caller-chosen thread id — kone owns this; the CLI's native id is mapped
   *  onto it via ProviderRefs. */
  threadId: string;
  provider: ProviderKind;
  /** Absolute path of the project/workspace root the agent operates in.
   *
   *  The thread's identity, not necessarily where its process runs: a thread
   *  that owns a worktree is registered here and spawned there. Callers always
   *  send the project path; the dispatcher resolves the place. */
  cwd: string;
  /** What this conversation asked for before its first message — the one moment
   *  the choice can be made, because a live session cannot change the directory
   *  it is running in.
   *
   *  Carried on the start input rather than stored ahead of time because it is
   *  draft state until the send: a user who opens the picker and changes their
   *  mind must leave nothing behind. What gets stored is the outcome. Absent,
   *  or `mode: "local"`, runs in the project's own checkout. */
  workspace?: {
    mode: ThreadEnvMode;
    /** Branch the worktree is created on. A generated name is used when absent. */
    branch?: string;
    /** Ref that branch starts from. The project's HEAD when absent. */
    base?: string;
  };
  /** Provider model id (ModelDescriptor.id); provider default when omitted. */
  model?: string;
  mode?: InteractionMode;
  /** Reasoning-effort tier to run at, carried on every turn. Adapters that
   *  take effort as a per-turn flag (Codex) pass it straight through; adapters
   *  whose process takes it at spawn apply a change through whatever live
   *  control they have (Claude merges it into the SDK flag layer) and fall
   *  back to a session re-birth only where there is none — which is what an
   *  adapter reporting `sessionModelSwitch: "restart-session"` is saying. */
  effort?: string;
  /** Provider-native conversation id to resume, when reopening a stored thread
   *  (StoredThreadMeta.conversationId). Present means "continue this prior
   *  conversation with its full context" — Codex resumes it via `thread/resume`,
   *  Claude passes it as the SDK `resume` option. Absent starts a fresh session.
   * Only meaningful when the provider matches the one that produced the id. */
  resume?: string;
  /** The last assistant message uuid of the prior conversation (Claude only),
   *  persisted alongside `resume` as StoredThreadMeta.resumeSessionAt. Claude's
   *  SDK cannot reliably resume a conversation whose tail is a user message, so
   *  the adapter passes `resumeSessionAt` (the SDK option) to anchor the resume
   *  at the last assistant message instead. Absent for every other provider and
   *  for Claude conversations that never produced an assistant message. */
  resumeSessionAt?: string;
  /** A native fork to perform when this session starts (see NativeForkTarget):
   *  the provider forks the source conversation at the turn and this session
   *  continues the fork. Present only for a native fork thread's first start;
   *  absent resumes or starts fresh as usual. */
  forkFrom?: NativeForkTarget;
  /** MCP gateway connection for this session, filled main-side by
   *  AgentService.startSession when the gateway is live. The adapter injects
   *  it into the provider session's mcpServers config so the agent can call
   *  kone tools. Renderer code never sets this. */
  gatewayConnection?: GatewayConnection;
  /** Who this session is working as, when the thread was handed to a named
   *  agent. Set on the session rather than per turn because that is what it is:
   *  a thread has one agent from end to end, and the providers that carry it on
   *  a system channel fix theirs when the process spawns. Absent runs the
   *  session as a guest. */
  agent?: AgentPersona;
  /** Candidate providers/models to retry, in order, when a turn fails with a
   *  429 / quota / rate-limit error. A rung that names no model runs whatever
   *  that provider picks. */
  fallbacks?: Array<{ provider: ProviderKind; model?: string }>;
};

export type Session = {
  threadId: string;
  provider: ProviderKind;
  cwd: string;
  status: RuntimeSessionState;
  /** Provider-native conversation id, once known — used to resume. */
  conversationId?: string;
  /** The resume id this session actually adopted, when `SessionStartInput.resume`
   *  was honored. Absent means the process came up with an empty context — either
   *  no resume was asked for, or the provider refused the one it was given
   *  (pruned/expired/foreign) and the adapter fell back to a fresh conversation,
   *  which every adapter does silently. Callers need the distinction: a thread
   *  with a stored transcript sitting on a blank process is the state where
   *  "continue" means nothing to the agent, so the send path replays the
   *  transcript as context instead. */
  resumedFrom?: string;
  /** Turn currently running, if any. */
  activeTurnId?: string;
  model?: string;
  /** Reasoning-effort tier the session runs at, in the provider's own
   *  vocabulary, when the adapter knows it. Flag-based providers (Codex) take
   *  effort per turn and record nothing here; providers that fix effort when the
   *  session spawns (Claude) and providers holding it on the session (OpenCode
   *  `variant`, Cursor/Droid config-option currentValue) expose it — absent
   *  when the adapter genuinely can't know. The spawn engine reads it to inherit
   *  a parent's strength onto a child that doesn't request one. */
  effort?: string;
  mode: InteractionMode;
  /** The thread's own worktree, when the start ran it in one. Absent for a
   *  thread sharing the project's checkout — the cwd alone can't tell the two
   *  apart, since the assistant's cwd differs from its project without one. */
  worktreePath?: string;
};

// ── Attachments ────────────────────────────────────────────────────────────
// Files/images the user attaches to a prompt. A turn carries only lightweight
// *metadata* (id + name + mime + size) — never bytes. The bytes are uploaded
// once over
// IPC (agent:upload-attachment), written to a per-user attachments dir, and
// read back off disk by each adapter at dispatch, where they're re-encoded
// into whatever that CLI wants (Codex data-URL image item / Claude base64
// image block / an on-disk-path text block for non-image files). A
// `reference` attachment is the exception: it carries a text selection and its
// provenance in `reference`, needs no upload, and is inlined by the prompt
// builders. Mirror any change in apps/web/app/types/desktop.d.ts.

/** How an attachment is fed to the agent. `image` → a native vision block for
 *  providers that support it; `file` (PDFs, docs, code, anything non-image, and
 *  images a provider can't render) → an on-disk path the agent reads with its
 *  own file tools; `reference` → text selected from the conversation, inlined
 *  verbatim by the prompt builders (no file on disk). */
export type AttachmentKind = "image" | "file" | "reference";

/** The bytes-free attachment metadata that rides a turn and is persisted with
 *  the user block. `id` doubles as the on-disk addressing key for images and
 *  files; a reference has no bytes and its text lives in `reference`. */
export type ChatAttachment = {
  type: AttachmentKind;
  /** kone-minted id (also the stored file's name stem). */
  id: string;
  /** Original file name — shown in the chip and named in the path block — or
   *  a short title for a reference. */
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** Present only on `type: "reference"`: the exact selected text and its
   *  provenance. */
  reference?: TextReference;
};

/** Whether an attachment is a conversation reference rather than a file on
 *  disk. References skip upload, path resolution and the file registry.
 *
 *  One implementation for the whole app: the protocol's guard validates the
 *  exact text payload too (see packages/protocol/src/textReference.ts), so a
 *  reference-shaped record with no payload is never treated as a quote. */
export { isReferenceAttachment } from "@kone/protocol/text-reference";


/** Upload payload: the renderer ships the raw bytes (base64, no data: prefix)
 *  exactly once; the main process persists them and returns the ChatAttachment
 *  the composer then carries on the turn. */
export type UploadAttachmentInput = {
  threadId: string;
  name: string;
  mimeType: string;
  /** Base64-encoded file bytes (no `data:…;base64,` prefix). */
  data: string;
};

export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Image mime types Claude renders natively; anything else falls back to the
 *  on-disk path block. */
export const CLAUDE_NATIVE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/** A skill the user invoked on a turn: the skill's frontmatter `name`
 *  (matched case-insensitively) and the absolute path of its SKILL.md. Rides
 *  the turn beside the prose and is persisted on the user block so a reloaded
 *  thread shows the same chips. The adapter turns it into the provider's own
 *  invocation; the prompt text never carries a `/name` token for it. Mirror
 *  any change in apps/web/app/types/desktop.d.ts. */
export type SkillReference = {
  name: string;
  path: string;
};

/** One invoked skill as it crosses a boundary: the wire shape of
 *  SkillReference. The base schema stays permissive (no min): write-time
 *  strictness lives in resolveSkillReferences, which rejects blank names and
 *  non-SKILL.md paths with a sentence, and read-time strictness lives at the
 *  store read, which drops blank entries back to absent. */
export const SkillReferenceSchema = z.object({ name: z.string(), path: z.string() });

/** The list form, shared by the send-time check and the store codec. */
export const SkillReferenceListSchema = z.array(SkillReferenceSchema);

export type SendTurnInput = {
  threadId: string;
  /** The renderer-side user block id that triggered this turn, ensuring the
   *  journaled prompt and any queued turn share the same identity. */
  userBlockId?: string;
  /** Every journaled block this one turn carries, in transcript order, when
   *  it carries more than one — a batch of delivered agent messages, each its
   *  own block, sent as a single turn. `userBlockId` is the last of them. A
   *  steer names them all on turn.steered, so the reply splits above the
   *  whole batch rather than above its last message alone. */
  userBlockIds?: string[];
  /** The user's prompt text for this turn. Can be empty when `attachments`
   *  carries at least one file — an attachment-only turn is valid. */
  input: string;
  /** How this turn should be handled when the thread already has a live turn:
   *  `"queue"` = durable FIFO follow-up (the default), `"steer"` = steer the
   *  live turn when the provider supports it, else jump the queue. Absent on
   *  every path that predates the queue (and on promoted turns). */
  dispatchMode?: "queue" | "steer";
  /** Files/images attached to this turn (metadata only; bytes live on disk). */
  attachments?: ChatAttachment[];
  /** Skills the user invoked on this turn. Validated against what the
   *  thread's provider can run in its cwd before the turn is journaled; a
   *  removed or disabled skill rejects the send rather than being dropped. */
  skills?: SkillReference[];
  /** Who is saying this turn. Absent = the user. An agent sender is journaled
   *  on the block and announced to the model in a header in front of the
   *  text, so the receiving agent never mistakes it for its user. */
  sender?: MessageSender;
  /** Override the session model for this turn. */
  model?: string;
  /** The provider this turn should run on, when it differs from the thread's
   *  current owner. A busy thread queues it with that provider (the drain
   *  hands the thread in first); an idle thread is handed in before the turn
   *  is dispatched. Absent means the thread's current owner. */
  provider?: ProviderKind;
  mode?: InteractionMode;
  /** Reasoning effort tier. Providers that bake effort into the model id
   *  ignore it; flag-based providers (Codex) map it to their own turn param. */
  effort?: string;
  /** A model's chosen service tier (e.g. Codex's "fast" tier id) for this
   *  turn. Absent means the provider's default tier. */
  serviceTier?: string;
  /** A model's chosen context-window id (ModelDescriptor.contextWindows[].id,
   *  e.g. "200k"/"1m"). Like `serviceTier` this rides each turn: Claude maps it
   *  to a live `autoCompactWindow` Setting toggled without restarting the
   *  session. Absent means the model's default window. */
  contextWindow?: string;
  /** Candidate providers/models to retry, in order, when a turn fails with a
   *  429 / quota / rate-limit error. A rung that names no model runs whatever
   *  that provider picks. */
  fallbacks?: Array<{ provider: ProviderKind; model?: string }>;
};

export type TurnStartResult = {
  threadId: string;
  /** kone-owned id for the turn just accepted — or, when `queued`, the id of
   *  the queue row it waits in. */
  turnId: string;
  /** The thread was busy, so the turn waits in the queue: no provider has it
   *  yet, and `turnId` will never name a turn. */
  queued?: true;
  /** A noQueue send was held by restore, compaction, or a live turn. */
  held?: true;
  /** A steer its provider cannot take mid-turn, waiting for the tool call
   *  the turn is in to finish before kone ends the turn and it goes next
   *  (kone steer): the call, and when the wait began. */
  afterStep?: StepWait;
};

/** A kone steer wait: the running turn ends once its open tool calls finish,
 *  so what waits for it goes next (docs/agent-delivery-design.md §7). */
export type StepWait = {
  /** This wait, so Interrupt now ends the turn it was offered for and no
   *  other. */
  id: string;
  /** The turn it ends. */
  turnId: string;
  /** Whose message waits: only the user is offered Interrupt now. */
  from: "user" | "agent";
  /** The tool call it waits on, by name and target. */
  tool: { name: string; text: string } | null;
  since: number;
};

/** Outcome of a stop, split into the request and its confirmation so a caller
 *  can say which it has. `interruptRequested` is why the stop was worth
 *  issuing — a live session, a turn in flight, or a session still connecting;
 *  `confirmedStopped` is the state read after the teardown, false while a
 *  provider is still coming down (or still coming up) and could yet deliver a
 *  turn. `wasRunning` is the narrow "a session existed when we looked". */
export type ThreadStopResult = {
  interruptRequested: boolean;
  confirmedStopped: boolean;
  wasRunning: boolean;
  /** Why a stop could not be confirmed (a start or teardown that did not
   *  finish in time), when there is one. */
  detail?: string;
};

/** Thrown by `startSession` when an interrupt or stop cancelled the session
 *  start before it could run its first turn. Callers must treat it as
 *  "cancelled", not "failed", and keep the prompt rather than discarding it. */
export class StartCancelled extends Error {
  constructor(readonly threadId: string) {
    super(`Session start for ${threadId} was cancelled.`);
    this.name = "StartCancelled";
  }
}

/** What a caller of sendTurn or steerTurn asks of the hand-off. */
export type TurnSendOptions = {
  /** Runs once, the moment the provider takes the turn — before the
   *  checkpoint after it, which can take a while — so what the turn carries
   *  is settled while a crash can only lose the checkpoint. Never runs for a
   *  turn the service queued. */
  onAccepted?: (turnId: string) => void;
  /** Runs right before the turn goes to the provider, each time it does: what
   *  the turn carries is no longer certainly unsent. */
  onSending?: () => void;
  /** A steer that must land in a turn the provider is running, or not at all:
   *  refused rather than queued when no announced turn can take it. */
  liveOnly?: boolean;
  /** Return held instead of persisting this turn when the service would queue it. */
  noQueue?: boolean;
};

/** The naming source for a turn: prose first, then the invoked skill, then
 *  the first file. Empty when the turn carries nothing nameable. One helper
 *  so the dispatcher's first-turn fallback and the renderer's instant label
 *  can never drift on the order. */
export function turnLabel(draft: Pick<SendTurnInput, "input" | "attachments" | "skills">): string {
  const trimmed = draft.input.trim();
  return trimmed || draft.skills?.[0]?.name || draft.attachments?.[0]?.name || "";
}

/** Outcome of a manual context-compaction request. Resolves once the provider
 *  has compacted and the `thread.state.changed` "compacted" boundary has been
 *  observed (or synthesized) — by the time this resolves the stored usage
 *  snapshot is already invalidated, so callers can read fresh state. */
export type CompactThreadResult = {
  threadId: string;
  provider: ProviderKind;
  /** True when the provider ran its native compaction call; false when the
   *  service fell back to a provider command turn. */
  native: boolean;
};

/** One settled context compaction on a thread — the durable "when/where" the
 *  timeline renders. Written on every `thread.state.changed` "compacted"
 *  event (manual or automatic); counts are whatever the provider reported, so
 *  either side may be unknown. */
export type CompactionRecord = {
  threadId: string;
  /** Epoch millis the boundary landed. */
  at: number;
  /** Window fill before compaction, when reported. */
  beforeTokens: number | null;
  /** Window fill after compaction, when reported. */
  afterTokens: number | null;
};

/** Clean one provider-reported token count: finite numbers round to whole
 *  tokens; anything else (absent, null, non-finite) is unknown. Single site
 *  for both the adapter emission boundary and the store decode boundary, so
 *  the two can never drift on what counts as a known count. */
export function cleanCompactedCount(value: number | null | undefined): number | null {
  return value !== undefined && value !== null && Number.isFinite(value) ? Math.round(value) : null;
}

// ── side chat creation (agent:create-side-chat) ─────────────────────────────
// A side chat is a root thread with a fork pointer back at its source: the
// renderer mints the threadId (kone owns thread ids, exactly like every other
// thread), the desktop side validates + imports the source transcript, and the
// result streams as `thread.sidechat-created`. Duplicate dispatch with the
// same threadId is a replay ("exists") — requireThreadAbsent idempotency;
// requestId makes that exactly-once across app restarts. Mirror any change in
// apps/web/app/types/desktop.d.ts.

/** Provider/model/effort/mode for a forked child. Absent fields inherit the
 *  source thread (provider always inherits when unset; model only when it
 *  stays on the same provider). */
export type CreateSideChatTarget = {
  provider?: ProviderKind;
  model?: string;
  effort?: string;
  mode?: InteractionMode;
};

export type CreateSideChatInput = {
  /** Caller-chosen idempotency key. The same requestId replayed with the same
   *  threadId resolves as "exists"; replayed with a different threadId is an
   *  idempotency conflict. For the agent/MCP path this is the deterministic
   *  operationId (callerThreadId, callerTurnId, requestId) once that surface
   *  lands. */
  requestId: string;
  /** Renderer-minted id for the new side chat thread. */
  threadId: string;
  /** The thread this side chat is forked from. */
  sourceThreadId: string;
  /** Optional first prompt — dispatched as a normal first turn after
   *  creation; the bootstrap context rides it. */
  prompt?: string;
  /** Overrides the default `Sidechat: <seed>` title. */
  title?: string;
  /** Target provider/model/effort/mode for the child. */
  target?: CreateSideChatTarget;
};

export type CreateSideChatResult = {
  requestId: string;
  threadId: string;
  sourceThreadId: string;
  /** The provider the child is set up for (resolved target or source thread's). */
  provider: ProviderKind;
  /** The model the child is set up for, when one resolved. */
  model?: string;
  /** `"created"` = the fork was written; `"exists"` = a thread with this id
   *  was already there (idempotent replay of the same creation). */
  status: "created" | "exists";
};

/** Hand a thread to a provider/model — another one or the source's own. Unlike
 *  a side chat (one per source, reference-only, never re-handed), a handoff is
 *  an ownership transfer: the new thread continues the same task on the target
 *  provider/model from the imported transcript, and it may itself be handed
 *  off again once it has run a native turn. Many handoffs may leave one
 *  source — each is its own continuation. */
export type CreateHandoffInput = {
  /** Caller-chosen idempotency key. The same requestId replayed with the same
   *  threadId resolves as "exists"; replayed with a different threadId is an
   *  idempotency conflict. */
  requestId: string;
  /** Renderer-minted id for the new handoff thread. */
  threadId: string;
  /** The thread being handed off. */
  sourceThreadId: string;
  /** The provider/model the handoff continues on. Provider is required.
   *  Model falls back to the source's when staying on the same provider, else
   *  the target provider's default. Naming the source's own provider/model is
   *  allowed — it starts a fresh continuation, not a resume. */
  target: {
    provider: ProviderKind;
    model?: string;
    effort?: string;
    /** Explicit service tier for the continuation; null means the provider default
     *  rather than inheriting a Fast tier from the source. */
    serviceTier?: string | null;
    /** Explicit context-window choice; null means the model default rather than
     *  inheriting the source window. */
    contextWindow?: string | null;
    mode?: InteractionMode;
  };
  /** Overrides the default (the source thread's title — a handoff continues
   *  the same task, so it keeps its name). */
  title?: string;
} & HandoffCut;

export type CreateHandoffResult = {
  requestId: string;
  threadId: string;
  sourceThreadId: string;
  /** The provider the handoff continues on. */
  provider: ProviderKind;
  /** The model the handoff continues on, when one resolved. */
  model?: string;
  /** `"created"` = the handoff was written; `"exists"` = a thread with this
   *  id was already there (idempotent replay of the same creation). */
  status: "created" | "exists";
};

/** One thread continued out of a source thread — the timeline's "Handed to"
 *  and "Branched from here" markers. Metadata only; the transcript stays on
 *  disk until opened. */
export type ContinuationLink = {
  threadId: string;
  provider: ProviderKind;
  model?: string;
  title?: string;
  /** Epoch millis when the fork was created. */
  handedAt: number;
} & (
  | { kind: "handoff" }
  | {
      /** A branch took the conversation from one reply onwards, so the marker
       *  sits against that reply rather than at the end of the thread. */
      kind: "branch";
      fromBlockId: string;
    }
);

/** Hand a thread INTO new hands without leaving it. A handoff mints a new
 *  thread seeded with the old one's transcript; a hand-in performs the same
 *  context transfer on the thread the user is already in — the thread id, its
 *  title, its blocks and its place in the project all survive, and only the
 *  provider session underneath is replaced. What the user sees is one
 *  conversation that changed hands, not two conversations that share a past. */
export type HandInTarget = {
  provider: ProviderKind;
  model?: string;
  effort?: string;
  mode?: InteractionMode;
};

export type HandInInput = {
  /** The live thread changing hands. Unchanged by the operation — it is the
   *  thread that carries on. */
  threadId: string;
  /** Who the thread carries on with. Provider is required; model and effort
   *  fall back to the target provider's defaults when absent. */
  target: HandInTarget;
  /** Keep the thread's durable follow-ups across the swap. Set by a switch the
   *  queue drain delivers between two rows; the immediate, user-initiated
   *  hand-in leaves it off, so its teardown still cancels queued follow-ups as
   *  it always has. */
  preserveQueue?: boolean;
};

export type HandInResult = {
  /** The same thread id that went in — a hand-in never mints a thread. */
  threadId: string;
  /** The hand-in that was recorded, as the timeline will read it back. */
  record: HandInRecord;
  /** The session the target provider came up on, bound to the same thread.
   *  Returned because `startSession` is not idempotent: the caller adopts
   *  this rather than starting a second session for the same thread. */
  session: Session;
};

/** One stretch boundary in a thread's provider history: the moment it passed
 *  from one provider/model to another. Metadata only — the transcript either
 *  side of the boundary is the thread's own blocks. Models are optional
 *  because a thread that never ran a named model has none to name; absent
 *  means nothing was recorded, never an empty label. */
export type HandInRecord = {
  threadId: string;
  fromProvider: ProviderKind;
  fromModel?: string;
  toProvider: ProviderKind;
  toModel?: string;
  /** Epoch millis when the thread changed hands. */
  at: number;
  /** Block ids the one-shot replay omitted for lack of budget, recorded when
   *  the bootstrap was built so the agent can read the rest back and the
   *  timeline can say what was left out. Absent when nothing was omitted. */
  omittedBlockIds?: string[];
  /** Item ids inside the omitted blocks, for the same read-back. */
  omittedItemIds?: string[];
};

export type ApprovalDecision = "allow-once" | "allow-always" | "reject-once" | "reject-and-stop";

// ── tool approvals ───────────────────────────────────────────────────────────
// When the thread's InteractionMode is restrictive enough that the provider
// asks before an action (Codex's `item/*/requestApproval` server requests,
// Claude's `canUseTool` callback, ACP `session/request_permission`, OpenCode's
// `permission.asked`), the adapter parks the request on a promise and emits
// `approval.requested` instead of auto-answering it. The renderer shows the
// approve/reject prompt; the picked decision (ApprovalDecision) is handed back
// via respondToRequest, which resolves the parked promise and turns into the
// provider-native reply. `approval.resolved` is the adapter's ack. The four
// decline / cancel): `allow-once` accepts the single call, `allow-always`
// accepts the call AND auto-allows the rest of the live session (Claude) or
// applies the provider's persistent suggestion, `reject-once` denies the call
// and the turn continues, `reject-and-stop` denies the call AND interrupts the
// turn (Codex `cancel`, ACP `cancelled`, OpenCode reject + abort). Mirror any
// change in apps/web/app/types/desktop.d.ts.

/** What an approval is being asked to allow. `tool` is the catch-all for a
 *  permission/call kone doesn't classify further. */
export type ApprovalRequestKind = "command" | "file-read" | "file-change" | "permission" | "tool";

/** A parked provider-side request for the user's go-ahead before the agent
 *  runs something — normalized across every provider's approval surface. */
export type ApprovalRequest = {
  kind: ApprovalRequestKind;
  /** The headline — the command line, the path, the tool name. */
  title: string;
  /** The provider's stated reason, when it gives one. */
  detail?: string;
};

// ── mid-turn user-input questions ────────────────────────────────────────────
// When the agent needs to ask the user something mid-turn — Claude's built-in
// `AskUserQuestion` tool, Codex's `item/tool/requestUserInput` app-server
// request — both are normalized into this one provider-neutral shape.
// The adapter parks the provider callback on a promise, emits a
// `user-input.requested` event, and resolves the promise when the renderer calls
// respondToUserInput — which returns the answers to the provider so the turn
// continues. Mirror any change in apps/web/app/types/desktop.d.ts.

/** One choice offered for a question. `description` is a short gloss under the
 *  label (Claude's AskUserQuestion always provides one; Codex may not). */
export type UserInputQuestionOption = {
  label: string;
  description?: string;
};

/** One question the agent asks the user mid-turn. A question with no `options`
 *  is a free-text prompt. */
export type UserInputQuestion = {
  /** Stable key the answer is filed under. For Claude this MUST equal the full
   *  question text — the SDK looks answers up by text, not by a synthetic id
   *  (see ClaudeAdapter.handleAskUserQuestion). */
  id: string;
  /** Short category/label shown as the question's chip. */
  header: string;
  /** The full question prompt shown to the user. */
  question: string;
  /** The choices offered; empty means a free-text answer. */
  options: UserInputQuestionOption[];
  /** Whether more than one option may be picked. Defaults to single-select. */
  multiSelect?: boolean;
  /** The provider takes back only one of the offered options (Antigravity's
   *  native questions): no typed answer, and no files on the answer. */
  fixedChoice?: boolean;
  /** Images the agent attached to the question (kone's `ask_question` only):
   *  already in the thread's attachment store, drawn from `attachment://`. */
  images?: ChatAttachment[];
  /** A live visual the agent attached to the question (kone's `ask_question`
   *  only), stored and drawn exactly like one `visual_show` puts in a reply. */
  visual?: QuestionVisual;
};

/** A dynamic visual inside a question: the same record `visual_show` answers
 *  with (@kone/protocol/visual-render's VisualRef), restated here so the
 *  renderer's mirror needs no protocol import. */
export type QuestionVisual = {
  attachmentId: string;
  title: string;
  height: number;
  heights?: Array<[number, number]>;
};

/** The user's answers, keyed by question id → a single value (free text, or a
 *  single choice's label) or an array of labels (multi-select). `null` means the
 *  question was skipped — e.g. the whole request was cancelled/interrupted. */
export type UserInputAnswers = Record<string, string | string[] | null>;

/** Files the user attached to their answers, keyed by question id: uploaded
 *  through the composer's attachment path (agent:upload-attachment) before
 *  the answer is sent, so only bytes-free metadata rides the answer. */
export type UserInputAnswerAttachments = Record<string, ChatAttachment[]>;

/** How many files one answer may carry, across all its questions. */
export const MAX_USER_INPUT_ANSWER_ATTACHMENTS = 8;

// ── persisted conversation history ───────────────────────────────────────────
// What the ConversationStore reads back off disk. Kept in the renderer's own
// UserBlock | AssistantBlock timeline shape so a reloaded thread drops straight
// into `blocks` with no translation. Mirror in apps/web/app/types/desktop.d.ts.

/** A stored thread's metadata, without its transcript. */
export type StoredThreadMeta = {
  threadId: string;
  projectPath: string;
  provider: ProviderKind;
  model?: string;
  conversationId?: string;
  createdAt: number;
  updatedAt: number;
  /** The branch this thread's working directory was on when it last ran — its
   *  worktree's branch when it has one, the project's otherwise. */
  branch?: string | null;
  /** What this thread asked for: its own worktree, or the project's checkout.
   *  Absent reads as "local". */
  envMode?: ThreadEnvMode;
  /** The worktree this thread owns, once `git worktree add` has succeeded. Null
   *  while a chosen worktree is still being built, and on every local thread.
   *  Distinct from `projectPath`, which stays the thread's identity: this is
   *  where it runs, that is what it belongs to. */
  worktreePath?: string | null;
  /** The branch a pending worktree was asked for. Set alongside the intent
   *  before the build, cleared when the worktree materializes or the thread
   *  returns to local. Null on threads that never asked, asked without naming
   *  a branch, or already have their directory. */
  requestedBranch?: string | null;
  /** Working-tree diffstat snapshotted at the thread's last turn. */
  added?: number;
  removed?: number;
  /** Tokens spent on the thread — cumulative for providers that report a running
   *  total (Codex), summed across turns for per-turn reporters (Claude). */
  tokens?: number;
  /** What the thread has cost in USD, priced per token bucket (fresh input,
   *  cache read, cache write, output) from its turn usage. Absent when no
   *  pricing source knows the model. */
  costUsd?: number;
  /** The user's chosen per-thread knobs, persisted so a reopened thread restores
   *  the picker exactly where the user left it (a thread whose last turn ran at
   *  max effort / fast tier reopens with those selections instead of boot
   *  defaults). Absent on threads that predate selection persistence. Each knob
   *  is a ModelDescriptor axis id — the same values SendTurnInput carries. */
  selection?: {
    effort?: string;
    serviceTier?: string;
    /** The chosen context-window id (ModelDescriptor.contextWindows[].id).
     *  Named distinctly from the token-meter `contextWindow` number below —
     *  that one is a last-reported usage snapshot, this is a user choice. */
    contextWindow?: string;
    mode?: InteractionMode;
  };
  /** The last assistant message uuid of the conversation (Claude only), for
   *  reliable resume — see SessionStartInput.resumeSessionAt. Persisted live
   *  from ProviderRefs.resumeSessionAt like conversationId. */
  resumeSessionAt?: string;
  /** Pins live in the DB (v18), not browser localStorage — a pinned thread
   *  follows the thread across profiles. */
  isPinned?: boolean;
  /** Timestamp when the thread was pinned (v1 baseline), or null if unpinned. */
  pinnedAt?: number | null;
  /** Timestamp when the thread was archived (v1 baseline), or null if active. */
  archivedAt?: number | null;
  /** Recency ordering key: last conversation activity. */
  lastActivityAt?: number;
  /** For side chats and forks: the thread this was forked from. */
  sourceThreadId?: string;
  /** For spawned threads: the parent thread id. */
  parentThreadId?: string;
  /** For child threads: kind of relationship to the parent. */
  relationshipToParent?: RelationshipToParent | null;
  /** Your standing answer on whether this thread still has a claim on you
   *  (v29). Done is a fact about you, not about the work: it stops the thread
   *  asking without stopping the agent, closing the thread, or archiving it.
   *
   *  Three values, three different answers. A timestamp is "I marked it then" —
   *  and it expires by comparison with `lastActivityAt`, so a thread the agent
   *  has spoken in since is asking again whatever the stamp says, and nothing
   *  has to write here when a turn lands. Null is "I never said", which leaves
   *  the thread free to be counted done once it has been quiet long enough.
   *  Zero is "I said it is not done", which outranks age.
   *
   *  Never read it alone — go through isThreadDone, which holds all three. */
  doneAt?: number | null;
  /** When you last had this thread in front of you (v30), or null for a thread
   *  written before the column existed / never opened since.
   *
   *  Unread is the comparison with `lastActivityAt`, not a flag: the agent has
   *  spoken since you last looked. A stamp has one writer — the surface showing
   *  the thread — where a flag would need one writer to set it on every turn and
   *  another to clear it on every open, with a crash between the two leaving a
   *  thread permanently shouting or permanently quiet.
   *
   *  Never read it alone — go through isThreadUnread. */
  lastVisitedAt?: number | null;
  /** When a turn last failed on a provider usage limit (v30), or null. A real
   *  state distinct from a plain failure: the thread is waiting out a provider
   *  limit, not broken. `limitResetAt` is the provider's own reset time when it
   *  gave one — null means unknown, never guessed. */
  limitedAt?: number | null;
  limitResetAt?: number | null;
  /** When a snooze expires (v30), or null. A future value means the thread is
   *  snoozed unless a wake-early rule clears it; `snoozedAt` is when it was
   *  set, so a failure or completion after it can wake the thread early. */
  snoozedUntil?: number | null;
  snoozedAt?: number | null;
  /** Last context-window snapshot the thread reported, so a reopened thread can
   *  restore its meter fill immediately instead of showing empty until the next
   *  turn. Overwritten (not accumulated) at each token-usage event. */
  contextUsed?: number;
  contextWindow?: number;
  compactsAutomatically?: boolean;
  /** Agent-generated (or first-turn word-fallback) working title. Absent on
   *  threads that predate title persistence or have never received a turn. */
  title?: string;
  /** Present when this thread is a side chat (or any future fork): the
   *  handoff context — source thread, fork point, import time, bootstrap
   *  status. The renderer reads it to label + filter the timeline. */
  forkContext?: ForkContext;
  /** Present for app-owned relationships (side chats today, subagents with
   *  the spawn design). `relationshipToParent === "side_chat"` is the
   *  discriminator. */
  lineage?: ThreadLineage;
  /** A contractor's terms: set on a thread an agent contracted, which is a
   *  `"delegation"` edge whose identity came from the contract rather than the
   *  roster. Absent on every other thread. */
  contract?: ContractTerms;
  /** Set once a contract is over: the contractor reported its deliverable, or
   *  the contracting agent withdrew it. Absent while the contract is open —
   *  between turns a contractor is idle, not done. */
  contractClosed?: { at: number; reason: ContractClosedReason };
  /** Short text excerpt or preview of the latest turn/prompt. */
  snippet?: string;
};

/** What one request was sent with. The two travel together everywhere a user
 *  block does — journaled by the same insert, copied by the same fork, handoff
 *  and export — so they are named once here and spread in rather than restated
 *  field by field at each boundary. Both stored verbatim: the tier as the
 *  renderer's own tag, the model as the raw provider id. Absent means nothing
 *  was recorded, which never claims a switch. */
export type TurnStamp = {
  effort?: string;
  model?: string;
};

/** Carry a request's stamps from whatever holds them — a block row off disk, a
 *  stored block, another stamp — onto the row being built from it. A null or
 *  absent axis is left unset rather than written as empty, so "nothing
 *  recorded" survives every copy. */
export function copyTurnStamp(
  from: { effort?: string | null; model?: string | null },
  to: TurnStamp,
): void {
  if (from.effort) to.effort = from.effort;
  if (from.model) to.model = from.model;
}

/** Who said a message. Canonical definition lives in @kone/protocol (shared
 *  with the renderer); absent on a block means the user typed it. */
export type {
  AgentSender,
  MessageKind,
  MessageSender,
  SenderRelationship,
} from "@kone/protocol/message-sender";
import type { MessageSender } from "@kone/protocol/message-sender";
export type { ContractTerms } from "@kone/protocol/contract";
import type { ContractClosedReason, ContractTerms } from "@kone/protocol/contract";
import type { ThreadAgentBinding } from "./rosterRecord.js";
import type { ConversationStore } from "./ConversationStore.js";

/** One imported transcript row, in the shape `writeForkThread` takes. */
export type ForkImportedBlock = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
  attachments?: ChatAttachment[];
  /** Who said a user-role row; absent = the user. */
  sender?: MessageSender;
} & TurnStamp;

/** One reconstructed block — the persisted form of a renderer timeline block. */
export type StoredBlock =
  | ({
      id: string;
      role: "user";
      text: string;
      at: number;
      attachments?: ChatAttachment[];
      /** Skills invoked on this prompt, as they were sent. */
      skills?: SkillReference[];
      /** Where the block came from. Absent = `"native"` (a live conversation
       *  row); `"fork-import"` = copied in from a side chat's source thread,
       *  carrying its original `at` and never refreshing `updated_at`. */
      source?: BlockSource;
      /** Who said it. Absent = the user; an agent's brief, follow-up or
       *  message carries the agent and how it relates to this thread. */
      sender?: MessageSender;
      /** Delivered into a turn that was already running, not a turn of its own. */
      steered?: boolean;
    } & TurnStamp)
  | {
      id: string;
      role: "assistant";
      turnId: string;
      items: RuntimeItem[];
      state: "running" | RuntimeTurnState;
      error?: string;
      at: number;
      endedAt?: number;
      source?: BlockSource;
      /** On the piece of a turn that follows a message steered into it: the
       *  id of the turn's first piece. Absent on a turn's first (or only)
       *  piece. */
      continues?: string;
    };

/** A thread reloaded from disk: metadata plus its blocks in arrival order. */
export type StoredThread = StoredThreadMeta & { blocks: StoredBlock[] };

/** Lifetime, fully-local usage stats for the profile board — aggregated in SQL
 *  across every project's threads (never a cloud call). A prompt is one user
 *  block; day/hour buckets are the machine's local calendar (SQLite `localtime`).
 *  Ranked lists come newest-first-count already sorted, so the renderer just
 *  slices. */
export type ProfileStats = {
  generatedAt: number;
  totals: {
    /** Threads that carry at least one user prompt (archived included). */
    threads: number;
    /** User blocks — the count of turns the user has sent. */
    prompts: number;
    /** Summed per-turn totals; falls back to the threads' cumulative scalar
     *  when no per-turn audit rows exist yet. */
    tokens: number;
    inputTokens: number;
    outputTokens: number;
    /** Distinct project paths touched. */
    projects: number;
  };
  streak: {
    /** Consecutive local days with activity ending today (or yesterday). */
    current: number;
    longest: number;
    /** The single most active local day by prompt count. */
    peakDay: { date: string; count: number } | null;
  };
  /** One entry per active local day, ascending by date (YYYY-MM-DD). */
  activity: Array<{ date: string; count: number }>;
  /** Prompts binned by local hour 0–23 (only non-empty hours). */
  hours: Array<{ hour: number; count: number }>;
  mostActiveHour: number | null;
  /** Threads grouped by provider, most-used first. */
  providers: Array<{ provider: ProviderKind; count: number }>;
  /** Threads grouped by model (+ its provider), most-used first. */
  models: Array<{ model: string; provider: ProviderKind; count: number }>;
  /** Threads grouped by chosen reasoning effort, most-used first. */
  reasoning: Array<{ effort: string; count: number }>;
  /** Projects ranked by prompts sent within them, most-worked first. */
  projects: Array<{ path: string; name: string; prompts: number }>;
};

// ── durable turn queue ──────────────────────────────────────────────────────
// A user follow-up sent while a turn runs is durably enqueued (survives
// crashes), promoted automatically when the active turn settles, cancelled on
// stop/thread-delete, and steerable mid-turn. The store slice (owned by
// ConversationStore.ts) persists rows and owns claim/cancel semantics;
// AgentService owns the dispatch side — enqueueing on the busy intercept,
// promoting on settlement, cancelling on stop.

/** A queued follow-up for one thread, as the store reads it back. Defined
 *  beside the store (conversationStoreTypes) and re-exported here: the
 *  service, the IPC and the renderer mirror all read the one shape the store
 *  actually returns. */
export type { QueuedTurnRow } from "./conversationStoreTypes.js";

/** The store surface AgentService's queue slice drives: ConversationStore's
 *  own methods, picked rather than restated, so the service is checked
 *  against what the store really does — every call returns synchronously,
 *  and a stand-in that doesn't is a type error, not a silent `.catch()` on
 *  a boolean. `loadThread` is the one transcript read the queue path needs
 *  (deriving the user block id for a row). */
export type QueuedTurnStore = Pick<
  ConversationStore,
  | "enqueueQueuedTurn"
  | "claimNextQueuedTurn"
  | "claimQueuedTurn"
  | "isQueuedTurnClaimed"
  | "markQueuedTurnPromoted"
  | "releaseQueuedTurn"
  | "refuseQueuedTurn"
  | "cancelQueuedTurn"
  | "cancelQueuedTurnsForThread"
  | "listQueuedTurns"
  | "pendingQueueIds"
  | "queueBoundary"
  | "reorderQueuedTurns"
  | "editQueuedTurn"
  | "latestUserBlockId"
  | "loadThread"
  | "recoverStaleClaims"
  | "markUserBlockSteered"
>;

// ── thread lineage & fork context (side chats) ───────────────────────────────
// A side chat is a user-initiated child conversation forked from a parent
// thread (docs/side-chat-design.md): it inherits the parent's transcript as
// *reference-only* context, runs as its own root thread, and never pollutes
// the parent. The data model extends the thread-spawning design's lineage
// block — side chats are still ROOTS for archive/retention subtree logic, so
// the relationship is a pointer, not a containment edge (`parentThreadId`
// stays null, subtree walks ignore them).
//
// The discriminator for "is this thread a side chat" is
// `lineage.relationshipToParent === "side_chat"` — never a title prefix, never
// a message source. Mirror any change in apps/web/app/types/desktop.d.ts.

/** How an app-owned thread relates to another thread. `"subagent"` =
 *  agent-initiated work unit spawned as an anonymous worker; `"delegation"` =
 *  agent-initiated work handed to a persistent project-team agent, bound to it
 *  so the child runs as that agent (its identity and model preference);
 *  `"side_chat"` = user-initiated fork. Both agent-initiated kinds
 *  are spawned children — the discriminator only records whether the work went
 *  to a named agent (delegation) or a throwaway worker (subagent). */
export type RelationshipToParent = "subagent" | "delegation" | "side_chat";

/** Whether a lineage marks an agent-spawned child — one a parent can wait on
 *  and read, and which counts toward the breadth caps. True for both spawn
 *  kinds (an anonymous `"subagent"` worker and a `"delegation"` to a named
 *  agent); false for a `"side_chat"` fork, which is a root, not a descendant. */
export function isSpawnedRelationship(
  relationship: RelationshipToParent | null | undefined,
): boolean {
  return relationship === "subagent" || relationship === "delegation";
}

/** Thread lineage for app-owned relationships. Side chats are roots:
 *  `parentThreadId` is null and archive/retention subtree walks ignore them. */
export type ThreadLineage = {
  parentThreadId: string | null;
  relationshipToParent: RelationshipToParent | null;
  rootThreadId: string;
};

/** Stored handoff context — the fork point and what was imported. */
export type ForkContext = {
  /** The thread this fork was created from. */
  sourceThreadId: string;
  /** Id of the last native block in the source at import time. Provenance
   *  only — the import is never truncated, so this does not mark a cut. */
  forkPointBlockId: string | null;
  /** Epoch millis when the fork was created. */
  importedAt: number;
  /** One-shot bootstrap flag: `"pending"` until the thread's first turn
   *  completes, then `"completed"`. Gates the context injection
   *  (see sidechat.ts) so the imported transcript is handed to the model
   *  exactly once. */
  bootstrapStatus: "pending" | "completed";
  /** What kind of fork this is. Absent reads as `"side_chat"` — every row
   *  written before the field existed is one. An `"edit"` fork is a retry
   *  from an edited earlier message: its copied prefix is real history shown
   *  in the timeline (never hidden like side-chat reference context), and its
   *  first turn continues the conversation rather than starting a bounded
   *  side investigation. A `"handoff"` fork hands the whole conversation to a
   *  provider/model (another one or the source's own): same continuation
   *  framing as an edit fork, but the import covers the full transcript and
   *  the bootstrap names the source provider as the previous owner. */
  forkKind?: ForkKind;
  /** The source thread's provider at import time. Durable provenance — the
   *  source row may be deleted or re-pathed later, but the handoff still
   *  names where it came from. Only written for `"handoff"` forks. */
  sourceProvider?: ProviderKind;
  /** The source thread's model at import time, alongside `sourceProvider` —
   *  what the timeline's "Handed from" marker names. Only written for
   *  `"handoff"` forks. */
  sourceModel?: string;
  /** A native fork to perform when this thread's session first starts: the
   *  provider conversation to fork and the turn to fork at. Present only on a
   *  native fork thread, whose import is empty — the first start asks the
   *  provider to fork instead of replaying history. */
  nativeFork?: NativeForkTarget;
  /** Block ids the one-shot replay omitted for lack of budget, recorded when
   *  the bootstrap was built so the agent can read the rest back and the
   *  timeline can say what was left out. Absent when nothing was omitted. */
  omittedBlockIds?: string[];
  /** Item ids inside the omitted blocks, for the same read-back. */
  omittedItemIds?: string[];
};

/** The user-initiated fork kinds. `"side_chat"` borrows the transcript as
 *  reference-only context for a bounded side investigation; `"edit"` rewinds
 *  to an earlier user message and continues from an edited replacement;
 *  `"handoff"` hands the whole conversation to a provider/model — another one
 *  or the source's own — which continues the same task from the imported
 *  transcript; `"branch"` takes the conversation from a chosen reply instead
 *  of from its end — the same continuation as a handoff, cut short.
 *
 *  A branch is a separate kind rather than a handoff with a cut point
 *  because the two answer different questions: a handoff asks "who continues
 *  this?", a branch asks "from where?". They diverge on the wording the new
 *  session is bootstrapped with and on what the timeline should call the
 *  marker. One field the renderer can switch on keeps both from having to
 *  re-derive it from the presence of a cut point. */
export type ForkKind = "side_chat" | "edit" | "handoff" | "branch";

/** Whether a stored fork context marks an edit-and-resend retry rather than a
 *  side chat. Absent `forkKind` is always a side chat. */
export function isEditForkContext(context: ForkContext | null | undefined): boolean {
  return context?.forkKind === "edit";
}

/** Whether a stored fork context marks a provider/model handoff. A handoff
 *  is a continuation like an edit fork (its import is real history, shown in
 *  the timeline and replayed as the conversation to continue), not
 *  reference-only context like a side chat. */
export function isHandoffForkContext(context: ForkContext | null | undefined): boolean {
  return context?.forkKind === "handoff";
}

/** Whether a stored fork context marks a branch — the conversation taken
 *  from a chosen reply rather than from its end. A continuation like a
 *  handoff (its import is real history, shown in the timeline and replayed
 *  as the conversation to continue), never reference-only context. */
export function isBranchForkContext(context: ForkContext | null | undefined): boolean {
  return context?.forkKind === "branch";
}

/** Whether a stored fork context continues the conversation it came from,
 *  rather than borrowing it as reference. Handoffs and branches both do; a
 *  side chat does not. Callers that must treat a continuation's import as the
 *  conversation's real history ask this instead of naming one kind. */
export function isContinuationForkContext(context: ForkContext | null | undefined): boolean {
  return isHandoffForkContext(context) || isBranchForkContext(context);
}

/** Which continuation is being created: the whole conversation to new hands,
 *  or the conversation cut short at one reply. Read `kind` once — never
 *  re-derive it from the presence of a cut point. */
export type HandoffCut =
  | { kind: "handoff" }
  | {
      kind: "branch";
      /** Cut the imported transcript here: copy the source's blocks up to and
       *  INCLUDING this one and drop everything after it. Names a block in the
       *  SOURCE thread — a fork's own blocks get re-minted ids, so an id from
       *  anywhere else matches nothing and is rejected rather than silently
       *  importing the whole transcript. */
      throughBlockId: string;
    };

/** Blank means absent: whitespace-only strings read as undefined so stored
 *  rows never carry an empty label where nothing was recorded. */
export function nonBlank(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Fork a thread at one of its user blocks (edit-and-resend of an earlier
 *  message). The renderer mints the fork's thread id; blocks 1..N-1 are
 *  copied verbatim into it and the edited text is journaled as its newest
 *  user block, so the source thread is never mutated. The fork's first turn
 *  is dispatched right after creation. */
export type ForkThreadAtBlockInput = {
  /** Caller-chosen idempotency key. The same requestId replayed with the same
   *  threadId resolves as "exists"; replayed with a different threadId is an
   *  idempotency conflict. */
  requestId: string;
  /** Renderer-minted id for the new fork thread. */
  threadId: string;
  /** The thread holding the message being edited. */
  sourceThreadId: string;
  /** The source thread's user block being replaced. */
  blockId: string;
  /** The edited replacement text. */
  editedText: string;
};

export type ForkThreadAtBlockResult = {
  requestId: string;
  threadId: string;
  sourceThreadId: string;
  /** `"created"` = the fork was written and its first turn dispatched;
   *  `"exists"` = a thread with this id was already there (idempotent replay
   *  of the same creation — the turn is not dispatched twice). */
  status: "created" | "exists";
};

/** Fork a thread from any finished run at a chosen turn — the conversation
 *  taken from that run's end. Accepts exactly the shape a conversation-only
 *  rewind names (`{ sourceThreadId, turnId, userBlockId }`), so a revert that
 *  refuses a file restore can offer this fork as its alternative. Reuses the
 *  branch continuation: the import is the source's history through the chosen
 *  turn's last block. No provider session is started — the first send chooses
 *  provider/model, falling back to the source's own as a placeholder. */
export type ForkThreadAtTurnInput = {
  /** Caller-chosen idempotency key, as create-handoff/create-side-chat use. */
  requestId: string;
  /** Renderer-minted id for the new fork thread. */
  threadId: string;
  sourceThreadId: string;
  /** The finished turn to continue from. */
  turnId: string;
  /** The turn's prompt block, when the caller has it. A turn whose assistant
   *  block exists cuts at that block (the run's end); a turn that produced no
   *  answer block falls back to the prompt block. */
  userBlockId: string | null;
  /** The provider/model the fork continues on. Omitted leaves the source's
   *  provider/model as a placeholder — the first send may choose differently
   *  while the fork has no session or conversation yet. */
  target?: {
    provider: ProviderKind;
    model?: string;
    effort?: string;
    mode?: InteractionMode;
  };
  title?: string;
  /** Whether the target provider can fork natively (the caller resolves this
   *  from the adapter's supportsFork capability). When true and the source has
   *  a native conversation id, the fork is native; otherwise it is the
   *  portable branch import. */
  supportsFork?: boolean;
};

export type ForkThreadAtTurnResult = {
  requestId: string;
  threadId: string;
  sourceThreadId: string;
  provider: ProviderKind;
  model?: string;
  /** `"created"` = the fork was written; `"exists"` = a thread with this id
   *  was already there (idempotent replay of the same creation). */
  status: "created" | "exists";
};

/** A conversation-only rewind: the source keeps its files and its turns, and
 *  the conversation continues from a finished turn's end in a new thread. This
 *  is exactly the rewind target a file-restore refusal hands over
 *  (`{ sourceThreadId, turnId, userBlockId }`), plus the caller-minted
 *  creation ids every fork path takes. No session starts and nothing is sent:
 *  the fork waits for the user's first message like any lazy fork. */
export type RewindConversationOnlyInput = {
  /** Caller-chosen idempotency key, as create-handoff/create-side-chat use. */
  requestId: string;
  /** Renderer-minted id for the new thread. */
  threadId: string;
  /** The thread to rewind. */
  sourceThreadId: string;
  /** The finished turn to continue from. */
  turnId: string;
  /** The turn's prompt block, or null when the turn has none (a steer, or a
   *  prompt that was never journaled). Null cuts at the turn's last assistant
   *  block instead. */
  userBlockId: string | null;
};

export type RewindConversationOnlyResult = ForkThreadAtTurnResult;

/** Deliver a fork's or side chat's outcome back into its source thread as an
 *  attributed summary block. Data only — the caller emits the timeline event. */
export type MergeBackInput = {
  sourceThreadId: string;
  forkThreadId: string;
  /** The summary to deliver. When omitted, the fork's latest assistant reply
   *  is used. */
  summaryText?: string;
  at?: number;
};

export type MergeBackResult = {
  sourceThreadId: string;
  forkThreadId: string;
  /** The attributed (system-sender) block written into the source. */
  block: Extract<StoredBlock, { role: "user" }>;
};

/** Where a stored block came from: a live conversation row (`"native"`) or a
 *  fork import (`"fork-import"`). Imported rows carry their original `at` and
 *  are not activity — they never refresh a thread's `updated_at`. */
export type BlockSource = "native" | "fork-import";

// ── thread spawning (agent-owned child threads) ──────────────────────────────
// docs/thread-spawning-design.md. A running agent asks kone — over the MCP
// gateway — to open a NEW thread on any installed provider, with its own
// prompt, model and effort, and kone drives that thread to completion in the
// main process. The child is a first-class thread: it appears in the sidebar,
// persists, is resumable, and the user can open it.
//
// This is deliberately NOT the same thing as a provider-native subagent
// (`SubagentRun` below): that is one CLI running nested agents inside a single
// turn. A spawned thread is kone opening a second provider session. Both are
// called "subagent" in the UI; `lineage.relationshipToParent === "subagent"`
// is the discriminator for the app-owned kind.
//
// Mirror any change in apps/web/app/types/desktop.d.ts.

/** How long a chain of agents handing work to agents may get. The root thread
 *  is depth 0, an agent it delegates to (or contracts) is depth 1, and one that
 *  agent delegates to is depth 2 — which may not hand work to another agent.
 *
 *  Workers are outside this count: any agent may start workers, at any depth,
 *  because a worker can never start anything itself (spawnGuards refuses it) —
 *  so a worker is always a leaf, one level below its agent, and the tree's
 *  depth is bounded by this constant plus one. */
export const MAX_DELEGATION_DEPTH = 2;

/** How many spawned children one parent thread may have running at once. */
export const MAX_LIVE_CHILDREN_PER_PARENT = 12;

/** How many spawned threads may be running app-wide at once, across every
 *  parent and project — the backstop against a fork bomb. */
export const MAX_LIVE_SPAWNED_THREADS = 32;

/** Where the child should run. `provider` is required — an agent choosing to
 *  spawn should choose deliberately; the other fields fall back to the
 *  parent's when the parent is on the same provider. */
export type SpawnTarget = {
  provider: ProviderKind;
  /** ModelDescriptor.id from `agent_directory`. A model that is not in the
   *  provider's discovered catalog is rejected (with the catalog), never
   *  silently swapped — the model is a deliberate choice. */
  model?: string;
  /** Reasoning-effort tier, in the provider's own vocabulary. Unlike `model`,
   *  an unsupported effort is dropped (the provider's default applies) and
   *  reported back in `SpawnThreadResult.adjustments` — effort is a nicety,
   *  not a decision worth failing a spawn over. Omitted, the child inherits the
   *  parent session's effort; `null` is the deliberate other answer — run at the
   *  provider's own default — and is resolved once, in `checkSpawn`. */
  effort?: string | null;
};

export type SpawnThreadInput = {
  /** The thread doing the spawning. Server-derived from the caller's gateway
   *  credential — never agent-supplied, so a child's parentage cannot be
 */
  parentThreadId: string;
  /** The parent's running turn, for idempotency scoping. */
  parentTurnId: string;
  /** Agent-supplied idempotency key. `(parentThreadId, parentTurnId,
   *  requestId)` is the exactly-once seam: a replay with the same fingerprint
   *  returns the original result instead of spawning twice. */
  requestId: string;
  /** The child's first turn — the brief the spawned agent wakes up to. */
  prompt: string;
  /** Overrides the prompt-derived working title. */
  title?: string;
  target: SpawnTarget;
  /** Approval policy for the child. Clamped to the parent's — a child can be
   *  more restrictive than its parent, never less (privilege never escalates
   *  across a spawn). Defaults to the parent's mode. */
  mode?: InteractionMode;
};

/** A target the caller asked for that kone had to change to make the spawn
 *  work, so the parent agent is told rather than silently surprised. */
export type SpawnAdjustment = {
  field: "model" | "effort" | "mode";
  requested: string;
  applied: string | null;
  reason: string;
};

export type SpawnThreadResult = {
  requestId: string;
  /** The child thread's kone id — the handle for `agent_wait` and
   *  `agent_read`. Minted in the main process; agents never choose ids. */
  threadId: string;
  parentThreadId: string;
  title: string;
  provider: ProviderKind;
  model?: string;
  effort?: string;
  mode: InteractionMode;
  /** Set when the model the child was planned for could not be started and the
   *  engine moved down its fallback chain: the candidate that was abandoned, so
   *  the dispatching agent can see that `provider`/`model` above are not what it
   *  asked for and why. */
  failedOverFrom?: { provider: ProviderKind; model?: string; reason: string };
  /** The child's FIRST turn id — the turnId to pin agent_wait to, so
   *  the parent waits on the turn it spawned rather than whatever the child's
   *  latest turn happens to be when the wait runs. */
  firstTurnId?: string;
  /** `"dispatched"` = the thread was created and its first turn started.
   *  `"replayed"` = this exact (parent, turn, requestId) already spawned this
   *  thread; nothing new happened. */
  status: "dispatched" | "replayed";
  adjustments?: SpawnAdjustment[];
};

/** A spawned thread's rolled-up state, as the parent agent and the UI see it.
 *  Approval/input gates deliberately beat "running": a child parked on a
 *  question is the single most important thing to surface, because nothing
 *  moves until a human answers it. */
export type SpawnedThreadStatus =
  | "starting"
  | "working"
  | "waiting-for-approval"
  | "waiting-for-user-input"
  | "idle"
  | "stillborn"
  | "completed"
  | "failed"
  | "interrupted"
  // Only on a wait pinned to a job or turn kone cannot account for: a job it
  // was handing over when it restarted — nothing on record says whether the
  // child got it, and nothing will hand it over again — or a turn from
  // before a restart the store has no record of.
  | "uncertain";

/** A top-level thread's rolled-up state, as the assistant sees it. Derived at
 *  read time from the parked gate, the newest assistant block and whether a
 *  live session still backs the thread — never stored, so a crash cannot leave
 *  a dead thread labelled "working". Same precedence as the spawned-child
 *  projection: a parked gate outranks a running turn, and a running turn
 *  without a live session reads interrupted. Unlike a spawned child, a
 *  top-level thread never settles terminally: `idle` is the ordinary "nothing
 *  happening, ready for you" state, and `failed` / `interrupted` invite a
 *  retry rather than closing the thread. */
export type ThreadStatus =
  | "starting"
  | "working"
  | "waiting-for-approval"
  | "waiting-for-user-input"
  | "waiting-for-children"
  | "idle"
  | "failed"
  | "interrupted"
  | "limited";

/** What can park a thread: an approval the user must decide, or a question
 *  for the user. One vocabulary for the top-level and spawned-child status
 *  projections and the pending-gate index — a parked thread is the single
 *  state where nothing moves until a human acts, so every reader must agree
 *  on what "parked" means. */
export type ThreadGateKind = "approval" | "user-input";

/** One spawned child, projected for both the wait tool and the UI. The single
 *  shape both consume — no second view model (trap #10). */
/** What kind of hand-off opened a spawned thread: a worker (no identity, lives
 *  in its agent's Subagents dock), a delegation to a teammate, or a contract
 *  with an agent made up for the job (both full threads of their own). */
export type HandOffKind = "worker" | "delegation" | "contract";

export type SpawnedThread = {
  threadId: string;
  parentThreadId: string;
  /** Absent on a snapshot from before hand-off kinds, which reads as a
   *  worker — every spawn was one then. */
  handOff?: HandOffKind;
  /** The agent it runs as, for a delegation or contract. */
  agentName?: string;
  title: string;
  provider: ProviderKind;
  model?: string;
  effort?: string;
  status: SpawnedThreadStatus;
  /** True once the child has settled and will not move again on its own. */
  terminal: boolean;
  /** On a wait pinned to a job: false when the job was never handed over as
   *  far as anything on record says (status `uncertain`). */
  handedOver?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Wall-clock millis the child's turns have been running, for "replied in 52s". */
  elapsedMs?: number;
  /** The child's final assistant text, capped. THE ONLY thing that crosses
   *  back into the parent's context — tool calls, reasoning and intermediate
   *  output stay isolated in the child thread and are read on demand via
   *  `agent_read`. */
  summary?: string;
  /** Set when the child failed, or when it is parked: the question/approval
   *  the child is blocked on, so the parent can tell the user what to do. */
  detail?: string;
  /** When the child is parked, the parked requestId plus the payload that
   *  lets a consumer answer it in place: an approval gate carries the
   *  normalized ask (answerable via `agent:respond(childThreadId, requestId,
   *  decision)`), a user-input gate carries the normalized questions
   *  (answerable through the child's own thread). Absent for every other
   *  status. */
  gate?:
    | { kind: "approval"; requestId: string; approval: ApprovalRequest }
    | { kind: "user-input"; requestId: string; questions: UserInputQuestion[] };
  tokens?: number;
};

/** How many characters of a child's final message ride back to the parent.
 *  The final message is the deliverable — a review or a report runs to
 *  several thousand characters — so the cap is sized to carry one whole and
 *  only stops a runaway reply; a cut one points at agent_read. */
export const SPAWN_SUMMARY_CHAR_CAP = 16_000;

// ── Normalized runtime event model ───────────────────────────────────────────
// Every adapter translates its transport (print-mode stdout, JSON-RPC, ACP, an
// SDK) into this union. Keep it flat + serializable.

export type RuntimeSessionState =
  | "starting"
  | "ready"
  | "running"
  | "waiting"
  | "stopped"
  | "error";

export type RuntimeTurnState = "completed" | "failed" | "interrupted";

/** How a turn settled when it didn't run to completion. `turn.aborted` covers
 *  crashes as well as user interrupts, so "completed" is unreachable here. */
export type TurnAbortReason = Exclude<RuntimeTurnState, "completed">;

/** A unit of work inside a turn the UI renders as one block. A shell command
 *  execution is a `tool_call` like any other — it doesn't get its own kind. */
export type RuntimeItemKind = "assistant_text" | "reasoning_text" | "plan_text" | "tool_call";

export type RuntimeItemStatus = "in-progress" | "completed" | "failed";

/** One entry in the agent's working checklist. Matches the shared vocabulary of
 *  Claude's TodoWrite and Codex's TurnPlanStep — the only two producers.
 *  Canonical definition lives in @kone/protocol (shared with the renderer). */
export type { PlanTask, PlanTaskStatus } from "@kone/protocol/plan-tasks";
import type { PlanTask } from "@kone/protocol/plan-tasks";
import type { KoneTask } from "@kone/protocol/kone-tasks";

export type { ThreadEnvMode } from "./threadWorkspace.js";
import type { ThreadEnvMode } from "./threadWorkspace.js";

// ── provider-native subagents ────────────────────────────────────────────────
// A provider can spawn *its own* nested agents inside a single turn: Claude
// Code's `Task`/`Agent` tool hands a scoped brief to a fresh agent with its own
// model, effort, tool allowlist and transcript, then folds that agent's final
// report back into the parent turn as the tool's result.
//
// This is NOT kone spawning a second thread/session (a separate conversation
// with its own provider process). It's one provider process running nested
// agents: the Task tool call is the run's identity (`tool_use_id`), the SDK's
// task lifecycle (`task_started`/`task_progress`/`task_notification`) carries
// its status and spend, and every message the child emits is tagged with
// `parent_tool_use_id` = that same tool-use id so it can be projected onto the
// child rather than the parent.
//
// kone keeps the child traffic nested inside the parent turn: the run hangs off
// the `tool_call` item that spawned it (`RuntimeItem.subagent`) and carries its
// own ordered `items`. Same data, one less concept — and it persists and
// rehydrates with the turn.

/** Lifecycle of one subagent run. `stopped` is a user/parent-initiated kill
 *  (Claude's `task_notification` status), distinct from a `failed` run. */
export type SubagentStatus = "starting" | "running" | "completed" | "failed" | "stopped";

/** Identity + status for one subagent run, without its transcript. Every
 *  `subagent.*` event carries a full snapshot (the same whole-value convention
 *  the `item.*` events use), so a consumer merges rather than patches. */
export type SubagentRunSnapshot = {
  /** The spawning Task/Agent tool-use id — the run's stable id, and the value
   *  every child message carries as `parent_tool_use_id`. */
  toolUseId: string;
  /** The provider's own task id, once known. Needed to stop the run. */
  taskId?: string;
  /** `itemId` of the parent turn's `tool_call` item this run hangs under, when
   *  it was still open when the run was recognized. Absent leaves the run an
   *  orphan the UI can render at the top level of the turn. */
  parentItemId?: string;
  /** The agent definition that was invoked, e.g. `explore` / `worker-high`. */
  agentType?: string;
  /** The Task tool's one-line `description` — the run's label. */
  description?: string;
  /** The brief the parent handed the child. */
  prompt?: string;
  /** Model the child runs (the Agent tool's `model` param), when reported. */
  model?: string;
  /** Reasoning effort the child runs at, when derivable (for Claude that's the
   *  `worker-<tier>` agent type, since the Agent tool has no effort param). */
  effort?: string;
  /** True for a fire-and-forget background run (the parent didn't block on it). */
  background?: boolean;
  status: SubagentStatus;
  /** The child's final report, once it settles. */
  summary?: string;
  /** Name of the tool the child ran most recently — a live progress hint. */
  lastToolName?: string;
  /** Tokens the child spent (its own meter, not the parent's). */
  tokens?: number;
  /** How many tool calls the child has made. */
  toolUses?: number;
  startedAt: number;
  endedAt?: number;
  /** Elapsed time frozen when this run first reaches a terminal status. */
  durationMs?: number;
};

/** A subagent run plus the transcript it produced, in arrival order. Items are
 *  ordinary RuntimeItems — a child that itself delegates nests one level deeper. */
export type SubagentRun = SubagentRunSnapshot & { items: RuntimeItem[] };

/** One rendered item within a turn (text block or tool call). */
export type RuntimeItem = {
  itemId: string;
  kind: RuntimeItemKind;
  status: RuntimeItemStatus;
  /** Accumulated text for this item: the streamed narrative for the three text
   *  kinds, or a short inline target/summary (path, command, query) for a
   *  tool_call. */
  text: string;
  /** For `plan_text` items: the agent's checklist as data. `text` keeps the
   *  markdown rendering for the transcript and for threads stored before this
   *  landed; this is what the dock reads. */
  tasks?: PlanTask[];
  /** Tool/command name, for tool_call items. */
  name?: string;
  /** A tool_call's full result body — command stdout/stderr, a diff, a
   *  changed-file list — shown on demand. Undefined when there's nothing to
   *  expand. */
  detail?: string;
  /** For a `tool_call` that spawned a provider-native subagent (Claude's
   *  Task/Agent tool): the child run and its own transcript. Consumers build
   *  this from the `subagent.*` events plus the `item.*` events tagged with the
   *  run's `subagentToolUseId` — adapters emit the pieces, never the tree. */
  subagent?: SubagentRun;
};

/** Token accounting for a thread, when the provider exposes it. */
export type TokenUsage = {
  input?: number;
  output?: number;
  total?: number;
  /** Tokens currently occupying the provider's context window. This is separate
   * from `total`, which is cumulative for some providers and per-turn for others. */
  contextUsed?: number;
  /** The active model context/auto-compact budget, when the provider reports it. */
  contextWindow?: number;
  /** Whether the provider automatically compacts this context when needed. */
  compactsAutomatically?: boolean;
};

/** Maps kone ids to the provider's native ids — needed for resume/interrupt.
 *  `providerTurnId` was removed: nothing ever read it, and for the only
 *  provider with a native turn id (Codex) kone's turnId IS the provider's. */
export type ProviderRefs = {
  conversationId?: string;
  /** Last assistant message uuid (Claude only) — carried on every envelope like
   *  `conversationId` so the store can persist the resume anchor the moment it
   *  changes, even for a turn that never completes. */
  resumeSessionAt?: string;
};

/** Which agent session wrote a pad — carried by scratchpad_write results
 *  and scratchpad.updated events so the board can attribute agent edits.
 *  User edits (the web editor) carry no writer. */
export type ScratchpadWriter = {
  model?: string;
  provider: ProviderKind;
};

/** What the host-context block is allowed to say about one gateway tool. Minted
 *  from the tool's own definition, so a tool that ships without one is never
 *  announced and a tool that is denied is never described. */
export type GatewayToolPrompt = {
  name: string;
  /** One line: what it is for. The tool's `description` carries the rest, and
   *  MCP already delivers that to the same model. */
  snippet: string;
  /** Standing rules the tool imposes beyond its own description. */
  guidelines: readonly string[];
  /** `permission: "ask"` — worth saying, because an agent that does not know a
   *  call stops for a human will plan around a wait it never expected. */
  needsApproval: boolean;
  /** Served from the on-demand tool set, which a client with tool search keeps
   *  out of the prompt until the agent loads it (see ToolEntry.onDemand). */
  onDemand?: boolean;
};

/** Loopback MCP gateway connection for one provider session
 *  (apps/desktop/src/agent/gateway). Filled main-side at startSession — the
 *  renderer never sends it. */
export type GatewayConnection = {
  url: string;
  bearerToken: string;
  /** The tools this session's grant actually serves. Carried on the connection
   *  rather than looked up per adapter because the connection IS the grant:
   *  what it can do and what the agent is told it can do have to travel
   *  together or they drift apart. */
  tools: readonly GatewayToolPrompt[];
  /** Session scope: worker on a codebase or global app assistant. */
  scope?: "worker" | "assistant";
  /** What a project session is to the agents around it: an agent (the
   *  default) or a worker, started for one task, which directs nobody. */
  role?: "agent" | "worker";
  /** The user's model preferences that were switched on with a model when the
   *  grant was minted, in their order. Carried here so the host context can name
   *  them up front: a preference the agent only meets by calling a tool is one
   *  it never applies. A snapshot — `agent_directory` reads the live list. */
  modelPreferences?: readonly GatewayModelPreference[];
};

/** One preference as the host context names it: the kind an agent passes, what
 *  the user calls it, when it applies, and where the thread will run. */
export type GatewayModelPreference = {
  kind: string;
  label: string;
  hint: string;
  model: { provider: ProviderKind; model: string };
  effort: string | null;
};

/** Tags the transport an event came from — for debugging + provider-specific
 *  extension without polluting the union. */
export type RuntimeEventSource =
  | "codex.rpc.notification"
  | "codex.rpc.stderr"
  | "codex.rpc.lifecycle"
  // Claude Agent SDK: `message` = a translated SDKMessage from the query
  // stream; `lifecycle` = session start/exit; `stderr` = the CLI's stderr line.
  | "claude.sdk.message"
  | "claude.sdk.stderr"
  | "claude.sdk.lifecycle"
  | "opencode.sse.message"
  | "opencode.sse.stderr"
  | "opencode.sse.lifecycle"
  // Cursor speaks ACP (Agent Client Protocol) over `cursor-agent acp`'s stdio:
  // `notification` = a `session/update` notification, `stderr` = the CLI's
  // stderr line, `lifecycle` = process/session start+exit.
  | "cursor.acp.notification"
  | "cursor.acp.stderr"
  | "cursor.acp.lifecycle"
  // Factory Droid speaks the same ACP dialect over `droid exec --output-format
  // acp`'s stdio, so it carries the same three sources. Unlike Cursor's, this
  // agent advertises `loadSession` + session list/resume, so a stored thread
  // resumes in-protocol rather than starting cold.
  | "droid.acp.notification"
  | "droid.acp.stderr"
  | "droid.acp.lifecycle"
  // Cline speaks ACP over `cline --acp`'s stdio. Its stderr is log noise (an
  // `Error handling request {…}` dump per failed call), so only the
  // notification and lifecycle sources are carried.
  | "cline.acp.notification"
  | "cline.acp.lifecycle"
  // Antigravity drives `agy -p` print mode: `event` = transcript/hook-derived
  // turn events, `stderr` = the CLI's stderr line, `lifecycle` = session
  // start/exit.
  | "antigravity.cli.event"
  | "antigravity.cli.stderr"
  | "antigravity.cli.lifecycle"
  // Antigravity ACP (`agy_acp_server` stdio): `notification` = a
  // `session/update` notification, `lifecycle` = process/session start+exit.
  | "antigravity.acp.notification"
  | "antigravity.acp.lifecycle"
  // Main-process store / side-channel work (e.g. first-turn title rename).
  | "kone.store";

/** The things that happen between choosing a worktree and a session running in
 *  it. Named rather than numbered so a surface can render them in a fixed order
 *  and still recognize one that arrives out of turn. */
export type ThreadWorkspaceStep = "fetch" | "create" | "link" | "start";

/** Where a job sits on the queue. Declared here rather than beside the job row
 *  because the runtime event carries it and conversationStoreTypes already
 *  imports this module — the other direction would close a cycle. */
export type JobStatus =
  | "draft"
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export type BaseEvent = {
  threadId: string;
  provider: ProviderKind;
  /** Epoch millis when the event was produced. */
  at: number;
  source: RuntimeEventSource;
  refs?: ProviderRefs;
  /** Dedupe id, stamped by the IPC broadcast choke point when absent (adapters
   *  may set their own). Lets the fan-out-to-N-renderers path and the journal
   *  agree on one id per event. */
  eventId?: string;
  /** When this thread was spawned by another thread's turn, that spawning
   *  turn's id — set at dispatch (dispatch.ts startThread/sendThreadTurn), so
   *  a child's events correlate to the parent turn without a store walk. */
  parentTurnId?: string;
};

export type RuntimeEvent =
  | (BaseEvent & { type: "session.started" })
  // `error` and `stopped` say the session is gone or cannot go on: its turn
  // is over. A failure the session survives is a `session.warning`.
  | (BaseEvent & { type: "session.state.changed"; state: RuntimeSessionState; message?: string })
  // Non-fatal: the session is degraded or retrying but continues. Distinct from
  // `session.state.changed state:"error"` — consumers must NOT flip the thread
  // to an error state on this (e.g. Codex `error` notifications with
  // `willRetry: true`, or a benign/known-nonfatal error message).
  | (BaseEvent & { type: "session.warning"; message: string })
  | (BaseEvent & { type: "session.exited"; code: number | null })
  | (BaseEvent & { type: "thread.token-usage.updated"; usage: TokenUsage })
  | (BaseEvent & { type: "thread.title.updated"; title: string })
  // Building the working tree a conversation asked for, before its session can
  // start. Transient and never journaled: it describes a few seconds of setup,
  // not anything that happened in the conversation. A failed step is reported
  // and left standing rather than withdrawn — a stepper that vanishes on
  // failure leaves the user to guess what went wrong.
  | (BaseEvent & {
      type: "thread.workspace.progress";
      step: ThreadWorkspaceStep;
      state: "running" | "done" | "failed";
      /** Why the step failed. Only on a failed step. */
      error?: string;
      /** What is worth knowing about how a finished step went — where the
       *  worktree started from, which private files came along. Only on a
       *  step that finished. */
      note?: string;
    })
  // The richer, staged view of the same window as thread.workspace.progress:
  // fetch → checkout (with git's own percentage) → submodules → setup script →
  // agent, each with logs and errors, as a whole snapshot on every change.
  // Transient and never journaled, like the coarse steps above.
  | (BaseEvent & {
      type: "thread.worktree.setup";
      snapshot: WorktreeSetupSnapshot;
    })
  // The provider compacted the thread's context window — natively (Codex
  // `thread/compacted`, OpenCode `session.compacted`, Claude's
  // `compact_boundary`) or synthesized after a manual `/compact` turn settled
  // without one. `beforeTokens`/`afterTokens` are the window fill on either
  // side when the provider reported them; null means unknown — the window
  // reads as fresh until the next `thread.token-usage.updated`. Every
  // compacting provider emits this one dialect through emitCompacted
  // (adapters/emitCompacted.ts): counts or explicit nulls, nothing else.
  // Consumers invalidate any pre-compaction usage snapshot on this and wait
  // for the next `thread.token-usage.updated` — a meter left showing the old
  // fill would claim a full window that no longer exists.
  | (BaseEvent & {
      type: "thread.state.changed";
      state: "compacted";
      beforeTokens?: number | null;
      afterTokens?: number | null;
    })
  // A thread (and its spawned subtree) was stamped archived in the store —
  // hidden from every live list, recoverable. `archivedAt` is the stamp the
  // store wrote, so consumers agree with the row on when the put-away
  // happened. One event per affected thread: the root and each spawned
  // descendant archived with it.
  | (BaseEvent & { type: "thread.archived"; archivedAt: number })
  // An archived thread was restored. One event per affected thread, mirroring
  // the archive event's per-subtree-thread fan-out.
  | (BaseEvent & { type: "thread.unarchived" })
  // A thread was marked done, or had the mark taken off — by hand or by the
  // retention sweep. Done only moves the row between the inbox and done
  // lists; `doneAt` is the stamp the store wrote (the cleared sentinel when
  // un-marked), so consumers agree with the row on when the mark landed.
  | (BaseEvent & { type: "thread.done.updated"; done: boolean; doneAt: number })
  // A thread's usage-limit state changed: a turn failed on a provider limit
  // (limited true) with the provider's reset when it gave one, or the mark was
  // cleared by real new work or a manual resume (limited false). `limitResetAt`
  // is null when the provider gave no reset — never guessed.
  | (BaseEvent & {
      type: "thread.limit.updated";
      limited: boolean;
      limitedAt: number | null;
      limitResetAt: number | null;
    })
  // A thread's snooze changed: `snoozedUntil` is the deadline (null clears).
  // Lists move the row out of / back into the inbox without a reload.
  | (BaseEvent & { type: "thread.snooze.updated"; snoozedUntil: number | null })
  | (BaseEvent & { type: "thread.pinned.updated"; pinned: boolean; pinnedAt: number })
  // The provider rerouted the request to a different model mid-session (Codex
  // `model/rerouted`, Claude safeguard refusals falling back to another model).
  // Consumers update the session's model label; `reason` is the provider's own
  // wording when it gave one.
  | (BaseEvent & {
      type: "model.rerouted";
      fromModel: string;
      toModel: string;
      reason?: string;
    })
  // A side chat fork was persisted (agent:create-side-chat). `threadId` is the
  // new side chat's id; `sourceThreadId` is the thread it was forked from.
  | (BaseEvent & {
      type: "thread.sidechat-created";
      sourceThreadId: string;
      requestId: string;
    })
  // A thread handoff was persisted (agent:create-handoff). `threadId` is the
  // new thread's id; `sourceThreadId` is the thread it was handed off from.
  | (BaseEvent & {
      type: "thread.handoff-created";
      sourceThreadId: string;
      requestId: string;
    })
  // kone wrote a message on the transcript on someone else's behalf — an
  // agent's brief, follow-up or message, or kone's own notice — so a renderer
  // showing the thread can place it without reloading. The user's own words
  // never ride this: the renderer journals those itself as they are sent.
  | (BaseEvent & {
      type: "thread.message-journaled";
      block: Extract<StoredBlock, { role: "user" }>;
      /** The block this one reads above, when it was written for a turn whose
       *  own words are already on the transcript; absent, it goes last. */
      beforeBlockId?: string;
    })
  // A message kone journaled for a send the service then refused is gone from
  // the transcript again: nothing will ever answer it. A renderer that placed
  // it — from thread.message-journaled, or as its own send — takes it down.
  | (BaseEvent & { type: "thread.message-unjournaled"; blockId: string })
  // An agent spawned a child thread (worker_start), and every subsequent
  // change to that child's rolled-up state. `threadId` is the CHILD's id, so
  // these route like any other thread event; the snapshot carries the parent
  // pointer. Both carry the whole `SpawnedThread` value (the same
  // whole-snapshot convention as `subagent.*`) — consumers replace, never
  // patch, so a dropped event can't leave a row half-updated. The main process
  // is the only place a spawned child's status is derived; the renderer
  // applies these rather than re-deriving from the child's raw turn events.
  | (BaseEvent & { type: "thread.spawned"; spawned: SpawnedThread })
  | (BaseEvent & { type: "thread.spawn-updated"; spawned: SpawnedThread })
  // The main process settled who a thread runs as — a delegation binding its
  // child, or a thread started for an agent. Sent ahead of the thread's first
  // event, since a renderer that has not heard it shows the thread as a guest
  // under a name rolled from its id. Carries the store's settled answer, which
  // write-once makes final. Never journaled: the row is already written.
  | (BaseEvent & { type: "thread.agent-bound"; binding: ThreadAgentBinding })
  // An agent gateway write landed on a project's scratchpad
  // (scratchpad_write). `projectPath` scopes it to the project the pad
  // belongs to (the board is project-scoped, not thread-scoped); `writer` is
  // the agent session that wrote, null/absent for user edits. Consumers apply
  // it only when `revision` is newer than their own.
  | (BaseEvent & {
      type: "scratchpad.updated";
      scratchpadId: string;
      projectPath: string;
      title: string;
      body: string;
      revision: number;
      savedAt: number;
      writer: ScratchpadWriter | null;
    })
  // Another client changed the server-owned studio arrangement. The layout is
  // already translated back to kone project paths; focus/zen remain client-local
  // and are merged by the renderer rather than carried here. `clientId` lets the
  // writer ignore its own echoed save.
  | (BaseEvent & {
      type: "studio.updated";
      layout: {
        version: 2;
        rows: Array<{ projectPath: string; panes: unknown[]; focusedId: string | null }>;
        focusedRow: string | null;
      };
      revision: number;
      savedAt: number;
      clientId: string | null;
    })
  // Server-owned worker presets or kind-level model rules changed. Consumers
  // re-read through the presets bridge; never journaled.
  | (BaseEvent & {
      type: "presets.updated";
      revision: number;
    })
  // A crew board changed (board_create, board_grant, board_write):
  // `part` says what — the board itself or its brief, who is on it, a rule,
  // or a status row. A view of the board reads it again; never journaled.
  | (BaseEvent & {
      type: "board.updated";
      boardId: string;
      projectPath: string;
      part: "board" | "members" | "rule" | "row";
    })
  // An agent tool call mutated the workspace theme or visual appearance.
  // The renderer applies the new themeId, mode, or preview overrides in real-time.
  | (BaseEvent & {
      type: "app.theme_mutation";
      /** The turn the tool call ran in, which is what lets a transcript place
       *  the change against the call that made it rather than guessing from
       *  arrival order. Null when the write ran turn-less. */
      turnId?: string | null;
      themeId?: string;
      mode?: "system" | "dark" | "light";
      preview?: boolean;
      colors?: Record<string, string>;
      customTheme?: {
        id: string;
        label: string;
        blurb?: string;
        appearance: "light" | "dark" | "adaptive";
        accent: string;
        ground?: string;
        roles?: Record<string, string>;
      };
    })
  // An agent tool call changed the app's agent roster — who a thread can be
  // handed to. The write is the renderer's to make: the shipped agents are
  // prose in its bundle and a stored row is a delta against one, so only it can
  // say what a cleared field falls back to.
  | (BaseEvent & {
      type: "app.agent_mutation";
      op: "create" | "update" | "delete" | "select";
      /** Which agent. Absent only on a `select` handing the next turn to a
       *  guest, which is a real choice rather than a missing one. */
      agentId?: string;
      /** The fields to write. On a `create` the id above is the one the tool
       *  minted, so it can name the agent it made before the row exists. */
      fields?: {
        name?: string;
        role?: string;
        instructions?: string;
        face?: { body: string; ink: string };
        avatar?: { source: string; src: string };
        bot?: { form: string; color: string; expression: string };
        model?: { provider: string; model: string; label?: string };
        /** Ordered fallbacks behind `model`. Ignored when no primary is set. */
        modelFallbacks?: { provider: string; model: string; label?: string }[];
      };
      /** Fields to hand back: to the shipped preset on a built-in, unset on a
       *  user-made agent. Named rather than sent as null, because a null across
       *  IPC cannot be told from a client that filled in the blanks. */
      clear?: ("role" | "instructions" | "face" | "avatar" | "model")[];
      /** On a `create`, the project whose team the new agent also joins. Kept
       *  for older renderers; new writes use `projectPaths`. */
      projectPath?: string;
      /** On a `create`, every project team the new agent joins. */
      projectPaths?: string[];
      /** On an `update`, project teams the agent joins or leaves. The agent
       *  itself is untouched — it stays in the roster and on every other team. */
      addToTeams?: string[];
      removeFromTeams?: string[];
    })
  // An agent tool call added, edited or removed a preset sub-agent — one of the
  // standing definitions `worker_start` cuts a spawn from. Unlike the
  // roster there is no inheritance to resolve, so the gateway has already
  // written the row and this only tells the open windows to re-read.
  | (BaseEvent & {
      type: "app.subagent_presets_changed";
      op: "create" | "update" | "delete";
      presetId: string;
    })
  // An agent tool call changed the thread strip's own settings: where the strip
  // lands when a column takes focus, and the width a new pane opens at. Per
  // install rather than per project, and the renderer's alone to hold.
  | (BaseEvent & {
      type: "app.strip_mutation";
      centering?: "never" | "on-overflow" | "always";
      defaultWidths?: { thread?: number; terminal?: number; scratchpad?: number };
    })
  // An agent tool call changed the typography prefs: the faces and sizes text
  // wears. Per install rather than per project, and the renderer's alone to
  // hold. A setting the event doesn't name is left alone.
  | (BaseEvent & {
      type: "app.typography_mutation";
      sans?: string;
      serif?: string;
      mono?: string;
      composer?: string;
      sizeInterface?: number;
      sizeComposer?: number;
      sizeCode?: number;
      lineHeightBody?: number;
      measure?: number;
      smoothing?: boolean;
      ligatures?: boolean;
    })
  // A project's queue changed: a job was filed, claimed, settled, or swept.
  // Carries only what changed and where, never the row — a listener re-reads
  // the project's list, so the store stays the single copy of the queue and a
  // stale payload can never disagree with the order the runner will take.
  //
  // `threadId` on the BaseEvent is the job's thread when one exists and the
  // empty string when the change belongs to no thread (a filed draft, a
  // reorder). Consumers key off projectPath.
  | (BaseEvent & {
      type: "bench.job-changed";
      projectPath: string;
      jobId?: string;
      /** What the job moved to, when the change was a status move. */
      status?: JobStatus;
    })
  // Something in this thread's agent inbox moved: a message arrived, was
  // claimed, handed over, put back, read, or taken back. It carries no rows;
  // a panel that shows the inbox reads it again.
  | (BaseEvent & { type: "thread.inbox-changed" })
  // The thread's kone task list changed (tasks_write, tasks_update). Carries
  // the whole list, so the dock applies it without reading back; a reader
  // keeps the highest `revision` it has seen. Never journaled: the
  // thread_tasks row is the record.
  | (BaseEvent & {
      type: "thread.tasks-updated";
      tasks: KoneTask[];
      revision: number;
      updatedAt: number;
    })
  | (BaseEvent & { type: "turn.started"; turnId: string })
  // A follow-up message offered into a RUNNING turn: same turn, no new
  // boundary — the provider consumes it when it builds its next request.
  // Emitted once, by the adapter that delivered it. `turnId` is the live turn
  // the message was steered into; `message` is the trimmed prompt text (empty
  // for an attachment- or skill-only steer); `userBlockId` names the journaled
  // prompt block, so the transcript can mark that block as steered;
  // `userBlockIds`, when the steer carried several blocks (SendTurnInput), names
  // each of them in order, the last being `userBlockId`.
  | (BaseEvent & { type: "turn.steered"; turnId: string; message: string; userBlockId?: string; userBlockIds?: string[] })
  // The durable turn-queue slice (AgentService): a follow-up was durably
  // enqueued because the thread has a live turn. `position` is the turn's
  // place in line within the queue (the first queued follow-up is #1).
  // `dispatchMode` distinguishes a plain follow-up from a steer request that
  // fell back to the queue (steers claim first).
  | (BaseEvent & {
      type: "turn.queued";
      queueId: string;
      userBlockId: string;
      dispatchMode: "queue" | "steer";
      position: number;
      input?: string;
      /** JSON.stringify(ChatAttachment[]) — null when the turn has no attachments. */
      attachmentsJson?: string | null;
      /** Skills invoked on the queued turn; absent when it invoked none. */
      skills?: SkillReference[];
      /** What the queued request will run with, carried so the renderer's row
       *  is complete without a re-read — the same pair the store journaled on
       *  the row, so a live queue and a rehydrated one stamp the promoted turn
       *  identically. */
      effort?: string;
      model?: string;
      /** The permission mode the request will run in, for an Edit that hands
       *  the row back to the composer. */
      mode?: InteractionMode;
      /** Every pending queue id on the thread in the order they will run,
       *  this one included — a steer row claims ahead of plain follow-ups, so
       *  arrival order is not run order. */
      order?: string[];
      /** Who wrote the row's words, as the queue read gives it
       *  (QueuedTurnRow.sender): `{ kind: "user" }` for the user. Absent when
       *  the row has no block on record, which is never the user's. */
      sender?: MessageSender;
    })
  // A pending queue row changed state without leaving the queue: claimed and
  // on its way to the provider (`promoting`), released after a failed start
  // with another try coming at `retryAt` (`queued`), or held after its tries
  // ran out (`failed`, with `error`) — held rows pause the queue until the
  // user sends or removes them.
  | (BaseEvent & {
      type: "turn.queued-updated";
      queueId: string;
      state: "queued" | "promoting" | "failed" | "refused";
      attemptCount: number;
      retryAt?: number;
      error?: string;
      /** Present when this update is an in-place EDIT rather than a lifecycle
       *  move: the row's new words, so the queue strip restates it where it
       *  sits. Absent for ordinary state changes. */
      input?: string;
      attachments?: ChatAttachment[];
      skills?: SkillReference[];
    })
  // A queued follow-up was cancelled before it ran — the user dropped it
  // (`user`), the thread's session was stopped (`stop`), or the thread was
  // deleted/archived (the delete and archive paths emit those reasons).
  // Consumers renumber the remaining chips.
  | (BaseEvent & {
      type: "turn.queued-cancelled";
      queueId: string;
      reason: "user" | "stop" | "thread-deleted" | "archive";
    })
  // A queued follow-up was handed to the adapter as a real turn (the queue row
  // is gone). `turnId` is the adapter's turn id when sendTurn returned one —
  // omitted when the adapter doesn't name the turn until its turn.started.
  | (BaseEvent & {
      type: "turn.promoted";
      queueId: string;
      turnId?: string;
    })
  | (BaseEvent & {
      type: "turn.queued-reordered";
      queueIds: string[];
    })
  | (BaseEvent & {
      type: "turn.completed";
      turnId: string;
      conversationId?: string;
      /** Claude only: the last assistant message uuid this turn produced — the
       *  anchor a native fork at this turn resumes from. Absent on providers
       *  that name no per-turn message. */
      assistantUuid?: string;
    })
  | (BaseEvent & { type: "turn.aborted"; turnId: string; reason: TurnAbortReason; message?: string; /** The provider's own reset time (epoch millis) when the failure is a usage limit that carried one. */ limitResetAt?: number })
  // `subagentToolUseId` scopes the item to a nested subagent run instead of the
  // turn itself: it belongs in that run's `items`, not the assistant block's.
  | (BaseEvent & {
      type: "item.started";
      turnId: string;
      item: RuntimeItem;
      subagentToolUseId?: string;
    })
  | (BaseEvent & {
      type: "item.updated";
      turnId: string;
      item: RuntimeItem;
      subagentToolUseId?: string;
    })
  | (BaseEvent & {
      type: "item.completed";
      turnId: string;
      item: RuntimeItem;
      subagentToolUseId?: string;
    })
  // A provider-native subagent run was recognized / changed / settled. Each
  // carries the full snapshot; the run's transcript arrives as `item.*` events
  // tagged with its `subagentToolUseId`.
  | (BaseEvent & { type: "subagent.started"; turnId: string; subagent: SubagentRunSnapshot })
  | (BaseEvent & { type: "subagent.updated"; turnId: string; subagent: SubagentRunSnapshot })
  | (BaseEvent & { type: "subagent.completed"; turnId: string; subagent: SubagentRunSnapshot })
  // Background runs settled after the turn that spawned them had already ended,
  // so the agent that asked for them was no longer listening. A request, not a
  // report: the service answers it by driving one more turn on the thread (see
  // AgentService.wakeForSettledSubagents) so the results are actually read
  // rather than sitting in a transcript nobody returns to. Renderers may ignore
  // it — the turn it causes arrives through the ordinary turn events.
  | (BaseEvent & {
      type: "subagent.background-settled";
      /** The turn that spawned them, which has already ended. */
      turnId: string;
      /** Every run in the batch, in the order they settled. */
      subagents: SubagentRunSnapshot[];
    })
  // The agent is asking the user one or more questions mid-turn and the turn is
  // parked until they answer (respondToUserInput). `turnId` is the turn that
  // raised it, when known. Answers always resolve a live request.
  | (BaseEvent & {
      type: "user-input.requested";
      requestId: string;
      turnId?: string;
      subagentToolUseId?: string;
      questions: UserInputQuestion[];
    })
  // The parked question has been answered (or cancelled) — clear the prompt.
  // `attachments` holds what the user attached to each answer, when anything.
  | (BaseEvent & { type: "user-input.resolved"; requestId: string; answers: UserInputAnswers; attachments?: UserInputAnswerAttachments; subagentToolUseId?: string })
  // The provider is asking for the user's go-ahead before the agent runs
  // something (a shell command, a file change, a permission grant) and the
  // turn is parked until they decide (respondToRequest). `approval` carries
  // the normalized ask; the decision becomes `approval.resolved`.
  // `subagentToolUseId` scopes the ask to a nested subagent run (the SDK's
  // canUseTool `agentID` mapped back to the run's tool-use id) so permission
  // traffic inside a child nests under the run, like `item.*` events do.
  | (BaseEvent & {
      type: "approval.requested";
      requestId: string;
      turnId?: string;
      approval: ApprovalRequest;
      subagentToolUseId?: string;
    })
  // The parked approval was answered (or drained on interrupt/stop) — clear
  // the prompt.
  | (BaseEvent & { type: "approval.resolved"; requestId: string; decision: ApprovalDecision });

/** The sink an adapter pushes every event into. AgentService owns it and fans
 *  events out to the renderer over IPC. */
export type EmitEvent = (event: RuntimeEvent) => void;

/** Outcome of an archive/unarchive request. Success carries every thread id
 *  the stamp landed on — the requested thread plus its spawned subtree, in
 *  ancestor-first order — so the caller can announce the change per thread.
 *  `busy` means a spawned descendant is mid-turn; the store refused and
 *  nothing was written. */
export type ThreadArchiveResult =
  | { ok: true; threadIds: string[] }
  | { ok: false; reason: "missing" | "busy" | "error" };

// ── Adapter interface ────────────────────────────────────────────────────────

/** How manual context compaction runs on this provider. Owned by the adapter
 *  (it names the mechanism), run by the service (it owns the single-flight
 *  guard, the budget, and the settled boundary). `native` compacts through
 *  the adapter's `compactThread` call; `command` compacts as an ordinary turn
 *  carrying the provider's own documented slash command; `unsupported` means
 *  the thread only ever compacts on the provider's own initiative. Absent
 *  reads as `unsupported`, so test doubles and providers without a compaction
 *  story omit it rather than claiming one. */
export type ThreadCompactionCapability =
  | { kind: "native" }
  | { kind: "command"; command: "/compact" | "/compress" }
  | { kind: "unsupported" };

/** Whether the adapter's compaction union names a runnable mechanism — the
 *  single read of manual-compaction support. Absent reads as unsupported. */
export function isCompactionSupported(
  capability: ThreadCompactionCapability | undefined,
): capability is Extract<ThreadCompactionCapability, { kind: "native" | "command" }> {
  return capability?.kind === "native" || capability?.kind === "command";
}

/** How a provider absorbs a model change on a thread that is already running.
 *  `in-session` — the running session takes the new model on its next turn.
 *  `restart-session` — the model is fixed when the process spawns, so the
 *  session has to be re-born (its conversation is resumed across the re-birth,
 *  so this costs a spawn, not the context). `unsupported` — the session runs
 *  the model it started on for its whole life, and a pick only takes effect on
 *  a new thread. */
export type SessionModelSwitchMode = "in-session" | "restart-session" | "unsupported";

/** Static feature flags so the facade/UI can pick fallbacks per provider. */
export type AdapterCapabilities = {
  /** How switching model mid-thread behaves. */
  sessionModelSwitch: SessionModelSwitchMode;
  /** Emits incremental text deltas (vs one final blob). */
  streamsText: boolean;
  /** Surfaces structured tool-call events. */
  supportsToolEvents: boolean;
  /** Can resume a prior conversation. */
  supportsResume: boolean;
  /** Can fork a prior conversation natively at a chosen turn (Codex
   *  `thread/fork`, Claude `forkSession`). Absent reads as false; the portable
   *  branch import is the fallback. */
  supportsFork?: boolean;
  supportsModelList: boolean;
  /** Spawns provider-native subagents inside a turn and reports their nested
   *  transcripts (`subagent.*` events + items tagged with a run). */
  supportsSubagents: boolean;
  /** How manual context compaction runs on this provider (see
   *  ThreadCompactionCapability). The service derives support from the union's
   *  kind and runs the named mechanism — support is never a separate boolean
   *  that can drift from the mechanism, and surface rows derive the flag at
   *  read time instead of persisting it. */
  compaction?: ThreadCompactionCapability;
  /** Whether a tool call that finished before its turn was cancelled is still
   *  in the model's context on the next turn. Set from the cancel probe
   *  (scripts/cancelProbe.ts), never assumed: kone steer interrupts a turn
   *  right after a tool call completes, which is only safe when the result
   *  survives. A resume that drops the result counts against it; one that
   *  drops the whole conversation, cancelled or not, says nothing about the
   *  cancel. Absent reads as false; a provider with `steerTurn` never needs
   *  it. */
  cancelKeepsCompletedTools?: boolean;
};

/** Whether the backend still owned the parked question. Answers resolve
 *  the waiting tool directly; stale or cancelled requests send no message. */
export type UserInputRespondResult = {
  owned: boolean;
};

/** Every provider implements this. Methods return once the request is accepted;
 *  results arrive asynchronously via the EmitEvent sink passed at construction. */
export interface ProviderAdapter {
  readonly provider: ProviderKind;
  readonly capabilities: AdapterCapabilities;

  /** Probe the user's machine: is the CLI installed and logged in? Read-only. */
  discover(): Promise<ProviderStatus>;

  /** List the models the CLI offers (empty when unsupported/unauthenticated). */
  listModels(): Promise<ModelDescriptor[]>;

  // lifecycle — request/ack
  startSession(input: SessionStartInput): Promise<Session>;
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  interruptTurn(threadId: string): Promise<void>;
  stopSession(threadId: string): Promise<void>;
  stopAll(): Promise<void>;

  /** Trigger provider-native context compaction for the thread's session.
   *  Resolves once the provider accepts (Codex) or finishes (OpenCode) the
   *  compaction — the `thread.state.changed` "compacted" event announces the
   *  settled boundary either way. Optional: providers without a native
   *  compaction call omit it and the service falls back to a `/compact`
   *  command turn where the provider understands one. */
  compactThread?(threadId: string): Promise<void>;

  // interactivity (no-ops on providers that don't prompt inline)
  respondToRequest(threadId: string, requestId: string, decision: ApprovalDecision): Promise<void>;

  /** Answer a pending mid-turn question (Claude's AskUserQuestion / Codex's
   *  requestUserInput), unblocking the parked provider callback so the turn
   *  continues. Answers resolve that request directly without sending a turn. */
  respondToUserInput(
    threadId: string,
    requestId: string,
    answers: UserInputAnswers,
  ): Promise<UserInputRespondResult>;

  /** Kill one running subagent without touching the rest of the turn (Claude:
   *  `query.stopTask`). The parent's Task tool call settles with a stopped
   *  result and the turn carries on. Optional — omitted by providers with no
   *  native subagents. */
  stopSubagent?(threadId: string, toolUseId: string): Promise<void>;

  /** Deliver a mid-task message to a *running* subagent, so the user can nudge
   *  a child agent without interrupting the parent turn (Claude: queued and
   *  injected as `additionalContext` on the child's next tool call, the only
   *  SDK channel that reaches a live subagent).
   *  Optional; a no-op resolve when the run already finished. */
  steerSubagent?(threadId: string, toolUseId: string, message: string): Promise<void>;

  /** Deliver a mid-task message into a *running turn* — a steer that does not
   *  start a new turn boundary (Claude: injected as additional context on the
   *  next request the model builds — the "no new turn" semantic). Returns the
   *  turn ack like sendTurn. Optional:
   *  providers without a live-steer channel fall back to the service's queue
   *  (a steer row that claims first and runs as the next turn). */
  steerTurn?(input: SendTurnInput): Promise<TurnStartResult>;

  /** Hand the adapter kone's liveness hook: it calls it with a thread id when
   *  the provider shows that thread's running turn is progressing in a way no
   *  RuntimeEvent carries — the model thinking without visible text, a tool
   *  reporting progress, the provider retrying a request. Only the wedge
   *  watchdog reads it; nothing is journaled or broadcast. A keepalive the
   *  transport sends whatever the model is doing must never call it, or a hung
   *  turn would never be reset. */
  setLivenessHook?(hook: (threadId: string) => void): void;

  // introspection
  listSessions(): Promise<Session[]>;
  hasSession(threadId: string): Promise<boolean>;

  /** Apply the user's persisted install settings for this provider (e.g. a
   *  custom CLI binary path). Optional — adapters with nothing to configure
   *  (Claude runs the SDK's embedded CLI) omit it. Takes effect on the next
   *  discover / session; running sessions keep the binary they spawned with. */
  setConfig?(config: ProviderConfig): void;

  /** Drop any discovery state this adapter caches (a probe handshake, a model
   *  catalog) so the next discover/listModels re-reads the CLI. Called by the
   *  service after an explicit provider update, when the cached catalog is the
   *  one thing known to be stale — without it an updated CLI's new models
   *  would not surface until the cache's own TTL lapsed. Running sessions are
   *  untouched: they keep the binary they spawned with. Optional — adapters
   *  with nothing cached omit it. */
  invalidateDiscoveryCaches?(): void;
}

/** The user's persisted install settings for one provider. "Bring your own
 *  subscription" holds: kone never stores credentials — only how to reach the
 *  CLI the user already installed + logged into. An empty/absent field means
 *  "use the adapter's built-in default" (e.g. resolve `codex` on PATH). */
export type ProviderEnvVar = {
  name: string;
  /** A literal value for an ordinary variable. Always empty when `secret` is
   *  true: kone never stores a credential. */
  value: string;
  /** Read the same-named variable from the inherited environment instead of
   *  storing it. `value` is ignored and persisted as empty. */
  secret?: boolean;
};

export type ProviderConfig = {
  /** Override the CLI executable — an absolute path or a name on PATH. Empty
   *  falls back to the adapter's default (`codex` / `opencode`). Ignored by
   *  providers with no external binary (Claude). */
  binaryPath?: string;
  /** Whether the provider is enabled across the app (default: true). */
  enabled?: boolean;
  /** Whether the provider is shown in the model picker when enabled (default:
   *  true). Separate from `enabled`, so a provider can stay enabled for
   *  existing threads while hidden from the picker rail. */
  showInPicker?: boolean;
  /** Upper bound, in tokens, on the history a handoff/hand-in/fork replays into
   *  a session on this provider. The budget is still sized down from the target
   *  model's window, native usage, the new prompt and headroom; this only caps
   *  it. Absent uses the built-in default (see contextHandoff.ts). */
  handoffTokenCap?: number;
  /** Model family keys hidden from the picker for this provider (opt-out;
   *  absent/empty means every model is shown). */
  hiddenModels?: string[];
  /** User-added custom model slugs for this provider. */
  customModels?: string[];
  /** Optional override for the provider CLI's home / config directory. */
  homeDir?: string;
  /** Per-provider environment variables passed to spawned CLI processes.
   *  Ordinary entries carry a stored value; secret entries name a variable
   *  kone inherits from its own environment and never stores. */
  env?: ProviderEnvVar[];
  /** Resume a thread limited on this provider at the provider's reset
   *  (default: true). Off still marks the thread limited. */
  resumeAtReset?: boolean;
  /** Snooze a thread limited on this provider until the reset (default:
   *  false). Needs a known reset; none means no snooze. */
  snoozeWhenLimited?: boolean;
};

/** Persisted install settings for every provider, keyed by provider. */
export type ProviderSettingsMap = Partial<Record<ProviderKind, ProviderConfig>>;

/** Top-level provider settings fields shared across providers. */
export type GlobalProviderSettingsPatch = {
  providerOrder?: ProviderKind[];
  healthCheckIntervalSec?: number;
};

/** Outcome of probing a provider's CLI binary path immediately. */
export type ProviderBinaryCheckResult = {
  provider: ProviderKind;
  binary: string | null;
  ok: boolean;
  version: string | null;
  resolvedPath: string | null;
  error?: string;
};

/** Outcome of explicitly refreshing a provider's model catalog. */
export type ProviderModelsRefreshResult = {
  provider: ProviderKind;
  models: ModelDescriptor[];
  error?: string;
};

/** The whole provider-settings store as a renderer receives it — the main
 *  process's file is the only source of truth, and every write is pushed. */
export type ProviderSettingsSnapshot = {
  /** Monotonic write counter of the settings file; a renderer ignores a push
   *  whose revision is not newer than the one it holds. */
  revision: number;
  settings: ProviderSettingsMap;
  /** True until the renderer's legacy localStorage values have been imported
   *  once. */
  legacyImportPending: boolean;
  /** User-configured provider order for the deck and model picker. */
  providerOrder?: ProviderKind[];
  /** Background health check interval in seconds (0 = disabled; default 300). */
  healthCheckIntervalSec?: number;
};

/** The pre-store values a renderer may still hold in localStorage, sent up once
 *  so they are folded into the file rather than lost. */
export type LegacyRendererProviderSettings = {
  enabled?: Partial<Record<ProviderKind, boolean>>;
  hiddenModels?: Partial<Record<ProviderKind, string[]>>;
};

// ── Install maintenance (see providerMaintenance.ts) ─────────────────────────

/** Which channel installed a provider's CLI, and therefore which one has to
 *  update it. `native` — the CLI's own updater; `bundled` — kone ships the
 *  runtime, so there's no user install at all; `unknown` — found on PATH but in
 *  a layout kone doesn't recognise, so it won't guess an update command. */
export type ProviderInstallSource =
  | "npm"
  | "bun"
  | "pnpm"
  | "homebrew"
  | "native"
  | "bundled"
  | "unknown";

/** How the installed version stands against the newest published one.
 *  `unknown` covers both "we couldn't ask" and "there's nowhere to ask". */
export type VersionStanding = "current" | "behind" | "unknown";

/** What kone knows about how one provider's CLI is installed and updated. */
export type ProviderMaintenance = {
  provider: ProviderKind;
  installSource: ProviderInstallSource;
  /** The executable name/path kone resolves this provider by. */
  binary: string | null;
  /** Where that resolved on disk (the PATH entry), and what it points at when
   *  it's a shim into a versioned directory. */
  resolvedPath: string | null;
  realPath: string | null;
  /** Registry package the CLI publishes under, when it has one. */
  packageName: string | null;
  currentVersion: string | null;
  latestVersion: string | null;
  /** False when there's no registry kone can read a "latest" from — a
   *  self-updating CLI. Such a provider must never be shown as out of date. */
  latestKnowable: boolean;
  standing: VersionStanding;
  /** The exact shell command kone would run, shown so the user can run it
   *  themselves instead of trusting a button. */
  updateCommand: string | null;
  canUpdate: boolean;
  /** ms epoch of the last successful "latest version" lookup. */
  checkedAt: number | null;
};

export type ProviderUpdateOutcome = "succeeded" | "failed" | "unchanged" | "unsupported";

/** The result of running one provider's update, with the installer's own
 *  transcript and the re-probed provider surface. */
export type ProviderUpdateResult = {
  provider: ProviderKind;
  outcome: ProviderUpdateOutcome;
  message: string | null;
  output: string | null;
  /** Fresh maintenance for this provider, after the update ran. */
  maintenance: ProviderMaintenance;
  /** Re-probed statuses for every provider — an update changes the version the
   *  status row reports, so the pane refreshes from this rather than guessing. */
  statuses: ProviderStatus[];
};
