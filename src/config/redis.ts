import { Redis } from "ioredis";
import { env } from "./env.js";

export const REDIS_CONNECT_TIMEOUT_MS = 5_000;
export const REDIS_KEEP_ALIVE_MS = 10_000;

function createRedisConnection(role: "queue" | "worker"): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    keepAlive: REDIS_KEEP_ALIVE_MS,
    maxRetriesPerRequest: role === "worker" ? null : 3,
    enableReadyCheck: false,
    retryStrategy(times) {
      if (env.NODE_ENV === "development" && times > 5) {
        console.error(`[Redis:${role}] stopped retrying after ${times - 1} attempts`);
        return null;
      }
      const delay = Math.min(times * 200, 5000);
      return delay;
    },
  });

  client.on("error", (err) => {
    console.error(`[Redis:${role}] connection error:`, err.message);
  });

  client.on("connect", () => {
    console.log(`[Redis:${role}] connected`);
  });

  client.on("ready", () => {
    console.log(`[Redis:${role}] ready`);
  });

  client.on("reconnecting", (delayMs: number) => {
    console.log(`[Redis:${role}] reconnecting (delay=${delayMs}ms)`);
  });

  return client;
}

let queueConnection: Redis | null = null;
let workerConnection: Redis | null = null;

export function getQueueRedisConnection(): Redis {
  if (!queueConnection) {
    queueConnection = createRedisConnection("queue");
  }
  return queueConnection;
}

export function getWorkerRedisConnection(): Redis {
  if (!workerConnection) {
    workerConnection = createRedisConnection("worker");
  }
  return workerConnection;
}

async function closeSingleRedisClient(client: Redis | null): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

export async function closeRedisConnections(): Promise<void> {
  const queue = queueConnection;
  const worker = workerConnection;
  queueConnection = null;
  workerConnection = null;
  await Promise.all([
    closeSingleRedisClient(queue),
    closeSingleRedisClient(worker),
  ]);
}
