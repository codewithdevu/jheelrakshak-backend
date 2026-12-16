import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Worker } from "bullmq";
import type { ProcessComplaintJobData } from "../queues/complaintQueue.js";
import {
  getActiveComplaintWorker,
  isRecoverySchedulerRunning,
  startComplaintWorker,
  startRecoveryScheduler,
  stopComplaintWorker,
  stopRecoveryScheduler,
} from "../workers/complaintWorker.js";
import {
  createServerShutdown,
  shouldStartServerRecoveryScheduler,
} from "../server.js";
import {
  createWorkerShutdown,
  shouldStartWorkerRecoveryScheduler,
  startWorkerHealthServer,
  startWorkerProcess,
  WORKER_HEALTH_HOST,
  WORKER_HEALTH_PATH,
} from "../worker.js";
import { createGracefulShutdown } from "../config/lifecycle.js";

test.afterEach(async () => {
  stopRecoveryScheduler();
  await stopComplaintWorker().catch(() => {});
});

test("1. startComplaintWorker enforces singleton per process and resets on stopComplaintWorker", async () => {
  let factoryCalls = 0;
  let closedCalls = 0;

  const fakeFactory = () => {
    factoryCalls++;
    const emitter = new EventEmitter() as unknown as Worker<ProcessComplaintJobData> & {
      close: () => Promise<void>;
    };
    emitter.close = async () => {
      closedCalls++;
    };
    return emitter;
  };

  const w1 = startComplaintWorker({
    connection: {} as never,
    workerFactory: fakeFactory,
  });
  const w2 = startComplaintWorker({
    connection: {} as never,
    workerFactory: fakeFactory,
  });

  assert.equal(w1, w2);
  assert.equal(factoryCalls, 1);
  assert.equal(getActiveComplaintWorker(), w1);

  await stopComplaintWorker(w1);
  assert.equal(closedCalls, 1);
  assert.equal(getActiveComplaintWorker(), null);

  const w3 = startComplaintWorker({
    connection: {} as never,
    workerFactory: fakeFactory,
  });
  assert.notEqual(w3, w1);
  assert.equal(factoryCalls, 2);

  await stopComplaintWorker(w3);
});

test("2. Recovery scheduler prevents duplicates in-process and separates web vs worker ownership", () => {
  assert.equal(isRecoverySchedulerRunning(), false);
  startRecoveryScheduler(60_000);
  assert.equal(isRecoverySchedulerRunning(), true);
  // Second call is a safe no-op
  startRecoveryScheduler(60_000);
  assert.equal(isRecoverySchedulerRunning(), true);
  stopRecoveryScheduler();
  assert.equal(isRecoverySchedulerRunning(), false);

  assert.equal(shouldStartServerRecoveryScheduler(undefined), false);
  assert.equal(shouldStartServerRecoveryScheduler("false"), false);
  assert.equal(shouldStartServerRecoveryScheduler("true"), true);

  assert.equal(shouldStartWorkerRecoveryScheduler(undefined), true);
  assert.equal(shouldStartWorkerRecoveryScheduler("true"), true);
  assert.equal(shouldStartWorkerRecoveryScheduler("false"), false);
});

test("3. createWorkerShutdown closes recovery scheduler, worker, queue, and MongoDB cleanly and is idempotent", async () => {
  const order: string[] = [];
  let exitCode: number | null = null;

  const fakeWorker = {
    close: async () => {
      order.push("worker.close");
    },
  } as unknown as Worker<ProcessComplaintJobData>;

  const shutdown = createWorkerShutdown({
    worker: fakeWorker,
    stopRecovery: () => order.push("stopRecovery"),
    stopWorker: async (w) => {
      if (w) await w.close();
      order.push("stopWorker");
    },
    closeQueue: async () => {
      order.push("closeQueue");
    },
    disconnectDatabase: async () => {
      order.push("disconnectDB");
    },
    onExit: (code) => {
      exitCode = code;
    },
  });

  await Promise.all([shutdown(), shutdown()]);

  assert.equal(exitCode, 0);
  assert.deepEqual(order, [
    "stopRecovery",
    "worker.close",
    "stopWorker",
    "closeQueue",
    "disconnectDB",
  ]);
});

test("4. createServerShutdown closes recovery scheduler, sockets, http server, queue, redis, and MongoDB safely", async () => {
  const order: string[] = [];
  let exitCode: number | null = null;

  const fakeHttp = {
    listening: true,
    close: (cb?: (err?: Error) => void) => {
      order.push("http.close");
      cb?.();
      return fakeHttp as never;
    },
  };

  const shutdown = createServerShutdown({
    httpServer: fakeHttp,
    stopRecovery: () => order.push("stopRecovery"),
    closeSocket: async () => {
      order.push("closeSocket");
    },
    closeQueue: async () => {
      order.push("closeQueue");
    },
    closeRedis: async () => {
      order.push("closeRedis");
    },
    disconnectDatabase: async () => {
      order.push("disconnectDB");
    },
    onExit: (code) => {
      exitCode = code;
    },
  });

  await shutdown();

  assert.equal(exitCode, 0);
  assert.deepEqual(order, [
    "stopRecovery",
    "closeSocket",
    "http.close",
    "closeQueue",
    "closeRedis",
    "disconnectDB",
  ]);
});

test("5. createGracefulShutdown forces exit(1) when cleanup hangs past timeout", async () => {
  let exitCode: number | null = null;
  const shutdown = createGracefulShutdown({
    name: "TimeoutTest",
    timeoutMs: 30,
    cleanup: () => new Promise<void>(() => {}),
    onExit: (code) => {
      exitCode = code;
    },
  });

  await Promise.race([
    shutdown(),
    new Promise((resolve) => setTimeout(resolve, 80)),
  ]);

  assert.equal(exitCode, 1);
});

test("6. HTTP server entry point does not import or start BullMQ worker", () => {
  const serverSrc = fs.readFileSync(
    path.resolve(__dirname, "../server.ts"),
    "utf8"
  );
  assert.equal(serverSrc.includes("startComplaintWorker"), false);
});

test("7. Worker entry point stays isolated from Express API server and Socket.IO", () => {
  const workerSrc = fs.readFileSync(
    path.resolve(__dirname, "../worker.ts"),
    "utf8"
  );
  assert.equal(workerSrc.includes("./app"), false);
  assert.equal(workerSrc.includes("./server"), false);
  assert.equal(workerSrc.includes("express"), false);
  assert.equal(workerSrc.includes("initSocketServer"), false);
  assert.equal(WORKER_HEALTH_HOST, "0.0.0.0");
  assert.equal(WORKER_HEALTH_PATH, "/health");
});

test("8. Worker HTTP health server reports running/redis status safely and omits secrets", async () => {
  let redisOk = true;
  let workerRunning = true;
  let shuttingDown = false;

  const srv = await startWorkerHealthServer({
    port: 0,
    isWorkerRunning: () => workerRunning,
    isShuttingDown: () => shuttingDown,
    checkRedisPing: async () => redisOk,
    redisTimeoutMs: 50,
  });

  try {
    const addr = srv.address() as { address: string; port: number };
    assert.equal(addr.address, "0.0.0.0");
    const base = `http://127.0.0.1:${addr.port}`;

    // Healthy 200 GET /health
    const okRes = await fetch(`${base}${WORKER_HEALTH_PATH}`);
    const okText = await okRes.text();
    const okBody = JSON.parse(okText) as {
      success: boolean;
      service: string;
      status: string;
      checks: { worker: string; redis: string };
    };
    assert.equal(okRes.status, 200);
    assert.equal(okBody.success, true);
    assert.equal(okBody.service, "jheelrakshak-worker");
    assert.equal(okBody.status, "ok");
    assert.deepEqual(okBody.checks, { worker: "running", redis: "ok" });
    assert.equal(okText.includes("rediss://"), false);
    assert.equal(okText.includes("mongodb+srv://"), false);

    // HEAD /health
    const headRes = await fetch(`${base}${WORKER_HEALTH_PATH}`, {
      method: "HEAD",
    });
    assert.equal(headRes.status, 200);

    // Unknown path -> 404, wrong method -> 405
    const notFoundRes = await fetch(`${base}/api/complaints`);
    assert.equal(notFoundRes.status, 404);
    const badMethodRes = await fetch(`${base}${WORKER_HEALTH_PATH}`, {
      method: "POST",
    });
    assert.equal(badMethodRes.status, 405);

    // Redis down -> 503
    redisOk = false;
    const redisFailRes = await fetch(`${base}${WORKER_HEALTH_PATH}`);
    const redisFailBody = (await redisFailRes.json()) as {
      success: boolean;
      status: string;
      checks: { worker: string; redis: string };
    };
    assert.equal(redisFailRes.status, 503);
    assert.equal(redisFailBody.success, false);
    assert.equal(redisFailBody.status, "not_ready");
    assert.deepEqual(redisFailBody.checks, { worker: "running", redis: "fail" });

    // Stopping -> 503 worker=stopping
    redisOk = true;
    shuttingDown = true;
    const stoppingRes = await fetch(`${base}${WORKER_HEALTH_PATH}`);
    const stoppingBody = (await stoppingRes.json()) as {
      checks: { worker: string; redis: string };
    };
    assert.equal(stoppingRes.status, 503);
    assert.equal(stoppingBody.checks.worker, "stopping");

    // Stopped -> 503 worker=stopped
    shuttingDown = false;
    workerRunning = false;
    const stoppedRes = await fetch(`${base}${WORKER_HEALTH_PATH}`);
    const stoppedBody = (await stoppedRes.json()) as {
      checks: { worker: string; redis: string };
    };
    assert.equal(stoppedRes.status, 503);
    assert.equal(stoppedBody.checks.worker, "stopped");
  } finally {
    await new Promise<void>((r) => {
      srv.close(() => r());
      srv.closeIdleConnections?.();
    });
  }
});

test("9. startWorkerProcess binds lightweight health server on PORT and shutdown closes it cleanly", async () => {
  let dbConnected = false;
  let dbDisconnected = false;
  let workerClosed = false;
  let recoveryStarted = false;
  let exitCode: number | null = null;

  const fakeWorker = Object.assign(new EventEmitter(), {
    close: async () => {
      workerClosed = true;
    },
  }) as unknown as Worker<ProcessComplaintJobData>;

  const result = await startWorkerProcess({
    envVars: {
      ...process.env,
      NODE_ENV: "test",
    },
    connectDatabase: async () => {
      dbConnected = true;
    },
    disconnectDatabase: async () => {
      dbDisconnected = true;
    },
    checkRedisPing: async () => true,
    startWorker: () => fakeWorker,
    startRecovery: () => {
      recoveryStarted = true;
    },
    enableHealthServer: true,
    port: 0,
    registerSignals: false,
    onExit: (code) => {
      exitCode = code;
    },
  });

  assert.equal(dbConnected, true);
  assert.equal(recoveryStarted, true);
  assert.ok(result.healthServer && result.healthServer.listening);

  const addr = result.healthServer.address() as { address: string; port: number };
  assert.equal(addr.address, "0.0.0.0");
  const res = await fetch(`http://127.0.0.1:${addr.port}${WORKER_HEALTH_PATH}`);
  assert.equal(res.status, 200);

  await result.shutdown();
  assert.equal(workerClosed, true);
  assert.equal(dbDisconnected, true);
  assert.equal(result.healthServer.listening, false);
  assert.equal(exitCode, 0);
});
