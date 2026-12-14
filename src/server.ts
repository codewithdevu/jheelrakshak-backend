import { createServer, Server as HttpServer } from "node:http";
import app from "./app.js";
import { connectDB, disconnectDB } from "./config/db.js";
import { env } from "./config/env.js";
import { createGracefulShutdown } from "./config/lifecycle.js";
import { closeRedisConnections } from "./config/redis.js";
import { closeComplaintQueue } from "./queues/complaintQueue.js";
import { closeSocketServer, initSocketServer } from "./sockets/socketServer.js";
import {
  startRecoveryScheduler,
  stopRecoveryScheduler,
} from "./workers/complaintWorker.js";

/**
 * Recovery scheduler runs on the dedicated worker process by default to avoid
 * duplicate periodic DB scans across HTTP server replicas.
 */
export function shouldStartServerRecoveryScheduler(
  flag = process.env.ENABLE_RECOVERY_SCHEDULER
): boolean {
  return flag === "true";
}

export interface ServerShutdownDeps {
  httpServer: Pick<HttpServer, "listening" | "close">;
  stopRecovery?: () => void;
  closeSocket?: () => Promise<void>;
  closeQueue?: () => Promise<void>;
  closeRedis?: () => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

/**
 * Creates a graceful shutdown handler for the HTTP and Socket.IO server.
 */
export function createServerShutdown(deps: ServerShutdownDeps): () => Promise<void> {
  const {
    httpServer,
    stopRecovery = stopRecoveryScheduler,
    closeSocket = closeSocketServer,
    closeQueue = closeComplaintQueue,
    closeRedis = closeRedisConnections,
    disconnectDatabase = disconnectDB,
    timeoutMs = 10_000,
    onExit,
  } = deps;

  return createGracefulShutdown({
    name: "HTTPServer",
    timeoutMs,
    onExit,
    cleanup: async () => {
      stopRecovery();
      const results = await Promise.allSettled([
        closeSocket(),
        httpServer.listening
          ? new Promise<void>((resolve, reject) => {
              httpServer.close((err) => (err ? reject(err) : resolve()));
            })
          : Promise.resolve(),
      ]);
      const tailResults = await Promise.allSettled([
        closeQueue(),
        closeRedis(),
        disconnectDatabase(),
      ]);
      for (const r of [...results, ...tailResults]) {
        if (r.status === "rejected") {
          throw r.reason;
        }
      }
    },
  });
}

export async function startServer(): Promise<{
  httpServer: HttpServer;
  shutdown: () => Promise<void>;
}> {
  await connectDB();
  if (shouldStartServerRecoveryScheduler()) {
    startRecoveryScheduler();
  }

  const httpServer = createServer(app);
  initSocketServer(httpServer);

  httpServer.listen(env.PORT, () => {
    console.log(
      `JheelRakshak backend running on port ${env.PORT} (${env.NODE_ENV})`
    );
  });

  const shutdown = createServerShutdown({ httpServer });
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });

  return { httpServer, shutdown };
}

if (typeof require !== "undefined" && require.main === module) {
  void startServer();
}
