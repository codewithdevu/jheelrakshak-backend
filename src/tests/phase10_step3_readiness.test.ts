import test from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import express from "express";
import type { Worker } from "bullmq";
import app, { validateCsrfRequest } from "../app.js";
import { validateEnvObject } from "../config/env.js";
import { createReadinessHandler } from "../config/readiness.js";
import { closeRedisConnections } from "../config/redis.js";
import type { ProcessComplaintJobData } from "../queues/complaintQueue.js";
import { startWorkerProcess } from "../worker.js";
import { stopComplaintWorker, stopRecoveryScheduler } from "../workers/complaintWorker.js";

test.after(async () => {
  await closeRedisConnections().catch(() => {});
});

function validProdEnv(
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
    BULLMQ_QUEUE_PREFIX: "bull",
    ...overrides,
  };
}

async function withTestServer(
  expressApp: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = await new Promise<ReturnType<express.Express["listen"]>>(
    (resolve) => {
      const s = expressApp.listen(0, "127.0.0.1", () => resolve(s));
    }
  );
  try {
    const port = (server.address() as AddressInfo).port;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test.afterEach(async () => {
  stopRecoveryScheduler();
  await stopComplaintWorker().catch(() => {});
});

test("1. Missing production environment variables are rejected without leaking secret values", () => {
  const baseline = validProdEnv();
  assert.equal(validateEnvObject(baseline).success, true);

  for (const requiredKey of [
    "MONGODB_URI",
    "REDIS_URL",
    "FRONTEND_URL",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
  ]) {
    const missingEnv = validProdEnv({ [requiredKey]: undefined });
    const parsed = validateEnvObject(missingEnv);
    assert.equal(parsed.success, false, `Expected ${requiredKey} missing to fail`);
    const flattened = JSON.stringify(parsed.error.flatten().fieldErrors);
    assert.equal(flattened.includes("p4ssw0rdXYZ"), false);
    assert.equal(flattened.includes("r3d1sToken99"), false);
    assert.equal(flattened.includes("cL0ud1nAryS3cr3tV4lu3Key99"), false);
  }
});

test("2. Placeholder and weak JWT / Cloudinary secrets are rejected in production", () => {
  const weakSecrets = [
    "short",
    "replace_with_a_strong_random_secret_at_least_32_chars",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "abcabcabcabcabcabcabcabcabcabcabcabc",
    "my_changeme_secret_value_is_over_32_chars",
  ];
  for (const jwtSecret of weakSecrets) {
    const res = validateEnvObject(validProdEnv({ JWT_SECRET: jwtSecret }));
    assert.equal(res.success, false, "Weak/placeholder JWT_SECRET should fail");
  }

  const badCloudinary = validateEnvObject(
    validProdEnv({ CLOUDINARY_API_KEY: "your_api_key" })
  );
  assert.equal(badCloudinary.success, false);

  const testFolderInProd = validateEnvObject(
    validProdEnv({ CLOUDINARY_FOLDER: "jheelrakshak/test" })
  );
  assert.equal(testFolderInProd.success, false);

  const testPrefixInProd = validateEnvObject(
    validProdEnv({ BULLMQ_QUEUE_PREFIX: "jheelrakshak_test" })
  );
  assert.equal(testPrefixInProd.success, false);
});

test("3. Non-HTTPS, localhost, and trailing-slash production FRONTEND_URL are rejected; exact HTTPS passes CSRF", () => {
  for (const badOrigin of [
    "http://jheelrakshak.vercel.app",
    "https://localhost:3000",
    "https://127.0.0.1:3000",
    "https://jheelrakshak.vercel.app/",
    "https://jheelrakshak.vercel.app/map",
    "not-a-url",
  ]) {
    const res = validateEnvObject(validProdEnv({ FRONTEND_URL: badOrigin }));
    assert.equal(res.success, false, `Expected FRONTEND_URL=${badOrigin} to fail`);
  }

  assert.equal(
    validateCsrfRequest(
      {
        method: "POST",
        headers: { origin: "https://jheelrakshak.vercel.app" },
        cookies: { jr_token: "cookie" },
      },
      "https://jheelrakshak.vercel.app"
    ).allowed,
    true
  );
  assert.equal(
    validateCsrfRequest(
      {
        method: "POST",
        headers: { origin: "http://jheelrakshak.vercel.app" },
        cookies: { jr_token: "cookie" },
      },
      "https://jheelrakshak.vercel.app"
    ).allowed,
    false
  );
});

test("4. Invalid Redis or MongoDB production configuration is rejected", () => {
  for (const badRedis of [
    "http://redis.internal:6379",
    "redis://localhost:6379",
    "redis://127.0.0.1:6379",
    "rediss://replace_with_token@upstash.io:6379",
  ]) {
    const res = validateEnvObject(validProdEnv({ REDIS_URL: badRedis }));
    assert.equal(res.success, false, `Expected REDIS_URL to fail: ${badRedis}`);
  }

  for (const badMongo of [
    "mongodb+srv://<username>:<password>@<cluster>.mongodb.net/jheelrakshak_prod",
    "mongodb+srv://user:pass@cluster.mongodb.net/jheelrakshak_test",
    "mongodb+srv://user:pass@cluster.mongodb.net/",
    "https://cluster.mongodb.net/jheelrakshak_prod",
  ]) {
    const res = validateEnvObject(validProdEnv({ MONGODB_URI: badMongo }));
    assert.equal(res.success, false, "Expected invalid/test MONGODB_URI to fail");
  }
});

test("5. GET /api/health liveness remains 200 independent of MongoDB/Redis availability", async () => {
  await withTestServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/health`);
    const body = (await res.json()) as {
      success: boolean;
      status: string;
      service: string;
    };
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.status, "ok");
    assert.equal(body.service, "jheelrakshak-backend");
  });
});

test("6. Readiness endpoint returns 503 when MongoDB or Redis fails and omits sensitive details", async () => {
  // MongoDB down
  const appMongoDown = express();
  appMongoDown.get(
    "/api/health/ready",
    createReadinessHandler({
      validateConfig: () => true,
      checkMongo: async () => false,
      checkRedis: async () => true,
    })
  );
  await withTestServer(appMongoDown, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/health/ready`);
    const text = await res.text();
    const body = JSON.parse(text) as {
      success: boolean;
      status: string;
      checks: { config: string; mongodb: string; redis: string };
    };
    assert.equal(res.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.status, "not_ready");
    assert.deepEqual(body.checks, {
      config: "ok",
      mongodb: "fail",
      redis: "ok",
    });
    assert.equal(text.includes("mongodb"), true); // key name "mongodb" only
    assert.equal(text.includes("mongodb+srv://"), false);
    assert.equal(text.includes("stack"), false);
  });

  // Redis timed out / unreachable
  const appRedisDown = express();
  appRedisDown.get(
    "/api/health/ready",
    createReadinessHandler({
      validateConfig: () => true,
      checkMongo: async () => true,
      checkRedis: () => new Promise<boolean>(() => {}),
      timeoutMs: 30,
    })
  );
  await withTestServer(appRedisDown, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/health/ready`);
    const body = (await res.json()) as {
      success: boolean;
      status: string;
      checks: { config: string; mongodb: string; redis: string };
    };
    assert.equal(res.status, 503);
    assert.equal(body.success, false);
    assert.deepEqual(body.checks, {
      config: "ok",
      mongodb: "ok",
      redis: "fail",
    });
  });
});

test("7. Readiness endpoint returns 200 when config, MongoDB, and Redis checks are healthy", async () => {
  const readyApp = express();
  readyApp.get(
    "/api/health/ready",
    createReadinessHandler({
      validateConfig: () => true,
      checkMongo: async () => true,
      checkRedis: async () => true,
    })
  );
  await withTestServer(readyApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/health/ready`);
    const body = (await res.json()) as {
      success: boolean;
      service: string;
      status: string;
      checks: { config: string; mongodb: string; redis: string };
    };
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.service, "jheelrakshak-backend");
    assert.equal(body.status, "ready");
    assert.deepEqual(body.checks, {
      config: "ok",
      mongodb: "ok",
      redis: "ok",
    });
  });
});

test("8. Worker preflight aborts before registering consumer if Redis fails, keeping worker startup isolated", async () => {
  let startWorkerCalls = 0;
  let dbDisconnected = false;
  let redisClosed = false;

  await assert.rejects(
    () =>
      startWorkerProcess({
        envVars: validProdEnv(),
        connectDatabase: async () => {},
        disconnectDatabase: async () => {
          dbDisconnected = true;
        },
        checkRedisPing: async () => false,
        closeRedis: async () => {
          redisClosed = true;
        },
        startWorker: (() => {
          startWorkerCalls++;
          return {} as Worker<ProcessComplaintJobData>;
        }) as never,
        startRecovery: () => {},
        registerSignals: false,
      }),
    /Redis readiness PING failed/
  );

  assert.equal(startWorkerCalls, 0);
  assert.equal(dbDisconnected, true);
  assert.equal(redisClosed, true);
});
