// Browser-side T3 pairing session. The reusable bootstrap credential is consumed
// once for a DPoP-bound access token; the private key is non-extractable and both
// key/session material stay in IndexedDB rather than runtime config.

type PublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};

type StoredKey = {
  keyPair: CryptoKeyPair;
  publicJwk: PublicJwk;
};

type StoredSession = {
  accessToken: string;
  expiresAtEpochMs: number;
};

type ProofSegment = {
  typ?: string;
  alg?: string;
  jwk?: PublicJwk;
  htm?: string;
  htu?: string;
  jti?: string;
  iat?: number;
  ath?: string;
};

type AccessTokenResponse = {
  access_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
};

type TicketResponse = {
  ticket?: unknown;
};

export type T3MintedTicket = {
  ticket: string;
  dpopProof?: string;
};

export type T3DpopSession = {
  hasSession: () => Promise<boolean>;
  pair: (bootstrapCredential: string) => Promise<void>;
  mintTicket: () => Promise<T3MintedTicket>;
  authorizedFetch: (path: string) => Promise<Response>;
  clear: () => Promise<void>;
};

const TOKEN_TYPE_BOOTSTRAP = "urn:t3:params:oauth:token-type:environment-bootstrap";
const TOKEN_TYPE_ACCESS = "urn:ietf:params:oauth:token-type:access_token";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const RENEW_SKEW_MS = 60_000;

// Matches T3's standard client grant set. kone's shell needs orchestration plus
// attachment/filesystem/terminal-adjacent authority as migration expands.
const SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
] as const;

const utf8 = (value: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(value);
  const bytes = new Uint8Array(new ArrayBuffer(encoded.length));
  bytes.set(encoded);
  return bytes;
};

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const encodeJson = (value: ProofSegment): string => base64Url(utf8(JSON.stringify(value)));

async function sha256Base64Url(value: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(value))));
}

function endpoint(httpBaseUrl: string, pathname: string): string {
  const url = new URL(httpBaseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function normalizeHtu(url: string): string {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("kone-t3-dpop", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("kv")) request.result.createObjectStore("kv");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open T3 credential store"));
  });
}

async function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("T3 credential store request failed"));
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openStore();
  try {
    return await idbRequest<T | undefined>(db.transaction("kv", "readonly").objectStore("kv").get(key));
  } finally {
    db.close();
  }
}

async function idbPut(key: string, value: StoredKey | StoredSession): Promise<void> {
  const db = await openStore();
  try {
    await idbRequest(db.transaction("kv", "readwrite").objectStore("kv").put(value, key));
  } finally {
    db.close();
  }
}

async function idbDelete(key: string): Promise<void> {
  const db = await openStore();
  try {
    await idbRequest(db.transaction("kv", "readwrite").objectStore("kv").delete(key));
  } finally {
    db.close();
  }
}

function parsePublicJwk(value: JsonWebKey): PublicJwk {
  if (value.kty !== "EC" || value.crv !== "P-256" || !value.x || !value.y) {
    throw new Error("T3 DPoP public key was malformed");
  }
  return { kty: "EC", crv: "P-256", x: value.x, y: value.y };
}

async function createKey(): Promise<StoredKey> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const publicJwk = parsePublicJwk(await crypto.subtle.exportKey("jwk", keyPair.publicKey));
  return { keyPair, publicJwk };
}

async function createProof(input: {
  key: StoredKey;
  method: "GET" | "POST";
  url: string;
  accessToken?: string;
}): Promise<string> {
  const header = encodeJson({ typ: "dpop+jwt", alg: "ES256", jwk: input.key.publicJwk });
  const payloadValue: ProofSegment = {
    htm: input.method,
    htu: normalizeHtu(input.url),
    jti: crypto.randomUUID(),
    iat: Math.floor(Date.now() / 1000),
  };
  if (input.accessToken) payloadValue.ath = await sha256Base64Url(input.accessToken);
  const payload = encodeJson(payloadValue);
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.key.keyPair.privateKey,
    utf8(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

type ErrorBody = {
  code?: unknown;
  reason?: unknown;
  credentialFailureReason?: unknown;
  dpopFailureReason?: unknown;
};

class T3CredentialError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(message);
  }
}

async function credentialError(response: Response, fallback: string): Promise<T3CredentialError> {
  let body: ErrorBody = {};
  try {
    // SAFETY: T3's environment error responses are small JSON objects when present.
    body = (await response.clone().json()) as ErrorBody;
  } catch {
    // A proxy or network failure may answer HTML/text; status still classifies it.
  }
  const reason = body.credentialFailureReason?.constructor === String
    ? body.credentialFailureReason
    : body.reason?.constructor === String
      ? body.reason
      : response.status;
  return new T3CredentialError(`${fallback} (${reason})`, response.status, body);
}

function terminalCredentialFailure(error: T3CredentialError): boolean {
  if (error.status !== 401) return false;
  if (error.body.credentialFailureReason === "session_expired" || error.body.credentialFailureReason === "session_revoked") return true;
  if (error.body.dpopFailureReason === "key_mismatch" || error.body.dpopFailureReason === "token_mismatch") return true;
  return error.body.code === "auth_invalid" && error.body.dpopFailureReason === undefined;
}

function parseAccessToken(body: AccessTokenResponse): StoredSession {
  const accessToken = body.access_token?.constructor === String ? String(body.access_token) : "";
  const expiresIn = Number(body.expires_in);
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0 || body.token_type !== "DPoP") {
    throw new Error("T3 did not issue a DPoP access token");
  }
  return { accessToken, expiresAtEpochMs: Date.now() + expiresIn * 1000 };
}

async function exchangeToken(input: {
  httpBaseUrl: string;
  key: StoredKey;
  subjectToken: string;
  subjectTokenType: string;
  includeScopes: boolean;
}): Promise<StoredSession> {
  const url = endpoint(input.httpBaseUrl, "/oauth/token");
  const dpop = await createProof({ key: input.key, method: "POST", url });
  const form = new URLSearchParams({
    grant_type: GRANT_TYPE,
    subject_token: input.subjectToken,
    subject_token_type: input.subjectTokenType,
    requested_token_type: TOKEN_TYPE_ACCESS,
    client_label: "kone",
    client_device_type: "desktop",
  });
  if (input.includeScopes) form.set("scope", SCOPES.join(" "));
  if (navigator.platform) form.set("client_os", navigator.platform);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop,
    },
    body: form,
  });
  if (!response.ok) throw await credentialError(response, "T3 credential exchange failed");
  // SAFETY: T3 owns the OAuth token endpoint JSON response contract.
  return parseAccessToken((await response.json()) as AccessTokenResponse);
}


/** Accepts either the raw one-time credential or a T3 pairing link carrying it. */
function pairingCredential(input: string): string {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const hashToken = new URLSearchParams(url.hash.replace(/^#/, "")).get("token");
    return hashToken || url.searchParams.get("token") || trimmed;
  } catch {
    return trimmed;
  }
}

/** A renewable T3 browser session bound to a non-extractable DPoP key. */
export function createT3DpopSession(options: { httpBaseUrl: string }): T3DpopSession {
  const baseUrl = new URL(options.httpBaseUrl).toString();
  const storageId = encodeURIComponent(baseUrl);
  const keyId = `key:${storageId}`;
  const sessionId = `session:${storageId}`;

  const loadKey = async (): Promise<StoredKey> => {
    const stored = await idbGet<StoredKey>(keyId);
    if (stored?.keyPair?.privateKey && stored.publicJwk) return stored;
    const created = await createKey();
    await idbPut(keyId, created);
    return created;
  };

  const readSession = async (): Promise<StoredSession | undefined> => idbGet<StoredSession>(sessionId);

  let operations: Promise<void> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = operations.then(operation);
    operations = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const accessToken = async (): Promise<string> => {
    const key = await loadKey();
    const stored = await readSession();
    if (!stored?.accessToken) throw new Error("T3 pairing required");
    if (stored.expiresAtEpochMs - RENEW_SKEW_MS > Date.now()) return stored.accessToken;
    try {
      const renewed = await exchangeToken({
        httpBaseUrl: baseUrl,
        key,
        subjectToken: stored.accessToken,
        subjectTokenType: TOKEN_TYPE_ACCESS,
        includeScopes: false,
      });
      await idbPut(sessionId, renewed);
      return renewed.accessToken;
    } catch (error) {
      if (error instanceof T3CredentialError && terminalCredentialFailure(error)) await idbDelete(sessionId);
      throw error;
    }
  };

  const hasSession = async (): Promise<boolean> => {
    const stored = await readSession();
    return Boolean(stored?.accessToken);
  };

  const pair = async (bootstrapCredential: string): Promise<void> => {
      const credential = pairingCredential(bootstrapCredential);
      if (!credential) throw new Error("T3 pairing credential is empty");
      const key = await loadKey();
      const session = await exchangeToken({
        httpBaseUrl: baseUrl,
        key,
        subjectToken: credential,
        subjectTokenType: TOKEN_TYPE_BOOTSTRAP,
        includeScopes: true,
      });
      await idbPut(sessionId, session);
  };

  const forgetIfTerminal = async (error: T3CredentialError): Promise<never> => {
    if (terminalCredentialFailure(error)) await idbDelete(sessionId);
    throw error;
  };

  const mintTicket = async (): Promise<T3MintedTicket> => {
      const key = await loadKey();
      const token = await accessToken();
      const ticketUrl = endpoint(baseUrl, "/api/auth/websocket-ticket/rpc");
      const ticketProof = await createProof({
        key,
        method: "POST",
        url: ticketUrl,
        accessToken: token,
      });
      const response = await fetch(ticketUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${token}`,
          dpop: ticketProof,
        },
      });
      if (!response.ok) await forgetIfTerminal(await credentialError(response, "T3 websocket ticket failed"));
      // SAFETY: T3 owns the websocket-ticket endpoint JSON response contract.
      const body = (await response.json()) as TicketResponse;
      const ticket = body.ticket?.constructor === String ? String(body.ticket) : "";
      if (!ticket) throw new Error("T3 websocket ticket response was malformed");

      const socketHttpUrl = new URL(baseUrl);
      socketHttpUrl.pathname = "/ws";
      socketHttpUrl.search = "";
      socketHttpUrl.hash = "";
      const upgradeProof = await createProof({
        key,
        method: "GET",
        url: socketHttpUrl.toString(),
        accessToken: ticket,
      });
      return { ticket, dpopProof: upgradeProof };
  };

  const authorizedFetch = async (path: string): Promise<Response> => {
      const key = await loadKey();
      const token = await accessToken();
      const url = new URL(path, baseUrl);
      const proof = await createProof({
        key,
        method: "GET",
        url: url.toString(),
        accessToken: token,
      });
      const response = await fetch(url, {
        headers: {
          authorization: `DPoP ${token}`,
          dpop: proof,
          "x-t3-orchestration-protocol": "2",
        },
      });
      if (response.status === 401) await forgetIfTerminal(await credentialError(response, "T3 authorized request failed"));
      return response;
  };

  const clear = async (): Promise<void> => {
    await idbDelete(sessionId);
  };

  return {
    hasSession: () => serialized(hasSession),
    pair: (bootstrapCredential) => serialized(() => pair(bootstrapCredential)),
    mintTicket: () => serialized(mintTicket),
    authorizedFetch: (path) => serialized(() => authorizedFetch(path)),
    clear: () => serialized(clear),
  };
}
