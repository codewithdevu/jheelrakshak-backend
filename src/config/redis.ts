import type { EventEmitter } from "node:events";
import { TLSSocket } from "node:tls";
import { Redis } from "ioredis";
import { env } from "./env.js";

export const REDIS_CONNECT_TIMEOUT_MS = 5_000;
export const REDIS_KEEP_ALIVE_MS = 10_000;

export interface SanitizedRedisError {
  name: string;
  code?: string;
  message: string;
}

const MAX_LOG_MESSAGE_LENGTH = 250;
const MAX_PRE_READY_CAPTURE_BYTES = 1024;
const attachedLifecycleClients = new WeakSet<object>();
const attachedSocketStreams = new WeakSet<object>();

function collectConfiguredRedisSecrets(): string[] {
  const secrets = new Set<string>();
  const rawUrl = env.REDIS_URL;
  if (!rawUrl) return [];
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      secrets.add(parsed.password);
      try {
        secrets.add(decodeURIComponent(parsed.password));
      } catch {
        // Ignore malformed percent-encoding
      }
    }
    if (parsed.username && parsed.username !== "default") {
      secrets.add(parsed.username);
    }
    if (parsed.hostname && parsed.hostname !== "localhost") {
      secrets.add(parsed.hostname);
    }
  } catch {
    // Ignore unparseable URL
  }
  secrets.add(rawUrl);
  return Array.from(secrets).filter((s) => s.length >= 4);
}

/**
 * Redacts Redis URLs, embedded credentials, tokens, passwords, and configured
 * connection secrets from error text before logging.
 */
export function sanitizeRedisLogText(rawText: string): string {
  let text = String(rawText || "");
  text = text.replace(/(?:rediss?|https?):\/\/[^\s'"`]+/gi, "[REDACTED_URL]");
  text = text.replace(/:\/\/[^@\s]+@/g, "://[REDACTED]@");
  text = text.replace(
    /\b(password|passwd|pwd|token|secret|auth)\s*[:=]\s*([^\s,;'"`]+)/gi,
    (_m, key: string) => `${key}=[REDACTED]`
  );
  text = text.replace(
    /\bAUTH\s+(?:"[^"]*"|'[^']*'|\S+)(?:\s+(?:"[^"]*"|'[^']*'|\S+))?/gi,
    "AUTH [REDACTED]"
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");

  for (const secret of collectConfiguredRedisSecrets()) {
    if (text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }

  const trimmed = text.trim();
  if (trimmed.length > MAX_LOG_MESSAGE_LENGTH) {
    return `${trimmed.slice(0, MAX_LOG_MESSAGE_LENGTH)}...`;
  }
  return trimmed;
}

function formatSingleErrorPart(err: unknown): {
  name: string;
  code?: string;
  message: string;
} {
  if (!(err instanceof Error)) {
    return {
      name: "UnknownError",
      message: sanitizeRedisLogText(String(err || "Unknown Redis error")),
    };
  }
  const errWithCode = err as Error & { code?: unknown; errno?: unknown };
  const code =
    typeof errWithCode.code === "string"
      ? errWithCode.code
      : typeof errWithCode.errno === "string"
        ? errWithCode.errno
        : undefined;
  return {
    name: err.name || "Error",
    ...(code ? { code } : {}),
    message: sanitizeRedisLogText(err.message),
  };
}

/**
 * Formats an ioredis / Node socket error (including empty-message AggregateErrors)
 * into a sanitized name/code/message object safe for production logs.
 */
export function formatSanitizedRedisError(err: unknown): SanitizedRedisError {
  const base = formatSingleErrorPart(err);
  const nestedErrors =
    err &&
    typeof err === "object" &&
    "errors" in err &&
    Array.isArray((err as { errors?: unknown }).errors)
      ? (err as { errors: unknown[] }).errors
      : [];

  if (nestedErrors.length > 0 && !base.message) {
    const details = nestedErrors
      .slice(0, 3)
      .map((nested) => {
        const part = formatSingleErrorPart(nested);
        const prefix = part.code ? `${part.name}(${part.code})` : part.name;
        return part.message ? `${prefix}: ${part.message}` : prefix;
      })
      .join("; ");
    return {
      ...base,
      message: sanitizeRedisLogText(details || "Multiple connection errors"),
    };
  }

  return {
    ...base,
    message: base.message || base.code || base.name,
  };
}

export interface RedisLifecycleLogOptions {
  logConnect?: boolean;
  errorLabel?: string;
}

interface ObservableSocketLike extends EventEmitter {
  encrypted?: unknown;
  authorized?: unknown;
  authorizationError?: unknown;
  alpnProtocol?: string | false | null;
  getProtocol?: () => string | null;
  bytesRead?: unknown;
  bytesWritten?: unknown;
  destroyed?: unknown;
}

export type SanitizedRespFrame =
  | { type: "error" | "blob_error"; message: string }
  | { type: "ok" }
  | { type: "simple_string" | "bulk_string"; length: number }
  | { type: "integer" | "scalar" }
  | { type: "aggregate"; prefix: string; count: number }
  | { type: "raw"; length: number; preview: string };

export interface SanitizedRespPreview {
  byteLength: number;
  truncated: boolean;
  frames: SanitizedRespFrame[];
}

const MAX_RESP_FRAMES_PREVIEW = 16;

/**
 * Non-destructively parses pre-ready RESP2/RESP3 server bytes into sanitized
 * frame summaries. Extracts error text only for RESP error frames (and
 * sanitized preview for unexpected non-RESP bytes), redacting any secrets.
 */
export function parseSanitizedRespPreview(
  buffer: Buffer,
  truncated = false
): SanitizedRespPreview {
  const frames: SanitizedRespFrame[] = [];
  let offset = 0;

  while (offset < buffer.length && frames.length < MAX_RESP_FRAMES_PREVIEW) {
    const prefixByte = buffer[offset];
    const prefix = String.fromCharCode(prefixByte);
    const crlfIndex = buffer.indexOf("\r\n", offset);

    if (crlfIndex === -1) {
      const rest = buffer.toString("utf8", offset, Math.min(buffer.length, offset + 256));
      frames.push({
        type: "raw",
        length: buffer.length - offset,
        preview: sanitizeRedisLogText(rest),
      });
      break;
    }

    const line = buffer.toString("utf8", offset + 1, crlfIndex);

    if (prefix === "-") {
      frames.push({ type: "error", message: sanitizeRedisLogText(line) });
      offset = crlfIndex + 2;
      continue;
    }

    if (prefix === "+") {
      if (line === "OK") {
        frames.push({ type: "ok" });
      } else {
        frames.push({ type: "simple_string", length: Buffer.byteLength(line, "utf8") });
      }
      offset = crlfIndex + 2;
      continue;
    }

    if (prefix === "!" || prefix === "$") {
      const len = Number.parseInt(line, 10);
      if (Number.isNaN(len)) {
        const rest = buffer.toString("utf8", offset, Math.min(buffer.length, offset + 256));
        frames.push({
          type: "raw",
          length: buffer.length - offset,
          preview: sanitizeRedisLogText(rest),
        });
        break;
      }
      offset = crlfIndex + 2;
      if (len < 0) {
        if (prefix === "!") {
          frames.push({ type: "blob_error", message: "null" });
        } else {
          frames.push({ type: "bulk_string", length: -1 });
        }
        continue;
      }
      const payloadEnd = Math.min(buffer.length, offset + len);
      const payload = buffer.toString("utf8", offset, payloadEnd);
      if (prefix === "!") {
        frames.push({ type: "blob_error", message: sanitizeRedisLogText(payload) });
      } else {
        frames.push({ type: "bulk_string", length: len });
      }
      offset = payloadEnd + (buffer.subarray(payloadEnd, payloadEnd + 2).toString("utf8") === "\r\n" ? 2 : 0);
      continue;
    }

    if (prefix === ":") {
      frames.push({ type: "integer" });
      offset = crlfIndex + 2;
      continue;
    }

    if (prefix === "#" || prefix === "," || prefix === "(" || prefix === "_") {
      frames.push({ type: "scalar" });
      offset = crlfIndex + 2;
      continue;
    }

    if (prefix === "*" || prefix === "%" || prefix === "~" || prefix === ">") {
      const count = Number.parseInt(line, 10);
      frames.push({
        type: "aggregate",
        prefix,
        count: Number.isNaN(count) ? -1 : count,
      });
      offset = crlfIndex + 2;
      continue;
    }

    const rest = buffer.toString("utf8", offset, Math.min(buffer.length, offset + 256));
    frames.push({
      type: "raw",
      length: buffer.length - offset,
      preview: sanitizeRedisLogText(rest),
    });
    break;
  }

  return {
    byteLength: buffer.length,
    truncated,
    frames,
  };
}

function getSafeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Attaches sanitized TCP/TLS socket lifecycle listeners once per socket instance
 * (enforced via WeakSet). Logs only non-sensitive metadata (no URLs, hosts,
 * ports, credentials, or command arguments).
 */
export function attachRedisSocketListeners(
  stream: unknown,
  label: string,
  getClientStatus: () => string = () => "unknown",
  hasReachedReady: () => boolean = () => getClientStatus() === "ready"
): void {
  if (
    !stream ||
    typeof stream !== "object" ||
    typeof (stream as Partial<EventEmitter>).on !== "function" ||
    typeof (stream as Partial<EventEmitter>).once !== "function"
  ) {
    return;
  }

  if (attachedSocketStreams.has(stream)) {
    return;
  }
  attachedSocketStreams.add(stream);

  const sock = stream as ObservableSocketLike;
  const isTls = sock instanceof TLSSocket || Boolean(sock.encrypted);
  let tcpConnected = false;
  let tlsSecured = false;
  let socketEnded = false;
  const capturedChunks: Buffer[] = [];
  let capturedBytes = 0;
  let captureTruncated = false;
  let dataObserverAttached = false;

  const stopDataObserver = (): void => {
    if (!dataObserverAttached) return;
    dataObserverAttached = false;
    if (typeof sock.removeListener === "function") {
      sock.removeListener("data", onPreReadyData);
    }
  };

  const onPreReadyData = (chunk: unknown): void => {
    if (hasReachedReady()) {
      capturedChunks.length = 0;
      capturedBytes = 0;
      stopDataObserver();
      return;
    }
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : null;
    if (!buf || buf.length === 0) {
      return;
    }
    const remaining = MAX_PRE_READY_CAPTURE_BYTES - capturedBytes;
    if (remaining <= 0) {
      captureTruncated = true;
      stopDataObserver();
      return;
    }
    const slice = buf.subarray(0, Math.min(buf.length, remaining));
    // Copy into an independent Buffer so incoming socket buffers are never modified.
    capturedChunks.push(Buffer.from(slice));
    capturedBytes += slice.length;
    if (buf.length > remaining) {
      captureTruncated = true;
      stopDataObserver();
    }
  };

  const startDataObserverAfterHandshake = (): void => {
    if (dataObserverAttached || hasReachedReady()) {
      return;
    }
    dataObserverAttached = true;
    sock.on("data", onPreReadyData);
  };

  console.log(
    `${label} socket created (isTls=${isTls}, clientStatus=${getClientStatus()})`
  );

  sock.once("connect", () => {
    tcpConnected = true;
    console.log(
      `${label} socket connect (isTls=${isTls}, clientStatus=${getClientStatus()})`
    );
    if (!isTls) {
      startDataObserverAfterHandshake();
    }
  });

  sock.once("secureConnect", () => {
    tlsSecured = true;
    const authorizationError = sock.authorizationError
      ? sanitizeRedisLogText(String(sock.authorizationError))
      : null;
    const tlsProtocol =
      typeof sock.getProtocol === "function" ? sock.getProtocol() : null;
    const alpnProtocol =
      typeof sock.alpnProtocol === "string" || sock.alpnProtocol === false
        ? String(sock.alpnProtocol)
        : null;

    console.log(`${label} socket secureConnect`, {
      authorized: Boolean(sock.authorized),
      authorizationError,
      tlsProtocol,
      alpnProtocol,
      clientStatus: getClientStatus(),
    });
    startDataObserverAfterHandshake();
  });

  sock.once("end", () => {
    socketEnded = true;
    console.log(`${label} socket end`, {
      bytesRead: getSafeNumber(sock.bytesRead),
      bytesWritten: getSafeNumber(sock.bytesWritten),
      clientStatus: getClientStatus(),
    });
  });

  sock.once("timeout", () => {
    console.error(`${label} socket timeout`, {
      bytesRead: getSafeNumber(sock.bytesRead),
      bytesWritten: getSafeNumber(sock.bytesWritten),
      clientStatus: getClientStatus(),
    });
  });

  sock.on("error", (err: unknown) => {
    console.error(`${label} socket error:`, formatSanitizedRedisError(err));
  });

  sock.once("close", (hadError: boolean) => {
    stopDataObserver();
    if (!hasReachedReady() && capturedBytes > 0) {
      const preview = parseSanitizedRespPreview(
        Buffer.concat(capturedChunks),
        captureTruncated
      );
      console.log(`${label} socket pre-ready response`, preview);
    }
    capturedChunks.length = 0;

    const authErr =
      isTls && sock.authorizationError
        ? sanitizeRedisLogText(String(sock.authorizationError))
        : null;

    console.log(`${label} socket close`, {
      hadError: Boolean(hadError),
      tcpConnected,
      ...(isTls ? { tlsSecured, tlsAuthorized: Boolean(sock.authorized) } : {}),
      ...(authErr ? { authorizationError: authErr } : {}),
      socketEnded,
      bytesRead: getSafeNumber(sock.bytesRead),
      bytesWritten: getSafeNumber(sock.bytesWritten),
      destroyed: Boolean(sock.destroyed),
      clientStatus: getClientStatus(),
    });
  });
}

/**
 * Attaches sanitized connect, ready, reconnecting, close, end, error, and
 * underlying TCP/TLS socket listeners once per Redis client instance
 * (enforced via WeakSet to prevent duplicate listeners).
 */
export function attachRedisLifecycleListeners(
  client: Pick<Redis, "on">,
  label: string,
  options: RedisLifecycleLogOptions = {}
): void {
  if (attachedLifecycleClients.has(client)) {
    return;
  }
  attachedLifecycleClients.add(client);

  const { logConnect = true, errorLabel = "connection error" } = options;
  let currentAttemptReady = false;
  const getClientStatus = (): string => {
    const status = (client as { status?: unknown }).status;
    return typeof status === "string" ? status : "unknown";
  };
  const hasReachedReady = (): boolean =>
    currentAttemptReady || getClientStatus() === "ready";
  const tryAttachSocket = (): void => {
    const stream = (client as { stream?: unknown }).stream;
    if (stream) {
      attachRedisSocketListeners(stream, label, getClientStatus, hasReachedReady);
    }
  };

  tryAttachSocket();
  process.nextTick(() => {
    queueMicrotask(tryAttachSocket);
  });

  client.on("connecting", () => {
    currentAttemptReady = false;
    tryAttachSocket();
    // StandaloneConnector assigns client.stream in a nextTick Promise continuation;
    // queueing a microtask after nextTick attaches before network I/O events fire.
    process.nextTick(() => {
      queueMicrotask(tryAttachSocket);
    });
  });

  client.on("error", (err) => {
    const safe = formatSanitizedRedisError(err);
    console.error(`${label} ${errorLabel}:`, safe);
  });

  if (logConnect) {
    client.on("connect", () => {
      tryAttachSocket();
      console.log(`${label} connected`);
    });
  }

  client.on("ready", () => {
    currentAttemptReady = true;
    console.log(`${label} ready`);
  });

  client.on("reconnecting", (delayMs: number) => {
    console.log(`${label} reconnecting (delay=${delayMs}ms)`);
  });

  client.on("close", () => {
    console.log(`${label} close`);
  });

  client.on("end", () => {
    console.log(`${label} end`);
  });
}

function createRedisConnection(role: "queue" | "worker"): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    keepAlive: REDIS_KEEP_ALIVE_MS,
    maxRetriesPerRequest: role === "worker" ? null : 3,
    enableReadyCheck: false,
    retryStrategy(times) {
      if (env.NODE_ENV === "development" && times > 5) {
        console.error(`[Redis:${role}] stopped retrying after ${times - 1} attempts`);
        return null;
      }
      const delay = Math.min(times * 200, 5000);
      return delay;
    },
  });

  attachRedisLifecycleListeners(client, `[Redis:${role}]`);

  return client;
}

let queueConnection: Redis | null = null;
let workerConnection: Redis | null = null;

export function getQueueRedisConnection(): Redis {
  if (!queueConnection) {
    queueConnection = createRedisConnection("queue");
  }
  return queueConnection;
}

export function getWorkerRedisConnection(): Redis {
  if (!workerConnection) {
    workerConnection = createRedisConnection("worker");
  }
  return workerConnection;
}

async function closeSingleRedisClient(client: Redis | null): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

export async function closeRedisConnections(): Promise<void> {
  const queue = queueConnection;
  const worker = workerConnection;
  queueConnection = null;
  workerConnection = null;
  await Promise.all([
    closeSingleRedisClient(queue),
    closeSingleRedisClient(worker),
  ]);
}
