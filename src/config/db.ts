import mongoose from "mongoose";
import { env } from "./env.js";

export function sessionOpts(session: mongoose.ClientSession | null) {
  return session ? { session } : {};
}

export function applySession<T>(
  query: T,
  session: mongoose.ClientSession | null
): T {
  if (
    session &&
    typeof (query as { session?: (s: mongoose.ClientSession) => T }).session ===
      "function"
  ) {
    return (query as { session: (s: mongoose.ClientSession) => T }).session(
      session
    );
  }
  return query;
}

export function isTransactionUnsupportedError(err: unknown): boolean {
  const code = (err as { code?: number } | null | undefined)?.code;
  const msg = err instanceof Error ? err.message : "";
  return (
    code === 20 ||
    msg.includes("Transaction numbers are only allowed on a replica set") ||
    msg.includes("does not support retryable writes")
  );
}

let transactionsUnsupportedCache: boolean | null = null;

/**
 * Runs an operation inside a MongoDB ACID transaction on replica sets and falls
 * back to session-less execution when connected to standalone MongoDB.
 */
export async function runWithOptionalTransaction<T>(
  fn: (session: mongoose.ClientSession | null) => Promise<T>,
  deps: {
    readyState?: number;
    startSession?: () => Promise<{
      withTransaction: (cb: () => Promise<void>) => Promise<unknown>;
      endSession: () => Promise<unknown>;
    }>;
  } = {}
): Promise<T> {
  const readyState = deps.readyState ?? mongoose.connection.readyState;
  if (readyState !== 1) {
    return fn(null);
  }

  // Only bypass session overhead when using default mongoose connection and standalone was already detected
  if (!deps.startSession && transactionsUnsupportedCache === true) {
    return fn(null);
  }

  let session: mongoose.ClientSession | null = null;
  try {
    session = (await (deps.startSession
      ? deps.startSession()
      : mongoose.startSession())) as mongoose.ClientSession;
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    if (!deps.startSession) {
      transactionsUnsupportedCache = false;
    }
    return result;
  } catch (err) {
    if (isTransactionUnsupportedError(err)) {
      if (!deps.startSession) {
        transactionsUnsupportedCache = true;
      }
      return fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
}

export async function connectDB(): Promise<void> {
  try {
    transactionsUnsupportedCache = null;
    await mongoose.connect(env.MONGODB_URI, {
      maxPoolSize: 10,
      minPoolSize: 1,
      maxIdleTimeMS: 30_000,
      serverSelectionTimeoutMS: 5_000,
      connectTimeoutMS: 10_000,
      socketTimeoutMS: 45_000,
      autoIndex: env.NODE_ENV !== "production",
    });
    console.log("MongoDB connected successfully");
  } catch (error) {
    console.error("MongoDB connection error:", error);
    process.exit(1);
  }
}

export async function disconnectDB(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
