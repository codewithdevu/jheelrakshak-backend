import crypto from "node:crypto";
import type { Redis } from "ioredis";
import { getQueueRedisConnection } from "../config/redis.js";
import { AppError } from "../middleware/errorHandler.js";

export const DEFAULT_LOCK_TTL_MS = 10_000;
export const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
export const DEFAULT_LOCK_RETRY_DELAY_MS = 25;
const REDIS_LOCK_CMD_TIMEOUT_MS = 2_000;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

export interface DistributedLockOptions {
  key: string;
  ttlMs?: number;
  acquireTimeoutMs?: number;
  retryDelayMs?: number;
  renewIntervalMs?: number;
  enableAutoRenewal?: boolean;
  redis?: Redis;
}

export interface AcquiredDistributedLock {
  key: string;
  token: string;
  release: () => Promise<boolean>;
}

async function runLockCommand<T>(
  operation: () => Promise<T>,
  timeoutMs = REDIS_LOCK_CMD_TIMEOUT_MS
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Redis lock command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });
    return await Promise.race([operation(), timeoutPromise]);
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("Assignment lock service temporarily unavailable", 503);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function releaseDistributedLock(
  redis: Redis,
  key: string,
  token: string
): Promise<boolean> {
  const result = await runLockCommand(() =>
    redis.eval(RELEASE_LOCK_LUA, 1, key, token)
  );
  return Number(result) === 1;
}

export async function renewDistributedLock(
  redis: Redis,
  key: string,
  token: string,
  ttlMs: number
): Promise<boolean> {
  const result = await runLockCommand(() =>
    redis.eval(RENEW_LOCK_LUA, 1, key, token, String(ttlMs))
  );
  return Number(result) === 1;
}

/**
 * Acquires a Redis-backed mutex using SET NX PX with a unique ownership token.
 * Fails closed (HTTP 503) when Redis is unavailable rather than falling back to local memory.
 */
export async function acquireDistributedLock(
  options: DistributedLockOptions
): Promise<AcquiredDistributedLock> {
  const {
    key,
    ttlMs = DEFAULT_LOCK_TTL_MS,
    acquireTimeoutMs = DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS,
    retryDelayMs = DEFAULT_LOCK_RETRY_DELAY_MS,
    redis = getQueueRedisConnection(),
  } = options;

  const token = crypto.randomUUID();
  const deadline = Date.now() + acquireTimeoutMs;

  while (true) {
    const result = await runLockCommand(() =>
      redis.set(key, token, "PX", ttlMs, "NX")
    );
    if (result === "OK") {
      return {
        key,
        token,
        release: async () => {
          try {
            return await releaseDistributedLock(redis, key, token);
          } catch {
            return false;
          }
        },
      };
    }

    if (Date.now() >= deadline) {
      throw new AppError(
        "Concurrent ward assignment in progress; please retry",
        409
      );
    }

    const jitterMs = Math.floor(Math.random() * 15);
    await new Promise<void>((resolve) =>
      setTimeout(resolve, retryDelayMs + jitterMs)
    );
  }
}

/**
 * Acquires the distributed lock, renews its TTL while `fn` runs using ownership-token
 * verification, stops renewal cleanly on completion or lease loss, and releases on exit.
 */
export async function withDistributedLock<T>(
  options: DistributedLockOptions,
  fn: () => Promise<T>
): Promise<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const enableAutoRenewal = options.enableAutoRenewal ?? true;
  const renewIntervalMs =
    options.renewIntervalMs ?? Math.max(10, Math.floor(ttlMs / 3));
  const redis = options.redis ?? getQueueRedisConnection();

  const lock = await acquireDistributedLock({ ...options, ttlMs, redis });

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlightRenewal: Promise<void> = Promise.resolve();

  const scheduleRenewal = () => {
    if (stopped || !enableAutoRenewal) return;
    timer = setTimeout(() => {
      if (stopped) return;
      inFlightRenewal = (async () => {
        try {
          const renewed = await renewDistributedLock(
            redis,
            lock.key,
            lock.token,
            ttlMs
          );
          if (!renewed) {
            // Ownership expired or replaced; stop renewing immediately
            stopped = true;
            return;
          }
        } catch (err) {
          console.error(
            "[DistributedLock] Lease renewal error:",
            err instanceof Error ? err.message : "Unknown renewal error"
          );
        }
        if (!stopped) {
          scheduleRenewal();
        }
      })();
    }, renewIntervalMs);
    timer.unref();
  };

  if (enableAutoRenewal) {
    scheduleRenewal();
  }

  try {
    return await fn();
  } finally {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    await inFlightRenewal.catch(() => {});
    await lock.release();
  }
}
