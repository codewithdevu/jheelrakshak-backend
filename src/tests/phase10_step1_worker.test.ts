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
