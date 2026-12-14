import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  rateLimit,
  type Options,
  type RateLimitRequestHandler,
} from "express-rate-limit";
import { Redis } from "ioredis";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { AppError } from "../middleware/errorHandler.js";
import { env } from "./env.js";
import { getQueueRedisConnection } from "./redis.js";

export type RateLimitFailureMode = "fail-closed" | "fail-open";

export interface SharedRateLimiterConfig {
  scope: string;
  windowMs: number;
  max: number;
  message?: unknown;
  keyGenerator?: Options["keyGenerator"];
  skip?: Options["skip"];
  getRedisClient?: () => Redis;
  prefix?: string;
  failureMode?: RateLimitFailureMode;
  commandTimeoutMs?: number;
}

export interface SharedRateLimitMiddleware extends RequestHandler {
  resetKey: RateLimitRequestHandler["resetKey"];
  getKey: RateLimitRequestHandler["getKey"];
  failureMode: RateLimitFailureMode;
}

async function callRedisWithTimeout(
  client: Redis,
  args: string[],
  timeoutMs: number
): Promise<RedisReply> {
  if (args.length === 0) {
    throw new Error("Empty Redis command");
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const commandPromise = client.call(args[0], ...args.slice(1)) as Promise<RedisReply>;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Redis rate-limit command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });
    return await Promise.race([commandPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Builds an express-rate-limit middleware backed by Redis (rate-limit-redis).
 * Security-sensitive limiters default to fail-closed (HTTP 503) when Redis is unavailable
 * rather than falling back to process-local memory.
 */
export function createSharedRateLimiter(
  config: SharedRateLimiterConfig
): SharedRateLimitMiddleware {
  const {
    scope,
    windowMs,
    max,
    message,
    keyGenerator,
    skip,
    getRedisClient = getQueueRedisConnection,
    prefix = `rl:${env.BULLMQ_QUEUE_PREFIX}:${scope}:`,
    failureMode = "fail-closed",
    commandTimeoutMs = 2_000,
  } = config;

  const store = new RedisStore({
    prefix,
    sendCommand: async (...args: string[]): Promise<RedisReply> => {
      const client = getRedisClient();
      return callRedisWithTimeout(client, args, commandTimeoutMs);
    },
  });

  const limiter = rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: failureMode === "fail-open",
    store,
    ...(message !== undefined ? { message } : {}),
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(skip ? { skip } : {}),
  });

  const wrapped: RequestHandler = (
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    void limiter(req, res, (err?: unknown) => {
      if (err) {
        if (failureMode === "fail-open") {
          next();
          return;
        }
        next(
          err instanceof AppError
            ? err
            : new AppError("Rate limiting service temporarily unavailable", 503)
        );
        return;
      }
      next();
    });
  };

  return Object.assign(wrapped, {
    resetKey: limiter.resetKey.bind(limiter),
    getKey: limiter.getKey.bind(limiter),
    failureMode,
  });
}
