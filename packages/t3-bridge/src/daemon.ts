// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread, anti-slop/require-safety-comment-for-type-assertion
// The wire boundary is intentionally structural: T3's contracts are versioned
// independently, and this daemon validates the fields it consumes as it reads them.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { Database } from "bun:sqlite";
import { t3ProviderSurface } from "@kone/t3-client/providerSurface";
import { t3ProjectionBlocks } from "@kone/t3-client/threadSurface";
import { createRequire } from "node:module";
import { T3KoneBackend } from "@kone/t3-client/koneBackend";


type Wire = any;

// agent-core is a workspace dependency, but compiling its whole source tree through this
// package's narrower Bun types exposes unrelated fetch-type drift. Keep the export writer
// runtime-linked here while the daemon's public wire remains structural.
const writeThreadExport = createRequire(import.meta.url)("./threadExport.ts").exportThread as (
  store: never,
  threadId: string,
  format: string,
  filePath: string,
) => Wire;

type BridgeOptions = {
  t3HttpUrl: string;
  t3Token: string;
  bridgeToken: string;
  replayAsCodex: boolean;
  projectAliases?: Record<string, string>;
};

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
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

class KoneT3Backend extends T3KoneBackend {
  private async inventoryScanNormalized(input: string | string[] | null): Promise<Wire> {
    // Legacy clients pass the project path bare; canonical wants the input object.
    const paths =
      typeof input === "string" && input !== ""
        ? [input]
        : Array.isArray(input)
          ? input.filter((p): p is string => typeof p === "string")
          : [];
    return await this.inventoryScan({ projectPaths: paths });
  }

  private readonly cancellingWorkspaces = new Set<string>();

  constructor(
    rpc: T3RpcClient,
    options: BridgeOptions,
    emit: (event: Wire) => void,
  ) {
    super(rpc, {
      ...options,
      httpBaseUrl: options.t3HttpUrl,
      authorizedFetch: async (path) => await fetch(new URL(path, options.t3HttpUrl), {
        headers: {
          authorization: `Bearer ${options.t3Token}`,
          "x-t3-orchestration-protocol": "2",
        },
      }),
    });
    this.onEvent(emit);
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

  /** Canonical clone is project-centric: starting one creates the canonical project,
   * so a repo cloned in kone is a real T3 project everywhere, phone included. */
  private readonly cloneInFlight = new Map<string, string>();

  private async gitClone(url: string, dest: string): Promise<{ root: string; name: string } | null> {
    const tail = url.replace(/\/+$/, "").split("/").pop() ?? "repository";
    const title = tail.replace(/\.git$/, "") || "repository";
    const projectId = crypto.randomUUID();
    this.cloneInFlight.set("active", projectId);
    try {
      const snapshot = await this.cloneAndWait(
        {
          projectId,
          title,
          createdAt: new Date().toISOString(),
          remoteUrl: url,
          destinationPath: dest,
        },
        () => {},
      );
      // SAFETY: canonical projectClone snapshots carry destinationPath per the contracts.
      const snap = snapshot as { destinationPath?: string };
      return {
        root: snap.destinationPath ?? dest,
        name: title,
      };
    } finally {
      this.cloneInFlight.delete("active");
    }
  }

  private async gitCancelClone(): Promise<void> {
    const projectId = this.cloneInFlight.get("active");
    if (!projectId) return;
    await this.projectCloneCancel(projectId).catch(() => {});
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
      case "agent.getProjectScript":
        return await this.getProjectScript(text(args[0]), text(args[1]) as "setup" | "settle");
      case "agent.setProjectScript":
        return await this.setProjectScript(text(args[0]), text(args[1]) as "setup" | "settle", args[2] === null ? null : text(args[2]));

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
      case "agent.usage.report":
        return await this.usageReport(asObject(args[0]));
      case "agent.quota.detect":
        return await this.detectQuota(text(args[0]) as never);
      case "agent.quota.fetch":
        return await this.fetchQuota(text(args[0]) as never, asObject(args[1]));
      case "agent.skills.listInvokable":
        return await this.listInvokableSkills(text(args[0]) as never, args[1] === null ? null : text(args[1]));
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
      case "agent.visualDocumentUrl":
        return await this.visualDocumentUrl(text(args[0]), text(args[1]));
      case "jev.route":
        return await this.jevRoute(asObject(args[0]));
      case "jev.status":
        return await this.jevStatus();
      case "inventory.scan":
        return await this.inventoryScanNormalized(args[0]);
      case "fs.home":
        return await this.serverHomeDirectory();
      case "agent.showAttachmentInFolder":
        return await this.showAttachment(text(args[0]));
      case "roster.hydrate":
        return await this.rosterHydrate(asObject(args[0]));
      case "roster.create":
        return await this.rosterCreate(asObject(args[0]));
      case "roster.update":
        return await this.rosterUpdate(asObject(args[0]));
      case "roster.delete":
        return await this.rosterDelete(asObject(args[0]));
      case "roster.duplicate":
        return await this.rosterDuplicate(asObject(args[0]));
      case "roster.team":
        return await this.rosterTeam(asObject(args[0]));
      case "roster.addToTeam":
        return await this.rosterAddToTeam(asObject(args[0]));
      case "roster.removeFromTeam":
        await this.rosterRemoveFromTeam(asObject(args[0]));
        return null;
      case "roster.bind":
        return await this.rosterBind(asObject(args[0]));
      case "roster.carry":
        return await this.rosterCarry(asObject(args[0]));
      case "roster.select":
        await this.rosterSelect(asObject(args[0]));
        return null;
      case "presets.list":
        return await this.presetsList();
      case "presets.create":
        return await this.presetsCreate(asObject(args[0]));
      case "presets.update":
        return await this.presetsUpdate(asObject(args[0]));
      case "presets.delete":
        return await this.presetsDelete(asObject(args[0]));
      case "presets.nativeList":
        return await this.presetsNativeList();
      case "presets.nativeConfig":
        return await this.presetsNativeConfig(asObject(args[0]));
      case "presets.modelPreferences":
        return await this.presetsModelPreferences();
      case "presets.saveModelPreferences":
        return await this.presetsSaveModelPreferences(asObject(args[0]));
      case "agent.inboxList":
        return await this.inboxList(text(args[0]));
      case "agent.inboxHistory":
        return await this.inboxHistory(text(args[0]), Number(args[1]) || 20);
      case "agent.boardsList":
        return await this.boardsList(text(args[0]));
      case "scratchpad.list":
        return await this.scratchpadList(text(asObject(args[0]).projectPath));
      case "scratchpad.save":
        return await this.scratchpadSave(asObject(args[0]));
      case "scratchpad.delete":
        await this.scratchpadDelete(asObject(args[0]));
        return null;
      case "agent.providerSettings.read":
        return await this.providerSettingsRead();
      case "agent.providerSettings.patch":
        await this.providerSettingsPatch(text(args[0]), asObject(args[1]));
        return { ok: true };
      case "fs.listEntries":
        return await this.projectListEntries(asObject(args[0]));
      case "fs.readFile":
        return await this.projectReadFile(asObject(args[0]));
      case "fs.writeFile":
        return await this.projectWriteFile(asObject(args[0]));
      case "agent.refreshProviders":
        return await this.serverRefreshProviders(asObject(args[0]));
      case "agent.providerConfig":
        return await this.serverConfig();
      case "agent.providerUpdate":
        return await this.serverUpdateProvider(asObject(args[0]));
      case "agent.skills.internalRead":
        return await this.skillsReadInternalSettings();
      case "agent.skills.internalWrite":
        return await this.skillsWriteInternalSettings(asObject(args[0]));
      case "agent.skills.setSkill":
        return await this.skillsSetSkillInternalState(asObject(args[0]), args[1] === true);
      case "agent.skills.setPlugin":
        return await this.skillsSetPluginInternalState(text(args[0]), args[1] === true);
      case "agent.skills.readState":
        return await this.skillStateRead(asObject(args[0]));
      case "agent.skills.writeState":
        return await this.skillStateWrite(asObject(args[0]), text(args[1]));
      case "agent.skills.editFrontmatter":
        return await this.skillMutate({
          action: "edit",
          skillMdPath: text(args[0]),
          edits: asArray(args[1]).map((entry) => asObject(entry)),
        });
      case "agent.skills.remove":
        return await this.skillMutate({ action: "trash", skillDir: text(args[0]) });
      case "history.profileStats":
        return await this.profileStats({ timeZone: text(args[0]) || "UTC" });
      case "providerSignIn.authStart":
        return await this.providerAuthStart(asObject(args[0]));
      case "providerSignIn.authRespond":
        return await this.providerAuthRespond(asObject(args[0]));
      case "providerSignIn.authComplete":
        return await this.providerAuthComplete(asObject(args[0]));
      case "providerSignIn.authCancel":
        return await this.providerAuthCancel(asObject(args[0]));
      case "studio.load":
        return await this.studioLoad();
      case "studio.save":
        return await this.studioSave(asObject(args[0]));
      case "agent.tasks.get":
        return await this.taskList(text(args[0]));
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
      case "github.prs":
        return await this.prs(text(args[0]), asObject(args[1]));
      case "github.prDetail":
        return await this.prDetail(text(args[0]), Number(args[1]));
      case "github.prComment":
        return await this.prComment(text(args[0]), Number(args[1]), text(args[2]));
      case "github.issues":
        return await this.issues(text(args[0]), asObject(args[1]));
      case "github.issuesEnabled":
        return await this.issuesEnabled(text(args[0]));
      case "github.issueDetail":
        return await this.issueDetail(text(args[0]), Number(args[1]));
      case "github.issueComment":
        return await this.issueComment(text(args[0]), Number(args[1]), text(args[2]));
      case "github.issueAction":
        return await this.issueAction(text(args[0]), Number(args[1]), text(args[2]));
      case "github.createIssue":
        return await this.createIssue(text(args[0]), asObject(args[1]));
      case "git.status":
        return await this.vcsStatus(text(args[0]));
      case "git.branches":
        return await this.vcsBranches(text(args[0]));
      case "git.log":
        return await this.vcsLog(text(args[0]), typeof args[1] === "number" ? args[1] : undefined, typeof args[2] === "number" ? args[2] : undefined);
      case "git.diff":
        return await this.vcsDiff(text(args[0]), text(args[1]), args[2] === true);
      case "git.content":
        return await this.vcsContent(text(args[0]), text(args[1]));
      case "git.stage":
        return await this.vcsStage(text(args[0]), asArray(args[1]).map((entry) => text(entry)));
      case "git.unstage":
        return await this.vcsUnstage(text(args[0]), asArray(args[1]).map((entry) => text(entry)));
      case "git.discard":
        return await this.vcsDiscard(text(args[0]), asArray(args[1]).map((entry) => text(entry)));
      case "git.commit":
        return await this.vcsCommit(text(args[0]), asObject(args[1]));
      case "git.push":
        return await this.vcsPush(text(args[0]), asObject(args[1]));
      case "git.commitDetail":
        return await this.vcsCommitDetail(text(args[0]), text(args[1]));
      case "git.commitDiff":
        return await this.vcsCommitDiff(text(args[0]), text(args[1]), text(args[2]));
      case "git.branchCompare":
        return await this.vcsBranchCompare(text(args[0]), text(args[1]), args[2] === true);
      case "git.contributors":
        return await this.vcsContributors(text(args[0]));
      case "git.remotes":
        return await this.vcsRemotes(text(args[0]));
      case "git.checkoutCarrying":
        return await this.vcsCheckoutCarrying(text(args[0]), text(args[1]));
      case "git.setUpstream":
        return await this.vcsSetUpstream(text(args[0]), text(args[1]), text(args[2]));
      case "git.mergeBranch":
        return await this.vcsMerge(text(args[0]), text(args[1]), asObject(args[2])?.noFf === true);
      case "git.fastForward":
        return await this.vcsFastForward(text(args[0]), text(args[1]));
      case "git.renameBranch":
        return await this.vcsRenameBranch(text(args[0]), text(args[1]), text(args[2]));
      case "git.deleteBranch":
        return await this.vcsDeleteBranch(text(args[0]), text(args[1]), asObject(args[2]));
      case "git.continueOperation":
        return await this.vcsContinueOperation(text(args[0]));
      case "git.abortOperation":
        return await this.vcsAbortOperation(text(args[0]));
      case "git.repoState":
        return await this.vcsRepoState(text(args[0]));
      case "git.stashes":
        return await this.vcsStashes(text(args[0]));
      case "git.stashPush":
        return await this.vcsStashPush(text(args[0]), asObject(args[1]));
      case "git.stashApply":
        return await this.vcsStashApply(text(args[0]), typeof args[1] === "number" ? args[1] : 0, asObject(args[2])?.pop === true);
      case "git.stashDrop":
        return await this.vcsStashDrop(text(args[0]), typeof args[1] === "number" ? args[1] : 0);
      case "git.checkout":
        return await this.vcsCheckout(text(args[0]), text(args[1]));
      case "git.pull":
        return await this.vcsPull(text(args[0]), asObject(args[1]));
      case "git.fetch":
        return await this.vcsFetch(text(args[0]), text(args[1]) || undefined);
      case "git.createBranch":
        return await this.vcsCreateBranch(text(args[0]), text(args[1]), asObject(args[2]));
      case "git.readme":
        return await this.vcsReadme(text(args[0]));
      case "git.identity":
        return await this.vcsIdentity(text(args[0]));
      case "git.logo":
        return await this.vcsLogo(text(args[0]));
      case "git.readImage":
        return await this.vcsReadImage(text(args[0]), text(args[1]));
      case "git.clone":
        return await this.gitClone(text(args[0]), text(args[1]));
      case "git.cancelClone":
        return await this.gitCancelClone();
      case "git.create":
        return await this.vcsCreateProject(asObject(args[0]) ?? {});
      case "git.files":
        return await this.vcsFiles(text(args[0]), text(args[1]));
      case "git.worktrees":
        return await this.vcsWorktrees(text(args[0]));
      case "git.worktreeAdd":
        return await this.vcsWorktreeAdd(text(args[0]), asObject(args[1]) ?? {});
      case "git.worktreeRemove":
        return await this.vcsWorktreeRemove(text(args[0]), asObject(args[1]) ?? {});
      case "git.worktreePrune":
        return await this.vcsWorktreePrune(text(args[0]));
      case "git.detect": {
        const status = await this.vcsStatus(text(args[0]));
        if (status === null) return null;
        // SAFETY: the additive module emits kone's rich status shape plus root.
        const rich = status as { root: string; branch: string | null; detached: boolean; ahead: number; behind: number; staged: number; unstaged: number; untracked: number; clean: boolean };
        return {
          root: rich.root,
          name: rich.root.split("/").filter(Boolean).pop() ?? rich.root,
          branch: rich.branch,
          detached: rich.detached,
          ahead: rich.ahead,
          behind: rich.behind,
          changeCount: rich.staged + rich.unstaged + rich.untracked,
          clean: rich.clean,
        };
      }
      case "git.runStackedAction":
        return await this.runStackedAction({ ...(asObject(args[1]) ?? {}), dir: text(args[0]) }, () => {});
      case "git.generateCommitMessage": {
        const opts = asObject(args[1]);
        const branch = opts && typeof opts.branch === "string" ? opts.branch : null;
        return await this.vcsGenerateCommitMessage(text(args[0]), branch);
      }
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
