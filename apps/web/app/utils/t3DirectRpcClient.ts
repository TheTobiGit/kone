// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof
// T3's websocket envelope is a versioned wire boundary. This client validates
// the envelope tags it depends on and otherwise keeps payloads structural so
// independently versioned servers can evolve their contracts.

type Wire = any;

type Subscription = {
  tag: string;
  payload: Wire;
  onValues: (values: Wire[]) => void;
};

type Pending = {
  resolve: (value: Wire) => void;
  reject: (error: Error) => void;
  onChunk?: (values: Wire[]) => void;
};

export type T3DirectTicketMint = string | { ticket: string; dpopProof?: string };

export type T3DirectRpcClientOptions = {
  httpUrl: string;
  mintTicket: () => Promise<T3DirectTicketMint>;
};

export type T3DirectRpcClient = {
  call: (tag: string, payload: Wire) => Promise<Wire>;
  subscribe: (tag: string, payload: Wire, onValues: (values: Wire[]) => void) => Promise<number>;
  unsubscribe: (id: number | string) => void;
  close: () => void;
};

const asObject = (value: unknown): Wire => (typeof value === "object" && value !== null ? value : {});

/** Browser/direct T3 RPC transport. Desktop and browser renderers cannot set
 *  websocket authorization headers, so each connection first mints a one-use
 *  RPC ticket over authenticated HTTP and then carries it in the websocket
 *  query — the same browser-safe transport shape T3's own clients use. */
export function createT3DirectRpcClient(options: T3DirectRpcClientOptions): T3DirectRpcClient {
  let socket: WebSocket | undefined;
  let opening: Promise<void> | undefined;
  let reconnectTimer: number | undefined;
  let nextId = 1;
  let closed = false;
  const subscriptions = new Map<number, Subscription>();
  const pending = new Map<number, Pending>();


  const wsUrl = (ticket: string, dpopProof?: string): string => {
    const url = new URL(options.httpUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/ws";
    url.search = "";
    url.searchParams.set("orchestrationProtocol", "2");
    url.searchParams.set("wsTicket", ticket);
    if (dpopProof) url.searchParams.set("dpop", dpopProof);
    return url.toString();
  };

  const sendSubscription = (id: number, subscription: Subscription, initial: boolean): void => {
    const payload = initial || typeof subscription.payload !== "object" || subscription.payload === null
      ? subscription.payload
      : { ...subscription.payload };
    if (!initial && typeof payload === "object" && payload !== null) delete payload.afterSequence;
    pending.set(id, {
      resolve: () => {},
      reject: (error) => console.error(`[kone-t3] subscription ${subscription.tag} failed:`, error.message),
      onChunk: subscription.onValues,
    });
    socket?.send(JSON.stringify({ _tag: "Request", id, tag: subscription.tag, payload, headers: [] }));
  };

  const handleMessage = (raw: string): void => {
    let message: Wire;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    const requestId = Number(message.requestId);
    const entry = pending.get(requestId);
    if (!entry) return;
    if (message._tag === "Chunk") {
      const values = Array.isArray(message.values) ? message.values : [];
      entry.onChunk?.(values);
      socket?.send(JSON.stringify({ _tag: "Ack", requestId }));
      return;
    }
    if (message._tag !== "Exit") return;
    pending.delete(requestId);
    const exit = asObject(message.exit);
    if (exit._tag === "Success") entry.resolve(exit.value);
    else entry.reject(new Error(`T3 RPC failed: ${JSON.stringify(exit).slice(0, 1000)}`));
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== undefined || socket || subscriptions.size === 0) return;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      void connect().catch((error: unknown) => {
        console.error("[kone-t3] direct websocket reconnect failed:", error instanceof Error ? error.message : String(error));
        scheduleReconnect();
      });
    }, 1000);
  };

  const connect = async (): Promise<void> => {
    if (closed) throw new Error("T3 direct RPC client is closed");
    if (socket?.readyState === WebSocket.OPEN) return;
    if (opening) return opening;
    opening = (async () => {
      const issued = await options.mintTicket();
      const ticket = typeof issued === "string" ? issued : issued.ticket;
      const dpopProof = typeof issued === "string" ? undefined : issued.dpopProof;
      await new Promise<void>((resolve, reject) => {
        const next = new WebSocket(wsUrl(ticket, dpopProof));
        socket = next;
        const timeout = window.setTimeout(() => {
          next.close();
          reject(new Error("T3 websocket open timed out"));
        }, 10_000);
        next.onopen = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        next.onerror = () => {
          window.clearTimeout(timeout);
          reject(new Error("T3 websocket failed to open"));
        };
        next.onmessage = (event) => handleMessage(String(event.data));
        next.onclose = () => {
          window.clearTimeout(timeout);
          const error = new Error("T3 websocket closed");
          for (const entry of pending.values()) entry.reject(error);
          pending.clear();
          if (socket === next) socket = undefined;
          opening = undefined;
          scheduleReconnect();
        };
      });
    })();
    try {
      await opening;
    } finally {
      opening = undefined;
    }
    for (const [id, subscription] of subscriptions) sendSubscription(id, subscription, false);
  };

  return {
    call: async (tag, payload) => {
      await connect();
      const id = nextId++;
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket?.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
    },
    subscribe: async (tag, payload, onValues) => {
      await connect();
      const id = nextId++;
      const subscription = { tag, payload, onValues };
      subscriptions.set(id, subscription);
      sendSubscription(id, subscription, true);
      return id;
    },
    unsubscribe: (id) => {
      // Ids this client mints are always numbers; the union in the type is the
      // backend's tolerance, not a shape this transport produces.
      if (typeof id !== "number") return;
      if (!subscriptions.delete(id)) return;
      pending.delete(id);
      // The effect-rpc websocket protocol ends a streaming request with an
      // Interrupt frame; the server then drops the subscriber (and with the
      // last one, the repo's fs-watch refresh loop).
      socket?.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
    },
    close: () => {
      closed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      socket?.close();
      socket = undefined;
    },
  };
}
