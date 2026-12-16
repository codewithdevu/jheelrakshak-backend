import { Request, Response } from "express";
import mongoose from "mongoose";
import { validateEnvObject } from "./env.js";
import { getQueueRedisConnection, REDIS_CONNECT_TIMEOUT_MS } from "./redis.js";

export const READINESS_REDIS_TIMEOUT_MS = REDIS_CONNECT_TIMEOUT_MS;

export type CheckState = "ok" | "fail";

export interface ReadinessResult {
  ready: boolean;
  checks: {
    config: CheckState;
    mongodb: CheckState;
    redis: CheckState;
  };
}

export interface ReadinessRedisClient {
  status?: string;
  ping: () => Promise<unknown>;
}

export interface ReadinessDeps {
  validateConfig?: () => boolean;
  checkMongo?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
  getRedisClient?: () => ReadinessRedisClient;
  timeoutMs?: number;
}

export async function runBoundedCheck(
  fn: () => Promise<boolean>,
  timeoutMs = 2_000
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    });
    const result = await Promise.race([fn(), timeoutPromise]);
    return Boolean(result);
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function defaultCheckMongo(timeoutMs: number): Promise<boolean> {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return false;
  }
  const db = mongoose.connection.db;
  return runBoundedCheck(async () => {
    const pingRes = await db.admin().command({ ping: 1 });
    return pingRes?.ok === 1;
  }, timeoutMs);
}

async function defaultCheckRedis(
  timeoutMs: number,
  getRedisClient: () => ReadinessRedisClient = getQueueRedisConnection
): Promise<boolean> {
  let settled = false;
  let client: ReadinessRedisClient | undefined;
  const ok = await runBoundedCheck(async () => {
    try {
      client = getRedisClient();
      const pong = await client.ping();
      settled = true;
      return pong === "PONG";
    } catch (err) {
      settled = true;
      console.error(
        "[Readiness:redis] ping failed:",
        err instanceof Error ? err.name : "UnknownError"
      );
      return false;
    }
  }, timeoutMs);
  if (!ok && !settled) {
    const status = client?.status || "unknown";
    console.error(`[Readiness:redis] ping timed out (status=${status})`);
  }
  return ok;
}

export async function evaluateReadiness(
  deps: ReadinessDeps = {}
): Promise<ReadinessResult> {
  const mongoTimeoutMs = deps.timeoutMs ?? 2_000;
  const redisTimeoutMs = deps.timeoutMs ?? READINESS_REDIS_TIMEOUT_MS;
  const configOk = (() => {
    try {
      return deps.validateConfig
        ? Boolean(deps.validateConfig())
        : validateEnvObject(process.env).success;
    } catch {
      return false;
    }
  })();

  const [mongoOk, redisOk] = await Promise.all([
    deps.checkMongo
      ? runBoundedCheck(deps.checkMongo, mongoTimeoutMs)
      : defaultCheckMongo(mongoTimeoutMs),
    deps.checkRedis
      ? runBoundedCheck(deps.checkRedis, redisTimeoutMs)
      : defaultCheckRedis(redisTimeoutMs, deps.getRedisClient),
  ]);

  const checks: ReadinessResult["checks"] = {
    config: configOk ? "ok" : "fail",
    mongodb: mongoOk ? "ok" : "fail",
    redis: redisOk ? "ok" : "fail",
  };

  return {
    ready: configOk && mongoOk && redisOk,
    checks,
  };
}

export function createReadinessHandler(deps: ReadinessDeps = {}) {
  return async (_req: Request, res: Response): Promise<void> => {
    const result = await evaluateReadiness(deps);
    res.status(result.ready ? 200 : 503).json({
      success: result.ready,
      service: "jheelrakshak-backend",
      status: result.ready ? "ready" : "not_ready",
      checks: result.checks,
    });
  };
}
