import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import express from "express";
import { Redis } from "ioredis";
import { validateEnvObject } from "../config/env.js";
import {
  createSharedRateLimiter,
  RATE_LIMIT_RUNTIME_TIMEOUT_MS,
  RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS,
} from "../config/rateLimiter.js";
import {
  evaluateReadiness,
  READINESS_REDIS_TIMEOUT_MS,
} from "../config/readiness.js";
import {
  attachRedisLifecycleListeners,
  attachRedisSocketListeners,
  closeRedisConnections,
  formatSanitizedRedisError,
  getQueueRedisConnection,
  getWorkerRedisConnection,
  parseSanitizedRespPreview,
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_KEEP_ALIVE_MS,
  sanitizeRedisLogText,
} from "../config/redis.js";
import { validateRedisConnectionUrl } from "../config/validation.js";
import { errorHandler } from "../middleware/errorHandler.js";

test.after(async () => {
  await closeRedisConnections().catch(() => {});
});

function baseProdEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    PORT: "5000",
    MONGODB_URI:
      "mongodb+srv://produser:p4ssw0rdXYZ@prodcluster.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority",
    JWT_SECRET: "K9x!mP4#vR8@qL2$zN7&wT5^yB3*dF6!",
    JWT_EXPIRES_IN: "7d",
    FRONTEND_URL: "https://jheelrakshak.vercel.app",
    CLOUDINARY_CLOUD_NAME: "jheel-prod-cloud",
    CLOUDINARY_API_KEY: "918273645512345",
    CLOUDINARY_API_SECRET: "cL0ud1nAryS3cr3tV4lu3Key99",
    CLOUDINARY_FOLDER: "jheelrakshak/complaints",
    REDIS_URL: "rediss://default:r3d1sToken99@upstash-prod.upstash.io:6379",
    BULLMQ_QUEUE_PREFIX: "jheelrakshak_prod",
    ...overrides,
  };
}

test("1. Upstash hosts require rediss:// in production while preserving non-Upstash providers and dev/test URLs", () => {
  const nonTlsUpstash = validateRedisConnectionUrl(
    "redis://default:secretToken@mumbai-db.upstash.io:6379",
    true
  );
  assert.equal(nonTlsUpstash.valid, false);
  assert.match(nonTlsUpstash.reason || "", /rediss:\/\//);

  const trailingDotUpstash = validateRedisConnectionUrl(
    "redis://default:secretToken@mumbai-db.upstash.io.:6379",
    true
  );
  assert.equal(trailingDotUpstash.valid, false);

  const prodUpstashEnv = validateEnvObject(
    baseProdEnv({
      REDIS_URL: "redis://default:r3d1sToken99@upstash-prod.upstash.io:6379",
    })
  );
  assert.equal(prodUpstashEnv.success, false);

  const validUpstash = validateRedisConnectionUrl(
    "rediss://default:secretToken@mumbai-db.upstash.io:6379",
    true
  );
  assert.equal(validUpstash.valid, true);

  const otherProdProvider = validateRedisConnectionUrl(
    "redis://user:secretToken@redis-internal.render.com:6379",
    true
  );
  assert.equal(otherProdProvider.valid, true);

  const devNonTlsUpstash = validateRedisConnectionUrl(
    "redis://default:secretToken@mumbai-db.upstash.io:6379",
    false
  );
  assert.equal(devNonTlsUpstash.valid, true);
});

test("2. Queue and Worker Redis connections preserve BullMQ compatibility, 10s keepAlive, and ready/reconnecting logs", () => {
  assert.equal(REDIS_CONNECT_TIMEOUT_MS, 5_000);
  assert.equal(REDIS_KEEP_ALIVE_MS, 10_000);

  const queueClient = getQueueRedisConnection();
  assert.equal(queueClient.options.connectTimeout, 5_000);
  assert.equal(queueClient.options.keepAlive, 10_000);
  assert.equal(queueClient.options.maxRetriesPerRequest, 3);
  assert.equal(queueClient.options.enableReadyCheck, false);

  const workerClient = getWorkerRedisConnection();
  assert.equal(workerClient.options.connectTimeout, 5_000);
  assert.equal(workerClient.options.keepAlive, 10_000);
  assert.equal(workerClient.options.maxRetriesPerRequest, null);
  assert.equal(workerClient.options.enableReadyCheck, false);

  const origLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    queueClient.emit("ready");
    queueClient.emit("reconnecting", 400);
    assert.ok(logged.includes("[Redis:queue] ready"));
    assert.ok(logged.includes("[Redis:queue] reconnecting (delay=400ms)"));
  } finally {
    console.log = origLog;
  }
});

test("3. Redis readiness uses 5000ms timeout while MongoDB stays 2000ms, logs timeout status and error names safely without leaking secrets", async () => {
  assert.equal(REDIS_CONNECT_TIMEOUT_MS, 5_000);
  assert.equal(READINESS_REDIS_TIMEOUT_MS, 5_000);

  // Mongo times out at 2000ms while Redis >2000ms succeeds cleanly under 5000ms budget
  const mongoTimeoutRedisOk = await evaluateReadiness({
    validateConfig: () => true,
    checkMongo: () => new Promise<boolean>(() => {}),
    checkRedis: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_150));
      return true;
    },
  });
  assert.equal(mongoTimeoutRedisOk.ready, false);
  assert.deepEqual(mongoTimeoutRedisOk.checks, {
    config: "ok",
    mongodb: "fail",
    redis: "ok",
  });

  // Timeout classification logs [Readiness:redis] ping timed out (status=<client.status>) with zero secret leakage
  const origError = console.error;
  const errLogs: string[] = [];
  console.error = (...args: unknown[]) => {
    errLogs.push(args.map(String).join(" "));
  };
  try {
    const timedOut = await evaluateReadiness({
      validateConfig: () => true,
      checkMongo: async () => true,
      getRedisClient: () => ({
        status: "reconnecting",
        ping: () => new Promise<string>(() => {}),
      }),
      timeoutMs: 40,
    });
    assert.equal(timedOut.ready, false);
    assert.equal(timedOut.checks.redis, "fail");
    assert.ok(
      errLogs.some((line) =>
        line.includes("[Readiness:redis] ping timed out (status=reconnecting)")
      ),
      `Expected timeout status log, got: ${JSON.stringify(errLogs)}`
    );

    // Rejected PING logs only redacted error name, never URL/credentials/hostname/raw message
    errLogs.length = 0;
    const secretErr = new Error(
      "Connection failed for rediss://default:TopSecretToken99@private-host.upstash.io:6379"
    );
    secretErr.name = "MaxRetriesPerRequestError";

    const rejected = await evaluateReadiness({
      validateConfig: () => true,
      checkMongo: async () => true,
      getRedisClient: () => ({
        status: "close",
        ping: async () => {
          throw secretErr;
        },
      }),
    });
    assert.equal(rejected.ready, false);
    assert.equal(rejected.checks.redis, "fail");
    const joined = errLogs.join("\n");
    assert.equal(joined.includes("[Readiness:redis] ping failed: MaxRetriesPerRequestError"), true);
    assert.equal(joined.includes("rediss://"), false);
    assert.equal(joined.includes("TopSecretToken99"), false);
    assert.equal(joined.includes("private-host.upstash.io"), false);
  } finally {
    console.error = origError;
  }
});

test("4. Rate limiter grants 5000ms budget to post-reconnect NOSCRIPT SCRIPT LOAD while preserving 2000ms runtime timeout and 503 fail-closed", async () => {
  assert.equal(RATE_LIMIT_RUNTIME_TIMEOUT_MS, 2_000);
  assert.equal(RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS, 5_000);

  let scriptLoadCalls = 0;
  let forceNoScriptOnce = false;
  let stallEvalSha = false;

  const mockRedis = {
    call: async (cmd: string, subcmd?: string) => {
      if (cmd === "SCRIPT" && subcmd === "LOAD") {
        scriptLoadCalls++;
        if (scriptLoadCalls > 2) {
          // Simulate slow post-reconnect TLS/SCRIPT LOAD reload (>2000ms, <5000ms)
          await new Promise((r) => setTimeout(r, 2_150));
        }
        return `sha-${scriptLoadCalls}`;
      }
      if (cmd === "EVALSHA") {
        if (stallEvalSha) {
          return await new Promise(() => {});
        }
        if (forceNoScriptOnce) {
          forceNoScriptOnce = false;
          throw new Error("NOSCRIPT No matching script. Please use EVAL.");
        }
        return [1, 60_000];
      }
      return "OK";
    },
  } as unknown as Redis;

  const limiter = createSharedRateLimiter({
    scope: "noscript-reload-test",
    prefix: `rl:jheelrakshak_test:noscript:${Date.now()}:`,
    windowMs: 60_000,
    max: 10,
    failureMode: "fail-closed",
    getRedisClient: () => mockRedis,
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(scriptLoadCalls, 2);

  const testApp = express();
  testApp.use(limiter);
  testApp.get("/api/test", (_req, res) => res.status(200).json({ ok: true }));
  testApp.use(errorHandler);

  const srv = createServer(testApp);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    // Trigger NOSCRIPT on EVALSHA -> slow post-reconnect SCRIPT LOAD (>2000ms, <5000ms) recovers and returns 200
    forceNoScriptOnce = true;
    const recoveredRes = await fetch(`${baseUrl}/api/test`);
    assert.equal(recoveredRes.status, 200);
    assert.equal(scriptLoadCalls, 3);

    // Normal runtime EVALSHA stall still times out at ~2000ms and fails closed with 503
    stallEvalSha = true;
    const t0 = Date.now();
    const failRes = await fetch(`${baseUrl}/api/test`);
    const elapsedMs = Date.now() - t0;
    assert.equal(failRes.status, 503);
    assert.ok(elapsedMs >= 1_900 && elapsedMs < 3_000, `Unexpected elapsed=${elapsedMs}ms`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("5. Redis error formatter redacts URLs, passwords, and tokens and unpacks AggregateError causes", () => {
  const raw =
    "connect failed to rediss://default:SuperSecret99@private-upstash.upstash.io:6379 AUTH MySecretPass token=SecretTok123 password=Pwd456 Bearer JwtToken789";
  const cleaned = sanitizeRedisLogText(raw);
  assert.equal(cleaned.includes("SuperSecret99"), false);
  assert.equal(cleaned.includes("private-upstash.upstash.io"), false);
  assert.equal(cleaned.includes("MySecretPass"), false);
  assert.equal(cleaned.includes("SecretTok123"), false);
  assert.equal(cleaned.includes("Pwd456"), false);
  assert.equal(cleaned.includes("JwtToken789"), false);
  assert.ok(cleaned.includes("[REDACTED_URL]"));
  assert.ok(cleaned.includes("AUTH [REDACTED]"));

  const nested1 = Object.assign(
    new Error("connect ECONNREFUSED rediss://u:Pass1@secret.host:6379"),
    { code: "ECONNREFUSED" }
  );
  const nested2 = Object.assign(new Error("connect ETIMEDOUT"), {
    code: "ETIMEDOUT",
  });
  const agg = new AggregateError([nested1, nested2], "");
  const formatted = formatSanitizedRedisError(agg);
  assert.equal(formatted.name, "AggregateError");
  assert.ok(formatted.message.includes("ECONNREFUSED"));
  assert.ok(formatted.message.includes("ETIMEDOUT"));
  assert.equal(formatted.message.includes("Pass1"), false);
  assert.equal(formatted.message.includes("secret.host"), false);
});

test("6. attachRedisLifecycleListeners logs ready/error/close/end/reconnecting once per client without duplicate listeners", async () => {
  const fakeClient = new EventEmitter();
  attachRedisLifecycleListeners(
    fakeClient as unknown as Pick<Redis, "on">,
    "[SocketIO:RedisSub]",
    { errorLabel: "error" }
  );
  // Second attachment must be a no-op
  attachRedisLifecycleListeners(
    fakeClient as unknown as Pick<Redis, "on">,
    "[SocketIO:RedisSub]",
    { errorLabel: "error" }
  );

  assert.equal(fakeClient.listenerCount("error"), 1);
  assert.equal(fakeClient.listenerCount("connect"), 1);
  assert.equal(fakeClient.listenerCount("ready"), 1);
  assert.equal(fakeClient.listenerCount("reconnecting"), 1);
  assert.equal(fakeClient.listenerCount("close"), 1);
  assert.equal(fakeClient.listenerCount("end"), 1);

  const origLog = console.log;
  const origError = console.error;
  const logs: string[] = [];
  const errors: unknown[][] = [];
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args);

  try {
    fakeClient.emit("connect");
    fakeClient.emit("ready");
    fakeClient.emit("close");
    fakeClient.emit("reconnecting", 200);
    fakeClient.emit("end");
    fakeClient.emit(
      "error",
      Object.assign(
        new Error("AUTH failed for rediss://default:LeakedPass@cluster.upstash.io:6379"),
        { code: "WRONGPASS" }
      )
    );

    assert.ok(logs.includes("[SocketIO:RedisSub] connected"));
    assert.ok(logs.includes("[SocketIO:RedisSub] ready"));
    assert.ok(logs.includes("[SocketIO:RedisSub] close"));
    assert.ok(logs.includes("[SocketIO:RedisSub] reconnecting (delay=200ms)"));
    assert.ok(logs.includes("[SocketIO:RedisSub] end"));

    assert.equal(errors.length, 1);
    const serialized = JSON.stringify(errors[0]);
    assert.ok(serialized.includes("WRONGPASS"));
    assert.equal(serialized.includes("LeakedPass"), false);
    assert.equal(serialized.includes("cluster.upstash.io"), false);
  } finally {
    console.log = origLog;
    console.error = origError;
  }

  // Rate limiter logs sanitized Redis failure and still returns 503 fail-closed
  const failingClient = {
    call: async (cmd: string) => {
      if (cmd === "SCRIPT") return "sha-ok";
      throw new Error(
        "MaxRetriesPerRequestError rediss://default:LimiterSecret@secret.upstash.io:6379"
      );
    },
  } as unknown as Redis;

  const limiter = createSharedRateLimiter({
    scope: "diag-redaction-test",
    prefix: `rl:jheelrakshak_test:diag:${Date.now()}:`,
    windowMs: 60_000,
    max: 5,
    failureMode: "fail-closed",
    getRedisClient: () => failingClient,
  });
  await new Promise((r) => setTimeout(r, 25));

  const app = express();
  app.use(limiter);
  app.get("/api/ping", (_req, res) => res.status(200).json({ ok: true }));
  app.use(errorHandler);

  const srv = createServer(app);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const rlErrors: string[] = [];
  console.error = (...args: unknown[]) => rlErrors.push(JSON.stringify(args));
  try {
    const port = (srv.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`);
    assert.equal(res.status, 503);
    const combined = rlErrors.join("\n");
    assert.ok(combined.includes("[RateLimiter:diag-redaction-test] redis error:"));
    assert.equal(combined.includes("LimiterSecret"), false);
    assert.equal(combined.includes("secret.upstash.io"), false);
  } finally {
    console.error = origError;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("7. Socket instrumentation captures TLS connect/secureConnect/end/timeout/error/close(hadError) once per socket across reconnects without leaking secrets", async () => {
  const createMockTlsSocket = (overrides: Record<string, unknown> = {}) => {
    const sock = new EventEmitter() as EventEmitter & {
      encrypted: boolean;
      authorized: boolean;
      authorizationError: unknown;
      alpnProtocol: string | false;
      getProtocol: () => string | null;
      bytesRead: number;
      bytesWritten: number;
      destroyed: boolean;
    };
    sock.encrypted = true;
    sock.authorized = true;
    sock.authorizationError = null;
    sock.alpnProtocol = false;
    sock.getProtocol = () => "TLSv1.3";
    sock.bytesRead = 0;
    sock.bytesWritten = 64;
    sock.destroyed = false;
    Object.assign(sock, overrides);
    return sock;
  };

  const origLog = console.log;
  const origError = console.error;
  const infoLogs: string[] = [];
  const errLogs: string[] = [];
  console.log = (...args: unknown[]) => infoLogs.push(args.map((a) => JSON.stringify(a)).join(" "));
  console.error = (...args: unknown[]) => errLogs.push(args.map((a) => JSON.stringify(a)).join(" "));

  try {
    const sock1 = createMockTlsSocket({
      authorizationError: "AUTH SuperSecretAuth99 failed for rediss://default:SockPass@upstash-sock.upstash.io:6379",
    });
    const fakeClient = new EventEmitter() as EventEmitter & {
      status: string;
      stream?: unknown;
    };
    fakeClient.status = "connecting";
    fakeClient.stream = sock1;

    attachRedisLifecycleListeners(
      fakeClient as unknown as Pick<Redis, "on">,
      "[Redis:diag-sock]"
    );

    // Calling attachRedisSocketListeners again on the same stream must be a WeakSet no-op
    attachRedisSocketListeners(sock1, "[Redis:diag-sock]", () => fakeClient.status);
    assert.equal(sock1.listenerCount("connect"), 1);
    assert.equal(sock1.listenerCount("secureConnect"), 1);
    assert.equal(sock1.listenerCount("end"), 1);
    assert.equal(sock1.listenerCount("timeout"), 1);
    assert.equal(sock1.listenerCount("error"), 1);
    assert.equal(sock1.listenerCount("close"), 1);

    sock1.emit("connect");
    sock1.emit("secureConnect");
    sock1.emit("timeout");
    sock1.emit(
      "error",
      new Error("TLS error on rediss://default:ErrSecret123@private.upstash.io:6379 AUTH TopSecretAuth")
    );
    sock1.emit("end");
    sock1.destroyed = true;
    sock1.emit("close", true);

    // Simulate reconnect creating a brand-new socket instance on client.stream
    const sock2 = createMockTlsSocket({ bytesRead: 12, bytesWritten: 48 });
    fakeClient.status = "connecting";
    fakeClient.emit("connecting");
    process.nextTick(() => {
      fakeClient.stream = sock2;
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(sock2.listenerCount("connect"), 1);
    assert.equal(sock2.listenerCount("close"), 1);
    sock2.emit("connect");
    sock2.emit("secureConnect");
    sock2.emit("end");
    sock2.emit("close", false);

    const allInfo = infoLogs.join("\n");
    const allErr = errLogs.join("\n");
    assert.ok(allInfo.includes("socket created (isTls=true"));
    assert.ok(allInfo.includes("socket connect (isTls=true"));
    assert.ok(allInfo.includes("socket secureConnect"));
    assert.ok(allInfo.includes('"tlsProtocol":"TLSv1.3"'));
    assert.ok(allInfo.includes('"authorized":true'));
    assert.ok(allInfo.includes("socket end"));
    assert.ok(allInfo.includes("socket close"));
    assert.ok(allInfo.includes('"hadError":true'));
    assert.ok(allInfo.includes('"hadError":false'));
    assert.ok(allErr.includes("socket timeout"));
    assert.ok(allErr.includes("socket error:"));

    const combined = `${allInfo}\n${allErr}`;
    assert.equal(combined.includes("SuperSecretAuth99"), false);
    assert.equal(combined.includes("SockPass"), false);
    assert.equal(combined.includes("upstash-sock.upstash.io"), false);
    assert.equal(combined.includes("ErrSecret123"), false);
    assert.equal(combined.includes("private.upstash.io"), false);
    assert.equal(combined.includes("TopSecretAuth"), false);
  } finally {
    console.log = origLog;
    console.error = origError;
  }
});

test("8. Real ioredis client instruments each socket across reconnects when remote closes cleanly pre-ready", async () => {
  const srv = createNetServer((socket) => {
    socket.once("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));

  const origLog = console.log;
  const origError = console.error;
  const logs: string[] = [];
  console.log = (...args: unknown[]) => logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  console.error = (...args: unknown[]) => logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));

  let client: Redis | undefined;
  try {
    const port = (srv.address() as { port: number }).port;
    client = new Redis(`redis://default:LoopbackSecret99@127.0.0.1:${port}`, {
      connectTimeout: 2_000,
      enableReadyCheck: false,
      retryStrategy: (times) => (times > 1 ? null : 40),
    });
    attachRedisLifecycleListeners(client, "[Redis:loopback-diag]");

    await new Promise<void>((resolve) => {
      const doneTimer = setTimeout(resolve, 2_000);
      doneTimer.unref();
      client?.once("end", () => {
        clearTimeout(doneTimer);
        resolve();
      });
    });

    const createdLogs = logs.filter((l) => l.includes("[Redis:loopback-diag] socket created"));
    const closeLogs = logs.filter((l) => l.includes("[Redis:loopback-diag] socket close"));
    const endLogs = logs.filter((l) => l.includes("[Redis:loopback-diag] socket end"));

    assert.equal(createdLogs.length, 2, `Expected 2 socket created logs, got: ${JSON.stringify(logs)}`);
    assert.equal(closeLogs.length, 2, `Expected 2 socket close logs, got: ${JSON.stringify(logs)}`);
    assert.equal(endLogs.length, 2, `Expected 2 socket end logs, got: ${JSON.stringify(logs)}`);
    assert.ok(closeLogs.every((l) => l.includes('"hadError":false')));
    assert.ok(closeLogs.every((l) => l.includes('"socketEnded":true')));
    assert.equal(logs.join("\n").includes("LoopbackSecret99"), false);
  } finally {
    console.log = origLog;
    console.error = origError;
    if (client && client.status !== "end") {
      client.disconnect();
    }
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("9. parseSanitizedRespPreview decodes RESP error frames safely and redacts secrets without exposing bulk values", () => {
  const errBuf = Buffer.from("-ERR max daily request limit exceeded\r\n", "utf8");
  assert.equal(errBuf.length, 39);
  const parsedErr = parseSanitizedRespPreview(errBuf);
  assert.equal(parsedErr.byteLength, 39);
  assert.deepEqual(parsedErr.frames, [
    { type: "error", message: "ERR max daily request limit exceeded" },
  ]);

  const blobErrBody = "ERR token=TokSecret99 host=rediss://u:p@x.upstash.io";
  const leakyPipeline = Buffer.from(
    "+OK\r\n" +
      "-ERR AUTH SuperSecretAuth77 for rediss://default:PwdSecret@leak.upstash.io:6379\r\n" +
      `!${Buffer.byteLength(blobErrBody, "utf8")}\r\n${blobErrBody}\r\n` +
      "$14\r\nSecretUserVal1\r\n",
    "utf8"
  );
  const parsedPipeline = parseSanitizedRespPreview(leakyPipeline);
  assert.deepEqual(parsedPipeline.frames[0], { type: "ok" });
  assert.equal(parsedPipeline.frames[1].type, "error");
  assert.equal(parsedPipeline.frames[2].type, "blob_error");
  assert.deepEqual(parsedPipeline.frames[3], { type: "bulk_string", length: 14 });

  const serialized = JSON.stringify(parsedPipeline);
  assert.equal(serialized.includes("SuperSecretAuth77"), false);
  assert.equal(serialized.includes("PwdSecret"), false);
  assert.equal(serialized.includes("leak.upstash.io"), false);
  assert.equal(serialized.includes("TokSecret99"), false);
  assert.equal(serialized.includes("SecretUserVal1"), false);

  const nonResp = parseSanitizedRespPreview(
    Buffer.from("HTTP/1.1 403 Forbidden password=HttpSecret12", "utf8")
  );
  assert.equal(nonResp.frames[0].type, "raw");
  assert.equal(JSON.stringify(nonResp).includes("HttpSecret12"), false);
});

test("10. Pre-ready data observer logs sanitized RESP error on early server close without consuming data, and stops on ready", async () => {
  // Case A: Server sends 43-byte RESP error and closes cleanly during ioredis v6 handshake
  const respErrorPayload = "-ERR test handshake limit reached 1234567\r\n";
  assert.equal(Buffer.byteLength(respErrorPayload, "utf8"), 43);

  const errSrv = createNetServer((socket) => {
    socket.once("data", () => {
      socket.end(respErrorPayload);
    });
  });
  await new Promise<void>((r) => errSrv.listen(0, "127.0.0.1", r));

  const origLog = console.log;
  const origError = console.error;
  const logs: string[] = [];
  console.log = (...args: unknown[]) =>
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  console.error = (...args: unknown[]) =>
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));

  let errClient: Redis | undefined;
  try {
    const port = (errSrv.address() as { port: number }).port;
    errClient = new Redis(`redis://default:SecretToken88@127.0.0.1:${port}`, {
      connectTimeout: 2_000,
      enableReadyCheck: false,
      retryStrategy: () => null,
    });
    attachRedisLifecycleListeners(errClient, "[Redis:resp43-diag]");

    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 2_000);
      t.unref();
      errClient?.once("end", () => {
        clearTimeout(t);
        resolve();
      });
    });

    const respLogs = logs.filter((l) =>
      l.includes("[Redis:resp43-diag] socket pre-ready response")
    );
    assert.equal(respLogs.length, 1, `Expected 1 pre-ready response log, got: ${JSON.stringify(logs)}`);
    assert.ok(respLogs[0].includes('"byteLength":43'));
    assert.ok(respLogs[0].includes("ERR test handshake limit reached 1234567"));
    assert.equal(logs.join("\n").includes("SecretToken88"), false);
  } finally {
    console.log = origLog;
    console.error = origError;
    if (errClient && errClient.status !== "end") {
      errClient.disconnect();
    }
    await new Promise<void>((r) => errSrv.close(() => r()));
  }

  // Case B: Healthy server completes RESP3 HELLO handshake cleanly without data interference or post-ready logging
  const okSrv = createNetServer((socket) => {
    socket.on("data", (buf) => {
      const req = buf.toString("utf8");
      let replies = "";
      if (req.toLowerCase().includes("hello")) {
        replies += "%2\r\n$6\r\nserver\r\n$5\r\nredis\r\n$5\r\nproto\r\n:3\r\n";
      }
      if (req.includes("LIB-VER")) replies += "+OK\r\n";
      if (req.includes("LIB-NAME")) replies += "+OK\r\n";
      if (req.includes("MAINT_NOTIFICATIONS")) replies += "+OK\r\n";
      if (req.toLowerCase().includes("ping")) replies += "+PONG\r\n";
      if (replies) socket.write(replies);
    });
  });
  await new Promise<void>((r) => okSrv.listen(0, "127.0.0.1", r));

  const healthyLogs: string[] = [];
  console.log = (...args: unknown[]) =>
    healthyLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  console.error = (...args: unknown[]) =>
    healthyLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));

  let okClient: Redis | undefined;
  try {
    const port = (okSrv.address() as { port: number }).port;
    okClient = new Redis(`redis://default:HealthyPass@127.0.0.1:${port}`, {
      connectTimeout: 2_000,
      enableReadyCheck: false,
      retryStrategy: () => null,
    });
    attachRedisLifecycleListeners(okClient, "[Redis:healthy-diag]");

    const pong = await okClient.ping();
    assert.equal(pong, "PONG");
    okClient.disconnect();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(
      healthyLogs.some((l) => l.includes("socket pre-ready response")),
      false
    );
  } finally {
    console.log = origLog;
    console.error = origError;
    if (okClient && okClient.status !== "end") {
      okClient.disconnect();
    }
    await new Promise<void>((r) => okSrv.close(() => r()));
  }
});
