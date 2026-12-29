// Browser-dev ticket broker: the Nuxt/Nitro dev server holds the prototype T3
// credential server-side and vends only the one-use websocket ticket the
// renderer cannot mint itself. Packaged desktop does not use this route.
export default defineEventHandler(async (event) => {
  if (process.env.NODE_ENV === "production") {
    throw createError({ statusCode: 404, statusMessage: "T3 direct ticket broker is unavailable" });
  }
  const remoteAddress = event.node.req.socket.remoteAddress ?? "";
  const loopback = remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1";
  if (!loopback) {
    throw createError({ statusCode: 403, statusMessage: "T3 direct ticket broker is local only" });
  }
  const config = useRuntimeConfig(event);
  const serverUrl = config.public.t3ServerUrl;
  const token = config.t3DirectToken;
  if (!serverUrl || !token) {
    throw createError({ statusCode: 404, statusMessage: "T3 direct ticket broker is not configured" });
  }
  const response = await fetch(new URL("/api/auth/websocket-ticket/rpc", serverUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw createError({ statusCode: response.status, statusMessage: "T3 websocket ticket mint failed" });
  }
  // SAFETY: T3 owns the ticket endpoint response shape `{ ticket, expiresAt }`.
  const body = await response.json() as { ticket?: unknown };
  const ticket = body.ticket?.constructor === String ? String(body.ticket) : "";
  if (!ticket) {
    throw createError({ statusCode: 502, statusMessage: "T3 websocket ticket response was malformed" });
  }
  return { ticket };
});
