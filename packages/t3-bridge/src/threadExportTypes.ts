// The store shapes threadExport reads, extracted from agent-core when the
// package was deleted. Only what the export walk touches: fields the legacy
// store carried for other consumers are dropped rather than copied, and the
// daemon rebuilds these shapes from canonical projections at the boundary.

export type ProviderKind = "codex" | "claudeAgent" | "opencode" | "cursor" | "droid" | "cline" | "antigravity";

export type RuntimeTurnState = "completed" | "failed" | "interrupted";

export type BlockSource = "native" | "fork-import";

export type RuntimeItemKind = "assistant_text" | "reasoning_text" | "plan_text" | "tool_call";

export type RuntimeItemStatus = "in-progress" | "completed" | "failed";

export type TurnStamp = {
  effort?: string;
  model?: string;
};

/** Carry a request's stamps from whatever holds them onto the row being built
 *  from it. A null or absent axis is left unset rather than written as empty,
 *  so "nothing recorded" survives every copy. */
export function copyTurnStamp(
  from: { effort?: string | null; model?: string | null },
  to: TurnStamp,
): void {
  if (from.effort) to.effort = from.effort;
  if (from.model) to.model = from.model;
}

export { isReferenceAttachment } from "@kone/protocol/text-reference";

import type { PlanTask } from "@kone/protocol/plan-tasks";
import type { MessageSender } from "@kone/protocol/message-sender";
import type { TextReference } from "@kone/protocol/text-reference";

export type AttachmentKind = "image" | "file" | "reference";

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

export type SkillReference = {
  name: string;
  path: string;
};

/** Lifecycle of one subagent run. `stopped` is a user/parent-initiated kill,
 *  distinct from a `failed` run. */
export type SubagentStatus = "starting" | "running" | "completed" | "failed" | "stopped";

/** Identity + status for one subagent run, without its transcript. */
export type SubagentRunSnapshot = {
  /** The spawning Task/Agent tool-use id — the run's stable id. */
  toolUseId: string;
  /** The provider's own task id, once known. Needed to stop the run. */
  taskId?: string;
  /** `itemId` of the parent turn's `tool_call` item this run hangs under. */
  parentItemId?: string;
  /** The agent definition that was invoked, e.g. `explore` / `worker-high`. */
  agentType?: string;
  /** The Task tool's one-line `description` — the run's label. */
  description?: string;
  /** The brief the parent handed the child. */
  prompt?: string;
  /** Model the child runs, when reported. */
  model?: string;
  /** Reasoning effort the child runs at, when derivable. */
  effort?: string;
  /** True for a fire-and-forget background run. */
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

/** A subagent run plus the transcript it produced, in arrival order. */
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
  /** For `plan_text` items: the agent's checklist as data. */
  tasks?: PlanTask[];
  /** Tool/command name, for tool_call items. */
  name?: string;
  /** A tool_call's full result body — command stdout/stderr, a diff, a
   *  changed-file list — shown on demand. */
  detail?: string;
  /** For a `tool_call` that spawned a provider-native subagent: the child run
   *  and its own transcript. */
  subagent?: SubagentRun;
};

/** Thread metadata as the export header reads it: a subset of the legacy
 *  store's row, everything else dropped. */
export type StoredThreadMeta = {
  threadId: string;
  projectPath: string;
  provider: ProviderKind;
  model?: string;
  createdAt: number;
  title?: string | null;
};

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
      /** Where the block came from. Absent = `"native"`. */
      source?: BlockSource;
      /** Who said it. Absent = the user. */
      sender?: MessageSender;
      /** Delivered into a turn that was already running. */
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
       *  id of the turn's first piece. */
      continues?: string;
    };

export type StoredThreadPage = {
  threadId: string;
  meta: StoredThreadMeta;
  blocks: StoredBlock[];
  /** Cursor for the next strictly older page; null when the walk is complete. */
  nextCursor: string | null;
  /** Whether older blocks exist beyond this page. */
  hasMore: boolean;
};

export type TurnUsageRecord = {
  turnId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  /** Who answered the turn, as the usage row recorded it. */
  provider: string | null;
  model: string | null;
  /** The provider-native session this row's counter belongs to. */
  usageSessionId: string | null;
  at: number;
};
