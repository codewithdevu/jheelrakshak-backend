import { Worker } from "bullmq";
import { connectDB, disconnectDB } from "./config/db.js";
import { env, validateEnvObject } from "./config/env.js";
import { createGracefulShutdown } from "./config/lifecycle.js";
import { runBoundedCheck } from "./config/readiness.js";
import {
  closeRedisConnections,
  getWorkerRedisConnection,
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

export interface WorkerShutdownDeps {
  worker: Worker<ProcessComplaintJobData> | null;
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
  registerSignals?: boolean;
  timeoutMs?: number;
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
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const checkRedisPing =
    deps.checkRedisPing ??
    (async () => {
      const pong = await getWorkerRedisConnection().ping();
      return pong === "PONG";
    });

  await connectDatabase();

  const redisReady = await runBoundedCheck(checkRedisPing, timeoutMs);
  if (!redisReady) {
    await Promise.allSettled([closeRedis(), disconnectDatabase()]);
    throw new Error(
      "Worker startup aborted: Redis readiness PING failed (component=worker)"
    );
  }
}

/**
 * Creates a graceful shutdown handler for the standalone BullMQ worker process.
 */
export function createWorkerShutdown(deps: WorkerShutdownDeps): () => Promise<void> {
  const {
    worker,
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
      stopRecovery();
      const firstResult = await Promise.allSettled([stopWorker(worker)]);
      const tailResults = await Promise.allSettled([
        closeQueue(),
        disconnectDatabase(),
      ]);
      for (const r of [...firstResult, ...tailResults]) {
        if (r.status === "rejected") {
          throw r.reason;
        }
      }
    },
  });
}

export async function startWorkerProcess(
  deps: WorkerStartDeps = {}
): Promise<{
  worker: Worker<ProcessComplaintJobData>;
  shutdown: () => Promise<void>;
}> {
  const existing = getActiveComplaintWorker();
  if (existing) {
    return {
      worker: existing,
      shutdown: createWorkerShutdown({ worker: existing }),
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

  console.log(
    `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Dedicated BullMQ worker running (prefix=${env.BULLMQ_QUEUE_PREFIX}, env=${env.NODE_ENV})`
  );

  const shutdown = createWorkerShutdown({
    worker,
    disconnectDatabase: deps.disconnectDatabase,
  });

  if (deps.registerSignals ?? true) {
    process.on("SIGINT", () => {
      void shutdown();
    });
    process.on("SIGTERM", () => {
      void shutdown();
    });
  }

  return { worker, shutdown };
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
