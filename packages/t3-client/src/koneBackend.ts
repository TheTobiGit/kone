// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread, anti-slop/require-safety-comment-for-type-assertion
// Canonical T3 orchestration data is a versioned wire boundary. This browser-side
// backend validates the fields kone consumes and keeps the rest structural.
import {
  canonicalT3Provider,
  t3InstanceForProvider,
  type T3BridgeProviderKind as ProviderKind,
} from "@kone/t3-client/providerSurface";
import {
  t3InternalPreparationItem,
  t3ItemStatus,
  t3ProjectionBlocks,
  t3CompactionRecords,
  t3RuntimeItem,
  t3SubagentSnapshot,
} from "@kone/t3-client/threadSurface";
import { t3QueuedTurnRows } from "@kone/t3-client/queueSurface";
import { t3TurnTraces } from "@kone/t3-client/traceSurface";
import { t3WorkspaceStep, t3WorktreeSetupSnapshot } from "@kone/t3-client/worktreeSurface";
import { t3PendingGate, t3SpawnedChildrenPage, t3SpawnedThread, t3SpawnedThreadMeta } from "@kone/t3-client/spawnSurface";

type Wire = any;

type SessionRecord = {
  threadId: string;
  provider: ProviderKind;
  cwd: string;
  model?: string;
  mode?: string;
  effort?: string;
  serviceTier?: string | null;
  contextWindow?: string | null;
  workspace?: { mode?: string; branch?: string; base?: string };
};

export type T3KoneBackendRpc = {
  call: (tag: string, payload: Wire) => Promise<Wire>;
  subscribe: (tag: string, payload: Wire, onValues: (values: Wire[]) => void) => Promise<number | string>;
  unsubscribe?: (id: number | string) => void;
};

export type T3KoneBackendOptions = {
  replayAsCodex: boolean;
  projectAliases?: Record<string, string>;
  authorizedFetch?: (path: string) => Promise<Response>;
  httpBaseUrl?: string;
};

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const FORKABLE_RUN_STATUSES = new Set(["completed", "waiting", "failed", "interrupted", "cancelled"]);

const isoMs = (value: unknown, fallback = Date.now()): number => {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
};
const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const nonEmpty = (value: unknown, fallback: string): string => {
  const candidate = text(value).trim();
  return candidate.length > 0 ? candidate : fallback;
};
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const asObject = (value: unknown): Wire => (typeof value === "object" && value !== null ? value : {});
const uuid = (): string => crypto.randomUUID();

const contractRecordFromRecord = (value: unknown): Wire | undefined => {
  const row = asObject(value);
  const terms = {
    name: text(row.name),
    role: text(row.role),
    instructions: text(row.instructions),
    scope: text(row.scope),
    deliverable: text(row.deliverable),
    doneCriteria: text(row.doneCriteria),
  };
  if (
    !terms.name.trim() || terms.name.length > 60
    || !terms.role.trim() || terms.role.length > 120
    || !terms.instructions.trim() || terms.instructions.length > 4000
    || !terms.scope.trim() || terms.scope.length > 4000
    || !terms.deliverable.trim() || terms.deliverable.length > 4000
    || !terms.doneCriteria.trim() || terms.doneCriteria.length > 4000
  ) return undefined;
  const closedReason = text(row.closedReason);
  const closedAt = typeof row.closedAt === "number" && Number.isFinite(row.closedAt) ? row.closedAt : null;
  const closed = closedAt !== null && (closedReason === "delivered" || closedReason === "withdrawn")
    ? { at: closedAt, reason: closedReason }
    : null;
  return { terms, closed };
};

const applyContractRecord = (row: Wire, record: Wire | null | undefined): void => {
  if (!record) return;
  row.contract = record.terms;
  if (record.closed) row.contractClosed = record.closed;
};

function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export const KONE_USAGE_ATTRIBUTION_UNAVAILABLE = "KONE_USAGE_ATTRIBUTION_UNAVAILABLE";

export function isKoneUsageAttributionUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message.includes(KONE_USAGE_ATTRIBUTION_UNAVAILABLE);
}

export const KONE_IDENTITY_UNAVAILABLE = "KONE_IDENTITY_UNAVAILABLE";

export function isKoneIdentityUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_IDENTITY_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.identity")
  );
}

export const KONE_INBOX_UNAVAILABLE = "KONE_INBOX_UNAVAILABLE";

export function isKoneInboxUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_INBOX_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.inbox")
  );
}

export const KONE_BOARDS_UNAVAILABLE = "KONE_BOARDS_UNAVAILABLE";

export function isKoneBoardsUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_BOARDS_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.boards")
  );
}

export const KONE_SCRATCHPADS_UNAVAILABLE = "KONE_SCRATCHPADS_UNAVAILABLE";

export function isKoneScratchpadsUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_SCRATCHPADS_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.scratchpads")
  );
}

export const KONE_STUDIO_UNAVAILABLE = "KONE_STUDIO_UNAVAILABLE";

export function isKoneStudioUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_STUDIO_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.studio")
  );
}

export const KONE_PRESETS_UNAVAILABLE = "KONE_PRESETS_UNAVAILABLE";

export function isKonePresetsUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_PRESETS_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.presets")
  );
}

export const KONE_SKILL_SETTINGS_UNAVAILABLE = "KONE_SKILL_SETTINGS_UNAVAILABLE";

export function isKoneSkillSettingsUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes(KONE_SKILL_SETTINGS_UNAVAILABLE) ||
    error.message.includes("Unknown request tag: kone.skillSettings")
  );
}

const isUnknownRpc = (error: unknown, tag: string): boolean =>
  error instanceof Error && error.message.includes(`Unknown request tag: ${tag}`);

const isUnknownIdentityRpc = (error: unknown): boolean => isUnknownRpc(error, "kone.identity");

/** Shared canonical-control-plane backend used by the T3-native shell and the
 * temporary compatibility daemon. It owns T3 project/thread identity directly. */
export class T3KoneBackend {
  private readonly projects = new Map<string, Wire>();
  private readonly projectsByRoot = new Map<string, Wire>();
  protected readonly shellThreads = new Map<string, Wire>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly handInRecords = new Map<string, Wire[]>();
  private readonly editForkSources = new Map<string, string>();
  private readonly threadMessages = new Map<string, Map<string, Wire>>();
  private readonly threadHistory = new Map<string, { cursor: string | null; hasMore: boolean }>();
  private readonly worktreeSetups = new Map<string, Wire | null>();
  private readonly worktreeStepStates = new Map<string, Map<string, string>>();
  private readonly subscribedWorktreeSetups = new Set<string>();
  private readonly subscribedThreads = new Set<string>();
  private readonly compactingThreads = new Set<string>();
  private readonly spawnedEventRows = new Map<string, string>();
  private readonly spawnedEventQueues = new Map<string, Promise<void>>();
  private readonly runStates = new Map<string, Map<string, string>>();
  private readonly runOrdering = new Map<string, Map<string, { position: number; ordinal: number }>>();
  private readonly startedRuns = new Set<string>();
  private readonly settledRuns = new Set<string>();
  private readonly emittedApprovals = new Set<string>();
  private readonly emittedUserInputs = new Set<string>();
  private readonly announcedSubagents = new Set<string>();
  private readonly subagentParentItems = new Map<string, Map<string, string>>();
  private readonly childSubagentLinks = new Map<string, Wire>();
  private readonly subscribedChildThreads = new Set<string>();
  private readonly subscribingChildThreads = new Set<string>();
  private readonly taskListSubscriptions = new Set<string>();
  private readonly taskListSubscribing = new Set<string>();
  private readonly inboxSubscriptions = new Set<string>();
  private readonly inboxSubscribing = new Set<string>();
  private readonly boardSubscriptions = new Set<string>();
  private readonly boardSubscribing = new Set<string>();
  private readonly scratchpadSubscriptions = new Set<string>();
  private readonly scratchpadSubscribing = new Set<string>();
  private readonly scratchpadPendingProjects = new Map<string, string>();
  private readonly scratchpadProjectPaths = new Map<string, string>();
  private inboxUnsupported = false;
  private boardsUnsupported = false;
  private scratchpadsUnsupported = false;
  private studioUnsupported = false;
  private studioSubscription: Promise<void> | undefined;
  private studioRevision = 0;
  private identityUnsupported = false;
  private presetsUnsupported = false;
  private presetsSubscription: Promise<number | string> | undefined;
  private contractsUnsupported = false;
  private readonly contractRecordCache = new Map<string, Wire | null>();
  private identitySubscription: Promise<number | string> | undefined;
  private readonly listeners = new Set<(event: Wire) => void>();
  private canonicalEventKey: string | undefined;
  private shellStarted = false;
  private shellReady: Promise<void>;
  private resolveShellReady!: () => void;
  private configCache: { at: number; value: Wire } | undefined;

  constructor(
    protected readonly rpc: T3KoneBackendRpc,
    protected readonly options: T3KoneBackendOptions,
  ) {
    this.shellReady = new Promise((resolve) => {
      this.resolveShellReady = resolve;
    });
  }

  onEvent(callback: (event: Wire) => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  private emit(event: Wire): void {
    const emitted = this.canonicalEventKey ? { ...event, t3EventKey: this.canonicalEventKey } : event;
    for (const listener of this.listeners) listener(emitted);
  }

  protected async config(force = false): Promise<Wire> {
    if (!force && this.configCache && Date.now() - this.configCache.at < 5_000) return this.configCache.value;
    const value = await this.rpc.call("server.getConfig", {});
    this.configCache = { at: Date.now(), value };
    return value;
  }

  private canonicalProvider(instanceId: unknown): ProviderKind | undefined {
    return canonicalT3Provider(instanceId, this.options.replayAsCodex);
  }

  private instanceForProvider(provider: ProviderKind): string {
    return t3InstanceForProvider(provider, this.options.replayAsCodex);
  }

  private t3ProjectPath(projectPath: string): string {
    return this.options.projectAliases?.[projectPath] ?? projectPath;
  }

  private koneProjectPath(projectPath: string): string {
    for (const [konePath, t3Path] of Object.entries(this.options.projectAliases ?? {})) {
      if (t3Path === projectPath) return konePath;
    }
    return projectPath;
  }

  protected async ensureShell(): Promise<void> {
    if (!this.shellStarted) {
      this.shellStarted = true;
      try {
        await this.rpc.subscribe(
          "orchestration.subscribeShell",
          { eventLogId: "unknown", requestCompletionMarker: true },
          (values) => {
            for (const value of values) this.handleShellValue(value);
          },
        );
      } catch (error) {
        this.shellStarted = false;
        throw error;
      }
    }
    await this.shellReady;
  }

  private handleShellValue(value: Wire): void {
    if (value?.kind === "snapshot") {
      const snapshot = asObject(value.snapshot);
      for (const project of asArray(snapshot.projects)) this.upsertProject(project);
      for (const thread of asArray(snapshot.threads)) this.upsertThread(thread);
      for (const thread of asArray(snapshot.archivedThreads)) this.upsertThread(thread);
      this.resolveShellReady();
      return;
    }
    if (value?.kind === "project.updated") {
      this.upsertProject(asObject(value.project));
      return;
    }
    if (value?.kind === "project.removed") {
      const projectId = text(value.projectId);
      const project = this.projects.get(projectId);
      if (project) this.projectsByRoot.delete(text(project.workspaceRoot));
      this.projects.delete(projectId);
      return;
    }
    if (value?.kind === "thread.updated") {
      const thread = asObject(value.thread);
      this.upsertThread(thread);
      this.queueSpawnedShellEvent(text(thread.id));
      return;
    }
    if (value?.kind === "thread.patched") {
      const threadId = text(value.threadId);
      this.upsertThread({ id: threadId, ...asObject(value.patch) });
      this.queueSpawnedShellEvent(threadId);
      return;
    }
    if (value?.kind === "thread.removed") {
      this.shellThreads.delete(text(value.threadId));
    }
  }

  private upsertProject(project: Wire): void {
    const id = text(project.id);
    if (!id) return;
    const merged = { ...this.projects.get(id), ...project };
    this.projects.set(id, merged);
    const root = text(merged.workspaceRoot);
    if (root) {
      this.projectsByRoot.set(root, merged);
      const scratchpadProjectPath = this.scratchpadPendingProjects.get(root);
      if (scratchpadProjectPath) {
        this.scratchpadPendingProjects.delete(root);
        void this.ensureScratchpadSubscription(id, scratchpadProjectPath).catch(() => undefined);
      }
    }
  }

  private upsertThread(thread: Wire): void {
    const id = text(thread.id);
    if (!id) return;
    this.shellThreads.set(id, { ...this.shellThreads.get(id), ...thread });
  }

  private async ensureProject(inputProjectPath: string): Promise<Wire> {
    await this.ensureShell();
    const projectPath = this.t3ProjectPath(inputProjectPath);
    const existing = this.projectsByRoot.get(projectPath);
    if (existing) return existing;
    const project = await this.rpc.call("projects.mutate", {
      type: "project.create",
      commandId: uuid(),
      projectId: uuid(),
      title: projectPath.split("/").filter(Boolean).pop() ?? projectPath,
      workspaceRoot: projectPath,
      createWorkspaceRootIfMissing: true,
    });
    this.upsertProject(project);
    return project;
  }

  private async projection(threadId: string): Promise<Wire> {
    await this.ensureShell();
    const projection = await this.rpc.call("orchestration.getThreadProjection", { threadId });
    const messages = this.messageMap(threadId);
    for (const message of asArray(projection.messages)) {
      if (text(message.id)) messages.set(text(message.id), message);
    }
    return projection;
  }

  private messageMap(threadId: string): Map<string, Wire> {
    let messages = this.threadMessages.get(threadId);
    if (!messages) {
      messages = new Map();
      this.threadMessages.set(threadId, messages);
    }
    return messages;
  }

  protected async maybeProjection(threadId: string): Promise<Wire | null> {
    try {
      return await this.projection(threadId);
    } catch {
      return null;
    }
  }

  private async subscribeThread(threadId: string): Promise<void> {
    if (this.subscribedThreads.has(threadId)) return;
    this.subscribedThreads.add(threadId);
    await this.rpc.subscribe(
      "orchestration.subscribeThread",
      {
        threadId,
        eventLogId: "unknown",
        requestCompletionMarker: true,
        acceptBoundedSnapshot: true,
      },
      (values) => {
        for (const value of values) this.handleThreadValue(threadId, value);
      },
    );
  }

  private async subscribeChildThread(parentThreadId: string, record: Wire): Promise<void> {
    const childThreadId = text(record.childThreadId);
    const subagentId = text(record.subagentId) || text(record.id);
    const parentRunId = text(record.runId);
    if (!childThreadId || !subagentId || !parentRunId || this.subscribedChildThreads.has(childThreadId) || this.subscribingChildThreads.has(childThreadId)) return;
    this.childSubagentLinks.set(childThreadId, { parentThreadId, subagentId, parentRunId });
    this.subscribingChildThreads.add(childThreadId);
    try {
      await this.rpc.subscribe(
        "orchestration.subscribeThread",
        {
          threadId: childThreadId,
          eventLogId: "unknown",
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
        },
        (values) => {
          for (const value of values) this.handleChildThreadValue(childThreadId, value);
        },
      );
      this.subscribedChildThreads.add(childThreadId);
    } finally {
      this.subscribingChildThreads.delete(childThreadId);
    }
  }

  private emitChildTurnItem(link: Wire, item: Wire): void {
    const runtime = t3RuntimeItem(item);
    if (!runtime) return;
    const status = t3ItemStatus(item.status);
    const type = status === "completed" || status === "failed" ? "item.completed" : item.status === "running" ? "item.updated" : "item.started";
    link.itemFingerprints ??= new Map<string, string>();
    const fingerprint = JSON.stringify([type, runtime]);
    if (link.itemFingerprints.get(runtime.itemId) === fingerprint) return;
    link.itemFingerprints.set(runtime.itemId, fingerprint);
    this.emit({
      ...this.baseEvent(link.parentThreadId),
      type,
      turnId: link.parentRunId,
      item: runtime,
      subagentToolUseId: link.subagentId,
    });
  }

  private handleChildThreadValue(childThreadId: string, value: Wire): void {
    const link = this.childSubagentLinks.get(childThreadId);
    if (!link) return;
    if (value?.kind === "snapshot") {
      for (const item of asArray(asObject(value.projection).turnItems)) this.emitChildTurnItem(link, item);
      return;
    }
    if (value?.kind !== "event") return;
    const previousKey = this.canonicalEventKey;
    this.canonicalEventKey = typeof value.sequence === "number" ? `${childThreadId}:${value.sequence}` : undefined;
    try {
      const event = asObject(value.event);
      if (text(event.type) === "turn-item.updated") this.emitChildTurnItem(link, asObject(event.payload));
    } finally {
      this.canonicalEventKey = previousKey;
    }
  }

  private baseEvent(threadId: string, provider?: ProviderKind): Wire {
    const session = this.sessions.get(threadId);
    return {
      threadId,
      provider: provider ?? session?.provider ?? "codex",
      at: Date.now(),
      source: "kone.store",
    };
  }

  private modelDescriptor(instanceId: string, slug: string): Wire | undefined {
    const provider = asArray(this.configCache?.value?.providers).find((entry) => entry.instanceId === instanceId);
    return asArray(provider?.models).find((model) => text(model.slug) === slug);
  }

  private reasoningDescriptor(descriptors: Wire[]): Wire | undefined {
    return descriptors.find(
      (descriptor) =>
        text(descriptor.type) === "select" &&
        (text(descriptor.role) === "reasoning" || text(descriptor.id) === "effort" || text(descriptor.id) === "reasoningEffort"),
    );
  }

  private modelSelection(session: SessionRecord, input?: Wire): Wire {
    const instanceId = this.instanceForProvider((input?.provider as ProviderKind | undefined) ?? session.provider);
    const model = text(input?.model) || session.model || this.defaultModel(instanceId);
    const options: Array<{ id: string; value: string | boolean }> = [];
    const effort = text(input?.effort) || session.effort;
    const serviceTier = text(input?.serviceTier);
    const contextWindow = text(input?.contextWindow);
    const descriptor = this.modelDescriptor(instanceId, model);
    const reasoning = this.reasoningDescriptor(asArray(asObject(descriptor?.capabilities).optionDescriptors));
    if (effort) options.push({ id: text(reasoning?.id, "effort"), value: effort });
    const serviceDescriptor = asArray(asObject(descriptor?.capabilities).optionDescriptors).find(
      (entry) => text(entry.type) === "select" && text(entry.id) === "serviceTier",
    );
    const standardServiceTier = asArray(asObject(serviceDescriptor).options).some((option) => text(option.id) === "default");
    if (serviceTier) options.push({ id: "serviceTier", value: serviceTier });
    else if (standardServiceTier) options.push({ id: "serviceTier", value: "default" });
    if (contextWindow) options.push({ id: "contextWindow", value: contextWindow });
    return { instanceId, model, ...(options.length > 0 ? { options } : {}) };
  }

  private forkModelSelection(sourceThread: Wire, session: SessionRecord, input: Wire): Wire {
    const provider = (input.provider as ProviderKind | undefined) ?? session.provider;
    const base = this.modelSelection(session, input);
    if (provider !== this.providerForThread(sourceThread)) return base;
    const sourceOptions = asArray(sourceThread.modelSelection?.options).filter(
      (option) => text(option.id) && (typeof option.value === "string" || typeof option.value === "boolean"),
    );
    const explicitEffort = text(input.effort);
    const overrides = new Set<string>();
    if (explicitEffort) {
      overrides.add("effort");
      overrides.add("reasoningEffort");
    }
    if (input.serviceTier !== undefined) overrides.add("serviceTier");
    if (input.contextWindow !== undefined) overrides.add("contextWindow");
    const merged = sourceOptions.filter((option) => !overrides.has(text(option.id)));
    if (explicitEffort) {
      const inheritedEffort = sourceOptions.find((option) => text(option.id) === "effort" || text(option.id) === "reasoningEffort");
      const generatedEffort = asArray(base.options).find((option) => text(option.id) === "effort" || text(option.id) === "reasoningEffort");
      merged.push({ id: text(inheritedEffort?.id ?? generatedEffort?.id, "effort"), value: explicitEffort });
    }
    if (text(input.serviceTier)) merged.push({ id: "serviceTier", value: text(input.serviceTier) });
    if (text(input.contextWindow)) merged.push({ id: "contextWindow", value: text(input.contextWindow) });
    return { ...base, ...(merged.length > 0 ? { options: merged } : {}) };
  }

  private defaultModel(instanceId: string): string {
    const provider = asArray(this.configCache?.value?.providers).find((entry) => entry.instanceId === instanceId);
    const models = asArray(provider?.models);
    const preferred = models.find((model) => model.isDefault === true) ?? models[0];
    return text(preferred?.slug, "showcase");
  }

  private runtimeMode(mode: unknown): string {
    if (mode === "ask") return "approval-required";
    if (mode === "accept-edits") return "auto-accept-edits";
    return "full-access";
  }

  private interactionMode(runtimeMode: unknown): string | undefined {
    if (runtimeMode === "approval-required") return "ask";
    if (runtimeMode === "auto-accept-edits") return "accept-edits";
    if (runtimeMode === "full-access") return "full-access";
    return undefined;
  }

  private workspaceStrategy(session: SessionRecord): Wire {
    if (session.workspace?.mode !== "worktree") return { type: "root" };
    return {
      type: "worktree",
      ...(text(session.workspace.branch) ? { branch: text(session.workspace.branch) } : {}),
      baseRef: text(session.workspace.base) || "HEAD",
    };
  }

  async startSession(input: Wire): Promise<Wire> {
    await this.config();
    const threadId = nonEmpty(input.threadId, uuid());
    const session: SessionRecord = {
      threadId,
      provider: input.provider as ProviderKind,
      cwd: text(input.cwd),
      ...(text(input.model) ? { model: text(input.model) } : {}),
      ...(text(input.mode) ? { mode: text(input.mode) } : {}),
      ...(text(input.effort) ? { effort: text(input.effort) } : {}),
      ...(input.workspace ? { workspace: input.workspace } : {}),
    };
    this.sessions.set(threadId, session);
    await this.ensureProject(session.cwd);
    const existing = await this.maybeProjection(threadId);
    if (existing) await this.subscribeThread(threadId);
    const active = asArray(existing?.runs).find((run) => ACTIVE_RUN_STATUSES.has(text(run.status)));
    const status = active ? (text(active.status) === "queued" ? "waiting" : "running") : "ready";
    this.emit({ ...this.baseEvent(threadId, session.provider), type: "session.started" });
    this.emit({ ...this.baseEvent(threadId, session.provider), type: "session.state.changed", state: status });
    return {
      threadId,
      provider: session.provider,
      cwd: session.cwd,
      status,
      ...(session.model ? { model: session.model } : {}),
      mode: session.mode ?? "full-access",
      ...(active ? { activeTurnId: text(active.id) } : {}),
    };
  }

  private inlineReferences(input: string, attachments: Wire[]): string {
    const references = attachments
      .filter((attachment) => attachment.type === "reference" && text(attachment.reference?.text))
      .map((attachment) => `\n\nQuoted context from ${text(attachment.name, "the conversation")}:\n${text(attachment.reference?.text)}`);
    return `${input}${references.join("")}`;
  }

  private wireAttachments(attachments: unknown): Wire[] {
    return asArray(attachments)
      .filter((attachment) => attachment.type === "image" || attachment.type === "file")
      .map((attachment) => ({
        type: attachment.type,
        id: nonEmpty(attachment.id, uuid()),
        name: nonEmpty(attachment.name, "attachment"),
        mimeType: nonEmpty(attachment.mimeType, "application/octet-stream"),
        sizeBytes: Math.max(1, Number(attachment.sizeBytes) || 1),
      }));
  }

  private rememberSession(threadId: string, input: Wire, existing?: Wire): SessionRecord {
    let session = this.sessions.get(threadId);
    if (!session) {
      const shell = this.shellThreads.get(threadId);
      const instance = text(existing?.thread?.providerInstanceId ?? shell?.providerInstanceId, "codex");
      const provider = this.canonicalProvider(instance) ?? "codex";
      const project = existing ? this.projects.get(text(existing.thread.projectId)) : undefined;
      session = {
        threadId,
        provider,
        cwd: text(project?.workspaceRoot, "/"),
        ...(text(input.model) ? { model: text(input.model) } : {}),
      };
      this.sessions.set(threadId, session);
    }
    if (input.provider && input.provider !== session.provider) {
      session = { ...session, provider: input.provider as ProviderKind };
      this.sessions.set(threadId, session);
    }
    if (text(input.model)) session.model = text(input.model);
    if (text(input.mode)) session.mode = text(input.mode);
    if (text(input.effort)) session.effort = text(input.effort);
    return session;
  }

  async linkThreadPullRequest(threadId: string, link: Wire): Promise<Wire> {
    const projection = await this.maybeProjection(threadId);
    if (!projection) return { ok: false, reason: "unknown" };
    const url = text(link.url);
    const parsed = url.match(/(?:github\.com|gitlab\.com)[/:]([^/:]+\/[^/]+?)(?:\.git)?\/(?:pull|merge_requests)\/(\d+)/i);
    const repository = text(link.repository) || text(parsed?.[1]);
    const number = Number(link.number) || Number(parsed?.[2]) || 0;
    if (!repository || !Number.isInteger(number) || number <= 0 || !url) return { ok: false, reason: "invalid" };
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: uuid(),
      threadId,
      linkedPullRequest: {
        projectId: text(projection.thread?.projectId),
        repository,
        number,
        url,
      },
    });
    return {
      ok: true,
      link: {
        repository,
        number,
        url,
        state: text(link.state, "unknown"),
        checkedAt: typeof link.checkedAt === "number" ? link.checkedAt : null,
        mergedAt: typeof link.mergedAt === "number" ? link.mergedAt : null,
      },
    };
  }

  async unlinkThreadPullRequest(threadId: string): Promise<boolean> {
    const projection = await this.maybeProjection(threadId);
    if (!projection?.thread?.linkedPullRequest) return false;
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: uuid(),
      threadId,
      linkedPullRequest: null,
    });
    return true;
  }

  async threadPullRequestLink(threadId: string): Promise<Wire | null> {
    const projection = await this.maybeProjection(threadId);
    const linked = asObject(projection?.thread?.linkedPullRequest);
    if (!text(linked.url)) return null;
    const detailed = asArray(projection?.thread?.pullRequests).find((row) =>
      text(row.repository) === text(linked.repository) && Number(row.number) === Number(linked.number));
    const snapshot = asObject(detailed?.snapshot);
    const state = text(snapshot.state, "unknown");
    return {
      repository: text(linked.repository),
      number: Number(linked.number) || 0,
      url: text(linked.url),
      state: state === "open" || state === "merged" || state === "closed" ? state : "unknown",
      checkedAt: snapshot.syncedAt ? isoMs(snapshot.syncedAt) : null,
      mergedAt: snapshot.mergedAt ? isoMs(snapshot.mergedAt) : null,
    };
  }

  async setThreadSelection(threadId: string, input: Wire): Promise<void> {
    await this.config();
    const projection = await this.maybeProjection(threadId);
    if (!projection) return;
    const session = this.rememberSession(threadId, input, projection);
    if (text(input.mode)) {
      const runtimeMode = this.runtimeMode(input.mode);
      if (text(projection.thread?.runtimeMode) !== runtimeMode) {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.runtime-mode.set",
          commandId: uuid(),
          threadId,
          runtimeMode,
        });
      }
    }
    if (text(input.model) || text(input.effort) || text(input.serviceTier) || text(input.contextWindow)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.model-selection.set",
        commandId: uuid(),
        threadId,
        modelSelection: this.modelSelection(session, input),
      });
    }
  }

  async sendTurn(input: Wire): Promise<Wire> {
    await this.config();
    const threadId = nonEmpty(input.threadId, "");
    if (!threadId) throw new Error("sendTurn requires threadId");
    const existingBefore = await this.maybeProjection(threadId);
    const session = this.rememberSession(threadId, input, existingBefore);

    const messageId = nonEmpty(input.userBlockId, uuid());
    const attachments = this.wireAttachments(input.attachments);
    const prompt = this.inlineReferences(text(input.input), asArray(input.attachments));
    const selection = this.modelSelection(session, input);
    if (existingBefore) await this.subscribeThread(threadId);
    if (session.workspace?.mode === "worktree") await this.watchWorktreeSetup(threadId).catch(() => undefined);

    let projection: Wire;
    if (!existingBefore) {
      const project = await this.ensureProject(session.cwd);
      const title = prompt.trim().split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "New thread";
      const launchResult = asObject(
        await this.rpc.call("orchestration.launchThread", {
          commandId: uuid(),
          threadId,
          projectId: project.id,
          title,
          generateTitle: true,
          modelSelection: selection,
          runtimeMode: this.runtimeMode(input.mode ?? session.mode),
          interactionMode: "default",
          workspaceStrategy: this.workspaceStrategy(session),
          initialMessage: {
            messageId,
            text: prompt,
            attachments,
          },
        }),
      );
      projection = launchResult.projection;
      this.upsertThread(asObject(projection?.thread));
      await this.subscribeThread(threadId);
      const launchedRun = asArray(projection?.runs).at(-1);
      if (launchedRun && text(launchedRun.status) !== "queued") {
        const runId = text(launchedRun.id);
        if (runId && !this.startedRuns.has(runId)) {
          this.startedRuns.add(runId);
          const base = this.baseEvent(threadId, session.provider);
          this.emit({ ...base, type: "session.state.changed", state: "running" });
          this.emit({ ...base, type: "turn.started", turnId: runId });
        }
      }
    } else {
      const desiredRuntimeMode = this.runtimeMode(input.mode ?? session.mode);
      if (text(this.threadMeta(threadId).runtimeMode) !== desiredRuntimeMode) {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.runtime-mode.set",
          commandId: uuid(),
          threadId,
          runtimeMode: desiredRuntimeMode,
        });
      }
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: uuid(),
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId,
        text: prompt,
        attachments,
        ...(input.dispatchMode ? { deliveryIntent: input.dispatchMode === "steer" ? "steer" : "auto" } : { deliveryIntent: "auto" }),
        modelSelection: selection,
        dispatchMode: { type: "start_immediately" },
      });
      projection = await this.projection(threadId);
    }

    const run = asArray(projection?.runs).find((candidate) => text(candidate.userMessageId) === messageId)
      ?? asArray(projection?.runs).at(-1);
    const queued = text(run?.status) === "queued";
    return {
      threadId,
      turnId: text(run?.id, messageId),
      ...(queued ? { queued: true } : {}),
    };
  }

  private activeRun(projection: Wire): Wire | undefined {
    return asArray(projection?.runs).find((run) => LIVE_RUN_STATUSES.has(text(run.status)));
  }

  private async watchWorktreeSetup(threadId: string): Promise<void> {
    if (this.subscribedWorktreeSetups.has(threadId)) return;
    this.subscribedWorktreeSetups.add(threadId);
    try {
      await this.rpc.subscribe(
        "subscribeWorktreeSetup",
        { threadId },
        (values) => {
          for (const value of values) this.handleWorktreeSetupValue(threadId, value);
        },
      );
    } catch (error) {
      this.subscribedWorktreeSetups.delete(threadId);
      throw error;
    }
  }

  private handleWorktreeSetupValue(threadId: string, value: Wire): void {
    if (value === null) {
      this.worktreeSetups.set(threadId, null);
      return;
    }
    const snapshot = t3WorktreeSetupSnapshot(value);
    this.worktreeSetups.set(threadId, snapshot);
    const provider = this.providerForThread(this.threadMeta(threadId));
    const base = this.baseEvent(threadId, provider);
    this.emit({ ...base, type: "thread.worktree.setup", snapshot });
    let states = this.worktreeStepStates.get(threadId);
    if (!states) {
      states = new Map();
      this.worktreeStepStates.set(threadId, states);
    }
    for (const stage of asArray(snapshot.stages)) {
      const step = t3WorkspaceStep(stage.id);
      if (!step) continue;
      const status = text(stage.status, "pending");
      if (states.get(step) === status) continue;
      if (status === "pending") {
        states.set(step, status);
        continue;
      }
      if (text(stage.id) === "setup-script" && status !== "failed") continue;
      states.set(step, status);
      const event = {
        ...base,
        type: "thread.workspace.progress",
        step,
        state: status === "running" ? "running" : status === "failed" ? "failed" : "done",
      };
      if (status === "failed") {
        this.emit({ ...event, error: text(stage.detail) || text(snapshot.error) || "Workspace setup failed" });
      } else if (status !== "running" && text(stage.detail)) {
        this.emit({ ...event, note: text(stage.detail) });
      } else {
        this.emit(event);
      }
    }
  }

  async getProjectScript(projectPath: string, kind: "setup" | "settle"): Promise<string | null> {
    const project = await this.canonicalProjectForPath(projectPath, false);
    const script = asArray(project?.scripts).find((candidate) =>
      kind === "setup" ? candidate.runOnWorktreeCreate === true : candidate.runOnSettle === true,
    );
    const command = text(script?.command).trim();
    return command.length > 0 ? command : null;
  }

  async setProjectScript(projectPath: string, kind: "setup" | "settle", command: string | null): Promise<string | null> {
    const project = await this.canonicalProjectForPath(projectPath, true);
    const projectId = text(project?.id);
    if (!projectId) throw new Error(`No canonical T3 project exists for ${projectPath}`);
    const scripts = asArray(project.scripts).map((script) => ({ ...script }));
    const index = scripts.findIndex((candidate) =>
      kind === "setup" ? candidate.runOnWorktreeCreate === true : candidate.runOnSettle === true,
    );
    const value = command?.trim() ?? "";
    if (value.length === 0) {
      if (index >= 0) {
        scripts[index] = kind === "setup"
          ? { ...scripts[index], runOnWorktreeCreate: false }
          : { ...scripts[index], runOnSettle: false };
      }
    } else if (index >= 0) {
      scripts[index] = { ...scripts[index], command: value };
    } else {
      scripts.push(kind === "setup"
        ? {
            id: "kone-worktree-setup",
            name: "Worktree setup",
            command: value,
            icon: "configure",
            runOnWorktreeCreate: true,
          }
        : {
            id: "kone-settle",
            name: "Settle",
            command: value,
            icon: "configure",
            runOnWorktreeCreate: false,
            runOnSettle: true,
          });
    }
    const updated = await this.rpc.call("projects.mutate", {
      type: "project.update",
      commandId: uuid(),
      projectId,
      scripts,
    });
    this.upsertProject(updated);
    return value.length > 0 ? value : null;
  }

  async worktreeSetup(threadId: string): Promise<Wire | null> {
    await this.watchWorktreeSetup(threadId).catch(() => undefined);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (this.worktreeSetups.has(threadId)) return this.worktreeSetups.get(threadId) ?? null;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  }

  async moveThreadToWorktree(threadId: string, branch?: string): Promise<Wire> {
    try {
      const projection = await this.maybeProjection(threadId);
      const thread = asObject(projection?.thread);
      if (!text(thread.id)) return { ok: false, reason: "unknown" };
      if (text(thread.worktreePath)) return { ok: true, worktreePath: text(thread.worktreePath) };
      if (asArray(projection?.runs).some((run) => ["preparing", "starting", "running", "waiting"].includes(text(run.status)))) {
        return { ok: false, reason: "busy" };
      }
      const project = this.projects.get(text(thread.projectId));
      const cwd = text(project?.workspaceRoot);
      if (!cwd) return { ok: false, reason: "failed", detail: "The thread's canonical project is unavailable." };
      const refs = await this.rpc.call("vcs.listRefs", { cwd, limit: 200, refresh: true });
      if (refs.isRepo !== true) return { ok: false, reason: "failed", detail: "The thread's project is not a Git repository." };
      const localRefs = asArray(refs.refs).filter((ref) => ref.isRemote !== true);
      const current = text(localRefs.find((ref) => ref.current === true)?.name, "HEAD");
      const requested = text(branch);
      let checkoutRef = requested;
      let newRefName: string | undefined;
      if (!requested) {
        const base = `kone-${threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "thread"}`;
        checkoutRef = base;
        for (let suffix = 2; localRefs.some((ref) => text(ref.name) === checkoutRef); suffix += 1) {
          checkoutRef = `${base}-${suffix}`;
        }
        newRefName = checkoutRef;
      } else if (!localRefs.some((ref) => text(ref.name) === requested)) {
        newRefName = requested;
      }
      const existingRef = requested ? localRefs.find((ref) => text(ref.name) === requested) : undefined;
      const existingPath = text(existingRef?.worktreePath);
      let createdWorktree = false;
      let worktreePath = existingPath && existingPath !== cwd ? existingPath : "";
      if (!worktreePath) {
        const created = await this.rpc.call("vcs.createWorktree", {
          cwd,
          refName: newRefName ? current : checkoutRef,
          ...(newRefName ? { newRefName } : {}),
          path: null,
        });
        worktreePath = text(created.worktree?.path);
        createdWorktree = true;
      }
      if (!worktreePath) return { ok: false, reason: "failed", detail: "Canonical T3 did not return a worktree path." };
      try {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.metadata.update",
          commandId: uuid(),
          threadId,
          worktreePath,
          expectedWorktreePath: thread.worktreePath ?? null,
        });
      } catch (error) {
        if (createdWorktree) await this.rpc.call("vcs.removeWorktree", { cwd, path: worktreePath, force: true }).catch(() => undefined);
        throw error;
      }
      return { ok: true, worktreePath };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = /finish or stop|workspace changed|still saving/i.test(detail)
        ? "busy"
        : /checkpoint restore/i.test(detail)
          ? "restoring"
          : "failed";
      return { ok: false, reason, detail };
    }
  }

  async cancelWorkspace(threadId: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const result = await this.rpc.call("worktreeSetup.cancel", { threadId });
        if (result?.cancelled === true) return;
      } catch {
        // Cancellation is best-effort while workspace preparation is still appearing.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async stop(threadId: string): Promise<void> {
    await this.dispatchSimple("thread.stop", {
      threadId,
      reason: "user",
      stopDelegatedTasks: false,
    });
  }

  async stopChain(threadId: string): Promise<string[]> {
    const family = await this.rpc.call("orchestration.getThreadFamily", { threadId });
    const rows = asArray(family.threads);
    const ids: string[] = [];
    const pending = [threadId];
    while (pending.length > 0) {
      const current = pending.shift();
      if (!current || ids.includes(current)) continue;
      ids.push(current);
      for (const row of rows) {
        if (text(row.lineage?.parentThreadId) === current && text(row.lineage?.relationshipToParent) === "subagent") pending.push(text(row.id));
      }
    }
    await this.dispatchSimple("thread.stop", {
      threadId,
      reason: "user",
      stopDelegatedTasks: true,
    });
    return ids;
  }

  async stopSubagent(threadId: string, toolUseId: string): Promise<void> {
    const projection = await this.rpc.call("orchestration.getThreadProjection", {
      threadId,
      fields: ["subagents"],
    });
    const subagent = asArray(projection.subagents).find((candidate) => text(candidate.id) === toolUseId);
    const runId = text(subagent?.runId);
    if (!runId) throw new Error(`Unknown active subagent ${toolUseId}`);
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "subagent.stop",
      commandId: uuid(),
      threadId,
      runId,
      subagentId: toolUseId,
    });
  }

  async steerSubagent(threadId: string, toolUseId: string, message: string): Promise<void> {
    const projection = await this.rpc.call("orchestration.getThreadProjection", {
      threadId,
      fields: ["subagents"],
    });
    const subagent = asArray(projection.subagents).find((candidate) => text(candidate.id) === toolUseId);
    const childThreadId = text(subagent?.childThreadId);
    if (!childThreadId) {
      // A provider-native subagent is read-only in canonical T3: its provider
      // owns the run and no user message can reach it.
      throw new Error(`Subagent ${toolUseId} is read-only while its provider runs it`);
    }
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: uuid(),
      createdBy: "user",
      creationSource: "web",
      threadId: childThreadId,
      messageId: uuid(),
      text: message,
      deliveryIntent: "steer",
      dispatchMode: { type: "start_immediately" },
    });
  }

  async interrupt(threadId: string): Promise<void> {
    const projection = await this.projection(threadId);
    const run = this.activeRun(projection) ?? asArray(projection?.runs).find((candidate) => text(candidate.status) === "queued");
    if (!run) return;
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "run.interrupt",
      commandId: uuid(),
      threadId,
      runId: run.id,
      reason: "Stopped in kone",
    });
  }

  async respond(threadId: string, requestId: string, decision: string): Promise<void> {
    const mapped = decision === "allow-once"
      ? "accept"
      : decision === "allow-always"
        ? "acceptForSession"
        : decision === "reject-and-stop"
          ? "cancel"
          : "decline";
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "runtime-request.respond",
      commandId: uuid(),
      threadId,
      requestId,
      decision: mapped,
      createdBy: "user",
      creationSource: "web",
    });
  }

  async respondUserInput(threadId: string, requestId: string, answers: Wire, attachments?: Wire): Promise<Wire> {
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "runtime-request.respond",
      commandId: uuid(),
      threadId,
      requestId,
      answers,
      attachmentsByQuestionId: attachments,
      createdBy: "user",
      creationSource: "web",
    });
    return { ok: true };
  }

  async createSideChat(input: Wire): Promise<Wire> {
    const threadId = text(input.threadId);
    const sourceThreadId = text(input.sourceThreadId);
    if (!text(input.requestId) || !threadId || !sourceThreadId) {
      throw new Error("create-side-chat requires requestId, threadId and sourceThreadId");
    }
    const source = await this.maybeProjection(sourceThreadId);
    if (!source) throw new Error(`Side chat source thread not found: ${sourceThreadId}`);
    const existingTarget = await this.maybeProjection(threadId);
    if (existingTarget) {
      const provider = this.providerForThread(asObject(existingTarget.thread));
      return {
        requestId: text(input.requestId),
        threadId,
        sourceThreadId,
        provider,
        ...(text(existingTarget.thread?.modelSelection?.model) ? { model: text(existingTarget.thread.modelSelection.model) } : {}),
        status: "exists",
      };
    }
    const family = await this.rpc.call("orchestration.getThreadFamily", { threadId: sourceThreadId });
    const existingSideChat = asArray(family.threads).find((thread) =>
      thread.lineage?.sideChat === true && text(thread.lineage.parentThreadId) === sourceThreadId);
    if (existingSideChat) {
      const provider = this.providerForThread(existingSideChat);
      return {
        requestId: text(input.requestId),
        threadId: text(existingSideChat.id),
        sourceThreadId,
        provider,
        ...(text(existingSideChat.modelSelection?.model) ? { model: text(existingSideChat.modelSelection.model) } : {}),
        status: "exists",
      };
    }

    const sourceThread = asObject(source.thread);
    if (sourceThread.lineage?.sideChat === true) {
      throw new Error("A side chat cannot be forked from another side chat");
    }
    const sourceProvider = this.providerForThread(sourceThread);
    const target = asObject(input.target);
    const provider = (text(target.provider) as ProviderKind) || sourceProvider;
    const inheritedModel = provider === sourceProvider ? text(sourceThread.modelSelection?.model) : "";
    const model = text(target.model) || inheritedModel;
    const projectPath = this.projectPathFor(sourceThread.projectId);
    const session: SessionRecord = {
      threadId,
      provider,
      cwd: projectPath || text(this.threadMeta(sourceThreadId).cwd, "/"),
      ...(model ? { model } : {}),
      ...(text(target.mode) ? { mode: text(target.mode) } : {}),
      ...(text(target.effort) ? { effort: text(target.effort) } : {}),
      ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
      ...(target.contextWindow !== undefined ? { contextWindow: target.contextWindow } : {}),
    };
    this.sessions.set(threadId, session);
    const promptTitle = text(input.prompt).trim().split(/\s+/).filter(Boolean).slice(0, 8).join(" ").slice(0, 80);
    const title = text(input.title) || promptTitle || text(sourceThread.title) || "Conversation";
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.fork",
      commandId: text(input.requestId),
      createdBy: "user",
      creationSource: "web",
      sourceThreadId,
      targetThreadId: threadId,
      sourcePoint: { type: "latest_stable" },
      title,
      sideChat: true,
    });
    const selection = this.forkModelSelection(sourceThread, session, {
      provider,
      model,
      effort: text(target.effort),
      ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
      ...(target.contextWindow !== undefined ? { contextWindow: target.contextWindow } : {}),
    });
    if (provider !== sourceProvider || text(target.model) || text(target.effort) || target.serviceTier !== undefined || target.contextWindow !== undefined) await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.model-selection.set",
      commandId: uuid(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: uuid(),
        threadId,
        runtimeMode: this.runtimeMode(target.mode),
      });
    }
    this.emit({
      ...this.baseEvent(threadId, provider),
      type: "thread.sidechat-created",
      sourceThreadId,
      requestId: text(input.requestId),
    });
    return {
      requestId: text(input.requestId),
      threadId,
      sourceThreadId,
      provider,
      ...(text(selection.model) ? { model: text(selection.model) } : {}),
      status: "created",
    };
  }

  async createHandoff(input: Wire): Promise<Wire> {
    const threadId = text(input.threadId);
    const sourceThreadId = text(input.sourceThreadId);
    const target = asObject(input.target);
    if (!text(input.requestId) || !threadId || !sourceThreadId || !text(target.provider)) {
      throw new Error("create-handoff requires requestId, threadId, sourceThreadId and target provider");
    }
    const source = await this.maybeProjection(sourceThreadId);
    if (!source) throw new Error(`Handoff source thread not found: ${sourceThreadId}`);
    const existingTarget = await this.maybeProjection(threadId);
    if (existingTarget) {
      return {
        requestId: text(input.requestId),
        threadId,
        sourceThreadId,
        provider: this.providerForThread(asObject(existingTarget.thread)),
        ...(text(existingTarget.thread?.modelSelection?.model) ? { model: text(existingTarget.thread.modelSelection.model) } : {}),
        status: "exists",
      };
    }

    const sourceThread = asObject(source.thread);
    const sourceProvider = this.providerForThread(sourceThread);
    const provider = text(target.provider) as ProviderKind;
    const inheritedModel = provider === sourceProvider ? text(sourceThread.modelSelection?.model) : "";
    const model = text(target.model) || inheritedModel;
    let sourcePoint: Wire = { type: "latest_stable" };
    if (text(input.kind) === "branch") {
      const throughBlockId = text(input.throughBlockId);
      const run = asArray(source.runs).find((candidate) => text(candidate.id) === throughBlockId || text(candidate.userMessageId) === throughBlockId);
      if (!run) throw new Error(`Branch source block not found: ${throughBlockId}`);
      sourcePoint = { type: "run", runId: text(run.id) };
    }
    const projectPath = this.projectPathFor(sourceThread.projectId);
    const session: SessionRecord = {
      threadId,
      provider,
      cwd: projectPath || "/",
      ...(model ? { model } : {}),
      ...(text(target.mode) ? { mode: text(target.mode) } : {}),
      ...(text(target.effort) ? { effort: text(target.effort) } : {}),
      ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
      ...(target.contextWindow !== undefined ? { contextWindow: target.contextWindow } : {}),
    };
    this.sessions.set(threadId, session);
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.fork",
      commandId: text(input.requestId),
      createdBy: "user",
      creationSource: "web",
      sourceThreadId,
      targetThreadId: threadId,
      sourcePoint,
      title: text(input.title) || text(sourceThread.title) || "Conversation",
    });
    const selection = this.forkModelSelection(sourceThread, session, {
      provider,
      model,
      effort: text(target.effort),
      ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
      ...(target.contextWindow !== undefined ? { contextWindow: target.contextWindow } : {}),
    });
    if (provider !== sourceProvider || text(target.model) || text(target.effort) || target.serviceTier !== undefined || target.contextWindow !== undefined) await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.model-selection.set",
      commandId: uuid(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: uuid(),
        threadId,
        runtimeMode: this.runtimeMode(target.mode),
      });
    }
    this.emit({
      ...this.baseEvent(threadId, provider),
      type: "thread.handoff-created",
      sourceThreadId,
      requestId: text(input.requestId),
    });
    return {
      requestId: text(input.requestId),
      threadId,
      sourceThreadId,
      provider,
      ...(text(selection.model) ? { model: text(selection.model) } : {}),
      status: "created",
    };
  }

  async renameThread(threadId: string, title: string): Promise<boolean> {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("renameThread requires a non-empty title");
    const projection = await this.projection(threadId);
    if (text(projection.thread?.title) === trimmed) return false;
    await this.dispatchSimple("thread.metadata.update", { threadId, title: trimmed });
    return true;
  }

  async regenerateThreadTitle(threadId: string): Promise<Wire> {
    const initial = await this.maybeProjection(threadId);
    if (!initial) return { ok: false, reason: "unknown" };
    if (initial.thread?.titleRenamed === true) return { ok: false, reason: "manual_title" };
    if (!asArray(initial.messages).some((message) => text(message.role) === "user")) {
      return { ok: false, reason: "empty" };
    }
    const commandId = uuid();
    const beforeTitle = text(initial.thread?.title);
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId,
      threadId,
      regenerateTitle: true,
    });
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const projection = await this.maybeProjection(threadId);
      if (!projection) return { ok: false, reason: "unknown" };
      if (projection.thread?.titleRegeneration) continue;
      const outcome = asObject(projection.thread?.lastTitleRegeneration);
      if (text(outcome.requestId) !== commandId || text(outcome.status) === "failed") {
        return { ok: false, reason: "generation_failed" };
      }
      const title = text(projection.thread?.title);
      return { ok: true, title, changed: title !== beforeTitle && text(outcome.status) === "renamed" };
    }
    return { ok: false, reason: "generation_failed" };
  }

  async handIn(input: Wire): Promise<Wire> {
    const threadId = text(input.threadId);
    const target = asObject(input.target);
    const provider = text(target.provider) as ProviderKind;
    if (!threadId || !provider) throw new Error("hand-in requires threadId and target provider");
    const projection = await this.maybeProjection(threadId);
    const priorSession = this.sessions.get(threadId);
    if (!projection) {
      if (!priorSession) throw new Error(`Hand-in source thread not found: ${threadId}`);
      const session: SessionRecord = {
        ...priorSession,
        provider,
        ...(text(target.model) ? { model: text(target.model) } : {}),
        ...(text(target.mode) ? { mode: text(target.mode) } : {}),
        ...(text(target.effort) ? { effort: text(target.effort) } : {}),
      };
      this.sessions.set(threadId, session);
      const selection = this.modelSelection(session, { provider, model: text(target.model), effort: text(target.effort) });
      return {
        threadId,
        record: {
          threadId,
          fromProvider: priorSession.provider,
          ...(priorSession.model ? { fromModel: priorSession.model } : {}),
          toProvider: provider,
          ...(text(selection.model) ? { toModel: text(selection.model) } : {}),
          at: Date.now(),
        },
        session: {
          threadId,
          provider,
          cwd: session.cwd,
          status: "ready",
          ...(text(selection.model) ? { model: text(selection.model) } : {}),
          mode: session.mode ?? "full-access",
        },
      };
    }
    const thread = asObject(projection.thread);
    const fromProvider = this.providerForThread(thread);
    const fromModel = text(thread.modelSelection?.model);
    const existing = priorSession;
    const session: SessionRecord = {
      threadId,
      provider,
      cwd: existing?.cwd ?? (this.projectPathFor(thread.projectId) || text(this.threadMeta(threadId).cwd, "/")),
      ...(text(target.model) ? { model: text(target.model) } : {}),
      ...(text(target.mode) ? { mode: text(target.mode) } : {}),
      ...(text(target.effort) ? { effort: text(target.effort) } : {}),
    };
    this.sessions.set(threadId, session);
    const selection = this.modelSelection(session, { provider, model: text(target.model), effort: text(target.effort) });
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "provider.switch",
      commandId: uuid(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: uuid(),
        threadId,
        runtimeMode: this.runtimeMode(target.mode),
      });
    }
    const record = {
      threadId,
      fromProvider,
      ...(fromModel ? { fromModel } : {}),
      toProvider: provider,
      ...(text(selection.model) ? { toModel: text(selection.model) } : {}),
      at: Date.now(),
    };
    this.handInRecords.set(threadId, [...(this.handInRecords.get(threadId) ?? []), record]);
    return {
      threadId,
      record,
      session: {
        threadId,
        provider,
        cwd: session.cwd,
        status: "ready",
        ...(text(selection.model) ? { model: text(selection.model) } : {}),
        mode: session.mode ?? "full-access",
      },
    };
  }

  async handInsForThread(threadId: string): Promise<Wire[]> {
    return this.projection(threadId).then((projection) => {
      const source = asArray(projection.visibleTurnItems).length > 0
        ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
        : asArray(projection.turnItems);
      const canonical = source
        .filter((item) => text(item.type) === "handoff")
        .map((item) => {
          const fromInstance = text(asArray(item.fromProviderInstanceIds).at(-1));
          const fromSelection = asArray(item.fromModelSelections).at(-1);
          const fromProvider = this.canonicalProvider(fromInstance) ?? "codex";
          const toProvider = this.canonicalProvider(item.toProviderInstanceId) ?? "codex";
          return {
            threadId,
            fromProvider,
            ...(text(fromSelection?.model) ? { fromModel: text(fromSelection.model) } : {}),
            toProvider,
            ...(text(item.toModel) ? { toModel: text(item.toModel) } : {}),
            at: isoMs(item.startedAt ?? item.updatedAt),
          };
        });
      const unmatchedCanonical = new Map<string, number>();
      for (const record of canonical) {
        const key = `${record.fromProvider}>${record.toProvider}:${record.toModel ?? ""}`;
        unmatchedCanonical.set(key, (unmatchedCanonical.get(key) ?? 0) + 1);
      }
      const local = (this.handInRecords.get(threadId) ?? []).filter((record) => {
        const key = `${record.fromProvider}>${record.toProvider}:${record.toModel ?? ""}`;
        const count = unmatchedCanonical.get(key) ?? 0;
        if (count === 0) return true;
        unmatchedCanonical.set(key, count - 1);
        return false;
      });
      return [...canonical, ...local].sort((left, right) => left.at - right.at);
    });
  }

  async forkThreadAtBlock(input: Wire, continuationSettings?: Wire): Promise<Wire> {
    const threadId = text(input.threadId);
    const sourceThreadId = text(input.sourceThreadId);
    const blockId = text(input.blockId);
    const requestId = text(input.requestId);
    const editedText = text(input.editedText).trim();
    if (!threadId || !sourceThreadId || !blockId || !requestId) {
      throw new Error("fork-thread-at-block requires requestId, threadId, sourceThreadId and blockId");
    }
    if (!editedText) throw new Error("fork-thread-at-block requires a non-empty editedText");

    const projectionInput = (id: string) => ({
      threadId: id,
      fields: ["messages", "runs", "turnItems"],
    });
    const source = asObject(await this.rpc.call("orchestration.getThreadProjection", projectionInput(sourceThreadId)));
    const sourceThread = asObject(source.thread);
    if (!text(sourceThread.id)) throw new Error(`Unknown thread ${sourceThreadId}`);
    const settings = continuationSettings ?? {
      modelSelection: sourceThread.modelSelection,
      runtimeMode: sourceThread.runtimeMode,
      interactionMode: sourceThread.interactionMode,
    };
    const sourceMessages = asArray(source.messages);
    let sourceMessage = sourceMessages.find((message) => text(message.id) === blockId && text(message.role) === "user");
    if (!sourceMessage) {
      const bounded = await this.rpc.call("orchestration.getThreadProjection", { threadId: sourceThreadId }).catch(() => null);
      const inherited = asArray(bounded?.visibleTurnItems).find((row) => {
        const item = asObject(row.item ?? row);
        return text(item.type) === "user_message" && text(item.messageId, text(item.id)) === blockId && text(row.sourceThreadId);
      });
      const inheritedSource = text(inherited?.sourceThreadId);
      if (inheritedSource && inheritedSource !== sourceThreadId) {
        return await this.forkThreadAtBlock({ ...input, sourceThreadId: inheritedSource }, settings);
      }
      throw new Error(`Unknown user block ${blockId}`);
    }
    const sourceRuns = asArray(source.runs);
    const sourceRun = sourceRuns.find((run) => text(run.id) === text(sourceMessage.runId))
      ?? sourceRuns.find((run) => text(run.userMessageId) === blockId);
    if (!sourceRun) throw new Error(`User block ${blockId} has no source run`);
    const sourceTurnItem = asArray(source.turnItems).find((item) =>
      text(item.type) === "user_message" && text(item.messageId, text(item.id)) === blockId);
    const sharesOpeningRun = text(sourceMessage.runId) === text(sourceRun.id) && text(sourceRun.userMessageId) !== blockId;
    if (sharesOpeningRun || text(sourceTurnItem?.inputIntent) === "steer") {
      throw new Error("Edit-and-resend is not available for a steered message yet.");
    }

    const editedMessageId = `${requestId}:edited-message`;
    const targetBefore = await this.rpc.call("orchestration.getThreadProjection", projectionInput(threadId))
      .then((projection) => asObject(projection))
      .catch(() => null);
    const existed = targetBefore !== null;

    if (!targetBefore) {
      const previousRun = sourceRuns
        .filter((run) => (Number(run.ordinal) || 0) < (Number(sourceRun.ordinal) || 0) && FORKABLE_RUN_STATUSES.has(text(run.status)))
        .sort((left, right) => (Number(right.ordinal) || 0) - (Number(left.ordinal) || 0))[0];
      if (previousRun) {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.fork",
          commandId: requestId,
          createdBy: "user",
          creationSource: "web",
          sourceThreadId,
          targetThreadId: threadId,
          sourcePoint: { type: "run", runId: text(previousRun.id) },
        });
      } else {
        const worktreePath = text(sourceThread.worktreePath);
        const branch = text(sourceThread.branch);
        await this.rpc.call("orchestration.launchThread", {
          commandId: `${requestId}:launch`,
          threadId,
          projectId: text(sourceThread.projectId),
          title: text(sourceThread.title) || editedText.split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "Edited thread",
          generateTitle: true,
          modelSelection: settings.modelSelection ?? sourceThread.modelSelection,
          runtimeMode: text(settings.runtimeMode, text(sourceThread.runtimeMode, "full-access")),
          interactionMode: text(settings.interactionMode, text(sourceThread.interactionMode, "default")),
          workspaceStrategy: /^(?:[a-zA-Z]:[\\/]|\\\\|[/])/.test(worktreePath)
            ? { type: "existing_worktree", worktreePath, ...(branch ? { branch } : {}) }
            : { type: "root", ...(branch ? { branch } : {}) },
          initialMessage: {
            messageId: editedMessageId,
            text: editedText,
            attachments: asArray(sourceMessage.attachments),
          },
        });
      }
    }

    if (!existed) this.editForkSources.set(threadId, sourceThreadId);
    const targetBeforeSettings = asObject(asObject(await this.rpc.call("orchestration.getThreadProjection", projectionInput(threadId))).thread);
    if (
      settings.modelSelection
      && JSON.stringify(targetBeforeSettings.modelSelection) !== JSON.stringify(settings.modelSelection)
    ) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "provider.switch",
        commandId: uuid(),
        threadId,
        modelSelection: settings.modelSelection,
      });
    }
    const targetAfter = asObject(await this.rpc.call("orchestration.getThreadProjection", projectionInput(threadId)));
    if (!asArray(targetAfter.messages).some((message) => text(message.id) === editedMessageId)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: `${requestId}:send`,
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId: editedMessageId,
        text: editedText,
        attachments: asArray(sourceMessage.attachments),
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      });
    }
    this.upsertThread(asObject(asObject(targetAfter).thread));
    return {
      requestId,
      threadId,
      sourceThreadId,
      status: existed ? "exists" : "created",
    };
  }

  async rewindConversationOnly(input: Wire): Promise<Wire> {
    const threadId = text(input.threadId);
    const sourceThreadId = text(input.sourceThreadId);
    const turnId = text(input.turnId);
    if (!text(input.requestId) || !threadId || !sourceThreadId || !turnId) {
      throw new Error("rewind-conversation-only requires requestId, threadId, sourceThreadId and turnId");
    }
    const source = await this.maybeProjection(sourceThreadId);
    if (!source) throw new Error(`Fork source thread not found: ${sourceThreadId}`);
    if (await this.maybeProjection(threadId)) {
      return { requestId: text(input.requestId), threadId, sourceThreadId, status: "exists" };
    }
    const run = asArray(source.runs).find((candidate) => text(candidate.id) === turnId);
    if (!run) throw new Error(`That turn is not part of this conversation: ${turnId}`);
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.fork",
      commandId: text(input.requestId),
      createdBy: "user",
      creationSource: "web",
      sourceThreadId,
      targetThreadId: threadId,
      sourcePoint: { type: "run", runId: turnId },
      title: text(input.title) || text(asObject(source.thread).title) || "Conversation",
    });
    return { requestId: text(input.requestId), threadId, sourceThreadId, status: "created" };
  }

  async continuationsFromSource(sourceThreadId: string): Promise<Wire[]> {
    return this.rpc.call("orchestration.getThreadFamily", { threadId: sourceThreadId }).then((family) =>
      asArray(family.threads)
        .filter((thread) =>
          text(thread.lineage?.relationshipToParent) === "fork"
          && text(thread.lineage?.parentThreadId) === sourceThreadId
          && thread.lineage?.sideChat !== true)
        .sort((left, right) => isoMs(left.createdAt) - isoMs(right.createdAt))
        .map((thread) => ({
          kind: "handoff",
          threadId: text(thread.id),
          provider: this.providerForThread(thread),
          ...(text(thread.modelSelection?.model) ? { model: text(thread.modelSelection.model) } : {}),
          ...(text(thread.title) ? { title: text(thread.title) } : {}),
          handedAt: isoMs(thread.createdAt),
        })));
  }

  async compactThread(threadId: string): Promise<Wire> {
    if (this.compactingThreads.has(threadId)) {
      throw new Error(`Context compaction is already in progress for thread ${threadId}.`);
    }
    this.compactingThreads.add(threadId);
    try {
      const existing = await this.maybeProjection(threadId);
      if (!existing || !asArray(existing.messages).some((message) => text(message.role) === "user")) {
        throw new Error("Context compaction requires an existing conversation.");
      }
      if (asArray(existing.runs).some((run) => ACTIVE_RUN_STATUSES.has(text(run.status)))) {
        throw new Error("Context compaction is unavailable while a provider turn is running.");
      }
      const session = this.sessions.get(threadId);
      await this.subscribeThread(threadId);
      const messageId = uuid();
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: uuid(),
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId,
        text: "/compact",
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      });
      const deadline = Date.now() + 10 * 60_000;
      let run: Wire | undefined;
      while (Date.now() < deadline) {
        const projection = await this.maybeProjection(threadId);
        run = asArray(projection?.runs).find((candidate) => text(candidate.userMessageId) === messageId);
        if (run) {
          const source = asArray(projection?.visibleTurnItems).length > 0
            ? asArray(projection?.visibleTurnItems).map((visible) => visible.item ?? visible)
            : asArray(projection?.turnItems);
          const items = source.filter((item) => text(item.runId) === text(run?.id));
          if (items.some((item) => text(item.type) === "compaction" && text(item.status) === "completed")) {
            return { threadId, provider: session?.provider ?? "codex", native: true };
          }
          const status = text(run.status);
          if (!ACTIVE_RUN_STATUSES.has(status)) {
            const failure = items.find((item) => text(item.type) === "error");
            if (status === "failed" || failure) {
              throw new Error(text(failure?.failure?.message, "Context compaction failed."));
            }
            if (status !== "completed") {
              throw new Error("Context compaction was interrupted before it finished.");
            }
            return { threadId, provider: session?.provider ?? "codex", native: false };
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error("Context compaction did not complete within 10 minutes.");
    } finally {
      this.compactingThreads.delete(threadId);
    }
  }

  async attachmentUrl(attachmentId: string, httpUrl = text(this.options.httpBaseUrl)): Promise<string | null> {
    const mint = await this.rpc.call("assets.createUrl", {
      resource: { _tag: "attachment", attachmentId, disposition: "attachment" },
    });
    const relativeUrl = text(mint.relativeUrl);
    return relativeUrl ? new URL(relativeUrl, httpUrl).toString() : null;
  }

  /** The server user's home folder, as the folder picker's first directory. */
  /** jev routing through the server's own classification credential. Throws
   *  with the unavailable marker when the server predates the kone.jev
   *  handlers, so the caller can fall back to a client-local path. */
  async jevRoute(input: Wire): Promise<Wire> {
    const result = await this.rpc.call("kone.jevRoute", input);
    return asObject(result);
  }

  async jevStatus(): Promise<Wire> {
    const result = await this.rpc.call("kone.jevStatus", {});
    return asObject(result);
  }

  async inventoryScan(input: Wire): Promise<Wire> {
    const result = await this.rpc.call("kone.inventoryScan", input);
    return asObject(result);
  }

  async skillStateRead(query: Wire): Promise<Wire> {
    const result = await this.rpc.call("kone.skillStateRead", query);
    return asObject(result);
  }

  async skillStateWrite(query: Wire, state: string): Promise<Wire> {
    const result = await this.rpc.call("kone.skillStateWrite", { query, state });
    return asObject(result);
  }

  async skillMutate(input: Wire): Promise<Wire> {
    const result = await this.rpc.call("kone.skillMutate", input);
    return asObject(result);
  }

  async profileStats(input: Wire): Promise<Wire> {
    const result = await this.rpc.call("kone.profileStats", input);
    return asObject(result);
  }

  async providerAuthStart(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("provider.auth.start", input));
  }

  async providerAuthRespond(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("provider.auth.respond", input));
  }

  async providerAuthComplete(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("provider.auth.complete", input));
  }

  async providerAuthCancel(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("provider.auth.cancel", input));
  }

  /** Stream the auth state machine for one provider instance until `unsubscribed`
   *  fires or the stream ends. Returns the unsubscribe fn. */
  providerAuthSubscribe(instanceId: string, onState: (state: Wire) => void): () => void {
    let active = true;
    void this.rpc.subscribe(
      "provider.auth.subscribe",
      { instanceId },
      (values) => {
        if (!active) return;
        for (const value of values) {
          const state = asObject(value);
          if (Object.keys(state).length > 0) onState(state);
        }
      },
    ).catch(() => undefined);
    return () => {
      active = false;
    };
  }

  async serverHomeDirectory(): Promise<string | null> {
    const config = asObject(await this.rpc.call("server.getConfig", {}));
    const home = text(config.homeDirectory);
    return home || null;
  }

  /** The inline document address of a canonical html_render visual: the frame
   *  loads it straight from the server, sandboxed, the same way T3's own
   *  clients draw one. */
  async visualDocumentUrl(attachmentId: string, title: string, httpUrl = text(this.options.httpBaseUrl)): Promise<string | null> {
    const safeName = title.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "visual";
    const mint = await this.rpc.call("assets.createUrl", {
      resource: {
        _tag: "attachment",
        attachmentId,
        fileName: `${safeName}.html`,
        mimeType: "text/html",
        disposition: "inline",
      },
    });
    const relativeUrl = text(mint.relativeUrl);
    return relativeUrl ? new URL(relativeUrl, httpUrl).toString() : null;
  }

  async readVisualSource(attachmentId: string, httpUrl = text(this.options.httpBaseUrl)): Promise<string | null> {
    const mint = await this.rpc.call("assets.createUrl", {
      resource: { _tag: "attachment", attachmentId, disposition: "attachment" },
    });
    const relativeUrl = text(mint.relativeUrl);
    if (!relativeUrl) return null;
    const response = this.options.authorizedFetch
      ? await this.options.authorizedFetch(relativeUrl)
      : await fetch(new URL(relativeUrl, httpUrl));
    if (!response.ok) return null;
    return await response.text();
  }

  async uploadAttachment(input: Wire, httpUrl = text(this.options.httpBaseUrl)): Promise<Wire> {
    const bytes = base64Bytes(text(input.data));
    const mimeType = nonEmpty(input.mimeType, "application/octet-stream");
    const type = mimeType.startsWith("image/") ? "image" : "file";
    const mint = await this.rpc.call("attachments.createUploadUrl", {
      type,
      name: nonEmpty(input.name, type === "image" ? "image" : "file"),
      mimeType,
      sizeBytes: bytes.byteLength,
    });
    const url = new URL(text(mint.relativeUrl), httpUrl).toString();
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": mimeType },
      body: bytes,
    });
    if (!response.ok) throw new Error(`Attachment upload rejected (${response.status})`);
    return {
      type,
      id: text(mint.attachmentId),
      name: nonEmpty(input.name, "attachment"),
      mimeType,
      sizeBytes: bytes.byteLength,
    };
  }

  async listInvokableSkills(provider: ProviderKind, cwd: string | null): Promise<Wire[]> {
    const instanceId = this.instanceForProvider(provider);
    const t3Cwd = cwd ? this.t3ProjectPath(cwd) : "";
    const config = t3Cwd
      ? await this.rpc.call("server.refreshProviders", {
          instanceId,
          cwd: t3Cwd,
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          machineCatalog: true,
        })
      : await this.config();
    const row = asArray(config.providers).find((candidate) => text(candidate.instanceId) === instanceId);
    if (!row) return [];
    const snapshots = asArray(row.workspaceSnapshots);
    const snapshot = t3Cwd
      ? snapshots.find((candidate) => text(candidate.cwd) === t3Cwd || text(candidate.fallbackCwd) === t3Cwd) ?? snapshots[0]
      : undefined;
    const origin = provider === "claudeAgent" ? "claude" : provider;
    return asArray(snapshot?.skills ?? row.skills)
      .filter((skill) => skill.enabled !== false && skill.userInvocable !== false)
      .map((skill) => ({
        name: text(skill.name),
        path: text(skill.path),
        description: text(skill.description) || null,
        shortDescription: text(skill.shortDescription) || null,
        scope: ["project", "plugin", "system"].includes(text(skill.scope)) ? text(skill.scope) : "user",
        origin,
      }))
      .filter((skill) => skill.name && skill.path);
  }

  async detectQuota(inputProvider: string): Promise<boolean> {
    const provider = (inputProvider === "claude" ? "claudeAgent" : inputProvider) as ProviderKind;
    const instanceId = this.instanceForProvider(provider);
    const row = asArray((await this.config()).providers).find((candidate) => text(candidate.instanceId) === instanceId);
    const limits = asObject(row?.usageLimits);
    return Boolean(row?.installed) && (Object.keys(limits).length > 0 || text(asObject(row?.auth).status) === "authenticated");
  }

  async fetchQuota(inputProvider: string, options?: Wire): Promise<Wire> {
    const provider = (inputProvider === "claude" ? "claudeAgent" : inputProvider) as ProviderKind;
    const instanceId = this.instanceForProvider(provider);
    const config = options?.force === true
      ? await this.rpc.call("server.refreshProviders", { instanceId, fresh: true, limitsOnly: true, usageLimitsCommand: true })
      : await this.config();
    const row = asArray(config.providers).find((candidate) => text(candidate.instanceId) === instanceId);
    const limits = asObject(row?.usageLimits);
    const windows = asArray(limits.windows).map((window) => {
      const percent = Number(window.usedPercent);
      return {
        id: text(window.id),
        label: text(window.label, text(window.id)),
        used: { number: Number.isFinite(percent) ? percent : null, kind: "percent" },
        limit: null,
        percent: Number.isFinite(percent) ? Math.max(0, Math.min(1, percent / 100)) : null,
        state: "unknown",
        resetsAt: text(window.resetsAt) ? isoMs(window.resetsAt) : null,
      };
    });
    const unavailable = asObject(limits.unavailable);
    const connection = !row || Object.keys(limits).length === 0
      ? "disconnected"
      : limits.needsUsageAccess === true
        ? "disconnected"
        : text(unavailable.reason) === "unsupported"
          ? "terminalFailure"
          : text(unavailable.reason) === "probeFailed"
            ? "transientFailure"
            : "connected";
    const message = limits.needsUsageAccess === true
      ? "T3 has not been allowed to read this provider's usage yet."
      : text(unavailable.message) || undefined;
    return {
      provider: inputProvider,
      connection,
      primary: windows[0] ?? null,
      windows,
      spend: [],
      trend: [],
      planLabel: null,
      excludedModels: [],
      fetchedAt: isoMs(limits.checkedAt, Date.now()),
      ...(message ? { message } : {}),
    };
  }

  private usageProviderName(provider: string): string {
    return provider === "claude" ? "claudeAgent" : provider;
  }

  private usageRangeDays(range: string) {
    const now = new Date();
    const until = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const untilDay = until.toISOString().slice(0, 10);
    if (range === "all") return { sinceDay: "1970-01-01", untilDay };
    const days = range === "1d" ? 1 : range === "7d" ? 7 : 30;
    const since = new Date(until);
    since.setUTCDate(since.getUTCDate() - (days - 1));
    return { sinceDay: since.toISOString().slice(0, 10), untilDay };
  }

  private nextUsageDay(day: string): string {
    const date = new Date(`${day}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  }

  private usageProjectKey(projectId: string): string {
    const canonicalPath = this.projectPathFor(projectId);
    return canonicalPath ? this.koneProjectPath(canonicalPath) : projectId;
  }

  private usageProjectLabel(projectPath: string): string {
    return projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
  }

  /** Fold either canonical global usage buckets or the additive kone project/thread
   * attribution rows into kone's existing usage-report contract. Rows with kone
   * thread/project identity additionally populate project slices and count
   * canonical threads directly. */
  private buildUsageReport(input: {
    range: string;
    sinceDay: string;
    untilDay: string;
    projectPath: string | null;
    providers: unknown;
    buckets: Wire[];
    attributed: boolean;
  }): Wire {
    const { range, sinceDay, untilDay } = input;
    const offered = new Set(
      asArray(input.providers).map((provider) => text(provider)).filter(Boolean),
    );
    const includeProvider = (provider: string): boolean => offered.size === 0 || offered.has(provider);
    const zeroTotals = () => ({
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      prompts: 0,
      threads: 0,
      costUsd: 0,
    });
    const filteredBuckets = input.buckets.filter((bucket) =>
      includeProvider(this.usageProviderName(text(bucket.provider))),
    );
    const firstBucketDay = filteredBuckets.map((bucket) => text(bucket.day)).filter(Boolean).sort()[0];
    const denseStart = range === "all" ? firstBucketDay ?? untilDay : sinceDay;
    const totals = zeroTotals();
    const days = new Map<string, Wire>();
    for (let day = denseStart; day <= untilDay; day = this.nextUsageDay(day)) {
      days.set(day, {
        date: day,
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        prompts: 0,
        costUsd: 0,
        byProvider: [],
      });
    }
    const modelRows = new Map<string, Wire>();
    const providerRows = new Map<string, Wire>();
    const projectRows = new Map<string, Wire>();
    const sessionPaths = new Set<string>();
    const threadIds = new Set<string>();
    let anonymousSessions = 0;
    const addSlice = (
      map: Map<string, Wire>,
      key: string,
      label: string,
      provider: string | undefined,
      values: Wire,
    ) => {
      const row = map.get(key) ?? {
        key,
        label,
        ...(provider === undefined ? {} : { provider }),
        tokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        prompts: 0,
        costUsd: 0,
        unpricedRecords: 0,
      };
      row.tokens += values.tokens;
      row.outputTokens += values.outputTokens;
      row.cacheReadTokens += values.cacheReadTokens;
      row.cacheCreationTokens += values.cacheCreationTokens;
      row.reasoningTokens += values.reasoningTokens;
      row.prompts += values.prompts;
      row.costUsd += values.costUsd;
      row.unpricedRecords += values.unpricedRecords;
      map.set(key, row);
    };
    for (const bucket of filteredBuckets) {
      const provider = this.usageProviderName(text(bucket.provider));
      const tokenTotals = asObject(bucket.totals);
      const inputTokens = (Number(tokenTotals.uncachedInputTokens) || 0)
        + (Number(tokenTotals.cachedInputTokens) || 0)
        + (Number(tokenTotals.cacheCreationTokens) || 0);
      const outputTokens = Number(tokenTotals.outputTokens) || 0;
      const values = {
        tokens: inputTokens + outputTokens,
        inputTokens,
        outputTokens,
        cacheReadTokens: Number(tokenTotals.cachedInputTokens) || 0,
        cacheCreationTokens: Number(tokenTotals.cacheCreationTokens) || 0,
        reasoningTokens: Number(tokenTotals.reasoningTokens) || 0,
        prompts: (Number(bucket.records) || 0) + (Number(bucket.unavailableRecords) || 0),
        costUsd: Number(bucket.costUsd) || 0,
        unpricedRecords: Number(bucket.unpricedRecords) || 0,
      };
      totals.tokens += values.tokens;
      totals.inputTokens += inputTokens;
      totals.outputTokens += outputTokens;
      totals.cacheReadTokens += values.cacheReadTokens;
      totals.cacheCreationTokens += values.cacheCreationTokens;
      totals.reasoningTokens += values.reasoningTokens;
      totals.prompts += values.prompts;
      totals.costUsd += values.costUsd;
      const threadId = text(bucket.threadId);
      if (threadId) threadIds.add(threadId);
      const sourcePath = text(bucket.sourcePath);
      if (sourcePath) sessionPaths.add(`${provider}:${sourcePath}`);
      else anonymousSessions += Number(bucket.sessions) || 0;
      const day = days.get(text(bucket.day));
      if (day) {
        day.tokens += values.tokens;
        day.inputTokens += inputTokens;
        day.outputTokens += outputTokens;
        day.cacheReadTokens += values.cacheReadTokens;
        day.cacheCreationTokens += values.cacheCreationTokens;
        day.reasoningTokens += values.reasoningTokens;
        day.prompts += values.prompts;
        day.costUsd += values.costUsd;
        let dayProvider = day.byProvider.find((row: Wire) => row.provider === provider);
        if (!dayProvider) {
          dayProvider = {
            provider,
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            costUsd: 0,
          };
          day.byProvider.push(dayProvider);
        }
        dayProvider.tokens += values.tokens;
        dayProvider.inputTokens += inputTokens;
        dayProvider.outputTokens += outputTokens;
        dayProvider.cacheReadTokens += values.cacheReadTokens;
        dayProvider.cacheCreationTokens += values.cacheCreationTokens;
        dayProvider.reasoningTokens += values.reasoningTokens;
        dayProvider.costUsd += values.costUsd;
      }
      const model = text(bucket.model, "unknown");
      addSlice(modelRows, `${provider}:${model}`, model, provider, values);
      addSlice(providerRows, provider, provider, provider, values);
      const projectId = text(bucket.projectId);
      if (projectId) {
        const projectPath = this.usageProjectKey(projectId);
        addSlice(projectRows, projectPath, this.usageProjectLabel(projectPath), undefined, values);
      }
    }
    totals.threads = input.attributed ? threadIds.size : sessionPaths.size + anonymousSessions;
    const byTokens = (left: Wire, right: Wire) => right.tokens - left.tokens;
    for (const day of days.values()) day.byProvider.sort((left: Wire, right: Wire) => right.tokens - left.tokens);
    return {
      generatedAt: Date.now(),
      range,
      scope: input.projectPath ? "project" : "global",
      projectPath: input.projectPath,
      totals,
      days: [...days.values()],
      models: [...modelRows.values()].sort(byTokens),
      providers: [...providerRows.values()].sort(byTokens),
      projects: [...projectRows.values()].sort(byTokens),
    };
  }

  /** Canonical usage report, preferring the additive kone server extension when
   * the connected server provides it. Stock canonical T3 has no project/thread
   * attribution; the caller falls back to kone's legacy project accounting when
   * this method raises KONE_USAGE_ATTRIBUTION_UNAVAILABLE for a project scope. */
  async usageReport(input: Wire): Promise<Wire> {
    const range = text(input?.range, "7d");
    const { sinceDay, untilDay } = this.usageRangeDays(range);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const projectPath = text(input?.projectPath).trim() || null;
    let projectId: string | undefined;
    if (projectPath) {
      try {
        await this.ensureShell();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${KONE_USAGE_ATTRIBUTION_UNAVAILABLE}: canonical project lookup failed: ${detail}`);
      }
      const canonicalProjectPath = this.t3ProjectPath(projectPath);
      const project = this.projectsByRoot.get(canonicalProjectPath);
      if (!project) {
        throw new Error(`${KONE_USAGE_ATTRIBUTION_UNAVAILABLE}: no canonical T3 project exists for ${projectPath}`);
      }
      projectId = text(project.id);
    }

    try {
      const summary = await this.rpc.call("kone.usageSummary", {
        sinceDay,
        untilDay,
        timeZone,
        ...(projectId ? { projectId } : {}),
      });
      return this.buildUsageReport({
        range,
        sinceDay,
        untilDay,
        projectPath,
        providers: input?.providers,
        buckets: asArray(summary.buckets),
        attributed: true,
      });
    } catch (error) {
      if (projectPath) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${KONE_USAGE_ATTRIBUTION_UNAVAILABLE}: canonical usage attribution failed: ${detail}`);
      }
    }

    const summary = await this.rpc.call("server.getUsageSummary", {
      sinceDay,
      untilDay,
      timeZone,
      resolution: "day",
      awaitRefresh: input?.forceRefresh === true,
      provisional: input?.forceRefresh !== true,
      maxStaleMs: input?.forceRefresh === true ? 0 : 60_000,
    });
    return this.buildUsageReport({
      range,
      sinceDay,
      untilDay,
      projectPath: null,
      providers: input?.providers,
      buckets: asArray(summary.buckets),
      attributed: false,
    });
  }

  async dispatchSimple(type: string, payload: Wire): Promise<Wire> {
    const command = () => ({
      type,
      commandId: uuid(),
      ...payload,
    });
    if (typeof payload.threadId !== "string") return await this.rpc.call("orchestration.dispatchCommand", command());
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        return await this.rpc.call("orchestration.dispatchCommand", command());
      } catch (error) {
        const missing = error instanceof Error && error.message.includes("No orchestration projection exists for thread");
        if (!missing || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  async visitThread(threadId: string, at: number): Promise<void> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        await this.dispatchSimple("thread.visit", {
          threadId,
          visitedAt: new Date(at || Date.now()).toISOString(),
          opened: true,
        });
        return;
      } catch (error) {
        const missing = error instanceof Error && error.message.includes("No orchestration projection exists for thread");
        if (!missing) throw error;
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  /** Contract terms are additive kone-server metadata. The terms are immutable,
   * but closure changes with delivery, withdrawal, and reopening, so the cache
   * lives only until the next identity revision; a stock T3 server simply has
   * no contract rows. */
  private async contractRecordsByThread(threadIds: readonly string[]): Promise<Map<string, Wire>> {
    const result = new Map<string, Wire>();
    const wanted = [...new Set(threadIds.filter((threadId) => threadId.length > 0))];
    const missing: string[] = [];
    this.ensureIdentitySubscription();
    for (const threadId of wanted) {
      if (!this.contractRecordCache.has(threadId)) {
        missing.push(threadId);
        continue;
      }
      const record = this.contractRecordCache.get(threadId);
      if (record) result.set(threadId, record);
    }
    if (missing.length === 0 || this.contractsUnsupported) return result;
    for (let offset = 0; offset < missing.length; offset += 128) {
      const chunk = missing.slice(offset, offset + 128);
      try {
        const rows = asArray(await this.rpc.call("kone.contractsGet", { threadIds: chunk }));
        const returned = new Set<string>();
        for (const row of rows) {
          const threadId = text(row.threadId);
          if (!chunk.includes(threadId)) continue;
          returned.add(threadId);
          const record = contractRecordFromRecord(row) ?? null;
          this.contractRecordCache.set(threadId, record);
          if (record) result.set(threadId, record);
        }
        for (const threadId of chunk) {
          if (!returned.has(threadId)) this.contractRecordCache.set(threadId, null);
        }
      } catch (error) {
        // Contract labels are additive; a transient extension failure must not
        // take the canonical thread surface down with it.
        if (isUnknownRpc(error, "kone.contractsGet")) {
          this.contractsUnsupported = true;
          break;
        }
      }
    }
    return result;
  }

  private async enrichSpawnedRowsWithContracts(rows: Wire[]): Promise<void> {
    const contracts = await this.contractRecordsByThread(rows.map((row) => text(row.threadId)));
    for (const row of rows) {
      const record = contracts.get(text(row.threadId));
      if (!record) continue;
      row.handOff = "contract";
      row.agentName = record.terms.name;
      applyContractRecord(row, record);
    }
  }

  private async attachContractMetadata(rows: Wire[]): Promise<void> {
    const contracts = await this.contractRecordsByThread(rows.map((row) => text(row.threadId)));
    for (const row of rows) applyContractRecord(row, contracts.get(text(row.threadId)));
  }

  private threadMeta(threadId: string): Wire {
    return this.shellThreads.get(threadId) ?? {};
  }

  private providerForThread(thread: Wire): ProviderKind {
    const instance = text(thread.providerInstanceId ?? thread.modelSelection?.instanceId, "codex");
    return this.canonicalProvider(instance) ?? "codex";
  }

  private projectPathFor(projectId: unknown): string {
    return text(this.projects.get(text(projectId))?.workspaceRoot, "");
  }

  private isFastServiceTier(thread: Wire, value: string): boolean {
    const id = value.toLowerCase();
    if (id === "fast" || id === "priority") return true;
    const descriptor = this.modelDescriptor(text(thread.providerInstanceId), text(thread.modelSelection?.model));
    const serviceDescriptor = asArray(asObject(descriptor?.capabilities).optionDescriptors).find(
      (entry) => text(entry.type) === "select" && text(entry.id) === "serviceTier",
    );
    const option = asArray(asObject(serviceDescriptor).options).find((entry) => text(entry.id) === value);
    return text(option?.label).toLowerCase() === "fast";
  }

  private selectionFromT3(thread: Wire): Wire | undefined {
    const selection: Wire = {};
    const mode = this.interactionMode(thread.runtimeMode);
    if (mode) selection.mode = mode;
    for (const option of asArray(thread.modelSelection?.options)) {
      if (typeof option.value !== "string") continue;
      if ((option.id === "effort" || option.id === "reasoningEffort") && option.value !== "default") selection.effort = option.value;
      if (option.id === "serviceTier" && this.isFastServiceTier(thread, option.value)) selection.serviceTier = option.value;
      if (option.id === "contextWindow") selection.contextWindow = option.value;
    }
    return Object.keys(selection).length > 0 ? selection : undefined;
  }

  private metaFromT3(thread: Wire): Wire {
    const projectPath = this.projectPathFor(thread.projectId);
    const pinnedAt = thread.pinnedAt ? isoMs(thread.pinnedAt) : null;
    const archivedAt = thread.archivedAt ? isoMs(thread.archivedAt) : null;
    const settledAt = thread.settledAt ? isoMs(thread.settledAt) : null;
    const lastVisitedAt = thread.lastVisitedAt ? isoMs(thread.lastVisitedAt) : null;
    const latest = asObject(thread.latestVisibleMessage);
    const selection = this.selectionFromT3(thread);
    const lineage = asObject(thread.lineage);
    const editForkSource = this.editForkSources.get(text(thread.id));
    const sideChat = lineage.sideChat === true && text(lineage.parentThreadId);
    const continuation = !sideChat && (editForkSource || (text(lineage.relationshipToParent) === "fork" && text(lineage.parentThreadId)));
    const contractRecord = this.contractRecordCache.get(text(thread.id));
    return {
      threadId: text(thread.id),
      projectPath: this.koneProjectPath(projectPath),
      provider: this.providerForThread(thread),
      ...(text(thread.modelSelection?.model) ? { model: text(thread.modelSelection.model) } : {}),
      ...(selection ? { selection } : {}),
      createdAt: isoMs(thread.createdAt),
      updatedAt: isoMs(thread.updatedAt),
      ...(thread.branch !== undefined ? { branch: thread.branch ?? null } : {}),
      envMode: thread.worktreePath ? "worktree" : "local",
      ...(thread.worktreePath !== undefined ? { worktreePath: thread.worktreePath ?? null } : {}),
      isPinned: pinnedAt !== null,
      pinnedAt,
      archivedAt,
      lastActivityAt: isoMs(latest.createdAt ?? thread.updatedAt),
      ...(lastVisitedAt !== null ? { lastVisitedAt } : {}),
      doneAt: settledAt,
      ...(text(thread.title) ? { title: text(thread.title) } : {}),
      ...(contractRecord ? { contract: contractRecord.terms } : {}),
      ...(contractRecord?.closed ? { contractClosed: contractRecord.closed } : {}),
      ...(text(latest.text) ? { snippet: text(latest.text).slice(0, 240) } : {}),
      ...(sideChat ? {
        sourceThreadId: text(lineage.parentThreadId),
        forkContext: {
          sourceThreadId: text(lineage.parentThreadId),
          forkPointBlockId: null,
          importedAt: isoMs(thread.createdAt),
          bootstrapStatus: "completed",
          forkKind: "side_chat",
        },
        lineage: {
          parentThreadId: null,
          relationshipToParent: "side_chat",
          rootThreadId: text(thread.id),
        },
      } : {}),
      ...(continuation ? {
        sourceThreadId: editForkSource ?? text(lineage.parentThreadId),
        forkContext: {
          sourceThreadId: editForkSource ?? text(lineage.parentThreadId),
          forkPointBlockId: null,
          importedAt: isoMs(thread.createdAt),
          bootstrapStatus: "completed",
          forkKind: editForkSource ? "edit" : "handoff",
        },
      } : {}),
    };
  }

  private emitProjectionGate(threadId: string, projection: Wire, requestId: string, provider: ProviderKind): void {
    const source = asArray(projection.visibleTurnItems).length > 0
      ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
      : asArray(projection.turnItems);
    const item = source.find((candidate) =>
      text(candidate.requestId) === requestId
      && text(candidate.type) === "approval_request");
    if (item) this.handleTurnItem(threadId, item, provider);
  }

  private queueSpawnedShellEvent(threadId: string): void {
    if (!threadId) return;
    const previous = this.spawnedEventQueues.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const shell = this.threadMeta(threadId);
      const row = t3SpawnedThread(shell, this.options.replayAsCodex);
      if (!row) return;
      await this.enrichSpawnedRowsWithContracts([row]);
      const pending = asObject(shell.pendingRuntimeRequest);
      if (text(pending.id)) {
        const projection = await this.maybeProjection(threadId);
        const gate = projection ? t3PendingGate(projection, text(pending.id)) : undefined;
        if (gate) row.gate = gate;
        if (projection) this.emitProjectionGate(threadId, projection, text(pending.id), row.provider);
      }
      const fingerprint = JSON.stringify([
        row.status,
        row.terminal,
        row.updatedAt,
        row.summary,
        row.detail,
        text(pending.id),
        row.gate?.kind,
        row.handOff,
        row.agentName,
      ]);
      if (this.spawnedEventRows.get(threadId) === fingerprint) return;
      const existed = this.spawnedEventRows.has(threadId);
      this.spawnedEventRows.set(threadId, fingerprint);
      this.emit({
        ...this.baseEvent(threadId, row.provider),
        type: existed ? "thread.spawn-updated" : "thread.spawned",
        spawned: row,
      });
    });
    this.spawnedEventQueues.set(threadId, next);
    void next.finally(() => {
      if (this.spawnedEventQueues.get(threadId) === next) this.spawnedEventQueues.delete(threadId);
    });
  }

  private async subagentShells(threadId: string): Promise<Wire[]> {
    await this.ensureShell();
    const family = await this.rpc.call("orchestration.getThreadFamily", { threadId });
    return asArray(family.threads).filter(
      (shell) =>
        text(shell.lineage?.relationshipToParent) === "subagent"
        && text(shell.lineage?.parentThreadId) === threadId,
    );
  }

  async turnCheckpoints(threadId: string): Promise<Wire[]> {
    const projection = await this.projection(threadId);
    const checkpoints = asArray(projection.checkpoints);
    const byId = new Map(checkpoints.map((checkpoint) => [text(checkpoint.id), checkpoint]));
    return asArray(projection.runs)
      .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0))
      .flatMap((run) => {
        const captured = byId.get(text(run.checkpointId));
        const preTurn = byId.get(text(captured?.parentCheckpointId));
        if (!preTurn || text(preTurn.status) !== "ready") return [];
        return [{
          threadId,
          turnId: text(run.id),
          checkpointId: text(preTurn.id),
          ref: text(preTurn.ref),
          createdAt: isoMs(preTurn.capturedAt),
        }];
      });
  }

  /** Resolves the canonical pull-request ref for a kone working directory: project plus
   * the host `owner/name` the canonical RPCs key on. Null when the project's repository
   * identity has not resolved or carries no owner — callers fall back to the legacy path. */
  /** Canonical pull-request RPCs key everything by projectId; detail/comment refs also
   * want the host repository slug, which any list entry for the project carries — the
   * server resolves the repository itself from the project's enrichment, so the client
   * never needs repositoryIdentity. */
  private githubRepositoryByProject = new Map<string, string>();

  private async githubProjectId(dir: string): Promise<string> {
    const projectPath = this.t3ProjectPath(dir);
    const project = this.projectsByRoot.get(projectPath) ?? (await this.ensureProject(dir));
    return text(project.id);
  }

  private async githubRepoRef(dir: string): Promise<Wire | null> {
    try {
      const projectId = await this.githubProjectId(dir);
      let repository = this.githubRepositoryByProject.get(projectId);
      if (!repository) {
        const probe = asObject(
          await this.rpc.call("pullRequests.list", { state: "all", projectId, limit: 1 }),
        );
        const first = asObject(asArray(probe.entries)[0]);
        repository = text(first.repository) || undefined;
        if (repository) this.githubRepositoryByProject.set(projectId, repository);
      }
      if (!repository) return null;
      return { projectId, repository };
    } catch {
      return null;
    }
  }

  /** Canonical state enum matches kone's, except kone folds merged into closed at the
   * list level: canonical rows carry state merged directly, which kone renders as-is. */
  async prs(dir: string, opts?: Wire): Promise<Wire[]> {
    let projectId: string;
    try {
      projectId = await this.githubProjectId(dir);
    } catch {
      throw new Error("canonical-pr-unavailable");
    }
    const result = asObject(
      await this.rpc.call("pullRequests.list", {
        state: text(opts?.state) === "all" ? "all" : "open",
        projectId,
        limit: typeof opts?.limit === "number" ? opts.limit : 30,
      }),
    );
    const rows = asArray(result.entries);
    for (const row of rows) {
      const repository = text(asObject(row).repository);
      if (repository) this.githubRepositoryByProject.set(projectId, repository);
    }
    return rows.map((row) => {
      const pr = asObject(row);
      const author = asObject(pr.author);
      return {
        number: pr.number,
        title: text(pr.title),
        state: text(pr.state),
        isDraft: pr.isDraft === true,
        author: text(author.login) || text(author.name),
        branch: text(pr.headBranch),
        base: text(pr.baseBranch),
        url: text(pr.url),
        createdAt: text(pr.createdAt) || text(pr.updatedAt),
        relative: text(pr.updatedAt),
        additions: typeof pr.additions === "number" ? pr.additions : 0,
        deletions: typeof pr.deletions === "number" ? pr.deletions : 0,
        checks: text(pr.checksState) || "none",
        reviewDecision: pr.reviewDecision ?? null,
      };
    });
  }

  async prDetail(dir: string, num: number): Promise<Wire | null> {
    const ref = await this.githubRepoRef(dir);
    if (!ref) throw new Error("canonical-pr-unavailable");
    const detail = asObject(
      await this.rpc.call("pullRequests.detail", {
        projectId: ref.projectId,
        repository: ref.repository,
        number: num,
      }),
    );
    if (!detail || Object.keys(detail).length === 0) return null;
    const author = asObject(detail.author);
    return {
      number: detail.number,
      title: text(detail.title),
      body: text(detail.body),
      state: text(detail.state),
      isDraft: detail.isDraft === true,
      author: text(author.login) || text(author.name),
      branch: text(detail.headBranch),
      base: text(detail.baseBranch),
      url: text(detail.url),
      additions: typeof detail.additions === "number" ? detail.additions : 0,
      deletions: typeof detail.deletions === "number" ? detail.deletions : 0,
      checks: text(detail.checksState) || "none",
      reviewDecision: detail.reviewDecision ?? null,
      raw: detail,
    };
  }

  async prComment(dir: string, num: number, body: string): Promise<void> {
    const ref = await this.githubRepoRef(dir);
    if (!ref) throw new Error("canonical-pr-unavailable");
    await this.rpc.call("pullRequests.comment", {
      projectId: ref.projectId,
      repository: ref.repository,
      number: num,
      body,
    });
  }

  /** Issue refs need tracker/host/scope beyond the project id; every list entry carries
   * the full scope, so one listing primes the cache detail, comment, state and create
   * calls draw from. GitHub is the only tracker kone's surface models. */
  private issueScopeByProject = new Map<string, Wire>();

  private async primeIssueScope(projectId: string): Promise<Wire | null> {
    const cached = this.issueScopeByProject.get(projectId);
    if (cached) return cached;
    const probe = asObject(
      await this.rpc.call("issues.list", { state: "all", projectId, limit: 1 }),
    );
    const first = asObject(asArray(probe.entries)[0]);
    if (!text(first.scope)) {
      // An empty listing still names its scopes when the project reads one.
      const scopeRow = asObject(asArray(probe.scopes)[0]);
      if (!text(scopeRow.scope)) return null;
      const scope = {
        projectId,
        tracker: text(scopeRow.tracker),
        host: text(scopeRow.host) || undefined,
        scope: text(scopeRow.scope),
      };
      this.issueScopeByProject.set(projectId, scope);
      return scope;
    }
    const scope = {
      projectId,
      tracker: text(first.tracker),
      host: text(first.host) || undefined,
      scope: text(first.scope),
    };
    this.issueScopeByProject.set(projectId, scope);
    return scope;
  }

  private async issueRef(dir: string, num: number): Promise<Wire | null> {
    try {
      const projectId = await this.githubProjectId(dir);
      const scope = await this.primeIssueScope(projectId);
      if (!scope) return null;
      return { ...scope, key: String(num) };
    } catch {
      return null;
    }
  }

  private static mapIssueEntry(row: Wire): Wire {
    const issue = asObject(row);
    const state = asObject(issue.state);
    const author = asObject(issue.author);
    const person = (actor: Wire): Wire => {
      const a = asObject(actor);
      return {
        login: text(a.login),
        name: text(a.name) || null,
        avatarUrl: text(a.avatarUrl) || null,
      };
    };
    return {
      number: Number(text(issue.key).replace(/^#/, "")) || 0,
      title: text(issue.title),
      url: text(issue.url),
      state: text(state.category) === "closed" ? "closed" : "open",
      stateReason: text(state.closeReason) || null,
      author: text(author.login) ? person(author) : null,
      createdAt: text(issue.createdAt),
      relative: text(issue.updatedAt),
      updatedAt: text(issue.updatedAt) || null,
      updated: text(issue.updatedAt),
      closedAt: text(issue.closedAt) || null,
      labels: asArray(issue.labels).map((label) => {
        const l = asObject(label);
        return { name: text(l.name), color: text(l.color) || null };
      }),
      assignees: asArray(issue.assignees).map(person),
      commentCount: typeof issue.commentCount === "number" ? issue.commentCount : 0,
      // Canonical summaries carry no milestone or pin state; the legacy gh path
      // remains the source for those rows until an additive enrichment exists.
      milestone: null,
      isPinned: false,
    };
  }

  async issues(dir: string, opts?: Wire): Promise<Wire[]> {
    let projectId: string;
    try {
      projectId = await this.githubProjectId(dir);
    } catch {
      throw new Error("canonical-issues-unavailable");
    }
    const result = asObject(
      await this.rpc.call("issues.list", {
        state: text(opts?.state) === "all" ? "all" : "open",
        projectId,
        limit: typeof opts?.limit === "number" ? opts.limit : 30,
      }),
    );
    const rows = asArray(result.entries);
    for (const row of rows) {
      const entry = asObject(row);
      if (text(entry.scope)) {
        this.issueScopeByProject.set(projectId, {
          projectId,
          tracker: text(entry.tracker),
          host: text(entry.host) || undefined,
          scope: text(entry.scope),
        });
      }
    }
    return rows.map((row) => T3KoneBackend.mapIssueEntry(asObject(row)));
  }

  async issuesEnabled(dir: string): Promise<boolean> {
    try {
      const projectId = await this.githubProjectId(dir);
      return (await this.primeIssueScope(projectId)) !== null;
    } catch {
      return false;
    }
  }

  async issueDetail(dir: string, num: number): Promise<Wire | null> {
    const ref = await this.issueRef(dir, num);
    if (!ref) throw new Error("canonical-issues-unavailable");
    const detail = asObject(await this.rpc.call("issues.detail", ref));
    if (!detail || Object.keys(detail).length === 0) return null;
    const base = T3KoneBackend.mapIssueEntry(detail);
    return {
      ...base,
      body: text(detail.body),
      comments: asArray(detail.comments).map((comment) => {
        const c = asObject(comment);
        const author = asObject(c.author);
        return {
          author: text(author.login)
            ? { login: text(author.login), name: text(author.name) || null, avatarUrl: text(author.avatarUrl) || null }
            : null,
          body: text(c.body),
          createdAt: text(c.createdAt),
          url: text(c.url) || null,
        };
      }),
      canTriage: true,
    };
  }

  async issueComment(dir: string, num: number, body: string): Promise<void> {
    const ref = await this.issueRef(dir, num);
    if (!ref) throw new Error("canonical-issues-unavailable");
    await this.rpc.call("issues.comment", { ...ref, body });
  }

  async issueAction(dir: string, num: number, action: string): Promise<void> {
    const ref = await this.issueRef(dir, num);
    if (!ref) throw new Error("canonical-issues-unavailable");
    // Canonical setState names the target state; kone's close reasons (completed /
    // not-planned) have no canonical input, so both close kinds land as closed.
    await this.rpc.call("issues.setState", {
      ...ref,
      state: action === "reopen" ? "open" : "closed",
    });
  }

  async createIssue(dir: string, opts: Wire): Promise<Wire> {
    let projectId: string;
    try {
      projectId = await this.githubProjectId(dir);
    } catch {
      throw new Error("canonical-issues-unavailable");
    }
    const scope = await this.primeIssueScope(projectId);
    if (!scope) throw new Error("canonical-issues-unavailable");
    const input = asObject(opts);
    const result = asObject(
      await this.rpc.call("issues.create", {
        ...scope,
        title: text(input.title),
        body: text(input.body),
        labels: [],
        assignees: [],
      }),
    );
    return {
      number: Number(text(result.key).replace(/^#/, "")) || null,
      url: text(result.url),
    };
  }

  /** kone.vcs pass-throughs: the additive server module mirrors kone's git-core wire
   * shapes exactly (that was the point of lifting rather than shape-mapping), so each of
   * these is the canonical call plus the project-alias translation every cwd needs. */
  private vcsCwd(dir: string): string {
    return this.t3ProjectPath(dir);
  }

  async vcsStatus(dir: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsStatus", { cwd: this.vcsCwd(dir) });
    return result === null ? null : asObject(result);
  }

  async vcsBranches(dir: string): Promise<Wire[]> {
    return asArray(await this.rpc.call("kone.vcsBranches", { cwd: this.vcsCwd(dir) })).map(asObject);
  }

  async vcsLog(dir: string, limit?: number, skip?: number): Promise<Wire[]> {
    return asArray(
      await this.rpc.call("kone.vcsLog", { cwd: this.vcsCwd(dir), limit, skip }),
    ).map(asObject);
  }

  async vcsDiff(dir: string, path: string, staged: boolean): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsDiff", { cwd: this.vcsCwd(dir), path, staged });
    return result === null ? null : asObject(result);
  }

  async vcsContent(dir: string, path: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsContent", { cwd: this.vcsCwd(dir), path });
    return result === null ? null : asObject(result);
  }

  async vcsStage(dir: string, paths: string[]): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsStage", { cwd: this.vcsCwd(dir), paths }));
  }

  async vcsUnstage(dir: string, paths: string[]): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsUnstage", { cwd: this.vcsCwd(dir), paths }));
  }

  async vcsDiscard(dir: string, paths: string[]): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsDiscard", { cwd: this.vcsCwd(dir), paths }));
  }

  async vcsCommit(dir: string, opts: Wire): Promise<Wire> {
    const input = asObject(opts);
    return asObject(
      await this.rpc.call("kone.vcsCommit", {
        cwd: this.vcsCwd(dir),
        message: text(input.message),
        body: text(input.body) || undefined,
        amend: input.amend === true,
        noVerify: input.noVerify === true,
      }),
    );
  }

  async vcsPush(dir: string, opts?: Wire): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsPush", {
        cwd: this.vcsCwd(dir),
        remote: text(opts?.remote) || undefined,
        branch: text(opts?.branch) || undefined,
        setUpstream: opts?.setUpstream === true,
        force: opts?.force === true,
      }),
    );
  }

  async vcsCommitDetail(dir: string, hash: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsCommitDetail", { cwd: this.vcsCwd(dir), hash });
    return result === null ? null : asObject(result);
  }

  async vcsCommitDiff(dir: string, hash: string, path: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsCommitDiff", { cwd: this.vcsCwd(dir), hash, path });
    return result === null ? null : asObject(result);
  }

  async vcsBranchCompare(dir: string, name: string, remote: boolean): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsBranchCompare", {
      cwd: this.vcsCwd(dir),
      name,
      remote,
    });
    return result === null ? null : asObject(result);
  }

  async vcsContributors(dir: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsContributors", { cwd: this.vcsCwd(dir) }));
  }

  async vcsRemotes(dir: string): Promise<Wire[]> {
    return asArray(await this.rpc.call("kone.vcsRemotes", { cwd: this.vcsCwd(dir) })).map(asObject);
  }

  async vcsCheckoutCarrying(dir: string, ref: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsCheckoutCarrying", { cwd: this.vcsCwd(dir), ref }));
  }

  async vcsSetUpstream(dir: string, name: string, upstream: string): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsSetUpstream", { cwd: this.vcsCwd(dir), name, upstream }),
    );
  }

  async vcsMerge(dir: string, name: string, noFf?: boolean): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsMerge", { cwd: this.vcsCwd(dir), name, noFf: noFf === true }),
    );
  }

  async vcsFastForward(dir: string, name: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsFastForward", { cwd: this.vcsCwd(dir), name }));
  }

  async vcsRenameBranch(dir: string, from: string, to: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsRenameBranch", { cwd: this.vcsCwd(dir), from, to }));
  }

  async vcsDeleteBranch(dir: string, name: string, opts?: Wire): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsDeleteBranch", {
        cwd: this.vcsCwd(dir),
        name,
        force: opts?.force === true,
        remote: opts?.remote === true,
      }),
    );
  }

  async vcsContinueOperation(dir: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsContinueOperation", { cwd: this.vcsCwd(dir) }));
  }

  async vcsAbortOperation(dir: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsAbortOperation", { cwd: this.vcsCwd(dir) }));
  }

  async vcsRepoState(dir: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsRepoState", { cwd: this.vcsCwd(dir) });
    return result === null ? null : asObject(result);
  }

  async vcsStashes(dir: string): Promise<Wire[]> {
    return asArray(await this.rpc.call("kone.vcsStashes", { cwd: this.vcsCwd(dir) })).map(asObject);
  }

  async vcsStashPush(dir: string, opts?: Wire): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsStashPush", {
        cwd: this.vcsCwd(dir),
        message: text(opts?.message) || undefined,
        includeUntracked: opts?.includeUntracked === true,
      }),
    );
  }

  async vcsStashApply(dir: string, index: number, pop?: boolean): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsStashApply", { cwd: this.vcsCwd(dir), index, pop: pop === true }),
    );
  }

  async vcsStashDrop(dir: string, index: number): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsStashDrop", { cwd: this.vcsCwd(dir), index }));
  }

  async vcsCheckout(dir: string, ref: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsCheckout", { cwd: this.vcsCwd(dir), ref }));
  }

  async vcsPull(dir: string, opts?: Wire): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsPull", {
        cwd: this.vcsCwd(dir),
        remote: text(opts?.remote) || undefined,
        branch: text(opts?.branch) || undefined,
        rebase: opts?.rebase === true,
      }),
    );
  }

  async vcsFetch(dir: string, remote?: string): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsFetch", { cwd: this.vcsCwd(dir), remote: remote || undefined }),
    );
  }

  async vcsCreateBranch(dir: string, name: string, opts?: Wire): Promise<Wire> {
    return asObject(
      await this.rpc.call("kone.vcsCreateBranch", {
        cwd: this.vcsCwd(dir),
        name,
        from: text(opts?.from) || undefined,
        checkout: opts?.checkout === true,
      }),
    );
  }

  async vcsReadme(dir: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsReadme", { cwd: this.vcsCwd(dir) });
    return result === null ? null : asObject(result);
  }

  async vcsIdentity(dir: string): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsIdentity", { cwd: this.vcsCwd(dir) }));
  }

  async vcsLogo(dir: string): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsLogo", { cwd: this.vcsCwd(dir) });
    return result === null ? null : asObject(result);
  }

  async vcsReadImage(dir: string, path: string): Promise<string | null> {
    const result = await this.rpc.call("kone.vcsReadImage", { cwd: this.vcsCwd(dir), path });
    return typeof result === "string" ? result : null;
  }

  /** Canonical stacked action: a commit/push/PR pipeline streaming progress events.
   * kone's branchName/pushTarget/prTitle/prBody/prDraft inputs have no canonical
   * equivalent — canonical names branches and writes PR content itself. */
  async runStackedAction(
    input: Wire,
    onProgress: (event: Wire) => void,
  ): Promise<Wire> {
    const actionMap: Record<string, string> = {
      commit: "commit",
      commit_push: "commit_push",
      commit_push_pr: "commit_push_pr",
      commit_new_branch: "commit",
    };
    const koneAction = typeof input.action === "string" ? input.action : "commit";
    const message = typeof input.message === "string" ? input.message : "";
    const body = typeof input.body === "string" ? input.body : "";
    const commitMessage = body ? `${message}\n\n${body}` : message;
    const filePaths = Array.isArray(input.filePaths) && input.filePaths.length > 0 ? input.filePaths : undefined;
    const payload: Wire = {
      actionId: crypto.randomUUID(),
      cwd: this.vcsCwd(input.dir as string),
      action: actionMap[koneAction] ?? "commit",
      commitMessage,
      ...(koneAction === "commit_new_branch" || input.featureBranch === true ? { featureBranch: true } : {}),
      ...(filePaths !== undefined ? { filePaths } : {}),
    };
    return await new Promise<Wire>((resolvePromise, rejectPromise) => {
      let settled = false;
      void this.rpc
        .subscribe("git.runStackedAction", payload, (values) => {
          for (const value of values) {
            const event = asObject(value);
            if (!event) continue;
            if (event.kind === "phase_started") {
              onProgress({
                phase: event.phase,
                message: typeof event.label === "string" ? event.label : "",
              });
              continue;
            }
            if (event.kind === "action_finished") {
              if (settled) return;
              settled = true;
              const result = asObject(event.result) ?? {};
              const commit = asObject(result.commit) ?? {};
              const push = asObject(result.push) ?? {};
              const branch = asObject(result.branch) ?? {};
              const pr = asObject(result.pr) ?? {};
              resolvePromise({
                action: koneAction,
                ...(typeof commit.commitSha === "string" ? { commitSha: commit.commitSha } : {}),
                ...(typeof commit.subject === "string" ? { subject: commit.subject } : {}),
                ...(typeof branch.name === "string" ? { branch: branch.name } : {}),
                ...(push.status === "pushed" || push.status === "already_up_to_date" ? { pushed: true } : {}),
                ...(typeof pr.number === "number" ? { prNumber: pr.number } : {}),
                ...(typeof pr.url === "string" ? { prUrl: pr.url } : {}),
              });
              return;
            }
            if (event.kind === "action_failed") {
              if (settled) return;
              settled = true;
              rejectPromise(new Error(typeof event.message === "string" ? event.message : "Action failed"));
              return;
            }
          }
        })
        .catch((error) => {
          if (settled) return;
          settled = true;
          rejectPromise(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  async vcsFiles(dir: string, query: string): Promise<Wire[]> {
    const result = await this.rpc.call("kone.vcsFiles", { cwd: this.vcsCwd(dir), query });
    return Array.isArray(result) ? (result as Wire[]) : [];
  }

  async vcsWorktrees(dir: string): Promise<Wire[]> {
    const result = await this.rpc.call("kone.vcsWorktrees", { cwd: this.vcsCwd(dir) });
    return Array.isArray(result) ? (result as Wire[]) : [];
  }

  async vcsWorktreeAdd(dir: string, input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsWorktreeAdd", { cwd: this.vcsCwd(dir), ...input }));
  }

  async vcsWorktreeRemove(dir: string, input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsWorktreeRemove", { cwd: this.vcsCwd(dir), ...input }));
  }

  async vcsWorktreePrune(dir: string): Promise<string[]> {
    const result = await this.rpc.call("kone.vcsWorktreePrune", { cwd: this.vcsCwd(dir) });
    return Array.isArray(result) ? result.filter((p): p is string => typeof p === "string") : [];
  }

  async vcsGenerateCommitMessage(dir: string, branch: string | null): Promise<Wire | null> {
    const result = await this.rpc.call("kone.vcsGenerateCommitMessage", {
      cwd: this.vcsCwd(dir),
      ...(branch !== null ? { branch } : {}),
    });
    return result === null ? null : asObject(result);
  }

  async projectListEntries(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("projects.listEntries", input));
  }

  async projectReadFile(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("projects.readFile", input));
  }

  async projectWriteFile(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("projects.writeFile", input));
  }

  async serverRefreshProviders(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("server.refreshProviders", input));
  }

  async serverConfig(): Promise<Wire> {
    return asObject(await this.rpc.call("server.getConfig", {}));
  }

  async serverUpdateProvider(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("server.updateProvider", input));
  }

  async publishRepository(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("sourceControl.publishRepository", input));
  }

  async vcsCreateProject(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("kone.vcsCreateProject", input));
  }

  /** Canonical clone is project-centric: starting one creates the canonical project
   * and returns once cloning begins; completion and progress arrive over the
   * subscribeProjectClones snapshot stream. */
  async projectCloneStart(input: Wire): Promise<Wire> {
    return asObject(await this.rpc.call("projectClone.start", input));
  }

  async projectCloneCancel(projectId: string): Promise<void> {
    await this.rpc.call("projectClone.cancel", { projectId });
  }

  watchProjectClones(cb: (snapshots: Wire[]) => void): () => void {
    let stopped = false;
    let subscriptionId: number | string | undefined;
    void this.rpc
      .subscribe("subscribeProjectClones", {}, (values) => {
        if (stopped) return;
        // Each chunk value is itself the full clone-list event — an array of snapshots.
        for (const value of values) {
          if (Array.isArray(value)) cb(value as Wire[]);
        }
      })
      .then((id) => {
        if (stopped) this.rpc.unsubscribe?.(id);
        else subscriptionId = id;
      })
      .catch(() => {});
    return () => {
      stopped = true;
      if (subscriptionId !== undefined) this.rpc.unsubscribe?.(subscriptionId);
    };
  }

  /** Start a canonical clone and wait for its terminal phase, feeding progress
   * snapshots to `onProgress` as they stream in. Rejects with the server's own
   * error text on failure; cancellation rejects with a `cancelled` marker the
   * renderer treats as a quiet abort. */
  async cloneAndWait(
    input: Wire,
    onProgress: (snapshot: Wire) => void,
  ): Promise<Wire> {
    const projectId = input.projectId as string;
    return await new Promise<Wire>((resolvePromise, rejectPromise) => {
      let settled = false;
      const unwatch = this.watchProjectClones((snapshots) => {
        for (const snapshot of snapshots) {
          if (snapshot.projectId !== projectId) continue;
          if (snapshot.phase === "running") {
            onProgress(snapshot);
            continue;
          }
          if (settled) continue;
          settled = true;
          unwatch();
          if (snapshot.phase === "done") {
            resolvePromise(snapshot);
          } else if (snapshot.phase === "cancelled") {
            rejectPromise(new Error("Clone cancelled"));
          } else {
            rejectPromise(new Error(typeof snapshot.error === "string" && snapshot.error.length > 0 ? snapshot.error : "Clone failed"));
          }
          return;
        }
      });
      this.projectCloneStart(input).catch((error) => {
        if (settled) return;
        settled = true;
        unwatch();
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Live status invalidation rides the canonical broadcaster as a trigger: the thin
   * stream payload is deliberately omitted and any stream event re-reads the rich
   * kone.vcsStatus surface, debounced so a burst of fs events costs one read. */
  watchVcsStatus(dir: string, cb: (status: Wire | null) => void): () => void {
    const cwd = this.vcsCwd(dir);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscriptionId: number | string | undefined;
    const refresh = async (): Promise<void> => {
      if (stopped) return;
      try {
        const result = await this.rpc.call("kone.vcsStatus", { cwd });
        if (!stopped) cb(result === null ? null : asObject(result));
      } catch {
        // A dropped read is not terminal — the next stream event re-reads.
      }
    };
    const schedule = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 250);
    };
    void this.rpc
      .subscribe("subscribeVcsStatus", { cwd, omitWorkingTreeFiles: true }, () => schedule())
      .then((id) => {
        if (stopped) this.rpc.unsubscribe?.(id);
        else subscriptionId = id;
      })
      .catch(() => {});
    void refresh();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (subscriptionId !== undefined) this.rpc.unsubscribe?.(subscriptionId);
    };
  }

  async previewTurnCheckpoint(threadId: string, turnId: string): Promise<Wire> {
    // kone turns are canonical runs one-to-one, so the turn id is the run id.
    // The additive kone.checkpoints module resolves the pre-turn snapshot and
    // answers every failure as a reason — stock T3 servers reject the unknown
    // method, which surfaces as the unsupported `failed` row callers already
    // render as an unavailable restore.
    try {
      return asObject(await this.rpc.call("kone.checkpointPreview", { threadId, runId: turnId }));
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async revertTurnCheckpoint(threadId: string, turnId: string, force?: boolean): Promise<Wire> {
    try {
      return asObject(
        await this.rpc.call("kone.checkpointRevert", { threadId, runId: turnId, force: force === true }),
      );
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async spawnChildren(threadId: string): Promise<Wire[]> {
    const rows: Wire[] = [];
    for (const shell of await this.subagentShells(threadId)) {
      const row = t3SpawnedThread(shell, this.options.replayAsCodex);
      if (!row) continue;
      const pending = asObject(shell.pendingRuntimeRequest);
      if (text(pending.id)) {
        const projection = await this.maybeProjection(row.threadId);
        const gate = projection ? t3PendingGate(projection, text(pending.id)) : undefined;
        if (gate) row.gate = gate;
        if (projection) this.emitProjectionGate(row.threadId, projection, text(pending.id), row.provider);
      }
      rows.push(row);
    }
    await this.enrichSpawnedRowsWithContracts(rows);
    rows.sort((left, right) => left.createdAt - right.createdAt || text(left.threadId).localeCompare(text(right.threadId)));
    return rows;
  }

  async spawnChildrenPage(threadId: string, options: Wire = {}): Promise<Wire> {
    const items: Wire[] = [];
    for (const shell of await this.subagentShells(threadId)) {
      const projectPath = this.koneProjectPath(this.projectPathFor(shell.projectId));
      const meta = t3SpawnedThreadMeta(shell, projectPath, this.options.replayAsCodex);
      if (meta) items.push(meta);
    }
    await this.attachContractMetadata(items);
    return t3SpawnedChildrenPage(items, options);
  }

  async historyList(projectPath: string, options?: Wire): Promise<Wire[]> {
    await this.ensureShell();
    const archived = options?.archived === true;
    const rows: Wire[] = [];
    for (const thread of this.shellThreads.values()) {
      if (this.projectPathFor(thread.projectId) !== this.t3ProjectPath(projectPath)) continue;
      const isArchived = Boolean(thread.archivedAt);
      if (isArchived !== archived) continue;
      rows.push(this.metaFromT3(thread));
    }
    rows.sort((a, b) => (b.lastActivityAt ?? b.updatedAt) - (a.lastActivityAt ?? a.updatedAt));
    await this.attachContractMetadata(rows);
    return rows;
  }

  async hydrateSubagentTranscripts(blocks: Wire[], projection: Wire, depth = 0, seen = new Set<string>()): Promise<void> {
    if (depth >= 4) return;
    const records = new Map(asArray(projection.subagents).map((record) => [text(record.id), record]));
    const visit = async (items: Wire[]): Promise<void> => {
      for (const item of items) {
        const run = asObject(item.subagent);
        const toolUseId = text(run.toolUseId);
        const record = records.get(toolUseId);
        const childThreadId = text(record?.childThreadId);
        if (!toolUseId || !childThreadId || seen.has(childThreadId)) continue;
        seen.add(childThreadId);
        const childProjection = await this.maybeProjection(childThreadId).catch(() => null);
        if (!childProjection) continue;
        void this.subscribeChildThread(text(projection.thread?.id), record).catch(() => undefined);
        const childBlocks = t3ProjectionBlocks(childProjection);
        await this.hydrateSubagentTranscripts(childBlocks, childProjection, depth + 1, seen);
        const childItems = childBlocks
          .filter((block) => text(block.role) === "assistant")
          .flatMap((block) => asArray(block.items));
        run.items = childItems;
        item.subagent = run;
      }
    };
    for (const block of blocks) {
      if (text(block.role) === "assistant") await visit(asArray(block.items));
    }
  }

  async storedThread(threadId: string): Promise<Wire | null> {
    const projection = await this.maybeProjection(threadId);
    if (!projection) return null;
    this.emitPendingRuntimeRequests(threadId, projection);
    await this.subscribeThread(threadId);
    await this.ensureShell();
    const shell = this.threadMeta(threadId);
    const mergedThread = { ...shell, ...asObject(projection.thread) };
    const meta = this.metaFromT3(mergedThread);
    await this.attachContractMetadata([meta]);
    const blocks = t3ProjectionBlocks(projection);
    await this.hydrateSubagentTranscripts(blocks, projection);
    return { ...meta, blocks };
  }

  async threadPage(threadId: string, options?: Wire): Promise<Wire | null> {
    const stored = await this.storedThread(threadId);
    if (!stored) return null;
    const limit = Math.max(1, Number(options?.limit) || 80);
    const all = asArray(stored.blocks);
    const end = options?.cursor ? Math.max(0, Number(options.cursor) || all.length) : all.length;
    const start = Math.max(0, end - limit);
    const { blocks: _blocks, ...meta } = stored;
    return {
      threadId,
      meta,
      blocks: all.slice(start, end),
      nextCursor: start > 0 ? String(start) : null,
      hasMore: start > 0,
    };
  }

  async search(query: string, options?: Wire): Promise<Wire[]> {
    const trimmed = query.trim().slice(0, 200);
    if (trimmed.length < 2) return [];
    const scopedThread = text(options?.threadId);
    const result = asObject(await this.rpc.call("orchestration.searchThreads", {
      query: trimmed,
      limit: Math.min(50, Math.max(1, Number(options?.limit) || 20)),
    }));
    return asArray(result.matches)
      .filter((match) => !scopedThread || text(match.threadId) === scopedThread)
      .map((match) => ({
        threadId: text(match.threadId),
        entryKind: "block",
        blockId: text(match.messageId) || null,
        turnId: null,
        itemId: null,
        at: isoMs(match.messageCreatedAt, 0),
        snippet: text(match.snippet),
        rank: -(Number(match.quality) || 0),
      }));
  }


  private async historyWindow(threadId: string): Promise<{ cursor: string | null; hasMore: boolean } | undefined> {
    await this.subscribeThread(threadId);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const window = this.threadHistory.get(threadId);
      if (window) return window;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return undefined;
  }

  private async historyPage(threadId: string, cursor: string): Promise<Wire> {
    if (!this.options.authorizedFetch) throw new Error("T3 authenticated HTTP is unavailable");
    const response = await this.options.authorizedFetch(
      `/api/orchestration/threads/${encodeURIComponent(threadId)}/history?cursor=${encodeURIComponent(cursor)}`,
    );
    if (!response.ok) throw new Error(`T3 thread history failed (${response.status})`);
    return await response.json();
  }

  async compactions(threadId: string): Promise<Wire[]> {
    const projection = await this.projection(threadId);
    const items = new Map<string, Wire>();
    const addItems = (source: unknown): void => {
      for (const visible of asArray(source)) {
        const item = asObject(visible.item ?? visible);
        if (text(item.id)) items.set(text(item.id), item);
      }
    };
    addItems(projection.visibleTurnItems);
    addItems(projection.turnItems);
    const window = await this.historyWindow(threadId).catch(() => undefined);
    let cursor = window?.hasMore ? window.cursor : null;
    for (let pages = 0; cursor && pages < 200; pages += 1) {
      const page = await this.historyPage(threadId, cursor);
      addItems(page.items);
      cursor = page.hasMoreHistory === true ? text(page.nextCursor) || null : null;
    }
    return t3CompactionRecords({ thread: projection.thread, turnItems: [...items.values()] });
  }

  async turnTraces(threadId: string): Promise<Wire[]> {
    return t3TurnTraces(await this.projection(threadId), (instanceId) => this.canonicalProvider(instanceId));
  }

  private async identityCall(tag: string, payload: Wire): Promise<Wire> {
    if (this.identityUnsupported) {
      throw new Error(`${KONE_IDENTITY_UNAVAILABLE}: stock T3 does not implement ${tag}`);
    }
    try {
      return await this.rpc.call(tag, payload);
    } catch (error) {
      if (isUnknownIdentityRpc(error)) {
        this.identityUnsupported = true;
        throw new Error(`${KONE_IDENTITY_UNAVAILABLE}: stock T3 does not implement ${tag}`);
      }
      throw error;
    }
  }

  private ensureIdentitySubscription(): void {
    if (this.identityUnsupported || this.identitySubscription) return;
    const subscription = this.rpc.subscribe("kone.identitySubscribe", {}, (values) => {
      for (const value of values) {
        const event = asObject(value);
        if (event.type !== "changed") continue;
        this.contractRecordCache.clear();
        this.emit({ type: "roster.updated", revision: Number(event.revision) || 0 });
      }
    });
    this.identitySubscription = subscription;
    void subscription.catch((error) => {
      if (isUnknownIdentityRpc(error)) this.identityUnsupported = true;
      if (this.identitySubscription === subscription) this.identitySubscription = undefined;
    });
  }

  private async rosterProjectId(projectPath: string, create: boolean): Promise<string | null> {
    await this.ensureShell();
    const canonicalPath = this.t3ProjectPath(projectPath);
    const existing = this.projectsByRoot.get(canonicalPath);
    if (existing) return text(existing.id) || null;
    if (!create) return null;
    const project = await this.ensureProject(projectPath);
    return text(project.id) || null;
  }

  async rosterHydrate(input: Wire): Promise<Wire> {
    const snapshot = await this.identityCall("kone.identityHydrate", {
      presetIds: asArray(input.presetIds).map((value) => text(value)).filter(Boolean),
    });
    this.ensureIdentitySubscription();
    return {
      agents: asArray(snapshot.agents),
      bindings: asArray(snapshot.bindings),
      selectedAgentId: snapshot.selectedAgentId ?? null,
    };
  }

  async rosterCreate(input: Wire): Promise<Wire | null> {
    return await this.identityCall("kone.identityCreateAgent", input);
  }

  async rosterUpdate(input: Wire): Promise<Wire | null> {
    return await this.identityCall("kone.identityUpdateAgent", input);
  }

  async rosterDelete(input: Wire): Promise<boolean> {
    return await this.identityCall("kone.identityDeleteAgent", input) === true;
  }

  async rosterDuplicate(input: Wire): Promise<Wire | null> {
    return await this.identityCall("kone.identityDuplicateAgent", input);
  }

  async rosterTeam(input: Wire): Promise<Wire[]> {
    const projectId = await this.rosterProjectId(text(input.projectPath), false);
    if (!projectId) return [];
    return asArray(await this.identityCall("kone.identityProjectTeam", { projectId }));
  }

  async rosterAddToTeam(input: Wire): Promise<boolean> {
    const projectId = await this.rosterProjectId(text(input.projectPath), true);
    if (!projectId) return false;
    return await this.identityCall("kone.identityAddProjectAgent", {
      projectId,
      agentId: text(input.agentId),
    }) === true;
  }

  async rosterRemoveFromTeam(input: Wire): Promise<void> {
    const projectId = await this.rosterProjectId(text(input.projectPath), false);
    if (!projectId) return;
    await this.identityCall("kone.identityRemoveProjectAgent", {
      projectId,
      agentId: text(input.agentId),
    });
  }

  async rosterBind(input: Wire): Promise<Wire | null> {
    return await this.identityCall("kone.identityBindThread", input);
  }

  async rosterCarry(input: Wire): Promise<Wire | null> {
    return await this.identityCall("kone.identityCarryThread", input);
  }

  async rosterSelect(input: Wire): Promise<void> {
    await this.identityCall("kone.identitySelectAgent", input);
  }

  private presetsUnavailableError(tag: string): Error {
    return new Error(`${KONE_PRESETS_UNAVAILABLE}: stock T3 does not implement ${tag}`);
  }

  private async presetsCall(tag: string, payload: Wire): Promise<Wire> {
    if (this.presetsUnsupported) throw this.presetsUnavailableError(tag);
    try {
      return await this.rpc.call(tag, payload);
    } catch (error) {
      if (isKonePresetsUnavailable(error)) {
        this.presetsUnsupported = true;
        throw this.presetsUnavailableError(tag);
      }
      throw error;
    }
  }

  private normalizePresetModel(value: unknown): Wire | null {
    const row = asObject(value);
    const provider = text(row.provider).trim();
    const model = text(row.model).trim();
    if (!provider || !model) return null;
    const out: Wire = { provider, model };
    const label = text(row.label).trim();
    if (label) out.label = label;
    return out;
  }

  private normalizePresetModelList(value: unknown): Wire[] | null {
    if (value === null) return null;
    return asArray(value).map((entry) => this.normalizePresetModel(entry)).filter((entry) => entry !== null);
  }

  private normalizePresetRecord(value: unknown): Wire | null {
    const row = asObject(value);
    const presetId = text(row.presetId).trim();
    const name = text(row.name).trim();
    if (!presetId || !name) return null;
    return {
      presetId,
      name,
      instructions: typeof row.instructions === "string" ? row.instructions : null,
      model: this.normalizePresetModel(row.model),
      modelFallbacks: this.normalizePresetModelList(row.modelFallbacks),
      sortOrder: Math.max(0, Number(row.sortOrder) || 0),
      createdAt: this.numericMs(row.createdAt),
      updatedAt: this.numericMs(row.updatedAt),
    };
  }

  private normalizeNativePresetConfig(value: unknown): Wire | null {
    const row = asObject(value);
    const presetId = text(row.presetId).trim();
    if (!presetId) return null;
    return {
      presetId,
      enabled: row.enabled === true,
      model: this.normalizePresetModel(row.model),
      modelFallbacks: this.normalizePresetModelList(row.modelFallbacks),
      updatedAt: this.numericMs(row.updatedAt),
    };
  }

  private normalizeModelPreference(value: unknown): Wire | null {
    const row = asObject(value);
    const kind = text(row.kind).trim();
    const label = text(row.label).trim();
    if (!kind || !label) return null;
    return {
      kind,
      label,
      hint: text(row.hint),
      model: this.normalizePresetModel(row.model),
      effort: typeof row.effort === "string" && row.effort.trim() ? row.effort : null,
      enabled: row.enabled === true && this.normalizePresetModel(row.model) !== null,
    };
  }

  private normalizeDelegationSnapshot(value: unknown): Wire {
    const snapshot = asObject(value);
    return {
      presets: asArray(snapshot.presets).map((row) => this.normalizePresetRecord(row)).filter((row) => row !== null),
      nativeConfigs: asArray(snapshot.nativeConfigs)
        .map((row) => this.normalizeNativePresetConfig(row))
        .filter((row) => row !== null),
      modelPreferences: asArray(snapshot.modelPreferences)
        .map((row) => this.normalizeModelPreference(row))
        .filter((row) => row !== null),
      revision: Math.max(0, Number(snapshot.revision) || 0),
    };
  }

  private async presetsSnapshot(): Promise<Wire> {
    return this.normalizeDelegationSnapshot(await this.presetsCall("kone.presetsList", {}));
  }

  private ensurePresetsSubscription(): void {
    if (this.presetsUnsupported || this.presetsSubscription) return;
    const subscription = this.rpc.subscribe("kone.presetsSubscribe", {}, (values) => {
      for (const value of values) {
        const event = asObject(value);
        if (event.type !== "changed") continue;
        this.emit({
          ...this.baseEvent("presets"),
          type: "presets.updated",
          revision: Number(event.revision) || 0,
        });
      }
    });
    this.presetsSubscription = subscription;
    void subscription.catch((error) => {
      if (isKonePresetsUnavailable(error)) this.presetsUnsupported = true;
      if (this.presetsSubscription === subscription) this.presetsSubscription = undefined;
    });
  }

  async presetsList(): Promise<Wire[]> {
    const snapshot = await this.presetsSnapshot();
    this.ensurePresetsSubscription();
    return snapshot.presets;
  }

  async presetsCreate(input: Wire): Promise<Wire | null> {
    const result = await this.presetsCall("kone.presetsCreate", input);
    this.ensurePresetsSubscription();
    return this.normalizePresetRecord(result);
  }

  async presetsUpdate(input: Wire): Promise<Wire | null> {
    const result = await this.presetsCall("kone.presetsUpdate", input);
    this.ensurePresetsSubscription();
    return this.normalizePresetRecord(result);
  }

  async presetsDelete(input: Wire): Promise<boolean> {
    const result = await this.presetsCall("kone.presetsDelete", input) === true;
    this.ensurePresetsSubscription();
    return result;
  }

  async presetsNativeList(): Promise<Wire[]> {
    const result = await this.presetsCall("kone.presetsNativeList", {});
    this.ensurePresetsSubscription();
    return asArray(result)
      .map((row) => this.normalizeNativePresetConfig(row))
      .filter((row) => row !== null);
  }

  async presetsNativeConfig(input: Wire): Promise<Wire | null> {
    const result = await this.presetsCall("kone.presetsNativeConfig", input);
    this.ensurePresetsSubscription();
    return this.normalizeNativePresetConfig(result);
  }

  async presetsModelPreferences(): Promise<Wire[]> {
    const result = await this.presetsCall("kone.presetsModelPreferences", {});
    this.ensurePresetsSubscription();
    return asArray(result)
      .map((row) => this.normalizeModelPreference(row))
      .filter((row) => row !== null);
  }

  async presetsSaveModelPreferences(input: Wire): Promise<Wire[] | null> {
    const result = await this.presetsCall("kone.presetsSaveModelPreferences", input);
    this.ensurePresetsSubscription();
    return asArray(result)
      .map((row) => this.normalizeModelPreference(row))
      .filter((row) => row !== null);
  }

  private canonicalTaskList(value: unknown, threadId: string): Wire | null {
    const row = asObject(value);
    const revision = Number(row.revision);
    if (!Number.isInteger(revision) || revision < 1 || !Array.isArray(row.tasks)) return null;
    return {
      threadId,
      tasks: row.tasks,
      revision,
      updatedAt: isoMs(row.updatedAt),
    };
  }

  private async ensureTaskListSubscription(threadId: string): Promise<void> {
    if (this.taskListSubscriptions.has(threadId) || this.taskListSubscribing.has(threadId)) return;
    this.taskListSubscribing.add(threadId);
    try {
      await this.rpc.subscribe("kone.tasksSubscribe", { threadId }, (values) => {
        for (const value of values) {
          const event = asObject(value);
          if (event.type !== "list") continue;
          const list = this.canonicalTaskList(event.list, threadId);
          if (!list) continue;
          this.emit({
            type: "thread.tasks-updated",
            threadId,
            tasks: list.tasks,
            revision: list.revision,
            updatedAt: list.updatedAt,
          });
        }
      });
      this.taskListSubscriptions.add(threadId);
    } finally {
      this.taskListSubscribing.delete(threadId);
    }
  }

  private inboxUnavailableError(): Error {
    return new Error(KONE_INBOX_UNAVAILABLE);
  }

  private normalizeInboxEntry(value: unknown): Wire {
    const row = asObject(value);
    const entry = {
      ...row,
      about: row.about ?? null,
    };
    if (row.uncertainAt !== null && row.uncertainAt !== undefined) entry.uncertain = true;
    return entry;
  }

  private async ensureInboxSubscription(threadId: string): Promise<void> {
    if (this.inboxUnsupported) throw this.inboxUnavailableError();
    if (this.inboxSubscriptions.has(threadId) || this.inboxSubscribing.has(threadId)) return;
    this.inboxSubscribing.add(threadId);
    try {
      await this.rpc.subscribe("kone.inboxSubscribe", { threadId }, (values) => {
        for (const value of values) {
          const event = asObject(value);
          if (event.type !== "changed") continue;
          this.emit({ ...this.baseEvent(threadId), type: "thread.inbox-changed" });
        }
      });
      this.inboxSubscriptions.add(threadId);
    } catch (error) {
      if (isKoneInboxUnavailable(error)) {
        this.inboxUnsupported = true;
        throw this.inboxUnavailableError();
      }
      throw error;
    } finally {
      this.inboxSubscribing.delete(threadId);
    }
  }

  /** Server-owned user-facing inbox rows. Additive kone-server only; stock T3
   * throws KONE_INBOX_UNAVAILABLE so the shell can keep its local store. */
  async inboxList(threadId: string): Promise<Wire[]> {
    if (this.inboxUnsupported) throw this.inboxUnavailableError();
    await this.ensureInboxSubscription(threadId);
    try {
      return asArray(await this.rpc.call("kone.inboxList", { threadId })).map((row) => this.normalizeInboxEntry(row));
    } catch (error) {
      if (isKoneInboxUnavailable(error)) {
        this.inboxUnsupported = true;
        throw this.inboxUnavailableError();
      }
      throw error;
    }
  }

  async inboxHistory(threadId: string, limit = 20): Promise<Wire[]> {
    if (this.inboxUnsupported) throw this.inboxUnavailableError();
    await this.ensureInboxSubscription(threadId);
    try {
      return asArray(await this.rpc.call("kone.inboxHistory", { threadId, limit })).map((row) => this.normalizeInboxEntry(row));
    } catch (error) {
      if (isKoneInboxUnavailable(error)) {
        this.inboxUnsupported = true;
        throw this.inboxUnavailableError();
      }
      throw error;
    }
  }

  private boardsUnavailableError(): Error {
    return new Error(KONE_BOARDS_UNAVAILABLE);
  }

  private normalizeBoardView(value: unknown, projectPath: string): Wire {
    const view = asObject(value);
    const board = { ...asObject(view.board), projectPath };
    delete board.projectId;
    return {
      ...view,
      board,
      members: asArray(view.members),
      rules: asArray(view.rules),
      rows: asArray(view.rows),
    };
  }

  private async canonicalProjectForBoards(projectPath: string): Promise<Wire> {
    await this.ensureShell();
    const canonicalProjectPath = this.t3ProjectPath(projectPath);
    const project = this.projectsByRoot.get(canonicalProjectPath);
    if (!project) {
      throw new Error(`${KONE_BOARDS_UNAVAILABLE}: no canonical T3 project exists for ${projectPath}`);
    }
    return project;
  }

  private async ensureBoardSubscription(projectId: string, projectPath: string): Promise<void> {
    if (this.boardsUnsupported) throw this.boardsUnavailableError();
    if (this.boardSubscriptions.has(projectId) || this.boardSubscribing.has(projectId)) return;
    this.boardSubscribing.add(projectId);
    try {
      await this.rpc.subscribe("kone.boardsSubscribe", { projectId }, (values) => {
        for (const value of values) {
          const event = asObject(value);
          if (event.type !== "changed") continue;
          const boardId = text(event.boardId);
          const part = text(event.part);
          if (!boardId || (part !== "board" && part !== "members" && part !== "rule" && part !== "row")) continue;
          this.emit({
            ...this.baseEvent(text(event.threadId) || boardId),
            type: "board.updated",
            boardId,
            projectPath,
            part,
          });
        }
      });
      this.boardSubscriptions.add(projectId);
    } catch (error) {
      if (isKoneBoardsUnavailable(error)) {
        this.boardsUnsupported = true;
        throw this.boardsUnavailableError();
      }
      throw error;
    } finally {
      this.boardSubscribing.delete(projectId);
    }
  }

  /** Server-owned crew boards for a canonical project. Stock T3 throws
   * KONE_BOARDS_UNAVAILABLE so the shell can keep its local compatibility store. */
  async boardsList(projectPath: string): Promise<Wire[]> {
    if (this.boardsUnsupported) throw this.boardsUnavailableError();
    const project = await this.canonicalProjectForBoards(projectPath);
    const projectId = text(project.id);
    await this.ensureBoardSubscription(projectId, projectPath);
    try {
      return asArray(await this.rpc.call("kone.boardsList", { projectId }))
        .map((row) => this.normalizeBoardView(row, projectPath));
    } catch (error) {
      if (isKoneBoardsUnavailable(error)) {
        this.boardsUnsupported = true;
        throw this.boardsUnavailableError();
      }
      throw error;
    }
  }


  private scratchpadsUnavailableError(): Error {
    return new Error(KONE_SCRATCHPADS_UNAVAILABLE);
  }

  private numericMs(value: unknown, fallback = Date.now()): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  }

  private normalizeScratchpad(value: unknown, projectPath: string): Wire {
    const row = asObject(value);
    return {
      id: text(row.id),
      projectPath,
      title: nonEmpty(row.title, "Scratchpad"),
      body: text(row.body),
      createdAt: this.numericMs(row.createdAt, 0),
      updatedAt: this.numericMs(row.updatedAt, 0),
      sortIndex: Math.max(0, Number(row.sortIndex) || 0),
      revision: Math.max(1, Number(row.revision) || 1),
    };
  }

  private normalizeScratchpadWriter(value: unknown): Wire | null {
    if (value === null || typeof value !== "object") return null;
    const row = asObject(value);
    const provider = this.canonicalProvider(row.providerInstanceId) ?? "codex";
    return {
      provider,
      ...(text(row.model) ? { model: text(row.model) } : {}),
    };
  }

  private async canonicalProjectForPath(projectPath: string, create: boolean): Promise<Wire | null> {
    await this.ensureShell();
    const canonicalProjectPath = this.t3ProjectPath(projectPath);
    const existing = this.projectsByRoot.get(canonicalProjectPath);
    if (existing) return existing;
    if (!create) return null;
    return await this.ensureProject(projectPath);
  }

  private async scratchpadProject(projectPath: string, create: boolean): Promise<Wire | null> {
    return await this.canonicalProjectForPath(projectPath, create);
  }

  private async ensureScratchpadSubscription(projectId: string, projectPath: string): Promise<void> {
    if (this.scratchpadsUnsupported) throw this.scratchpadsUnavailableError();
    if (this.scratchpadSubscriptions.has(projectId) || this.scratchpadSubscribing.has(projectId)) return;
    this.scratchpadSubscribing.add(projectId);
    try {
      await this.rpc.subscribe("kone.scratchpadsSubscribe", { projectId }, (values) => {
        for (const value of values) {
          const event = asObject(value);
          if (event.type !== "saved") continue;
          const scratchpadId = text(event.scratchpadId);
          if (!scratchpadId) continue;
          const writer = this.normalizeScratchpadWriter(event.writer);
          this.emit({
            ...this.baseEvent(`scratchpad:${projectId}`, writer?.provider),
            type: "scratchpad.updated",
            scratchpadId,
            projectPath,
            title: nonEmpty(event.title, "Scratchpad"),
            body: text(event.body),
            revision: Math.max(1, Number(event.revision) || 1),
            savedAt: this.numericMs(event.savedAt),
            writer,
          });
        }
      });
      this.scratchpadSubscriptions.add(projectId);
    } catch (error) {
      if (isKoneScratchpadsUnavailable(error)) {
        this.scratchpadsUnsupported = true;
        throw this.scratchpadsUnavailableError();
      }
      throw error;
    } finally {
      this.scratchpadSubscribing.delete(projectId);
    }
  }

  /** Server-owned project scratchpads. Stock T3 throws KONE_SCRATCHPADS_UNAVAILABLE
   * so the shell can keep its local compatibility store. */
  async scratchpadList(projectPath: string): Promise<Wire[]> {
    if (this.scratchpadsUnsupported) throw this.scratchpadsUnavailableError();
    const project = await this.scratchpadProject(projectPath, false);
    const projectId = text(project?.id);
    if (!projectId) {
      this.scratchpadPendingProjects.set(this.t3ProjectPath(projectPath), projectPath);
      return [];
    }
    await this.ensureScratchpadSubscription(projectId, projectPath);
    try {
      const records = asArray(await this.rpc.call("kone.scratchpadsList", { projectId }))
        .map((row) => this.normalizeScratchpad(row, projectPath))
        .filter((row) => row.id);
      for (const record of records) this.scratchpadProjectPaths.set(record.id, projectPath);
      return records;
    } catch (error) {
      if (isKoneScratchpadsUnavailable(error)) {
        this.scratchpadsUnsupported = true;
        throw this.scratchpadsUnavailableError();
      }
      throw error;
    }
  }

  async scratchpadSave(input: Wire): Promise<Wire | null> {
    if (this.scratchpadsUnsupported) throw this.scratchpadsUnavailableError();
    const projectPath = text(input.projectPath);
    const project = await this.scratchpadProject(projectPath, true);
    const projectId = text(project?.id);
    const scratchpadId = text(input.scratchpadId);
    if (!projectId || !scratchpadId) return null;
    await this.ensureScratchpadSubscription(projectId, projectPath);
    this.scratchpadProjectPaths.set(scratchpadId, projectPath);
    try {
      const result = asObject(await this.rpc.call("kone.scratchpadsSave", {
        scratchpadId,
        projectId,
        title: nonEmpty(input.title, "Scratchpad"),
        body: text(input.body),
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: Number(input.expectedRevision) || 0 }),
      }));
      if (typeof result.conflict === "number") return { conflict: result.conflict };
      if (typeof result.savedAt === "number" && typeof result.revision === "number") {
        return { savedAt: result.savedAt, revision: result.revision };
      }
      return null;
    } catch (error) {
      if (isKoneScratchpadsUnavailable(error)) {
        this.scratchpadsUnsupported = true;
        throw this.scratchpadsUnavailableError();
      }
      throw error;
    }
  }

  async scratchpadDelete(input: Wire): Promise<void> {
    if (this.scratchpadsUnsupported) throw this.scratchpadsUnavailableError();
    const projectPath = text(input.projectPath) || this.scratchpadProjectPaths.get(text(input.scratchpadId)) || "";
    if (!projectPath) return;
    const project = await this.scratchpadProject(projectPath, false);
    const projectId = text(project?.id);
    const scratchpadId = text(input.scratchpadId);
    if (!projectId || !scratchpadId) return;
    try {
      await this.rpc.call("kone.scratchpadsDelete", { scratchpadId, projectId });
    } catch (error) {
      if (isKoneScratchpadsUnavailable(error)) {
        this.scratchpadsUnsupported = true;
        throw this.scratchpadsUnavailableError();
      }
      throw error;
    }
  }

  private studioUnavailableError(): Error {
    return new Error(KONE_STUDIO_UNAVAILABLE);
  }

  private studioWidth(value: unknown): number {
    return Math.min(64, Math.max(0, Math.round(Number(value) || 0)));
  }

  private canonicalStudioPane(value: unknown): Wire | null {
    const row = asObject(value);
    const id = text(row.id).trim();
    const kind = text(row.kind);
    const rawAnchor = asObject(row.anchor);
    if (!id || id.length > 128 || text(rawAnchor.kind) !== kind) return null;
    const width = this.studioWidth(row.width);
    if (kind === "thread") {
      // Blank composer panes are client-local. Only a pane backed by a canonical
      // thread may roam into the server-owned plane.
      const threadId = text(rawAnchor.threadId).trim();
      if (!threadId) return null;
      const anchor: Wire = { kind: "thread", threadId };
      const sideChatSource = text(rawAnchor.sideChatSource).trim();
      if (sideChatSource) anchor.sideChatSource = sideChatSource;
      return { id, kind, anchor, width };
    }
    if (kind === "terminal") {
      // A terminal pane is a slot in the arrangement; live PTY restore hints are host-local.
      return { id, kind, anchor: { kind: "terminal" }, width };
    }
    if (kind === "scratchpad") {
      const scratchpadId = text(rawAnchor.scratchpadId).trim();
      return {
        id,
        kind,
        anchor: { kind: "scratchpad", scratchpadId: scratchpadId || null },
        width,
      };
    }
    return null;
  }

  private async canonicalStudioRows(layout: unknown): Promise<Wire[]> {
    await this.ensureShell();
    const rows: Wire[] = [];
    for (const rawRow of asArray(asObject(layout).rows)) {
      const row = asObject(rawRow);
      const projectPath = text(row.projectPath);
      if (!projectPath) continue;
      const panes = asArray(row.panes)
        .map((pane) => this.canonicalStudioPane(pane))
        .filter((pane) => pane !== null)
        .slice(0, 16);
      if (panes.length === 0) continue;
      const project = await this.ensureProject(projectPath);
      const projectId = text(project.id);
      if (!projectId) continue;
      rows.push({ projectId, panes });
      if (rows.length >= 200) break;
    }
    return rows;
  }

  private normalizeStudioPane(value: unknown): Wire | null {
    const row = asObject(value);
    const id = text(row.id).trim();
    const kind = text(row.kind);
    const rawAnchor = asObject(row.anchor);
    if (!id || text(rawAnchor.kind) !== kind) return null;
    const width = this.studioWidth(row.width);
    if (kind === "thread") {
      const threadId = text(rawAnchor.threadId).trim();
      if (!threadId) return null;
      const anchor: Wire = { kind: "thread", threadId };
      const sideChatSource = text(rawAnchor.sideChatSource).trim();
      if (sideChatSource) anchor.sideChatSource = sideChatSource;
      return { id, kind, anchor, width };
    }
    if (kind === "terminal") {
      return { id, kind, anchor: { kind: "terminal", terminalId: null }, width };
    }
    if (kind === "scratchpad") {
      const scratchpadId = text(rawAnchor.scratchpadId).trim();
      return {
        id,
        kind,
        anchor: { kind: "scratchpad", scratchpadId: scratchpadId || null },
        width,
      };
    }
    return null;
  }

  private normalizeStudioLayout(value: unknown): Wire {
    const layout = asObject(value);
    const rows: Wire[] = [];
    for (const rawRow of asArray(layout.rows)) {
      const row = asObject(rawRow);
      const projectId = text(row.projectId);
      const canonicalRoot = text(this.projects.get(projectId)?.workspaceRoot);
      if (!canonicalRoot) continue;
      const panes = asArray(row.panes)
        .map((pane) => this.normalizeStudioPane(pane))
        .filter((pane) => pane !== null);
      if (panes.length === 0) continue;
      rows.push({
        projectPath: this.koneProjectPath(canonicalRoot),
        panes,
        focusedId: null,
      });
    }
    return { version: 2, rows, focusedRow: null };
  }

  private studioLayoutRevision(value: unknown): number {
    return Math.max(0, Number(asObject(value).revision) || 0);
  }

  private async fetchStudioLayout(): Promise<Wire> {
    const result = await this.rpc.call("kone.studioGet", {});
    this.studioRevision = this.studioLayoutRevision(result);
    return this.normalizeStudioLayout(result);
  }

  private async ensureStudioSubscription(): Promise<void> {
    if (this.studioUnsupported) throw this.studioUnavailableError();
    if (this.studioSubscription) return await this.studioSubscription;
    this.studioSubscription = (async () => {
      await this.rpc.subscribe("kone.studioSubscribe", {}, (values) => {
        for (const value of values) {
          const event = asObject(value);
          const layoutValue = asObject(event.layout);
          const revision = this.studioLayoutRevision(layoutValue);
          this.studioRevision = revision;
          if (event.type !== "saved") continue;
          this.emit({
            ...this.baseEvent("studio"),
            type: "studio.updated",
            layout: this.normalizeStudioLayout(layoutValue),
            revision,
            savedAt: this.numericMs(event.savedAt),
            clientId: text(event.clientId) || null,
          });
        }
      });
    })().catch((error) => {
      this.studioSubscription = undefined;
      if (isKoneStudioUnavailable(error)) {
        this.studioUnsupported = true;
        throw this.studioUnavailableError();
      }
      throw error;
    });
    return await this.studioSubscription;
  }

  /** Server-owned roaming studio arrangement. Focus, zen, blank composer panes,
   * terminal restore hints, and strip feel remain client-local. Stock T3 throws
   * KONE_STUDIO_UNAVAILABLE so the shell can keep its local compatibility store. */
  async studioLoad(): Promise<Wire | null> {
    if (this.studioUnsupported) throw this.studioUnavailableError();
    await this.ensureShell();
    await this.ensureStudioSubscription();
    try {
      return await this.fetchStudioLayout();
    } catch (error) {
      if (isKoneStudioUnavailable(error)) {
        this.studioUnsupported = true;
        throw this.studioUnavailableError();
      }
      throw error;
    }
  }

  async studioSave(input: Wire): Promise<Wire | null> {
    if (this.studioUnsupported) throw this.studioUnavailableError();
    const rows = await this.canonicalStudioRows(input.layout);
    await this.ensureStudioSubscription();
    const clientId = text(input.clientId).trim();
    try {
      const result = asObject(await this.rpc.call("kone.studioSave", {
        rows,
        expectedRevision: this.studioRevision,
        ...(clientId ? { clientId } : {}),
      }));
      if (typeof result.conflict === "number") {
        this.studioRevision = result.conflict;
        const layout = await this.fetchStudioLayout();
        this.emit({
          ...this.baseEvent("studio"),
          type: "studio.updated",
          layout,
          revision: this.studioRevision,
          savedAt: Date.now(),
          clientId: null,
        });
        return null;
      }
      if (typeof result.savedAt === "number" && typeof result.revision === "number") {
        this.studioRevision = result.revision;
        return { savedAt: result.savedAt };
      }
      return null;
    } catch (error) {
      if (isKoneStudioUnavailable(error)) {
        this.studioUnsupported = true;
        throw this.studioUnavailableError();
      }
      throw error;
    }
  }

  /** The additive kone-server task list for a canonical thread. Stock T3
   * servers do not implement this namespace; kone-server distributions do. */
  /** kone's skill and plugin toggles roam through the additive server module.
   *  Reads and writes throw KONE_SKILL_SETTINGS_UNAVAILABLE against stock T3 so
   *  the shell keeps its local file-backed store. */
  /** Canonical per-provider settings for the fields T3's server owns: binaryPath
   *  and homePath (kone's homeDir) inside the driver config, enabled on the
   *  instance envelope. Keyed by kone provider kind — which matches T3's driver
   *  kind for every shared provider. The replay remapping deliberately does not
   *  apply: devReplay is a test fixture, never the user's codex configuration. */
  async providerSettingsRead(): Promise<Record<string, { binaryPath: string; homeDir: string; enabled: boolean; hiddenModels: string[]; env: { name: string; value: string }[] }>> {
    const settings = asObject(await this.rpc.call("server.getSettings", {}));
    const instances = asObject(settings.providerInstances);
    const out: Record<string, { binaryPath: string; homeDir: string; enabled: boolean; hiddenModels: string[]; env: { name: string; value: string }[] }> = {};
    for (const provider of ["codex", "claudeAgent", "cursor", "opencode", "antigravity"]) {
      const instance = asObject(instances[provider]);
      if (!text(instance.driver)) continue;
      const config = asObject(instance.config);
      // Canonical is authoritative for the trio in canonical mode: unset reads
      // as empty rather than falling through to the legacy store, because the
      // server — not the legacy store — decides what it launches.
      const modelPrefs = asObject(asObject(settings.providerModelPreferences)[provider]);
      out[provider] = {
        binaryPath: text(config.binaryPath).trim(),
        homeDir: text(config.homePath).trim(),
        enabled: instance.enabled !== false && config.enabled !== false,
        hiddenModels: asArray(modelPrefs.hiddenModels).map((entry) => text(entry)).filter((entry) => entry.length > 0),
        env: asArray(instance.environment)
          .map((variable) => {
            const row = asObject(variable);
            if (row.secret !== undefined && row.secret !== null) return null;
            const name = text(row.name);
            const value = text(row.value);
            return name ? { name, value } : null;
          })
          .filter((variable) => variable !== null),
      };
    }
    return out;
  }

  /** Writes the canonical trio for one provider through a read-modify-write
   *  upsert. `enabled` becomes the single instance-level source of truth: any
   *  stale driver-config copy is removed so the two cannot disagree. Missing
   *  instances are created with the driver kind equal to the instance id, which
   *  is how T3 hydration keys default instances. Throws when the server does
   *  not know the settings RPCs — the caller treats that as the stock-T3 fallback. */
  async providerSettingsPatch(provider: string, patch: Wire): Promise<void> {
    const settings = asObject(await this.rpc.call("server.getSettings", {}));
    const instances = asObject(settings.providerInstances);
    const existing = asObject(instances[provider]);
    const config = { ...asObject(existing.config) };
    if ("binaryPath" in patch) {
      const value = text(patch.binaryPath).trim();
      if (value) config.binaryPath = value;
      else delete config.binaryPath;
    }
    if ("homeDir" in patch) {
      const value = text(patch.homeDir).trim();
      if (value) config.homePath = value;
      else delete config.homePath;
    }
    const instance: Wire = {
      ...existing,
      driver: text(existing.driver) || provider,
      config,
    };
    if ("env" in patch) {
      // Entries backed by a secret reference encode an empty value beside the
      // reference; kone cannot read those values, so they survive the replace.
      const preserved = asArray(existing.environment).filter((variable) => {
        const row = asObject(variable);
        return text(row.name) && row.secret !== undefined && row.secret !== null;
      });
      const written = asArray(patch.env)
        .map((entry) => {
          const row = asObject(entry);
          const name = text(row.name).trim();
          const value = text(row.value);
          return name ? { name, value, sensitive: false } : null;
        })
        .filter((entry) => entry !== null);
      instance.environment = [...preserved, ...written];
    }
    if ("enabled" in patch) {
      instance.enabled = patch.enabled !== false;
      delete config.enabled;
    }
    // hiddenModels lives in the server-wide providerModelPreferences record rather
    // than the instance envelope. The patch replaces whole top-level keys, so the
    // record is read-modify-written as a unit and sibling instances survive.
    let settingsPatch: Wire = {};
    if ("hiddenModels" in patch) {
      const existingPrefs = asObject(settings.providerModelPreferences);
      const nextPrefs: Wire = { ...existingPrefs };
      const existingEntry = asObject(existingPrefs[provider]);
      const hiddenModels = asArray(patch.hiddenModels).map((entry) => text(entry)).filter((entry) => entry.length > 0);
      const modelOrder = asArray(existingEntry.modelOrder).map((entry) => text(entry));
      nextPrefs[provider] = { hiddenModels, modelOrder };
      settingsPatch = { providerModelPreferences: nextPrefs };
    }
    await this.rpc.call("server.updateSettings", {
      patch: settingsPatch,
      providerInstanceMutation: { operation: "upsert", instanceId: provider, instance },
    });
  }

  async skillsReadInternalSettings(): Promise<{ disabled: string[]; disabledPlugins: string[] }> {
    const settings = asObject(await this.rpc.call("kone.skillSettingsGet", {}));
    return {
      disabled: asArray(settings.disabled).map((entry) => text(entry)).filter((entry) => entry.length > 0),
      disabledPlugins: asArray(settings.disabledPlugins).map((entry) => text(entry)).filter((entry) => entry.length > 0),
    };
  }

  private async skillsWriteSettings(
    mutate: (current: { disabled: string[]; disabledPlugins: string[] }) => { disabled: string[]; disabledPlugins: string[] },
  ): Promise<{ disabled: string[]; disabledPlugins: string[] }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = asObject(await this.rpc.call("kone.skillSettingsGet", {}));
      const revision = typeof current.revision === "number" ? current.revision : 0;
      const next = mutate({
        disabled: asArray(current.disabled).map((entry) => text(entry)),
        disabledPlugins: asArray(current.disabledPlugins).map((entry) => text(entry)),
      });
      const result = asObject(await this.rpc.call("kone.skillSettingsSave", {
        disabled: next.disabled,
        disabledPlugins: next.disabledPlugins,
        expectedRevision: revision,
      }));
      if (typeof result.conflict === "number") continue;
      return next;
    }
    throw new Error("kone skill settings write conflicted twice");
  }

  async skillsWriteInternalSettings(patch: Wire): Promise<{ disabled: string[]; disabledPlugins: string[] }> {
    return await this.skillsWriteSettings((current) => ({
      disabled: Array.isArray(patch.disabled) ? patch.disabled.map((entry: unknown) => text(entry)) : current.disabled,
      disabledPlugins: Array.isArray(patch.disabledPlugins) ? patch.disabledPlugins.map((entry: unknown) => text(entry)) : current.disabledPlugins,
    }));
  }

  async skillsSetSkillInternalState(skill: Wire, enabled: boolean): Promise<{ disabled: string[]; disabledPlugins: string[] }> {
    const pathKey = text(skill.path).trim();
    const nameKey = text(skill.name).trim().toLowerCase();
    return await this.skillsWriteSettings((current) => {
      const next = new Set(current.disabled);
      if (enabled) {
        for (const entry of Array.from(next)) {
          const lower = entry.toLowerCase();
          if ((pathKey && lower === pathKey.toLowerCase()) || (nameKey && lower === nameKey)) next.delete(entry);
        }
      } else {
        next.add(pathKey || nameKey);
      }
      return { disabled: Array.from(next).filter((entry) => entry.length > 0), disabledPlugins: current.disabledPlugins };
    });
  }

  async skillsSetPluginInternalState(pluginIdOrDir: string, enabled: boolean): Promise<{ disabled: string[]; disabledPlugins: string[] }> {
    const key = pluginIdOrDir.trim();
    return await this.skillsWriteSettings((current) => {
      const next = new Set(current.disabledPlugins);
      if (enabled) {
        for (const entry of Array.from(next)) {
          if (entry.toLowerCase() === key.toLowerCase()) next.delete(entry);
        }
      } else {
        next.add(key);
      }
      return { disabled: current.disabled, disabledPlugins: Array.from(next).filter((entry) => entry.length > 0) };
    });
  }

  async taskList(threadId: string): Promise<Wire | null> {
    await this.ensureTaskListSubscription(threadId);
    return this.canonicalTaskList(await this.rpc.call("kone.tasksGet", { threadId }), threadId);
  }

  async queuedTurns(threadId: string): Promise<Wire[]> {
    return t3QueuedTurnRows(await this.projection(threadId));
  }

  private async queuedRun(threadId: string, queueId: string): Promise<Wire | undefined> {
    const projection = await this.projection(threadId);
    return asArray(projection.runs).find((run) => text(run.id) === queueId && text(run.status) === "queued");
  }

  async cancelQueuedTurn(threadId: string, queueId: string): Promise<boolean> {
    if (!await this.queuedRun(threadId, queueId)) return false;
    await this.dispatchSimple("queued-run.cancel", { threadId, runId: queueId });
    return true;
  }

  async reorderQueuedTurns(threadId: string, queueIds: string[]): Promise<boolean> {
    const rows = await this.queuedTurns(threadId);
    const active = new Set(rows.map((row) => text(row.queueId)));
    const seen = new Set<string>();
    const head: string[] = [];
    for (const queueId of queueIds) {
      if (!active.has(queueId) || seen.has(queueId)) continue;
      seen.add(queueId);
      head.push(queueId);
    }
    if (head.length === 0) return false;
    const finalOrder = [...head, ...rows.map((row) => text(row.queueId)).filter((queueId) => !seen.has(queueId))];
    for (let index = finalOrder.length - 1; index >= 0; index -= 1) {
      await this.dispatchSimple("queued-run.reorder", {
        threadId,
        runId: finalOrder[index],
        beforeRunId: finalOrder[index + 1] ?? null,
      });
    }
    return true;
  }

  async editQueuedTurn(threadId: string, queueId: string, patch: Wire): Promise<boolean> {
    const run = await this.queuedRun(threadId, queueId);
    if (!run) return false;
    const payload: Wire = {
      threadId,
      runId: queueId,
      text: text(patch.input),
    };
    if (patch.attachments !== undefined) payload.attachments = asArray(patch.attachments);
    const touchesSelection = patch.model !== undefined || patch.effort !== undefined
      || patch.serviceTier !== undefined || patch.contextWindow !== undefined;
    if (touchesSelection) {
      const options = asArray(run.modelSelection?.options).filter((option) => {
        const id = text(option.id);
        if ((id === "effort" || id === "reasoningEffort") && patch.effort !== undefined) return false;
        if (id === "serviceTier" && patch.serviceTier !== undefined) return false;
        if (id === "contextWindow" && patch.contextWindow !== undefined) return false;
        return true;
      });
      const addOption = (id: string, value: unknown): void => {
        if (typeof value === "string" && value) options.push({ id, value });
      };
      addOption("effort", patch.effort);
      addOption("serviceTier", patch.serviceTier);
      addOption("contextWindow", patch.contextWindow);
      const model = typeof patch.model === "string" && patch.model ? patch.model : text(run.modelSelection?.model);
      if (model) {
        payload.modelSelection = {
          instanceId: text(run.modelSelection?.instanceId, text(run.providerInstanceId)),
          model,
          options,
        };
      }
    }
    await this.dispatchSimple("queued-run.edit", payload);
    return true;
  }

  async sendQueuedTurnNow(threadId: string, queueId: string): Promise<boolean> {
    const projection = await this.projection(threadId);
    const queued = asArray(projection.runs).find((run) => text(run.id) === queueId && text(run.status) === "queued");
    if (!queued) return false;
    const active = asArray(projection.runs).find((run) => LIVE_RUN_STATUSES.has(text(run.status)));
    if (active) {
      await this.dispatchSimple("queued-message.promote-to-steer", {
        threadId,
        queuedRunId: queueId,
        targetRunId: text(active.id),
      });
    } else {
      await this.dispatchSimple("queued-run.start", { threadId, runId: queueId });
    }
    return true;
  }

  private itemAskKind(item: Wire): string {
    const kind = text(item.requestKind);
    if (kind === "command" || kind === "file-read" || kind === "file-change" || kind === "permission") return kind;
    return "tool";
  }

  private emitPendingRuntimeRequests(threadId: string, projection: Wire): void {
    const pending = new Set(
      asArray(projection.runtimeRequests)
        .filter((request) => text(request.status) === "pending")
        .map((request) => text(request.id))
        .filter(Boolean),
    );
    if (pending.size === 0) return;
    const provider = this.providerForThread(asObject(projection.thread));
    const source = asArray(projection.visibleTurnItems).length > 0
      ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
      : asArray(projection.turnItems);
    for (const item of source) {
      if (!pending.has(text(item.requestId))) continue;
      if (text(item.type) !== "approval_request" && text(item.type) !== "user_input_request") continue;
      this.handleTurnItem(threadId, item, provider, true);
    }
  }

  private handleThreadValue(threadId: string, value: Wire): void {
    if (value?.kind === "snapshot") {
      const projection = asObject(value.projection);
      this.threadHistory.set(threadId, {
        cursor: text(value.historyCursor) || null,
        hasMore: value.hasMoreHistory === true,
      });
      this.upsertThread(asObject(projection.thread));
      const messages = this.messageMap(threadId);
      for (const message of asArray(projection.messages)) {
        if (text(message.id)) messages.set(text(message.id), message);
      }
      // Seed queued-run tracking without replaying queued events: reopening an
      // already-queued thread must still recognize later cancellation/promotion.
      for (const run of asArray(projection.runs)) {
        if (text(run.status) !== "queued" || !text(run.id)) continue;
        this.runMap(threadId).set(text(run.id), "queued");
        this.orderingMap(threadId).set(text(run.id), {
          position: Number(run.queuePosition) || 0,
          ordinal: Number(run.ordinal) || 0,
        });
      }
      const projectionItems = asArray(projection.visibleTurnItems).length > 0
        ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
        : asArray(projection.turnItems);
      for (const item of projectionItems) {
        if (text(item.type) === "subagent" && text(item.subagentId) && text(item.id)) {
          this.subagentParentMap(threadId).set(text(item.subagentId), text(item.id));
        }
      }
      this.reconcileStartedRuns(threadId, projection);
      this.emitPendingRuntimeRequests(threadId, projection);
      return;
    }
    if (value?.kind !== "event") return;
    const previousKey = this.canonicalEventKey;
    this.canonicalEventKey = typeof value.sequence === "number" ? `${threadId}:${value.sequence}` : undefined;
    try {
      const event = asObject(value.event);
      const type = text(event.type);
      const payload = asObject(event.payload);
      const provider = this.providerForThread({ providerInstanceId: payload.providerInstanceId ?? this.threadMeta(threadId).providerInstanceId });
      if (type === "run.created" || type === "run.updated") {
        this.handleRunEvent(threadId, payload, provider);
        return;
      }
      if (type === "message.updated") {
        if (text(payload.id)) this.messageMap(threadId).set(text(payload.id), payload);
        this.handleQueuedMessageUpdate(threadId, payload, provider);
        return;
      }
      if (type === "turn-item.updated") {
        this.handleTurnItem(threadId, payload, provider);
        return;
      }
      if (type === "subagent.updated") {
        this.handleSubagentEvent(threadId, payload, provider);
        return;
      }
      if (type === "runtime-request.updated") {
        this.handleRuntimeRequest(threadId, payload, provider);
        return;
      }
      if (type === "provider-thread.updated") {
        const usage = asObject(payload.contextUsage);
        if (usage.usedTokens !== undefined) {
          this.emit({
            ...this.baseEvent(threadId, provider),
            type: "thread.token-usage.updated",
            usage: {
              contextUsed: Number(usage.usedTokens) || 0,
              ...(usage.maxTokens !== undefined ? { contextWindow: Number(usage.maxTokens) || 0 } : {}),
              ...(usage.inputTokens !== undefined ? { input: Number(usage.inputTokens) || 0 } : {}),
              ...(usage.outputTokens !== undefined ? { output: Number(usage.outputTokens) || 0 } : {}),
              ...(usage.totalProcessedTokens !== undefined ? { total: Number(usage.totalProcessedTokens) || 0 } : {}),
              ...(usage.cachedInputTokens !== undefined ? { cacheReadTokens: Number(usage.cachedInputTokens) || 0 } : {}),
              ...(usage.compactsAutomatically !== undefined ? { compactsAutomatically: usage.compactsAutomatically === true } : {}),
            },
          });
        }
        return;
      }
      if (type === "thread.updated") {
        this.upsertThread(payload);
        if (text(payload.title)) {
          this.emit({ ...this.baseEvent(threadId, provider), type: "thread.title.updated", title: text(payload.title) });
        }
      }
    } finally {
      this.canonicalEventKey = previousKey;
    }
  }

  private subagentParentMap(threadId: string): Map<string, string> {
    let map = this.subagentParentItems.get(threadId);
    if (!map) {
      map = new Map();
      this.subagentParentItems.set(threadId, map);
    }
    return map;
  }

  private runMap(threadId: string): Map<string, string> {
    let map = this.runStates.get(threadId);
    if (!map) {
      map = new Map();
      this.runStates.set(threadId, map);
    }
    return map;
  }

  private orderingMap(threadId: string): Map<string, { position: number; ordinal: number }> {
    let ordering = this.runOrdering.get(threadId);
    if (!ordering) {
      ordering = new Map();
      this.runOrdering.set(threadId, ordering);
    }
    return ordering;
  }

  private queuedOrder(threadId: string): string[] {
    const states = this.runMap(threadId);
    return [...states.entries()]
      .filter(([, status]) => status === "queued")
      .sort(([leftId], [rightId]) => {
        const left = this.orderingMap(threadId).get(leftId);
        const right = this.orderingMap(threadId).get(rightId);
        return (left?.position ?? left?.ordinal ?? 0) - (right?.position ?? right?.ordinal ?? 0)
          || (left?.ordinal ?? 0) - (right?.ordinal ?? 0);
      })
      .map(([runId]) => runId);
  }

  private queuedRow(threadId: string, run: Wire): Wire | undefined {
    const message = this.messageMap(threadId).get(text(run.userMessageId));
    return t3QueuedTurnRows({ runs: [run], messages: message ? [message] : [] })[0];
  }

  private handleQueuedMessageUpdate(threadId: string, message: Wire, provider: ProviderKind): void {
    const runId = text(message.runId);
    if (!runId || this.runMap(threadId).get(runId) !== "queued") return;
    const row = this.queuedRow(threadId, { id: runId, threadId, userMessageId: text(message.id), status: "queued" });
    if (!row?.input) return;
    this.emit({
      ...this.baseEvent(threadId, provider),
      type: "turn.queued-updated",
      queueId: runId,
      state: "queued",
      attemptCount: 0,
      input: row.input,
      ...(row.attachments ? { attachments: row.attachments } : {}),
    });
  }

  private handleRunEvent(threadId: string, run: Wire, provider: ProviderKind): void {
    const runId = text(run.id);
    if (!runId) return;
    const states = this.runMap(threadId);
    const previous = states.get(runId);
    const status = text(run.status);
    states.set(runId, status);
    this.orderingMap(threadId).set(runId, {
      position: Number(run.queuePosition) || 0,
      ordinal: Number(run.ordinal) || 0,
    });
    const base = this.baseEvent(threadId, provider);
    if (status === "queued" && previous !== "queued") {
      const row = this.queuedRow(threadId, run);
      this.emit({
        ...base,
        type: "turn.queued",
        queueId: runId,
        userBlockId: text(run.userMessageId, runId),
        dispatchMode: run.steerWhenReadyRunId ? "steer" : "queue",
        position: Math.max(1, this.queuedOrder(threadId).indexOf(runId) + 1),
        ...(row?.sender ? { sender: row.sender } : {}),
        ...(row?.input ? { input: row.input } : {}),
        ...(row?.attachments ? { attachmentsJson: JSON.stringify(row.attachments) } : {}),
        ...(row?.model ? { model: row.model } : {}),
        ...(row?.effort ? { effort: row.effort } : {}),
        order: this.queuedOrder(threadId),
      });
      return;
    }
    if (previous === "queued" && status === "queued") {
      this.emit({ ...base, type: "turn.queued-reordered", queueIds: this.queuedOrder(threadId) });
    }
    if (previous === "queued" && status !== "queued") {
      if (status === "cancelled") {
        this.emit({ ...base, type: "turn.queued-cancelled", queueId: runId, reason: "user" });
      } else {
        this.emit({ ...base, type: "turn.promoted", queueId: runId, turnId: runId });
      }
    }
    if (LIVE_RUN_STATUSES.has(status) && !this.startedRuns.has(runId)) {
      this.startedRuns.add(runId);
      this.emit({ ...base, type: "session.state.changed", state: "running" });
      this.emit({ ...base, type: "turn.started", turnId: runId });
      return;
    }
    if (status === "completed") {
      if (this.settledRuns.has(runId)) return;
      this.settledRuns.add(runId);
      this.emit({ ...base, type: "turn.completed", turnId: runId });
      this.emit({ ...base, type: "session.state.changed", state: "ready" });
      return;
    }
    if (status === "failed" || status === "interrupted" || status === "cancelled" || status === "rolled_back") {
      if (this.settledRuns.has(runId)) return;
      this.settledRuns.add(runId);
      this.emit({
        ...base,
        type: "turn.aborted",
        turnId: runId,
        reason: status === "failed" || status === "rolled_back" ? "failed" : "interrupted",
        ...(text(run.error) ? { message: text(run.error) } : {}),
      });
      this.emit({ ...base, type: "session.state.changed", state: status === "failed" ? "error" : "ready" });
    }
  }

  private reconcileStartedRuns(threadId: string, projection: Wire): void {
    const provider = this.providerForThread(asObject(projection.thread));
    const pendingRequests = new Set(
      asArray(projection.runtimeRequests)
        .filter((request) => text(request.status) === "pending")
        .map((request) => text(request.id))
        .filter(Boolean),
    );
    const source = (asArray(projection.visibleTurnItems).length > 0
      ? asArray(projection.visibleTurnItems).map((visible) => visible.item ?? visible)
      : asArray(projection.turnItems))
      .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0));
    const runs = asArray(projection.runs);
    let reconciledSettled = false;
    for (const run of runs) {
      const runId = text(run.id);
      const status = text(run.status);
      if (!runId || !this.startedRuns.has(runId) || this.settledRuns.has(runId)) continue;
      if (status !== "completed" && status !== "failed" && status !== "interrupted" && status !== "cancelled" && status !== "rolled_back") continue;
      reconciledSettled = true;
      for (const item of source.filter((candidate) => text(candidate.runId) === runId)) {
        const requestId = text(item.requestId);
        const isRequest = text(item.type) === "approval_request" || text(item.type) === "user_input_request";
        if (isRequest && requestId && !pendingRequests.has(requestId)) continue;
        this.handleTurnItem(threadId, item, provider);
      }
      this.handleRunEvent(threadId, run, provider);
    }
    if (!reconciledSettled) return;
    for (const request of asArray(projection.runtimeRequests)) {
      const requestId = text(request.id);
      if (!requestId || text(request.status) === "pending") continue;
      const wasEmitted = text(request.kind) === "user_input"
        ? this.emittedUserInputs.has(requestId)
        : this.emittedApprovals.has(requestId);
      if (wasEmitted) this.handleRuntimeRequest(threadId, request, provider);
    }
    const active = runs.find((run) => LIVE_RUN_STATUSES.has(text(run.status)));
    if (active) this.handleRunEvent(threadId, active, provider);
  }

  private handleTurnItem(threadId: string, item: Wire, provider: ProviderKind, forceReplay = false): void {
    const runId = text(item.runId);
    const base = { ...this.baseEvent(threadId, provider), turnId: runId };
    if (text(item.type) === "approval_request" && text(item.requestId)) {
      const requestId = text(item.requestId);
      if (forceReplay || !this.emittedApprovals.has(requestId)) {
        this.emittedApprovals.add(requestId);
        this.emit({
          ...base,
          type: "approval.requested",
          requestId,
          approval: {
            kind: this.itemAskKind(item),
            title: text(item.prompt) || text(item.title) || text(item.input) || "Approval requested",
            ...(text(item.reason) ? { detail: text(item.reason) } : {}),
          },
        });
      }
      return;
    }
    if (text(item.type) === "user_input_request" && text(item.requestId)) {
      const requestId = text(item.requestId);
      if (forceReplay || !this.emittedUserInputs.has(requestId)) {
        this.emittedUserInputs.add(requestId);
        this.emit({
          ...base,
          type: "user-input.requested",
          requestId,
          questions: asArray(item.questions).map((question) => ({
            id: text(question.id),
            header: text(question.header),
            question: text(question.question),
            options: asArray(question.options).map((option) => ({
              label: text(option.label),
              ...(text(option.description) ? { description: text(option.description) } : {}),
            })),
            ...(question.multiSelect === true ? { multiSelect: true } : {}),
            fixedChoice: question.allowCustomAnswer === false,
          })),
        });
      }
      return;
    }
    if (text(item.type) === "compaction") {
      this.emit({
        ...this.baseEvent(threadId, provider),
        type: "thread.state.changed",
        state: "compacted",
        beforeTokens: item.beforeTokenCount ?? null,
        afterTokens: item.afterTokenCount ?? null,
      });
      return;
    }
    if (text(item.type) === "subagent" && text(item.subagentId) && text(item.id)) {
      this.subagentParentMap(threadId).set(text(item.subagentId), text(item.id));
    }
    if (t3InternalPreparationItem(item)) return;
    const runtime = t3RuntimeItem(item);
    if (!runtime || !runId) return;
    const itemNodeId = text(item.nodeId);
    const nestedSubagentId = text(item.type) === "subagent" || !this.subagentParentMap(threadId).has(itemNodeId) ? "" : itemNodeId;
    const status = t3ItemStatus(item.status);
    this.emit({
      ...base,
      type: status === "completed" || status === "failed" ? "item.completed" : item.status === "running" ? "item.updated" : "item.started",
      item: runtime,
      ...(nestedSubagentId ? { subagentToolUseId: nestedSubagentId } : {}),
    });
  }

  private handleSubagentEvent(threadId: string, record: Wire, provider: ProviderKind): void {
    const subagentId = text(record.subagentId) || text(record.id);
    const runId = text(record.runId);
    if (!subagentId || !runId) return;
    const parentItemId = this.subagentParentMap(threadId).get(subagentId);
    const snapshot = t3SubagentSnapshot(record, parentItemId);
    void this.subscribeChildThread(threadId, record).catch(() => undefined);
    const key = `${threadId}:${subagentId}`;
    const terminal = snapshot.status === "completed" || snapshot.status === "failed" || snapshot.status === "stopped";
    const type = terminal ? "subagent.completed" : this.announcedSubagents.has(key) ? "subagent.updated" : "subagent.started";
    this.announcedSubagents.add(key);
    this.emit({
      ...this.baseEvent(threadId, provider),
      type,
      turnId: runId,
      subagent: snapshot,
    });
  }

  private handleRuntimeRequest(threadId: string, request: Wire, provider: ProviderKind): void {
    const status = text(request.status);
    if (status === "pending") return;
    const requestId = text(request.id);
    if (!requestId) return;
    const base = this.baseEvent(threadId, provider);
    if (text(request.kind) === "user_input") {
      this.emit({ ...base, type: "user-input.resolved", requestId, answers: asObject(request.answers) });
      return;
    }
    const decision = text(request.decision);
    this.emit({
      ...base,
      type: "approval.resolved",
      requestId,
      decision: decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways"
        ? decision === "accept" ? "allow-once" : "allow-always"
        : decision === "cancel" ? "reject-and-stop" : "reject-once",
    });
  }
}
