import {
  createServer,
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from "node:http";
import { Worker } from "bullmq";
import { connectDB, disconnectDB } from "./config/db.js";
import { env, validateEnvObject } from "./config/env.js";
import { createGracefulShutdown } from "./config/lifecycle.js";
import { runBoundedCheck } from "./config/readiness.js";
import {
  closeRedisConnections,
  getWorkerRedisConnection,
  REDIS_CONNECT_TIMEOUT_MS,
} from "./config/redis.js";
import {
  closeComplaintQueue,
  PROCESS_NEW_COMPLAINT_QUEUE,
  ProcessComplaintJobData,
} from "./queues/complaintQueue.js";
import {
  getActiveComplaintWorker,
  startComplaintWorker,
  startRecoveryScheduler,
  stopComplaintWorker,
  stopRecoveryScheduler,
} from "./workers/complaintWorker.js";

/**
 * The dedicated worker owns the outbox/stale-job recovery scheduler by default
 * unless explicitly disabled via ENABLE_RECOVERY_SCHEDULER=false.
 */
export function shouldStartWorkerRecoveryScheduler(
  flag = process.env.ENABLE_RECOVERY_SCHEDULER
): boolean {
  return flag !== "false";
}

export const WORKER_HEALTH_PATH = "/health";
export const WORKER_HEALTH_HOST = "0.0.0.0";
export const WORKER_HEALTH_REDIS_TIMEOUT_MS = REDIS_CONNECT_TIMEOUT_MS;

export interface WorkerHealthServer {
  listening: boolean;
  close: (cb?: (err?: Error) => void) => unknown;
  closeIdleConnections?: () => void;
  address?: () => unknown;
}

export interface WorkerHealthDeps {
  isWorkerRunning?: () => boolean;
  isShuttingDown?: () => boolean;
  checkRedisPing?: () => Promise<boolean>;
  redisTimeoutMs?: number;
}

export interface WorkerShutdownDeps {
  worker: Worker<ProcessComplaintJobData> | null;
  healthServer?: WorkerHealthServer | null;
  onStopping?: () => void;
  stopRecovery?: () => void;
  stopWorker?: (worker?: Worker<ProcessComplaintJobData> | null) => Promise<void>;
  closeQueue?: () => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

export interface WorkerStartDeps {
  envVars?: Record<string, string | undefined>;
  connectDatabase?: () => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  checkRedisPing?: () => Promise<boolean>;
  closeRedis?: () => Promise<void>;
  startWorker?: typeof startComplaintWorker;
  startRecovery?: typeof startRecoveryScheduler;
  enableRecoveryFlag?: string;
  enableHealthServer?: boolean;
  host?: string;
  port?: number;
  registerSignals?: boolean;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

async function pingWorkerRedis(): Promise<boolean> {
  try {
    const pong = await getWorkerRedisConnection().ping();
    return pong === "PONG";
  } catch {
    return false;
  }
}

/**
 * Evaluates worker and Redis health for Render web-service probes without
 * exposing connection URLs, credentials, or internal errors.
 */
export async function evaluateWorkerHealth(deps: WorkerHealthDeps = {}): Promise<{
  ok: boolean;
  workerState: "running" | "stopping" | "stopped";
  redisState: "ok" | "fail";
}> {
  const shuttingDown = deps.isShuttingDown?.() ?? false;
  const workerRunning = deps.isWorkerRunning
    ? deps.isWorkerRunning()
    : Boolean(getActiveComplaintWorker());
  const workerState: "running" | "stopping" | "stopped" = shuttingDown
    ? "stopping"
    : workerRunning
      ? "running"
      : "stopped";

  const redisTimeoutMs = deps.redisTimeoutMs ?? WORKER_HEALTH_REDIS_TIMEOUT_MS;
  const checkRedisPing = deps.checkRedisPing ?? pingWorkerRedis;
  const redisOk = await runBoundedCheck(checkRedisPing, redisTimeoutMs);
  const redisState: "ok" | "fail" = redisOk ? "ok" : "fail";

  return {
    ok: workerState === "running" && redisState === "ok",
    workerState,
    redisState,
  };
}

/**
 * Creates a lightweight HTTP request handler exposing GET/HEAD /health without
 * loading Express or API routes.
 */
export function createWorkerHealthRequestListener(deps: WorkerHealthDeps = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || "GET").toUpperCase();
    let pathname: string;
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      pathname = "/";
    }

    if (pathname !== WORKER_HEALTH_PATH) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "Not found" }));
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "Method not allowed" }));
      return;
    }

    const health = await evaluateWorkerHealth(deps);
    const statusCode = health.ok ? 200 : 503;
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    if (method === "HEAD") {
      res.end();
      return;
    }

    res.end(
      JSON.stringify({
        success: health.ok,
        service: "jheelrakshak-worker",
        status: health.ok ? "ok" : "not_ready",
        checks: {
          worker: health.workerState,
          redis: health.redisState,
        },
        uptimeSeconds: Math.floor(process.uptime()),
      })
    );
  };
}

/**
 * Starts the lightweight worker HTTP health server bound to 0.0.0.0 and PORT.
 */
export async function startWorkerHealthServer(
  options: WorkerHealthDeps & { host?: string; port?: number } = {}
): Promise<HttpServer> {
  const host = options.host ?? WORKER_HEALTH_HOST;
  const port = options.port ?? env.PORT;
  const server = createServer((req, res) => {
    void createWorkerHealthRequestListener(options)(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            success: false,
            service: "jheelrakshak-worker",
            status: "error",
          })
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const boundHost =
    addr && typeof addr === "object" && "address" in addr ? addr.address : host;
  const boundPort =
    addr && typeof addr === "object" && "port" in addr ? addr.port : port;
  console.log(
    `[WorkerHealth] Listening on ${boundHost}:${boundPort} (${WORKER_HEALTH_PATH})`
  );

  return server;
}

/**
 * Validates required configuration, connects MongoDB, and verifies Redis PING
 * before the worker registers as a BullMQ consumer.
 */
export async function verifyWorkerReadiness(
  deps: WorkerStartDeps = {}
): Promise<void> {
  const envVars = deps.envVars ?? process.env;
  const parsed = validateEnvObject(envVars);
  if (!parsed.success) {
    throw new Error(
      "Worker startup aborted: invalid environment configuration"
    );
  }

  const connectDatabase = deps.connectDatabase ?? connectDB;
  const disconnectDatabase = deps.disconnectDatabase ?? disconnectDB;
  const closeRedis = deps.closeRedis ?? closeRedisConnections;
  const timeoutMs = deps.timeoutMs ?? WORKER_HEALTH_REDIS_TIMEOUT_MS;
  const checkRedisPing = deps.checkRedisPing ?? pingWorkerRedis;

  await connectDatabase();

  const redisReady = await runBoundedCheck(checkRedisPing, timeoutMs);
  if (!redisReady) {
    await Promise.allSettled([closeRedis(), disconnectDatabase()]);
    throw new Error(
      "Worker startup aborted: Redis readiness PING failed (component=worker)"
    );
  }
}

async function closeHealthHttpServer(
  healthServer?: WorkerHealthServer | null
): Promise<void> {
  if (!healthServer || !healthServer.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    healthServer.close((err?: Error) => (err ? reject(err) : resolve()));
    healthServer.closeIdleConnections?.();
  });
}

/**
 * Creates a graceful shutdown handler for the standalone BullMQ worker process.
 */
export function createWorkerShutdown(deps: WorkerShutdownDeps): () => Promise<void> {
  const {
    worker,
    healthServer,
    onStopping,
    stopRecovery = stopRecoveryScheduler,
    stopWorker = stopComplaintWorker,
    closeQueue = closeComplaintQueue,
    disconnectDatabase = disconnectDB,
    timeoutMs = 10_000,
    onExit,
  } = deps;

  return createGracefulShutdown({
    name: "ComplaintWorker",
    timeoutMs,
    onExit,
    cleanup: async () => {
      onStopping?.();
      stopRecovery();
      const firstResults = await Promise.allSettled([
        stopWorker(worker),
        closeHealthHttpServer(healthServer),
      ]);
      const tailResults = await Promise.allSettled([
        closeQueue(),
        disconnectDatabase(),
      ]);
      for (const r of [...firstResults, ...tailResults]) {
        if (r.status === "rejected") {
          throw r.reason;
        }
      }
    },
  });
}

let activeHealthServer: HttpServer | null = null;

export async function startWorkerProcess(
  deps: WorkerStartDeps = {}
): Promise<{
  worker: Worker<ProcessComplaintJobData>;
  healthServer: HttpServer | null;
  shutdown: () => Promise<void>;
}> {
  const existing = getActiveComplaintWorker();
  if (existing) {
    return {
      worker: existing,
      healthServer: activeHealthServer,
      shutdown: createWorkerShutdown({
        worker: existing,
        healthServer: activeHealthServer,
      }),
    };
  }

  try {
    await verifyWorkerReadiness(deps);
  } catch (err) {
    await Promise.allSettled([
      (deps.closeRedis ?? closeRedisConnections)(),
      (deps.disconnectDatabase ?? disconnectDB)(),
    ]);
    console.error(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Readiness preflight failed (worker=not_started):`,
      err instanceof Error ? err.message : "Unknown worker readiness error"
    );
    throw err;
  }

  const startWorkerFn = deps.startWorker ?? startComplaintWorker;
  const startRecoveryFn = deps.startRecovery ?? startRecoveryScheduler;

  const worker = startWorkerFn();
  if (shouldStartWorkerRecoveryScheduler(deps.enableRecoveryFlag)) {
    startRecoveryFn();
  }

  let shuttingDown = false;
  let healthServer: HttpServer | null = null;
  if (deps.enableHealthServer ?? true) {
    try {
      healthServer = await startWorkerHealthServer({
        host: deps.host,
        port: deps.port,
        isWorkerRunning: () =>
          deps.startWorker
            ? Boolean(worker) && !shuttingDown
            : Boolean(getActiveComplaintWorker()),
        isShuttingDown: () => shuttingDown,
        checkRedisPing: deps.checkRedisPing,
        redisTimeoutMs: deps.timeoutMs,
      });
      activeHealthServer = healthServer;
    } catch (err) {
      await Promise.allSettled([
        Promise.resolve(stopRecoveryScheduler()),
        stopComplaintWorker(worker),
        closeComplaintQueue(),
        (deps.closeRedis ?? closeRedisConnections)(),
        (deps.disconnectDatabase ?? disconnectDB)(),
      ]);
      throw err;
    }
  }

  console.log(
    `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Dedicated BullMQ worker running (prefix=${env.BULLMQ_QUEUE_PREFIX}, env=${env.NODE_ENV})`
  );

  const shutdown = createWorkerShutdown({
    worker,
    healthServer,
    onStopping: () => {
      shuttingDown = true;
      activeHealthServer = null;
    },
    disconnectDatabase: deps.disconnectDatabase,
    onExit: deps.onExit,
  });

  if (deps.registerSignals ?? true) {
    process.on("SIGINT", () => {
      void shutdown();
    });
    process.on("SIGTERM", () => {
      void shutdown();
    });
  }

  return { worker, healthServer, shutdown };
}

if (typeof require !== "undefined" && require.main === module) {
  startWorkerProcess().catch((err) => {
    console.error(
      "[Worker] Failed to start:",
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  });
}
