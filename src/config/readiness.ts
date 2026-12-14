import { Request, Response } from "express";
import mongoose from "mongoose";
import { validateEnvObject } from "./env.js";
import { getQueueRedisConnection } from "./redis.js";

export type CheckState = "ok" | "fail";

export interface ReadinessResult {
  ready: boolean;
  checks: {
    config: CheckState;
    mongodb: CheckState;
    redis: CheckState;
  };
}

export interface ReadinessDeps {
  validateConfig?: () => boolean;
  checkMongo?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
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

async function defaultCheckRedis(timeoutMs: number): Promise<boolean> {
  return runBoundedCheck(async () => {
    const redis = getQueueRedisConnection();
    const pong = await redis.ping();
    return pong === "PONG";
  }, timeoutMs);
}

export async function evaluateReadiness(
  deps: ReadinessDeps = {}
): Promise<ReadinessResult> {
  const timeoutMs = deps.timeoutMs ?? 2_000;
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
      ? runBoundedCheck(deps.checkMongo, timeoutMs)
      : defaultCheckMongo(timeoutMs),
    deps.checkRedis
      ? runBoundedCheck(deps.checkRedis, timeoutMs)
      : defaultCheckRedis(timeoutMs),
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
