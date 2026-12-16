import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import { Redis } from "ioredis";
import { env } from "../config/env.js";
import {
  createSharedRateLimiter,
  RATE_LIMIT_RUNTIME_TIMEOUT_MS,
  RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS,
} from "../config/rateLimiter.js";
import {
  closeRedisConnections,
  getQueueRedisConnection,
  REDIS_CONNECT_TIMEOUT_MS,
} from "../config/redis.js";
import { errorHandler } from "../middleware/errorHandler.js";
import {
  acquireDistributedLock,
  releaseDistributedLock,
  renewDistributedLock,
  withDistributedLock,
} from "../services/distributedLock.js";
import {
  ACCOUNT_LOGIN_MAX_ATTEMPTS,
  clearAccountLoginAttempts,
  getLoginThrottleKey,
  isAccountLoginThrottled,
  recordFailedAccountLogin,
} from "../services/loginThrottle.js";

function makeTestRedisClient(): Redis {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
  });
}

function makeUnavailableRedisClient(): Redis {
  return {
    call: async () => {
      throw new Error("ECONNREFUSED redis unavailable");
    },
    get: async () => {
      throw new Error("ECONNREFUSED redis unavailable");
    },
    eval: async () => {
      throw new Error("ECONNREFUSED redis unavailable");
    },
    del: async () => {
      throw new Error("ECONNREFUSED redis unavailable");
    },
    set: async () => {
      throw new Error("ECONNREFUSED redis unavailable");
    },
  } as unknown as Redis;
}

const clientsToClose: Redis[] = [];

test.after(async () => {
  while (clientsToClose.length > 0) {
    const c = clientsToClose.pop();
    if (c) {
      await c.quit().catch(() => c.disconnect());
    }
  }
  await closeRedisConnections().catch(() => {});
});

test("1. Shared Redis rate limiter shares exact counters across two backend instances", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const prefix = `rl:jheelrakshak_test:p10step4:${Date.now()}:`;
  const limiterA = createSharedRateLimiter({
    scope: "shared-test",
    prefix,
    windowMs: 30_000,
    max: 5,
    getRedisClient: () => clientA,
    keyGenerator: (req) => (req.headers["x-client-key"] as string) || "anon",
  });
  const limiterB = createSharedRateLimiter({
    scope: "shared-test",
    prefix,
    windowMs: 30_000,
    max: 5,
    getRedisClient: () => clientB,
    keyGenerator: (req) => (req.headers["x-client-key"] as string) || "anon",
  });

  const appA = express();
  appA.use(limiterA);
  appA.get("/ping", (_req, res) => res.status(200).json({ instance: "A" }));
  appA.use(errorHandler);

  const appB = express();
  appB.use(limiterB);
  appB.get("/ping", (_req, res) => res.status(200).json({ instance: "B" }));
  appB.use(errorHandler);

  const srvA = createServer(appA);
  const srvB = createServer(appB);
  await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", r));

  try {
    const urlA = `http://127.0.0.1:${(srvA.address() as { port: number }).port}`;
    const urlB = `http://127.0.0.1:${(srvB.address() as { port: number }).port}`;
    const key = `user-${Date.now()}`;

    // 3 requests on Instance A + 2 requests on Instance B = 5 allowed
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${urlA}/ping`, { headers: { "x-client-key": key } });
      assert.equal(r.status, 200);
    }
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${urlB}/ping`, { headers: { "x-client-key": key } });
      assert.equal(r.status, 200);
    }

    // 6th across instances (hit on B, then A) returns 429 on both
    const blockedB = await fetch(`${urlB}/ping`, { headers: { "x-client-key": key } });
    const blockedA = await fetch(`${urlA}/ping`, { headers: { "x-client-key": key } });
    assert.equal(blockedB.status, 429);
    assert.equal(blockedA.status, 429);

    // Distinct key remains unaffected
    const otherRes = await fetch(`${urlA}/ping`, {
      headers: { "x-client-key": `other-${Date.now()}` },
    });
    assert.equal(otherRes.status, 200);

    await limiterA.resetKey(key);
  } finally {
    await new Promise<void>((r) => srvA.close(() => r()));
    await new Promise<void>((r) => srvB.close(() => r()));
  }
});

test("2. Shared rate limiter fails closed (HTTP 503) when Redis is unavailable without silent memory fallback", async () => {
  const deadClient = makeUnavailableRedisClient();
  const deadLimiter = createSharedRateLimiter({
    scope: "dead-test",
    prefix: `rl:jheelrakshak_test:dead:${Date.now()}:`,
    windowMs: 60_000,
    max: 5,
    failureMode: "fail-closed",
    getRedisClient: () => deadClient,
  });

  const testApp = express();
  testApp.get("/api/health", (_req, res) => res.status(200).json({ status: "ok" }));
  testApp.use(deadLimiter);
  testApp.post("/api/auth/login", (_req, res) => res.status(200).json({ ok: true }));
  testApp.use(errorHandler);

  const srv = createServer(testApp);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);

    const loginRes = await fetch(`${base}/api/auth/login`, { method: "POST" });
    assert.equal(loginRes.status, 503);
    const body = (await loginRes.json()) as { success: boolean; message: string };
    assert.equal(body.success, false);
    assert.equal(body.message.includes("ECONNREFUSED"), false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("3. Atomic login throttling handles concurrent attempts across two Redis clients and preserves expiry", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const email = `p10.concurrent.${Date.now()}@example.com`;
  const key = getLoginThrottleKey(email);
  assert.equal(key.includes(email), false);

  try {
    // Attempt 1 initializes window
    const c1 = await recordFailedAccountLogin(email, clientA, 60_000);
    assert.equal(c1, 1);
    const ttl1 = await clientA.pttl(key);
    assert.ok(ttl1 > 0 && ttl1 <= 60_000);

    // 4 concurrent failures across A and B (2 + 2)
    await new Promise((r) => setTimeout(r, 80));
    const counts = await Promise.all([
      recordFailedAccountLogin(email, clientA, 60_000),
      recordFailedAccountLogin(email, clientB, 60_000),
      recordFailedAccountLogin(email, clientA, 60_000),
      recordFailedAccountLogin(email, clientB, 60_000),
    ]);
    assert.equal(Math.max(...counts), ACCOUNT_LOGIN_MAX_ATTEMPTS);

    // PTTL was NOT reset back to 60_000
    const ttlLater = await clientB.pttl(key);
    assert.ok(ttlLater > 0 && ttlLater < ttl1);

    // Both instances see throttled=true
    assert.equal(await isAccountLoginThrottled(email, clientA), true);
    assert.equal(await isAccountLoginThrottled(email, clientB), true);

    await clearAccountLoginAttempts(email, clientA);
    assert.equal(await isAccountLoginThrottled(email, clientB), false);
  } finally {
    await clearAccountLoginAttempts(email, clientA).catch(() => {});
  }
});

test("4. Login throttling expires automatically after TTL and fails closed when Redis is unavailable", async () => {
  const client = makeTestRedisClient();
  clientsToClose.push(client);

  const email = `p10.expiry.${Date.now()}@example.com`;
  try {
    for (let i = 0; i < ACCOUNT_LOGIN_MAX_ATTEMPTS; i++) {
      await recordFailedAccountLogin(email, client, 180);
    }
    assert.equal(await isAccountLoginThrottled(email, client), true);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(await isAccountLoginThrottled(email, client), false);

    const deadClient = makeUnavailableRedisClient();
    await assert.rejects(
      () => isAccountLoginThrottled(email, deadClient),
      (err: { statusCode?: number }) => err.statusCode === 503
    );
    await assert.rejects(
      () => recordFailedAccountLogin(email, deadClient, 60_000),
      (err: { statusCode?: number }) => err.statusCode === 503
    );
  } finally {
    await clearAccountLoginAttempts(email, client).catch(() => {});
  }
});

test("5. Distributed lock verifies ownership on release, rejects wrong token, and enforces contention", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const lockKey = `lock:jheelrakshak_test:test-ownership:${Date.now()}`;
  const lockA = await acquireDistributedLock({
    key: lockKey,
    ttlMs: 2_000,
    acquireTimeoutMs: 500,
    redis: clientA,
  });

  try {
    // Wrong ownership token cannot delete A's lock
    const wrongRelease = await releaseDistributedLock(
      clientB,
      lockKey,
      "forged-token"
    );
    assert.equal(wrongRelease, false);
    assert.equal(await clientB.get(lockKey), lockA.token);

    // Second instance contending before TTL/release fails with 409
    await assert.rejects(
      () =>
        acquireDistributedLock({
          key: lockKey,
          ttlMs: 2_000,
          acquireTimeoutMs: 120,
          retryDelayMs: 20,
          redis: clientB,
        }),
      (err: { statusCode?: number }) => err.statusCode === 409
    );

    // Owner releases cleanly -> B can now acquire
    assert.equal(await lockA.release(), true);
    const lockB = await acquireDistributedLock({
      key: lockKey,
      ttlMs: 2_000,
      acquireTimeoutMs: 500,
      redis: clientB,
    });
    assert.notEqual(lockB.token, lockA.token);
    assert.equal(await lockB.release(), true);
  } finally {
    await clientA.del(lockKey).catch(() => {});
  }
});

test("6. Distributed lock recovers after TTL expiry without stale owner deleting new lock", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const lockKey = `lock:jheelrakshak_test:test-ttl:${Date.now()}`;
  const lockA = await acquireDistributedLock({
    key: lockKey,
    ttlMs: 150,
    acquireTimeoutMs: 300,
    redis: clientA,
  });

  try {
    // Simulate A stalling past TTL without releasing; B waits and recovers after TTL
    const lockB = await acquireDistributedLock({
      key: lockKey,
      ttlMs: 2_000,
      acquireTimeoutMs: 800,
      retryDelayMs: 25,
      redis: clientB,
    });
    assert.notEqual(lockB.token, lockA.token);

    // Late release by A with stale token MUST NOT delete B's active lock
    const staleReleased = await lockA.release();
    assert.equal(staleReleased, false);
    assert.equal(await clientB.get(lockKey), lockB.token);

    assert.equal(await lockB.release(), true);
  } finally {
    await clientA.del(lockKey).catch(() => {});
  }
});

test("7. Concurrent assignments across two Redis clients execute mutually exclusively and fail closed if Redis is down", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const lockKey = `lock:jheelrakshak_test:test-mutex:${Date.now()}`;
  let activeCriticals = 0;
  let maxOverlap = 0;
  let sharedAssignedOfficer = "none";

  const runCritical = async (redis: Redis, officerName: string) => {
    return withDistributedLock(
      { key: lockKey, ttlMs: 3_000, acquireTimeoutMs: 3_000, redis },
      async () => {
        activeCriticals++;
        maxOverlap = Math.max(maxOverlap, activeCriticals);
        await new Promise((r) => setTimeout(r, 40));
        sharedAssignedOfficer = officerName;
        activeCriticals--;
        return sharedAssignedOfficer;
      }
    );
  };

  await Promise.all([
    runCritical(clientA, "officer-A"),
    runCritical(clientB, "officer-B"),
    runCritical(clientA, "officer-C"),
  ]);

  assert.equal(maxOverlap, 1);

  // Redis unavailable fails closed (503) and NEVER invokes callback
  let callbackInvoked = false;
  const deadClient = makeUnavailableRedisClient();
  await assert.rejects(
    () =>
      withDistributedLock(
        { key: lockKey, ttlMs: 1_000, acquireTimeoutMs: 500, redis: deadClient },
        async () => {
          callbackInvoked = true;
        }
      ),
    (err: { statusCode?: number }) => err.statusCode === 503
  );
  assert.equal(callbackInvoked, false);
});

test("8. Distributed lock renews lease for callbacks exceeding TTL, blocks concurrent client, and stops renewal on finish", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const lockKey = `lock:jheelrakshak_test:test-renew:${Date.now()}`;
  const events: string[] = [];
  let maxConcurrent = 0;
  let active = 0;

  let markHolderAcquired!: () => void;
  const holderAcquired = new Promise<void>((resolve) => {
    markHolderAcquired = resolve;
  });

  // Holder A runs 420ms (~2.8x original 150ms TTL)
  const holderPromise = withDistributedLock(
    {
      key: lockKey,
      ttlMs: 150,
      renewIntervalMs: 45,
      acquireTimeoutMs: 500,
      redis: clientA,
    },
    async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      events.push("A:start");
      markHolderAcquired();
      await new Promise((r) => setTimeout(r, 420));
      events.push("A:end");
      active--;
      return "done-A";
    }
  );

  // Wait until A owns the lock, then B tries short-timeout acquisition spanning past A's original 150ms TTL (200ms > 150ms)
  await holderAcquired;
  await assert.rejects(
    () =>
      acquireDistributedLock({
        key: lockKey,
        ttlMs: 150,
        acquireTimeoutMs: 200,
        retryDelayMs: 25,
        redis: clientB,
      }),
    (err: { statusCode?: number }) => err.statusCode === 409
  );

  // Meanwhile another contender B waiting long enough acquires cleanly only AFTER A finishes
  const contenderPromise = withDistributedLock(
    {
      key: lockKey,
      ttlMs: 300,
      acquireTimeoutMs: 1_000,
      retryDelayMs: 20,
      redis: clientB,
    },
    async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      events.push("B:start");
      await new Promise((r) => setTimeout(r, 20));
      events.push("B:end");
      active--;
      return "done-B";
    }
  );

  const [resA, resB] = await Promise.all([holderPromise, contenderPromise]);
  assert.equal(resA, "done-A");
  assert.equal(resB, "done-B");
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(events, ["A:start", "A:end", "B:start", "B:end"]);

  // Ensure renewal stopped after completion and lock key is gone
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await clientA.get(lockKey), null);
});

test("9. Expired lock owner cannot renew a newer owner's lock, and Redis failure during renewal fails safely", async () => {
  const clientA = makeTestRedisClient();
  const clientB = makeTestRedisClient();
  clientsToClose.push(clientA, clientB);

  const lockKey = `lock:jheelrakshak_test:test-renew-owner:${Date.now()}`;
  const lockA = await acquireDistributedLock({
    key: lockKey,
    ttlMs: 100,
    acquireTimeoutMs: 300,
    redis: clientA,
  });

  try {
    // Let A expire naturally, then B acquires a new lock
    await new Promise((r) => setTimeout(r, 140));
    const lockB = await acquireDistributedLock({
      key: lockKey,
      ttlMs: 2_000,
      acquireTimeoutMs: 300,
      redis: clientB,
    });
    assert.notEqual(lockB.token, lockA.token);

    // Expired owner A cannot renew B's lock
    const staleRenewed = await renewDistributedLock(
      clientA,
      lockKey,
      lockA.token,
      5_000
    );
    assert.equal(staleRenewed, false);
    assert.equal(await clientB.get(lockKey), lockB.token);
    await lockB.release();

    // Redis eval failing mid-callback during renewal must not crash or trigger unhandled rejection
    let evalCalls = 0;
    const flakyRedis = {
      set: async () => "OK",
      eval: async () => {
        evalCalls++;
        if (evalCalls === 1) {
          throw new Error("Simulated transient Redis renewal outage");
        }
        return 1;
      },
    } as unknown as Redis;

    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount++;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const out = await withDistributedLock(
        {
          key: `lock:jheelrakshak_test:flaky:${Date.now()}`,
          ttlMs: 120,
          renewIntervalMs: 30,
          redis: flakyRedis,
        },
        async () => {
          await new Promise((r) => setTimeout(r, 70));
          return "completed-safely";
        }
      );
      assert.equal(out, "completed-safely");
      assert.ok(evalCalls >= 2);
      assert.equal(unhandledCount, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  } finally {
    await clientA.del(lockKey).catch(() => {});
  }
});

test("10. Initial SCRIPT LOAD succeeds within default 5000ms while runtime commands enforce 2000ms timeout and fail closed (503)", async () => {
  assert.equal(RATE_LIMIT_RUNTIME_TIMEOUT_MS, 2_000);
  assert.equal(RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS, 5_000);
  assert.equal(REDIS_CONNECT_TIMEOUT_MS, 5_000);
  assert.equal(getQueueRedisConnection().options.connectTimeout, 5_000);

  let initScriptCalls = 0;
  let stallRuntime = false;

  const slowInitClient = {
    call: async (cmd: string, subcmd?: string) => {
      if (cmd === "SCRIPT" && subcmd === "LOAD") {
        initScriptCalls++;
        if (initScriptCalls <= 2) {
          // Simulate slow initial cold-start handshake/upload (>2000ms, <5000ms)
          await new Promise((r) => setTimeout(r, 2_150));
          return `sha-script-${initScriptCalls}`;
        }
        // Any later runtime SCRIPT LOAD must still obey runtime 2000ms cap
        return await new Promise(() => {});
      }
      if (cmd === "EVALSHA") {
        if (stallRuntime) {
          return await new Promise(() => {});
        }
        return [1, 60_000];
      }
      return "OK";
    },
  } as unknown as Redis;

  const limiter = createSharedRateLimiter({
    scope: "startup-window-test",
    prefix: `rl:jheelrakshak_test:startup:${Date.now()}:`,
    windowMs: 60_000,
    max: 5,
    failureMode: "fail-closed",
    getRedisClient: () => slowInitClient,
  });

  // Wait for both initial slow SCRIPT LOADs (>2000ms) to settle inside the 5000ms init window
  await new Promise((r) => setTimeout(r, 2_300));
  assert.equal(initScriptCalls, 2);

  const testApp = express();
  testApp.use(limiter);
  testApp.get("/api/complaints", (_req, res) => res.status(200).json({ ok: true }));
  testApp.use(errorHandler);

  const srv = createServer(testApp);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    // Healthy runtime EVALSHA succeeds (200) using cached SHA from initial 5000ms load
    const okRes = await fetch(`${baseUrl}/api/complaints`);
    assert.equal(okRes.status, 200);

    // Stalled runtime EVALSHA times out at ~2000ms (never 5000ms) and fails closed with 503
    stallRuntime = true;
    const t0 = Date.now();
    const failRes = await fetch(`${baseUrl}/api/complaints`);
    const elapsedMs = Date.now() - t0;
    assert.equal(failRes.status, 503);
    assert.ok(elapsedMs >= 1_900 && elapsedMs < 3_000, `Unexpected timeout elapsed=${elapsedMs}ms`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
