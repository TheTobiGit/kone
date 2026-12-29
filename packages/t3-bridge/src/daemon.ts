// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread, anti-slop/require-safety-comment-for-type-assertion
// The wire boundary is intentionally structural: T3's contracts are versioned
// independently, and this daemon validates the fields it consumes as it reads them.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { Database } from "bun:sqlite";
import {
  canonicalT3Provider,
  t3InstanceForProvider,
  t3ProviderSurface,
  t3ReasoningDescriptor,
  type T3BridgeProviderKind as ProviderKind,
} from "@kone/t3-client/providerSurface";
import { t3CompactionRecords, t3InternalPreparationItem, t3ItemStatus, t3ProjectionBlocks, t3RuntimeItem, t3SubagentSnapshot } from "@kone/t3-client/threadSurface";
import { createRequire } from "node:module";
import { t3QueuedTurnRows } from "@kone/t3-client/queueSurface";
import { t3TurnTraces } from "@kone/t3-client/traceSurface";
import { t3WorkspaceStep, t3WorktreeSetupSnapshot } from "@kone/t3-client/worktreeSurface";
import { t3PendingGate, t3SpawnedChildrenPage, t3SpawnedThread, t3SpawnedThreadMeta } from "@kone/t3-client/spawnSurface";


type Wire = any;

// agent-core is a workspace dependency, but compiling its whole source tree through this
// package's narrower Bun types exposes unrelated fetch-type drift. Keep the export writer
// runtime-linked here while the daemon's public wire remains structural.
const writeThreadExport = createRequire(import.meta.url)("@kone/agent-core/threadExport").exportThread as (
  store: never,
  threadId: string,
  format: string,
  filePath: string,
) => Wire;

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

type BridgeOptions = {
  t3HttpUrl: string;
  t3Token: string;
  bridgeToken: string;
  replayAsCodex: boolean;
  projectAliases?: Record<string, string>;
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

// Mirrors the local conversation store's FTS input handling: quoted spans stay
// phrases and every other indexed token becomes an ANDed term. SQLite itself
// tokenizes the unquoted input so Unicode normalization and emoji/punctuation
// handling exactly match the index instead of drifting behind a copied regex.
const toFtsQuery = (db: Database, rawQuery: string): string | null => {
  const quoted = (token: string): string => `"${token.replace(/"/g, `""`)}"`;
  const clauses: string[] = [];
  const phrasePattern = /"([^"]*)"/g;
  const phrases: string[] = [];
  for (;;) {
    const match = phrasePattern.exec(rawQuery);
    if (!match) break;
    const words = match[1] ?? "";
    if (words.trim().length > 0) phrases.push(words);
  }
  const withoutPhrases = rawQuery.replace(/"[^"]*"/g, " ");
  db.prepare("INSERT INTO query_fts_tokens (text) VALUES (?)").run(withoutPhrases);
  const terms = new Set(
    asArray(db.prepare("SELECT term FROM query_fts_vocab").all()).map((row) => text(row.term)).filter(Boolean),
  );
  for (const phrase of phrases) clauses.push(quoted(phrase));
  for (const term of terms) clauses.push(quoted(term));
  return clauses.length > 0 ? clauses.join(" AND ") : null;
};

class T3RpcClient {
  private socket: WebSocket | undefined;
  private opening: Promise<void> | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private nextId = 1;
  private readonly subscriptions = new Map<
    string | number,
    { tag: string; payload: Wire; onValues: (values: Wire[]) => void }
  >();
  private readonly pending = new Map<
    string | number,
    {
      resolve: (value: Wire) => void;
      reject: (error: Error) => void;
      onChunk?: (values: Wire[]) => void;
    }
  >();

  constructor(
    private readonly httpUrl: string,
    private readonly token: string,
  ) {}

  private wsUrl(): string {
    const url = new URL(this.httpUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/ws";
    url.search = "orchestrationProtocol=2";
    return url.toString();
  }

  async connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.opening) return this.opening;
    this.opening = new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.wsUrl(), {
        headers: { authorization: `Bearer ${this.token}` },
      });
      this.socket = socket;
      const settleOpen = () => {
        resolve();
      };
      const settleError = (error: Error) => {
        socket.off("open", settleOpen);
        reject(error);
      };
      socket.once("open", settleOpen);
      socket.on("error", settleError);
      socket.on("message", (data) => this.handleMessage(data.toString()));
      socket.on("close", () => {
        socket.off("error", settleError);
        const error = new Error("T3 websocket closed");
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
        if (this.socket === socket) this.socket = undefined;
        this.opening = undefined;
        if (this.subscriptions.size > 0) this.scheduleReconnect();
      });
    });
    try {
      await this.opening;
    } finally {
      this.opening = undefined;
    }
    for (const [id, subscription] of this.subscriptions) {
      this.sendSubscription(id, subscription, false);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.socket) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch((error: unknown) => {
        console.error("[kone-t3] upstream websocket reconnect failed:", error instanceof Error ? error.message : String(error));
        this.scheduleReconnect();
      });
    }, 1000);
  }

  private handleMessage(raw: string): void {
    let message: Wire;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?._tag === "Ping") {
      this.socket?.send(JSON.stringify({ _tag: "Pong" }));
      return;
    }
    const requestId = message?.requestId;
    if (requestId === undefined || requestId === null) return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    if (message._tag === "Chunk") {
      const values = asArray(message.values);
      entry.onChunk?.(values);
      this.socket?.send(JSON.stringify({ _tag: "Ack", requestId }));
      return;
    }
    if (message._tag !== "Exit") return;
    this.pending.delete(requestId);
    const exit = asObject(message.exit);
    if (exit._tag === "Success") {
      entry.resolve(exit.value);
    } else {
      entry.reject(new Error(`T3 RPC failed: ${JSON.stringify(exit).slice(0, 1000)}`));
    }
  }

  async call(tag: string, payload: Wire): Promise<Wire> {
    await this.connect();
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket?.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  private sendSubscription(
    id: string | number,
    subscription: { tag: string; payload: Wire; onValues: (values: Wire[]) => void },
    initial: boolean,
  ): void {
    const payload = initial || typeof subscription.payload !== "object" || subscription.payload === null
      ? subscription.payload
      : { ...subscription.payload };
    if (!initial && typeof payload === "object" && payload !== null) delete payload.afterSequence;
    this.pending.set(id, {
      resolve: () => {},
      reject: (error) => console.error(`[kone-t3] subscription ${subscription.tag} failed:`, error.message),
      onChunk: subscription.onValues,
    });
    this.socket?.send(JSON.stringify({ _tag: "Request", id, tag: subscription.tag, payload, headers: [] }));
  }

  async subscribe(
    tag: string,
    payload: Wire,
    onValues: (values: Wire[]) => void,
  ): Promise<number | string> {
    await this.connect();
    const id = this.nextId++;
    const subscription = { tag, payload, onValues };
    this.subscriptions.set(id, subscription);
    this.sendSubscription(id, subscription, true);
    return id;
  }
}

class KoneT3Backend {
  private configCache: { at: number; value: Wire } | undefined;
  private shellStarted = false;
  private shellReady!: Promise<void>;
  private resolveShellReady!: () => void;
  private readonly projects = new Map<string, Wire>();
  private readonly projectsByRoot = new Map<string, Wire>();
  private readonly shellThreads = new Map<string, Wire>();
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
  private readonly cancellingWorkspaces = new Set<string>();
  private canonicalEventKey: string | undefined;
  private readonly emitEvent: (event: Wire) => void;

  constructor(
    private readonly rpc: T3RpcClient,
    private readonly options: BridgeOptions,
    emit: (event: Wire) => void,
  ) {
    this.emitEvent = (event) => {
      emit(this.canonicalEventKey ? { ...event, t3EventKey: this.canonicalEventKey } : event);
    };
    this.shellReady = new Promise((resolve) => {
      this.resolveShellReady = resolve;
    });
  }

  private canonicalProvider(instanceId: unknown): ProviderKind | undefined {
    return canonicalT3Provider(instanceId, this.options.replayAsCodex);
  }

  private instanceForProvider(provider: ProviderKind): string {
    return t3InstanceForProvider(provider, this.options.replayAsCodex);
  }

  private reasoningDescriptor(descriptors: Wire[]): Wire | undefined {
    return t3ReasoningDescriptor(descriptors);
  }

  private async config(force = false): Promise<Wire> {
    if (!force && this.configCache && Date.now() - this.configCache.at < 5_000) {
      return this.configCache.value;
    }
    const value = await this.rpc.call("server.getConfig", {});
    this.configCache = { at: Date.now(), value };
    return value;
  }

  private modelDescriptor(instanceId: string, slug: string): Wire | undefined {
    const provider = asArray(this.configCache?.value?.providers).find((entry) => text(entry.instanceId) === instanceId);
    return asArray(provider?.models).find((model) => text(model.slug) === slug);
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

  private async ensureShell(): Promise<void> {
    if (!this.shellStarted) {
      this.shellStarted = true;
      await this.rpc.subscribe(
        "orchestration.subscribeShell",
        { eventLogId: "unknown", requestCompletionMarker: true },
        (values) => {
          for (const value of values) this.handleShellValue(value);
        },
      );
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
    const existing = this.projects.get(id) ?? {};
    const merged = { ...existing, ...project };
    this.projects.set(id, merged);
    const root = text(merged.workspaceRoot);
    if (root) this.projectsByRoot.set(root, merged);
  }

  private upsertThread(thread: Wire): void {
    const id = text(thread.id);
    if (!id) return;
    this.shellThreads.set(id, { ...this.shellThreads.get(id), ...thread });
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

  private async ensureProject(inputProjectPath: string): Promise<Wire> {
    await this.ensureShell();
    const projectPath = this.t3ProjectPath(inputProjectPath);
    const existing = this.projectsByRoot.get(projectPath);
    if (existing) return existing;
    const project = await this.rpc.call("projects.mutate", {
      type: "project.create",
      commandId: randomUUID(),
      projectId: randomUUID(),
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

  private async maybeProjection(threadId: string): Promise<Wire | null> {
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
    this.emitEvent({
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

  private async startSession(input: Wire): Promise<Wire> {
    await this.config();
    const threadId = nonEmpty(input.threadId, randomUUID());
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
    this.emitEvent({ ...this.baseEvent(threadId, session.provider), type: "session.started" });
    this.emitEvent({ ...this.baseEvent(threadId, session.provider), type: "session.state.changed", state: status });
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
        id: nonEmpty(attachment.id, randomUUID()),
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

  private async linkThreadPullRequest(threadId: string, link: Wire): Promise<Wire> {
    const projection = await this.maybeProjection(threadId);
    if (!projection) return { ok: false, reason: "unknown" };
    const url = text(link.url);
    const parsed = url.match(/(?:github\.com|gitlab\.com)[/:]([^/:]+\/[^/]+?)(?:\.git)?\/(?:pull|merge_requests)\/(\d+)/i);
    const repository = text(link.repository) || text(parsed?.[1]);
    const number = Number(link.number) || Number(parsed?.[2]) || 0;
    if (!repository || !Number.isInteger(number) || number <= 0 || !url) return { ok: false, reason: "invalid" };
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: randomUUID(),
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

  private async unlinkThreadPullRequest(threadId: string): Promise<boolean> {
    const projection = await this.maybeProjection(threadId);
    if (!projection?.thread?.linkedPullRequest) return false;
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: randomUUID(),
      threadId,
      linkedPullRequest: null,
    });
    return true;
  }

  private async threadPullRequestLink(threadId: string): Promise<Wire | null> {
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

  private async setThreadSelection(threadId: string, input: Wire): Promise<void> {
    await this.config();
    const projection = await this.maybeProjection(threadId);
    if (!projection) return;
    const session = this.rememberSession(threadId, input, projection);
    if (text(input.mode)) {
      const runtimeMode = this.runtimeMode(input.mode);
      if (text(projection.thread?.runtimeMode) !== runtimeMode) {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.runtime-mode.set",
          commandId: randomUUID(),
          threadId,
          runtimeMode,
        });
      }
    }
    if (text(input.model) || text(input.effort) || text(input.serviceTier) || text(input.contextWindow)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.model-selection.set",
        commandId: randomUUID(),
        threadId,
        modelSelection: this.modelSelection(session, input),
      });
    }
  }

  private async sendTurn(input: Wire): Promise<Wire> {
    await this.config();
    const threadId = nonEmpty(input.threadId, "");
    if (!threadId) throw new Error("sendTurn requires threadId");
    const existingBefore = await this.maybeProjection(threadId);
    const session = this.rememberSession(threadId, input, existingBefore);

    const messageId = nonEmpty(input.userBlockId, randomUUID());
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
          commandId: randomUUID(),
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
          this.emitEvent({ ...base, type: "session.state.changed", state: "running" });
          this.emitEvent({ ...base, type: "turn.started", turnId: runId });
        }
      }
    } else {
      const desiredRuntimeMode = this.runtimeMode(input.mode ?? session.mode);
      if (text(this.threadMeta(threadId).runtimeMode) !== desiredRuntimeMode) {
        await this.rpc.call("orchestration.dispatchCommand", {
          type: "thread.runtime-mode.set",
          commandId: randomUUID(),
          threadId,
          runtimeMode: desiredRuntimeMode,
        });
      }
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: randomUUID(),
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
    this.emitEvent({ ...base, type: "thread.worktree.setup", snapshot });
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
        this.emitEvent({ ...event, error: text(stage.detail) || text(snapshot.error) || "Workspace setup failed" });
      } else if (status !== "running" && text(stage.detail)) {
        this.emitEvent({ ...event, note: text(stage.detail) });
      } else {
        this.emitEvent(event);
      }
    }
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

  private cancelWorkspaceWhenActive(threadId: string): void {
    if (this.cancellingWorkspaces.has(threadId)) return;
    this.cancellingWorkspaces.add(threadId);
    void (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const result = await this.rpc.call("worktreeSetup.cancel", { threadId });
          if (result?.cancelled === true) return;
        } catch {
          // The upstream reconnect path owns connection failures; cancellation remains best-effort.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })().finally(() => this.cancellingWorkspaces.delete(threadId));
  }

  private async moveThreadToWorktree(threadId: string, branch?: string): Promise<Wire> {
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
          commandId: randomUUID(),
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

  private activeRun(projection: Wire): Wire | undefined {
    return asArray(projection?.runs).find((run) => LIVE_RUN_STATUSES.has(text(run.status)));
  }

  private async stop(threadId: string): Promise<void> {
    await this.dispatchSimple("thread.stop", {
      threadId,
      reason: "user",
      stopDelegatedTasks: false,
    });
  }

  private async stopChain(threadId: string): Promise<string[]> {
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

  private async stopSubagent(threadId: string, toolUseId: string): Promise<void> {
    const projection = await this.rpc.call("orchestration.getThreadProjection", {
      threadId,
      fields: ["subagents"],
    });
    const subagent = asArray(projection.subagents).find((candidate) => text(candidate.id) === toolUseId);
    const runId = text(subagent?.runId);
    if (!runId) throw new Error(`Unknown active subagent ${toolUseId}`);
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "subagent.stop",
      commandId: randomUUID(),
      threadId,
      runId,
      subagentId: toolUseId,
    });
  }

  private async steerSubagent(_threadId: string, toolUseId: string, _message: string): Promise<void> {
    throw new Error(`Canonical T3 cannot steer subagent ${toolUseId} yet`);
  }

  private async interrupt(threadId: string): Promise<void> {
    const projection = await this.projection(threadId);
    const run = this.activeRun(projection) ?? asArray(projection?.runs).find((candidate) => text(candidate.status) === "queued");
    if (!run) return;
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "run.interrupt",
      commandId: randomUUID(),
      threadId,
      runId: run.id,
      reason: "Stopped in kone",
    });
  }

  private async respond(threadId: string, requestId: string, decision: string): Promise<void> {
    const mapped = decision === "allow-once"
      ? "accept"
      : decision === "allow-always"
        ? "acceptForSession"
        : decision === "reject-and-stop"
          ? "cancel"
          : "decline";
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "runtime-request.respond",
      commandId: randomUUID(),
      threadId,
      requestId,
      decision: mapped,
      createdBy: "user",
      creationSource: "web",
    });
  }

  private async respondUserInput(threadId: string, requestId: string, answers: Wire, attachments?: Wire): Promise<Wire> {
    await this.rpc.call("orchestration.dispatchCommand", {
      type: "runtime-request.respond",
      commandId: randomUUID(),
      threadId,
      requestId,
      answers,
      attachmentsByQuestionId: attachments,
      createdBy: "user",
      creationSource: "web",
    });
    return { ok: true };
  }

  private async createSideChat(input: Wire): Promise<Wire> {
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
      commandId: randomUUID(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: randomUUID(),
        threadId,
        runtimeMode: this.runtimeMode(target.mode),
      });
    }
    this.emitEvent({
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

  private async createHandoff(input: Wire): Promise<Wire> {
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
      commandId: randomUUID(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: randomUUID(),
        threadId,
        runtimeMode: this.runtimeMode(target.mode),
      });
    }
    this.emitEvent({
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

  private async renameThread(threadId: string, title: string): Promise<boolean> {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("renameThread requires a non-empty title");
    const projection = await this.projection(threadId);
    if (text(projection.thread?.title) === trimmed) return false;
    await this.dispatchSimple("thread.metadata.update", { threadId, title: trimmed });
    return true;
  }

  private async regenerateThreadTitle(threadId: string): Promise<Wire> {
    const initial = await this.maybeProjection(threadId);
    if (!initial) return { ok: false, reason: "unknown" };
    if (initial.thread?.titleRenamed === true) return { ok: false, reason: "manual_title" };
    if (!asArray(initial.messages).some((message) => text(message.role) === "user")) {
      return { ok: false, reason: "empty" };
    }
    const commandId = randomUUID();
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

  private async handIn(input: Wire): Promise<Wire> {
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
      commandId: randomUUID(),
      threadId,
      modelSelection: selection,
    });
    if (text(target.mode)) {
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set",
        commandId: randomUUID(),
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

  private async handInsForThread(threadId: string): Promise<Wire[]> {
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

  private async forkThreadAtBlock(input: Wire, continuationSettings?: Wire): Promise<Wire> {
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
        commandId: randomUUID(),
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

  private async rewindConversationOnly(input: Wire): Promise<Wire> {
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

  private async continuationsFromSource(sourceThreadId: string): Promise<Wire[]> {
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

  private async compactThread(threadId: string): Promise<Wire> {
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
      const messageId = randomUUID();
      await this.rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: randomUUID(),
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

  private async attachmentUrl(attachmentId: string): Promise<string | null> {
    const mint = await this.rpc.call("assets.createUrl", {
      resource: { _tag: "attachment", attachmentId, disposition: "attachment" },
    });
    const relativeUrl = text(mint.relativeUrl);
    return relativeUrl ? new URL(relativeUrl, this.options.t3HttpUrl).toString() : null;
  }

  private attachmentCacheDir(): string {
    return path.join(homedir(), ".cache", "kone", "t3-attachments");
  }

  private attachmentCachePrefix(attachmentId: string): string {
    return attachmentId.replace(/[^a-zA-Z0-9._-]/g, "_") + ".";
  }

  private attachmentExtension(mimeType: string): string {
    if (mimeType === "image/png") return "png";
    if (mimeType === "image/jpeg") return "jpg";
    if (mimeType === "image/gif") return "gif";
    if (mimeType === "image/webp") return "webp";
    if (mimeType === "image/svg+xml") return "svg";
    if (mimeType === "application/pdf") return "pdf";
    if (mimeType.startsWith("text/html")) return "html";
    if (mimeType.startsWith("text/")) return "txt";
    return "bin";
  }

  private async cachedAttachmentPath(attachmentId: string): Promise<string | null> {
    const prefix = this.attachmentCachePrefix(attachmentId);
    try {
      const names = await readdir(this.attachmentCacheDir());
      const name = names.find((candidate) => candidate.startsWith(prefix));
      return name ? path.join(this.attachmentCacheDir(), name) : null;
    } catch {
      return null;
    }
  }

  private async attachmentPath(attachmentId: string): Promise<string | null> {
    const existing = await this.cachedAttachmentPath(attachmentId);
    if (existing) return existing;
    const url = await this.attachmentUrl(attachmentId);
    if (!url) return null;
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const dir = this.attachmentCacheDir();
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, this.attachmentCachePrefix(attachmentId) + this.attachmentExtension(mimeType));
    await writeFile(filePath, bytes);
    return filePath;
  }

  private async showAttachment(attachmentId: string): Promise<boolean> {
    const filePath = await this.attachmentPath(attachmentId);
    if (!filePath) return false;
    const command = process.platform === "darwin"
      ? ["open", "-R", filePath]
      : process.platform === "win32"
        ? ["explorer", "/select,", filePath]
        : ["xdg-open", path.dirname(filePath)];
    try {
      const child = spawn(command[0]!, command.slice(1), { stdio: "ignore" });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  private async readVisualSource(attachmentId: string): Promise<string | null> {
    const url = await this.attachmentUrl(attachmentId);
    if (!url) return null;
    const response = await fetch(url);
    if (!response.ok) return null;
    return await response.text();
  }

  private async uploadAttachment(input: Wire): Promise<Wire> {
    const bytes = Buffer.from(text(input.data), "base64");
    const mimeType = nonEmpty(input.mimeType, "application/octet-stream");
    const type = mimeType.startsWith("image/") ? "image" : "file";
    const mint = await this.rpc.call("attachments.createUploadUrl", {
      type,
      name: nonEmpty(input.name, type === "image" ? "image" : "file"),
      mimeType,
      sizeBytes: bytes.byteLength,
    });
    const url = new URL(text(mint.relativeUrl), this.options.t3HttpUrl).toString();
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

  private async dispatchSimple(type: string, payload: Wire): Promise<Wire> {
    return await this.rpc.call("orchestration.dispatchCommand", {
      type,
      commandId: randomUUID(),
      ...payload,
    });
  }

  private async visitThread(threadId: string, at: number): Promise<void> {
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
        // kone's local history store treats a visit to a not-yet-created thread
        // as a no-op. T3 launches are eventually visible, so give a brand-new
        // thread a brief bounded chance to appear before applying that rule.
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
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
      ]);
      if (this.spawnedEventRows.get(threadId) === fingerprint) return;
      const existed = this.spawnedEventRows.has(threadId);
      this.spawnedEventRows.set(threadId, fingerprint);
      this.emitEvent({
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

  private async turnCheckpoints(threadId: string): Promise<Wire[]> {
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

  private async previewTurnCheckpoint(_threadId: string, _turnId: string): Promise<Wire> {
    return {
      ok: false,
      reason: "failed",
      detail: "Files-only checkpoint restore is not available through canonical T3 checkpoints yet.",
    };
  }

  private async revertTurnCheckpoint(_threadId: string, _turnId: string, _force?: boolean): Promise<Wire> {
    return {
      ok: false,
      reason: "failed",
      detail: "Files-only checkpoint restore is not available through canonical T3 checkpoints yet.",
    };
  }

  private async spawnChildren(threadId: string): Promise<Wire[]> {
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
    rows.sort((left, right) => left.createdAt - right.createdAt || text(left.threadId).localeCompare(text(right.threadId)));
    return rows;
  }

  private async spawnChildrenPage(threadId: string, options: Wire = {}): Promise<Wire> {
    const items: Wire[] = [];
    for (const shell of await this.subagentShells(threadId)) {
      const projectPath = this.koneProjectPath(this.projectPathFor(shell.projectId));
      const meta = t3SpawnedThreadMeta(shell, projectPath, this.options.replayAsCodex);
      if (meta) items.push(meta);
    }
    return t3SpawnedChildrenPage(items, options);
  }

  private async historyList(projectPath: string, options?: Wire): Promise<Wire[]> {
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
    return rows;
  }

  private searchEntries(projection: Wire): Wire[] {
    const entries: Wire[] = [];
    for (const block of t3ProjectionBlocks(projection)) {
      if (text(block.role) === "user") {
        if (!text(block.text)) continue;
        entries.push({
          entryKind: "block",
          blockId: text(block.id),
          turnId: null,
          itemId: null,
          at: block.at,
          text: text(block.text),
        });
        continue;
      }
      const collectItems = (items: Wire[]): void => {
        for (const item of items) {
          const parts = [
            text(item.text),
            text(item.name),
            text(item.detail),
            ...asArray(item.tasks).map((task) => text(task.content)),
          ].filter(Boolean);
          if (parts.length > 0) {
            entries.push({
              entryKind: "item",
              blockId: text(block.id),
              turnId: text(block.turnId),
              itemId: text(item.itemId),
              at: block.at,
              text: parts.join("\n"),
            });
          }
          collectItems(asArray(item.subagent?.items));
        }
      };
      collectItems(asArray(block.items));
    }
    return entries;
  }

  private async searchConversations(query: string, options?: Wire): Promise<Wire[]> {
    await this.ensureShell();
    const scoped = text(options?.threadId);
    const threadIds = [...this.shellThreads.keys()].filter((threadId) => !scoped || threadId === scoped);
    const db = new Database(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE query_fts_tokens USING fts5(text)");
      db.exec("CREATE VIRTUAL TABLE query_fts_vocab USING fts5vocab(query_fts_tokens, row)");
      const ftsQuery = toFtsQuery(db, query);
      if (!ftsQuery) return [];
      db.exec(`CREATE VIRTUAL TABLE conversation_fts USING fts5(
        thread_id UNINDEXED,
        entry_kind UNINDEXED,
        block_id UNINDEXED,
        turn_id UNINDEXED,
        item_id UNINDEXED,
        at UNINDEXED,
        text
      )`);
      const insert = db.prepare("INSERT INTO conversation_fts (thread_id, entry_kind, block_id, turn_id, item_id, at, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const threadId of threadIds) {
        const projection = await this.maybeProjection(threadId);
        if (!projection) continue;
        for (const entry of this.searchEntries(projection)) {
          insert.run(threadId, entry.entryKind, entry.blockId, entry.turnId, entry.itemId, entry.at, entry.text);
        }
      }
      const limit = Math.min(100, Math.max(1, Number(options?.limit) || 20));
      const offset = Math.max(0, Number(options?.offset) || 0);
      const rows = db.prepare(`SELECT thread_id, entry_kind, block_id, turn_id, item_id, at,
          snippet(conversation_fts, 6, '<mark>', '</mark>', '…', 24) AS snippet,
          bm25(conversation_fts) AS rank
        FROM conversation_fts
        WHERE conversation_fts MATCH ?
        ORDER BY rank LIMIT ? OFFSET ?`).all(ftsQuery, limit, offset);
      return asArray(rows).map((row) => ({
        threadId: text(row.thread_id),
        entryKind: text(row.entry_kind) === "block" ? "block" : "item",
        blockId: row.block_id ?? null,
        turnId: row.turn_id ?? null,
        itemId: row.item_id ?? null,
        at: Number(row.at) || 0,
        snippet: text(row.snippet),
        rank: Number(row.rank) || 0,
      }));
    } finally {
      db.close();
    }
  }

  private async hydrateSubagentTranscripts(blocks: Wire[], projection: Wire, depth = 0, seen = new Set<string>()): Promise<void> {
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

  private async storedThread(threadId: string): Promise<Wire | null> {
    const projection = await this.maybeProjection(threadId);
    if (!projection) return null;
    this.emitPendingRuntimeRequests(threadId, projection);
    await this.subscribeThread(threadId);
    await this.ensureShell();
    const shell = this.threadMeta(threadId);
    const mergedThread = { ...shell, ...asObject(projection.thread) };
    const meta = this.metaFromT3(mergedThread);
    const blocks = t3ProjectionBlocks(projection);
    await this.hydrateSubagentTranscripts(blocks, projection);
    return { ...meta, blocks };
  }

  private async threadPage(threadId: string, options?: Wire): Promise<Wire | null> {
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


  private async exportCanonicalThread(threadId: string, format: string, filePath: string): Promise<Wire> {
    const stored = await this.storedThread(threadId).catch(() => null);
    const blocks = asArray(stored?.blocks);
    const { blocks: _blocks, ...meta } = asObject(stored);
    const compactions = stored ? await this.compactions(threadId).catch(() => []) : [];
    const usage = stored
      ? (await this.turnTraces(threadId).catch(() => [])).map((row: Wire) => ({ ...row, usageSessionId: null }))
      : [];
    const store = {
      threadExists: () => stored !== null,
      threadMeta: () => (stored ? meta : null),
      loadThreadPage: (_threadId: string, options?: Wire) => {
        if (!stored) return null;
        const limit = Math.max(1, Number(options?.limit) || 50);
        const end = options?.cursor ? Math.max(0, Number(options.cursor) || blocks.length) : blocks.length;
        const start = Math.max(0, end - limit);
        return {
          threadId,
          meta,
          blocks: blocks.slice(start, end),
          nextCursor: start > 0 ? String(start) : null,
          hasMore: start > 0,
        };
      },
      listCompactions: () => compactions,
      listTurnUsage: () => usage,
    };
    return writeThreadExport(store as never, threadId, format, filePath);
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
    const url = new URL(
      `/api/orchestration/threads/${encodeURIComponent(threadId)}/history?cursor=${encodeURIComponent(cursor)}`,
      this.options.t3HttpUrl,
    );
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${this.options.t3Token}`,
        "x-t3-orchestration-protocol": "2",
      },
    });
    if (!response.ok) throw new Error(`T3 thread history failed (${response.status})`);
    return await response.json();
  }

  private async compactions(threadId: string): Promise<Wire[]> {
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
          this.emitEvent({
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
          this.emitEvent({ ...this.baseEvent(threadId, provider), type: "thread.title.updated", title: text(payload.title) });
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
    this.emitEvent({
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
      this.emitEvent({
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
      this.emitEvent({ ...base, type: "turn.queued-reordered", queueIds: this.queuedOrder(threadId) });
    }
    if (previous === "queued" && status !== "queued") {
      if (status === "cancelled") {
        this.emitEvent({ ...base, type: "turn.queued-cancelled", queueId: runId, reason: "user" });
      } else {
        this.emitEvent({ ...base, type: "turn.promoted", queueId: runId, turnId: runId });
      }
    }
    if (LIVE_RUN_STATUSES.has(status) && !this.startedRuns.has(runId)) {
      this.startedRuns.add(runId);
      this.emitEvent({ ...base, type: "session.state.changed", state: "running" });
      this.emitEvent({ ...base, type: "turn.started", turnId: runId });
      return;
    }
    if (status === "completed") {
      if (this.settledRuns.has(runId)) return;
      this.settledRuns.add(runId);
      this.emitEvent({ ...base, type: "turn.completed", turnId: runId });
      this.emitEvent({ ...base, type: "session.state.changed", state: "ready" });
      return;
    }
    if (status === "failed" || status === "interrupted" || status === "cancelled" || status === "rolled_back") {
      if (this.settledRuns.has(runId)) return;
      this.settledRuns.add(runId);
      this.emitEvent({
        ...base,
        type: "turn.aborted",
        turnId: runId,
        reason: status === "failed" || status === "rolled_back" ? "failed" : "interrupted",
        ...(text(run.error) ? { message: text(run.error) } : {}),
      });
      this.emitEvent({ ...base, type: "session.state.changed", state: status === "failed" ? "error" : "ready" });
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
        this.emitEvent({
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
        this.emitEvent({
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
      this.emitEvent({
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
    this.emitEvent({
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
    this.emitEvent({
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
      this.emitEvent({ ...base, type: "user-input.resolved", requestId, answers: asObject(request.answers) });
      return;
    }
    const decision = text(request.decision);
    this.emitEvent({
      ...base,
      type: "approval.resolved",
      requestId,
      decision: decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways"
        ? decision === "accept" ? "allow-once" : "allow-always"
        : decision === "cancel" ? "reject-and-stop" : "reject-once",
    });
  }

  async call(method: string, args: Wire[]): Promise<Wire> {
    switch (method) {
      case "agent.surface": {
        const config = await this.config();
        const surface = t3ProviderSurface(config, this.options.replayAsCodex);
        return { version: 1, savedAt: Date.now(), statuses: surface.statuses, models: surface.models };
      }
      case "agent.discover":
        return t3ProviderSurface(await this.config(true), this.options.replayAsCodex).statuses;
      case "agent.models": {
        const config = await this.config(true);
        return t3ProviderSurface(config, this.options.replayAsCodex).models[text(args[0])] ?? [];
      }
      case "agent.warm":
        await this.config(true);
        return null;
      case "agent.startSession":
        return await this.startSession(asObject(args[0]));
      case "agent.sendTurn":
        return await this.sendTurn(asObject(args[0]));
      case "agent.steerTurn":
        return await this.sendTurn({ ...asObject(args[0]), dispatchMode: "steer" });
      case "agent.stopSubagent":
        return await this.stopSubagent(String(args[0]), String(args[1]));
      case "agent.steerSubagent":
        return await this.steerSubagent(String(args[0]), String(args[1]), String(args[2]));
      case "agent.interrupt":
        await this.interrupt(text(args[0]));
        return null;
      case "agent.stop":
        await this.stop(text(args[0]));
        return null;
      case "agent.stopChain":
        return await this.stopChain(text(args[0]));
      case "agent.stopSession":
        await this.interrupt(text(args[0]));
        return null;
      case "agent.worktreeSetup":
        return await this.worktreeSetup(text(args[0]));
      case "agent.moveThreadToWorktree":
        return await this.moveThreadToWorktree(text(args[0]), text(args[1]) || undefined);
      case "agent.cancelWorkspace":
        this.cancelWorkspaceWhenActive(text(args[0]));
        return null;
      case "agent.respond":
        await this.respond(text(args[0]), text(args[1]), text(args[2]));
        return null;
      case "agent.respondUserInput":
        return await this.respondUserInput(text(args[0]), text(args[1]), asObject(args[2]), args[3]);
      case "agent.linkThreadPullRequest":
        return await this.linkThreadPullRequest(text(args[0]), asObject(args[1]));
      case "agent.unlinkThreadPullRequest":
        return await this.unlinkThreadPullRequest(text(args[0]));
      case "agent.threadPullRequestLink":
        return await this.threadPullRequestLink(text(args[0]));
      case "agent.setThreadSelection":
        await this.setThreadSelection(text(args[0]), asObject(args[1]));
        return null;
      case "agent.createSideChat":
        return await this.createSideChat(asObject(args[0]));
      case "agent.regenerateThreadTitle":
        return await this.regenerateThreadTitle(text(args[0]));
      case "agent.renameThread":
        return await this.renameThread(text(args[0]), text(args[1]));
      case "agent.handIn":
        return await this.handIn(asObject(args[0]));
      case "agent.forkThreadAtBlock":
        return await this.forkThreadAtBlock(asObject(args[0]));
      case "agent.rewindConversationOnly":
        return await this.rewindConversationOnly(asObject(args[0]));
      case "agent.createHandoff":
        return await this.createHandoff(asObject(args[0]));
      case "agent.compactThread":
        return await this.compactThread(text(args[0]));
      case "agent.uploadAttachment":
        return await this.uploadAttachment(asObject(args[0]));
      case "agent.discardAttachment":
        await this.rpc.call("attachments.delete", { attachmentId: text(args[1]) });
        return true;
      case "agent.getAttachmentUrl":
        return await this.attachmentUrl(text(args[0]));
      case "agent.getAttachmentPath":
        return await this.attachmentPath(text(args[0]));
      case "agent.readVisualSource":
        return await this.readVisualSource(text(args[0]));
      case "agent.showAttachmentInFolder":
        return await this.showAttachment(text(args[0]));
      case "agent.queuedTurns":
        return await this.queuedTurns(text(args[0]));
      case "agent.cancelQueuedTurn":
        return await this.cancelQueuedTurn(text(args[0]), text(args[1]));
      case "agent.reorderQueuedTurns":
        return await this.reorderQueuedTurns(text(args[0]), asArray(args[1]).map((value) => text(value)));
      case "agent.editQueuedTurn":
        return await this.editQueuedTurn(text(args[0]), text(args[1]), asObject(args[2]));
      case "agent.sendQueuedTurnNow":
        return await this.sendQueuedTurnNow(text(args[0]), text(args[1]));
      case "agent.turnCheckpoints":
        return await this.turnCheckpoints(text(args[0]));
      case "agent.previewTurnCheckpoint":
        return await this.previewTurnCheckpoint(text(args[0]), text(args[1]));
      case "agent.revertTurnCheckpoint":
        return await this.revertTurnCheckpoint(text(args[0]), text(args[1]), args[2] === true);
      case "agent.spawnChildren":
        return await this.spawnChildren(text(args[0]));
      case "agent.spawnChildrenPage":
        return await this.spawnChildrenPage(text(args[0]), asObject(args[1]));
      case "agent.exportThread":
        return await this.exportCanonicalThread(text(args[0]), text(args[1]), text(args[2]));
      case "agent.history.list":
        return await this.historyList(text(args[0]), asObject(args[1]));
      case "agent.history.latest": {
        const rows = await this.historyList(text(args[0]));
        return rows[0] ?? null;
      }
      case "agent.history.thread":
        return await this.storedThread(text(args[0]));
      case "agent.history.threadPage":
        return await this.threadPage(text(args[0]), asObject(args[1]));
      case "agent.history.handInsForThread":
        return await this.handInsForThread(text(args[0]));
      case "agent.history.continuationsFromSource":
        return await this.continuationsFromSource(text(args[0]));
      case "agent.history.compactions":
        return await this.compactions(text(args[0]));
      case "agent.history.turnTraces":
        return await this.turnTraces(text(args[0]));
      case "agent.history.search":
        return await this.searchConversations(text(args[0]), asObject(args[1]));
      case "agent.history.archive":
        await this.dispatchSimple(args[1] === true ? "thread.archive" : "thread.unarchive", { threadId: text(args[0]) });
        return { ok: true, threadIds: [text(args[0])] };
      case "agent.history.remove":
        await this.dispatchSimple("thread.delete", { threadId: text(args[0]) });
        return null;
      case "agent.history.setPinned":
        await this.dispatchSimple(args[1] === true ? "thread.pin" : "thread.unpin", { threadId: text(args[0]), ...(args[1] === true ? { orderKey: "kone" } : {}) });
        return null;
      case "agent.history.setDone":
        await this.dispatchSimple(args[1] === true ? "thread.settle" : "thread.unsettle", { threadId: text(args[0]), ...(args[1] === false ? { reason: "user" } : {}) });
        return null;
      case "agent.history.setVisited":
        await this.visitThread(text(args[0]), Number(args[1]) || Date.now());
        return null;
      default:
        throw new Error(`Unknown T3 bridge method ${method}`);
    }
  }
}

const readBody = async (request: IncomingMessage): Promise<string> =>
  await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length > 100 * 1024 * 1024) request.destroy(new Error("request too large"));
    });
    request.on("end", () => resolve(Buffer.concat(chunks, length).toString("utf8")));
    request.on("error", reject);
  });

const corsOrigin = (origin: string | undefined): string | undefined => {
  if (!origin) return undefined;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" ? origin : undefined;
  } catch {
    return undefined;
  }
};

const writeJson = (response: ServerResponse, status: number, value: Wire, origin?: string): void => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const allowedOrigin = corsOrigin(origin);
  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers.vary = "origin";
  }
  response.writeHead(status, headers);
  response.end(JSON.stringify(value));
};

export function startT3KoneBridge(options: BridgeOptions & { port: number; host: string }): void {
  const rpc = new T3RpcClient(options.t3HttpUrl, options.t3Token);
  const listeners = new Set<WebSocket>();
  const emit = (event: Wire) => {
    const frame = JSON.stringify({ type: "event", event });
    for (const socket of listeners) {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    }
  };
  const backend = new KoneT3Backend(rpc, options, emit);

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (url.pathname === "/health") {
        writeJson(response, 200, { ok: true }, request.headers.origin);
        return;
      }
      if (url.pathname === "/call" && request.method === "OPTIONS") {
        const allowedOrigin = corsOrigin(request.headers.origin);
        if (!allowedOrigin) {
          writeJson(response, 403, { error: "forbidden origin" });
          return;
        }
        response.writeHead(204, {
          "access-control-allow-origin": allowedOrigin,
          "access-control-allow-headers": "authorization,content-type",
          "access-control-allow-methods": "POST,OPTIONS",
          "access-control-max-age": "600",
          vary: "origin",
        });
        response.end();
        return;
      }
      if (url.pathname !== "/call" || request.method !== "POST") {
        writeJson(response, 404, { error: "not found" }, request.headers.origin);
        return;
      }
      if (request.headers.authorization !== `Bearer ${options.bridgeToken}`) {
        writeJson(response, 401, { error: "unauthorized" }, request.headers.origin);
        return;
      }
      try {
        const body = JSON.parse(await readBody(request));
        const result = await backend.call(text(body.method), asArray(body.args));
        writeJson(response, 200, { ok: true, result: result === undefined ? null : result }, request.headers.origin);
      } catch (error) {
        writeJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }, request.headers.origin);
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    if (url.pathname !== "/events" || url.searchParams.get("token") !== options.bridgeToken) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      listeners.add(ws);
      ws.on("close", () => listeners.delete(ws));
      ws.send(JSON.stringify({ type: "ready" }));
    });
  });

  server.listen(options.port, options.host, () => {
    console.log(`[kone-t3] bridge listening on http://${options.host}:${options.port}`);
  });
}

const env = process.env;
const token = env.KONE_T3_TOKEN ?? env.T3CODE_DEV_AUTH_TOKEN;
const bridgeToken = env.KONE_T3_BRIDGE_TOKEN;
if (!token) {
  console.error("KONE_T3_TOKEN (or T3CODE_DEV_AUTH_TOKEN) is required");
  process.exit(1);
}
if (!bridgeToken) {
  console.error("KONE_T3_BRIDGE_TOKEN is required");
  process.exit(1);
}
let projectAliases: Record<string, string> | undefined;
if (env.KONE_T3_PROJECT_ALIASES) {
  try {
    const parsed = JSON.parse(env.KONE_T3_PROJECT_ALIASES);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      projectAliases = Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
    }
  } catch {
    console.error("KONE_T3_PROJECT_ALIASES must be a JSON object");
    process.exit(1);
  }
}

startT3KoneBridge({
  t3HttpUrl: env.KONE_T3_URL ?? "http://127.0.0.1:13773",
  t3Token: token,
  bridgeToken,
  replayAsCodex: env.KONE_T3_REPLAY === "1",
  ...(projectAliases ? { projectAliases } : {}),
  port: Number(env.KONE_T3_BRIDGE_PORT ?? 4319),
  host: env.KONE_T3_BRIDGE_HOST ?? "127.0.0.1",
});
