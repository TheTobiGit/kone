import { t3ProviderSurface } from "@kone/t3-client/providerSurface";
import type {
  ApprovalDecision,
  ChatAttachment,
  CompactThreadResult,
  KoneAgentApi,
  KoneAgentHistoryApi,
  ModelDescriptor,
  ProviderKind,
  ProviderStatus,
  RuntimeEvent,
  SendTurnInput,
  SessionStartInput,
  TurnStartResult,
  UserInputAnswers,
  UserInputAnswerAttachments,
} from "~/types/desktop";
import { createT3DirectRpcClient, type T3DirectTicketMint } from "~/utils/t3DirectRpcClient";
import { T3DirectKoneBackend } from "~/utils/t3DirectKoneBackend";

export type T3BridgeClientOptions = {
  url: string;
  token: string;
  serverUrl?: string;
  mintTicket?: () => Promise<T3DirectTicketMint>;
  replayAsCodex?: boolean;
  projectAliases?: Record<string, string>;
};

type JsonResult = { ok: true; result: unknown } | { ok: false; error?: string };

export type T3KoneAgentApiParts = {
  api: KoneAgentApi;
  overrides: Partial<KoneAgentApi>;
  historyOverrides: Partial<KoneAgentHistoryApi>;
};


/** Browser/dev client for the local T3 bridge daemon. The daemon is loopback-only;
 * production packaging still needs a stronger bootstrap/secret story. */
export function createT3KoneAgentApiParts(
  fallback: KoneAgentApi | undefined,
  options: T3BridgeClientOptions,
): T3KoneAgentApiParts {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  let socket: WebSocket | undefined;

  const connectEvents = () => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    const wsUrl = new URL("/events", options.url);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    wsUrl.searchParams.set("token", options.token);
    socket = new WebSocket(wsUrl);
    socket.onmessage = (message) => {
      try {
        // SAFETY: the daemon owns the event-frame shape; malformed frames are discarded below.
        const frame = JSON.parse(String(message.data)) as { type?: string; event?: RuntimeEvent };
        if (frame.type !== "event" || !frame.event) return;
        for (const listener of listeners) listener(frame.event);
      } catch {
        // A malformed frame is transport noise; the stream remains authoritative.
      }
    };
    socket.onclose = () => {
      socket = undefined;
      window.setTimeout(connectEvents, 1000);
    };
  };

  const call = async <T>(method: string, args: unknown[] = []): Promise<T> => {
    const response = await fetch(new URL("/call", options.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify({ method, args }),
    });
    // SAFETY: the daemon owns the small `{ ok, result/error }` response envelope.
    const body = (await response.json()) as JsonResult;
    if (!response.ok || !body.ok) {
      throw new Error(body.ok ? `T3 bridge call failed (${response.status})` : body.error || "T3 bridge call failed");
    }
    // SAFETY: the daemon's JSON boundary is structural; each bridge method's
    // caller already owns the narrower kone contract it asked for.
    return body.result as T;
  };

  const direct = options.serverUrl && options.mintTicket
    ? createT3DirectRpcClient({ httpUrl: options.serverUrl, mintTicket: options.mintTicket })
    : undefined;
  const directBackendOptions = {
    replayAsCodex: options.replayAsCodex === true,
    projectAliases: options.projectAliases,
  };
  const directBackend = direct ? new T3DirectKoneBackend(direct, directBackendOptions) : undefined;
  let directConfigCache: { at: number; value: object } | undefined;
  const directConfig = async (force = false): Promise<object> => {
    if (!direct) throw new Error("T3 direct server transport is not configured");
    if (!force && directConfigCache && Date.now() - directConfigCache.at < 5_000) return directConfigCache.value;
    const value = await direct.call("server.getConfig", {});
    directConfigCache = { at: Date.now(), value };
    return value;
  };
  const directSurface = async (force = false) => {
    const surface = t3ProviderSurface(await directConfig(force), options.replayAsCodex === true);
    return {
      // SAFETY: t3ProviderSurface is the shared converter daemon methods already
      // use for these exact kone contracts; its wire output is structural there.
      statuses: surface.statuses as ProviderStatus[],
      // SAFETY: same shared converter contract as the status rows above.
      models: surface.models as Partial<Record<ProviderKind, ModelDescriptor[]>>,
    };
  };

  const historyOverrides: Partial<KoneAgentHistoryApi> = {
    latest: directBackend
      ? async (projectPath) => (await directBackend.historyList(projectPath))[0] ?? null
      : (projectPath) => call("agent.history.latest", [projectPath]),
    thread: directBackend ? (threadId) => directBackend.storedThread(threadId) : (threadId) => call("agent.history.thread", [threadId]),
    threadPage: directBackend
      ? (threadId, options) => directBackend.threadPage(threadId, options)
      : (threadId, options) => call("agent.history.threadPage", [threadId, options]),
    list: directBackend
      ? (projectPath, options) => directBackend.historyList(projectPath, options)
      : (projectPath, options) => call("agent.history.list", [projectPath, options]),
    archive: (threadId, archived) => call("agent.history.archive", [threadId, archived]),
    remove: (threadId) => call("agent.history.remove", [threadId]),
    setPinned: (threadId, pinned) => call("agent.history.setPinned", [threadId, pinned]),
    setDone: (threadId, done) => call("agent.history.setDone", [threadId, done]),
    setVisited: (threadId, at) => call("agent.history.setVisited", [threadId, at]),
    turnTraces: (threadId) => call("agent.history.turnTraces", [threadId]),
    search: directBackend
      ? (query, options) => directBackend.search(query, options)
      : (query, options) => call("agent.history.search", [query, options]),
  };

  const overrides: Partial<KoneAgentApi> = {
    surface: direct
      ? async () => ({ version: 1, savedAt: Date.now(), ...(await directSurface()) })
      : () => call("agent.surface"),
    warm: direct
      ? async () => {
          await directConfig(true);
        }
      : () => call("agent.warm"),
    discover: direct ? async () => (await directSurface(true)).statuses : () => call("agent.discover"),
    models: direct
      ? async (provider: ProviderKind) => (await directSurface(true)).models[provider] ?? []
      : (provider: ProviderKind) => call("agent.models", [provider]),
    onProvidersChanged: () => () => {},
    onModelsChanged: () => () => {},
    startSession: directBackend ? (input: SessionStartInput) => directBackend.startSession(input) : (input: SessionStartInput) => call("agent.startSession", [input]),
    sendTurn: directBackend
      ? (input: SendTurnInput) => directBackend.sendTurn(input)
      : (input: SendTurnInput) => call<TurnStartResult>("agent.sendTurn", [input]),
    steerTurn: directBackend
      ? (input: SendTurnInput) => directBackend.sendTurn({ ...input, dispatchMode: "steer" })
      : (input: SendTurnInput) => call<TurnStartResult>("agent.steerTurn", [input]),
    interrupt: directBackend ? (threadId) => directBackend.interrupt(threadId) : (threadId) => call("agent.interrupt", [threadId]),
    stop: directBackend ? (threadId) => directBackend.interrupt(threadId) : (threadId) => call("agent.stop", [threadId]),
    stopSession: directBackend ? (threadId) => directBackend.interrupt(threadId) : (threadId) => call("agent.stopSession", [threadId]),
    cancelWorkspace: (threadId) => call("agent.cancelWorkspace", [threadId]),
    setThreadSelection: directBackend
      ? (threadId, selection) => directBackend.setThreadSelection(threadId, selection)
      : (threadId, selection) => call("agent.setThreadSelection", [threadId, selection]),
    compactThread: directBackend
      ? (threadId) => directBackend.compactThread(threadId)
      : (threadId) => call<CompactThreadResult>("agent.compactThread", [threadId]),
    respond: directBackend
      ? (threadId, requestId, decision: ApprovalDecision) => directBackend.respond(threadId, requestId, decision)
      : (threadId, requestId, decision: ApprovalDecision) => call("agent.respond", [threadId, requestId, decision]),
    respondUserInput: directBackend
      ? (threadId, requestId, answers: UserInputAnswers, attachments?: UserInputAnswerAttachments) =>
          directBackend.respondUserInput(threadId, requestId, answers, attachments)
      : (threadId, requestId, answers: UserInputAnswers, attachments?: UserInputAnswerAttachments) =>
          call("agent.respondUserInput", [threadId, requestId, answers, attachments]),
    uploadAttachment: directBackend && options.serverUrl
      ? (input) => directBackend.uploadAttachment(input, options.serverUrl ?? "")
      : (input) => call<ChatAttachment>("agent.uploadAttachment", [input]),
    discardAttachment: direct
      ? async (threadId, attachmentId) => {
          await direct.call("attachments.delete", { attachmentId });
          return true;
        }
      : (threadId, attachmentId) => call("agent.discardAttachment", [threadId, attachmentId]),
    getAttachmentPath: (attachmentId) => call("agent.getAttachmentPath", [attachmentId]),
    showAttachmentInFolder: (attachmentId) => call("agent.showAttachmentInFolder", [attachmentId]),
    readVisualSource: (attachmentId) => call("agent.readVisualSource", [attachmentId]),
    queuedTurns: (threadId) => call("agent.queuedTurns", [threadId]),
    spawnChildren: (threadId) => call("agent.spawnChildren", [threadId]),
    spawnChildrenPage: (threadId, options) => call("agent.spawnChildrenPage", [threadId, options]),
    onEvent: directBackend
      ? (cb) => directBackend.onEvent(cb)
      : (cb) => {
          connectEvents();
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
  };

  // SAFETY: an absent browser-dev fallback behaves as an empty object here; the
  // overrides below are the complete implemented T3 slice.
  const base = fallback ?? ({} as KoneAgentApi);
  // SAFETY: the fallback is the full kone history surface in production and the
  // dev stand-in's narrower object in browser dev; T3 overrides the core slice.
  const history = {
    ...fallback?.history,
    ...historyOverrides,
  } as KoneAgentHistoryApi;

  // SAFETY: every method not overridden here is deliberately still served by
  // the existing bridge while the migration is feature-flagged.
  const api = {
    ...base,
    ...overrides,
    history,
  } as KoneAgentApi;
  return { api, overrides, historyOverrides };
}

export function createT3KoneAgentApi(
  fallback: KoneAgentApi | undefined,
  options: T3BridgeClientOptions,
): KoneAgentApi {
  return createT3KoneAgentApiParts(fallback, options).api;
}
