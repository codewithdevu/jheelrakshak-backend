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
import {
  formatSanitizedRedisError,
  getQueueRedisConnection,
} from "./redis.js";

export type RateLimitFailureMode = "fail-closed" | "fail-open";

export const RATE_LIMIT_RUNTIME_TIMEOUT_MS = 2_000;
export const RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS = 5_000;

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
  scriptLoadTimeoutMs?: number;
}

export interface SharedRateLimitMiddleware extends RequestHandler {
  resetKey: RateLimitRequestHandler["resetKey"];
  getKey: RateLimitRequestHandler["getKey"];
  failureMode: RateLimitFailureMode;
}

export function isScriptLoadCommand(args: string[]): boolean {
  return (
    args.length >= 2 &&
    args[0]?.toUpperCase() === "SCRIPT" &&
    args[1]?.toUpperCase() === "LOAD"
  );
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
 * Initial SCRIPT LOAD uploads get a bounded 5000ms startup handshake budget, while all
 * runtime commands remain strictly bounded at 2000ms with fail-closed HTTP 503 behavior.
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
    commandTimeoutMs = RATE_LIMIT_RUNTIME_TIMEOUT_MS,
    scriptLoadTimeoutMs = RATE_LIMIT_SCRIPT_LOAD_TIMEOUT_MS,
  } = config;

  // Allow the bounded 5000ms window for the two initial RedisStore SCRIPT LOAD calls
  // and any subsequent NOSCRIPT recovery SCRIPT LOAD reloads after Redis reconnect.
  let initialScriptLoadsUsed = 0;
  let pendingNoScriptReload = 0;

  const store = new RedisStore({
    prefix,
    sendCommand: async (...args: string[]): Promise<RedisReply> => {
      const client = getRedisClient();
      const isScriptLoad = isScriptLoadCommand(args);
      let useExtendedScriptTimeout = false;
      if (isScriptLoad) {
        if (initialScriptLoadsUsed < 2) {
          initialScriptLoadsUsed++;
          useExtendedScriptTimeout = true;
        } else if (pendingNoScriptReload > 0) {
          pendingNoScriptReload--;
          useExtendedScriptTimeout = true;
        }
      }
      const timeoutMs = useExtendedScriptTimeout
        ? scriptLoadTimeoutMs
        : commandTimeoutMs;
      try {
        return await callRedisWithTimeout(client, args, timeoutMs);
      } catch (err) {
        const isNoScriptErr =
          err instanceof Error && /^NOSCRIPT(?:\s|$)/i.test(err.message);
        if (isScriptLoad || isNoScriptErr) {
          pendingNoScriptReload = Math.min(2, pendingNoScriptReload + 1);
        }
        if (!isNoScriptErr) {
          console.error(
            `[RateLimiter:${scope}] redis error:`,
            formatSanitizedRedisError(err)
          );
        }
        throw err;
      }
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
