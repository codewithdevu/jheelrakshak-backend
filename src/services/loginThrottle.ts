import crypto from "node:crypto";
import type { Redis } from "ioredis";
import { env } from "../config/env.js";
import { getQueueRedisConnection } from "../config/redis.js";
import { AppError } from "../middleware/errorHandler.js";

export const ACCOUNT_LOGIN_MAX_ATTEMPTS = 5;
export const ACCOUNT_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const REDIS_OP_TIMEOUT_MS = 2_000;

/**
 * Atomic counter increment that initializes expiry only on first failure (count == 1)
 * or repairs missing TTL, ensuring ongoing attempts never reset the lockout window.
 */
const RECORD_FAILED_LOGIN_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
elseif redis.call("PTTL", KEYS[1]) < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;

async function withBoundedRedis<T>(
  operation: () => Promise<T>,
  timeoutMs = REDIS_OP_TIMEOUT_MS
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Redis login-throttle operation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });
    return await Promise.race([operation(), timeoutPromise]);
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("Authentication service temporarily unavailable", 503);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function getLoginThrottleKey(
  email: string,
  prefix = env.BULLMQ_QUEUE_PREFIX
): string {
  const normalized = email.trim().toLowerCase();
  const digest = crypto.createHash("sha256").update(normalized).digest("hex");
  return `login:fail:${prefix}:${digest}`;
}

export async function isAccountLoginThrottled(
  email: string,
  redisClient?: Redis,
  prefix = env.BULLMQ_QUEUE_PREFIX
): Promise<boolean> {
  const client = redisClient ?? getQueueRedisConnection();
  const key = getLoginThrottleKey(email, prefix);
  return withBoundedRedis(async () => {
    const raw = await client.get(key);
    const count = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(count) && count >= ACCOUNT_LOGIN_MAX_ATTEMPTS;
  });
}

export async function recordFailedAccountLogin(
  email: string,
  redisClient?: Redis,
  windowMs = ACCOUNT_LOGIN_WINDOW_MS,
  prefix = env.BULLMQ_QUEUE_PREFIX
): Promise<number> {
  const client = redisClient ?? getQueueRedisConnection();
  const key = getLoginThrottleKey(email, prefix);
  return withBoundedRedis(async () => {
    const result = await client.eval(
      RECORD_FAILED_LOGIN_LUA,
      1,
      key,
      String(windowMs)
    );
    return Number(result);
  });
}

export async function clearAccountLoginAttempts(
  email: string,
  redisClient?: Redis,
  prefix = env.BULLMQ_QUEUE_PREFIX
): Promise<void> {
  const client = redisClient ?? getQueueRedisConnection();
  const key = getLoginThrottleKey(email, prefix);
  await withBoundedRedis(async () => {
    await client.del(key);
  });
}

export async function resetAccountLoginThrottleForTests(
  redisClient?: Redis,
  prefix = env.BULLMQ_QUEUE_PREFIX
): Promise<void> {
  const client = redisClient ?? getQueueRedisConnection();
  const pattern = `login:fail:${prefix}:*`;
  let cursor = "0";
  do {
    const [nextCursor, keys] = await client.scan(cursor, "MATCH", pattern, "COUNT", 100);
    cursor = nextCursor;
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } while (cursor !== "0");
}
