import { Server as HttpServer } from "node:http";
import jwt, { JwtPayload } from "jsonwebtoken";
import { Redis } from "ioredis";
import { Server as SocketIOServer, Socket } from "socket.io";
import { env } from "../config/env.js";
import {
  getQueueRedisConnection,
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_KEEP_ALIVE_MS,
} from "../config/redis.js";
import { User, UserRole } from "../models/User.js";
import {
  complaintEventBus,
  ComplaintEventName,
  ComplaintEventPayload,
  EVENTS_CHANNEL,
} from "../services/eventEmitter.js";

interface SocketUser {
  id: string;
  role: UserRole;
  assignedWard: string | null;
}

interface AuthenticatedSocket extends Socket {
  user?: SocketUser;
}

interface TokenPayload extends JwtPayload {
  userId: string;
  role: UserRole;
  tokenVersion?: number;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

export function getAuthorizedRoomsForUser(user: SocketUser): string[] {
  const rooms: string[] = [];
  if (user.role === "citizen") {
    rooms.push(`citizen:${user.id}`);
  } else if (user.role === "officer") {
    rooms.push(`officer:${user.id}`);
    if (user.assignedWard) {
      rooms.push(`ward:${user.assignedWard}`);
    }
  } else if (user.role === "admin") {
    rooms.push("admin");
  }
  return rooms;
}

export function dispatchComplaintEventToRooms(
  io: SocketIOServer,
  event: ComplaintEventName,
  payload: ComplaintEventPayload
): void {
  const rooms: string[] = [];

  if (event === "complaint.received") {
    rooms.push("admin");
    if (payload.citizenId) {
      rooms.push(`citizen:${payload.citizenId}`);
    }
  } else if (event === "complaint.assigned") {
    if (payload.assignedOfficer) {
      rooms.push(`officer:${payload.assignedOfficer}`);
    }
    if (payload.wardId) {
      rooms.push(`ward:${payload.wardId}`);
    }
    if (payload.citizenId) {
      rooms.push(`citizen:${payload.citizenId}`);
    }
    rooms.push("admin");
  } else if (event === "complaint.manual_review_required") {
    rooms.push("admin");
    if (payload.citizenId) {
      rooms.push(`citizen:${payload.citizenId}`);
    }
  } else if (event === "complaint.processing_failed") {
    rooms.push("admin");
  } else if (event === "complaint.status_updated") {
    if (payload.citizenId) {
      rooms.push(`citizen:${payload.citizenId}`);
    }
    if (payload.assignedOfficer) {
      rooms.push(`officer:${payload.assignedOfficer}`);
    }
    rooms.push("admin");
  }

  if (rooms.length > 0) {
    io.to(rooms).emit(event, payload);
  }
}

export function createDeduplicatedDispatcher(
  onDispatch: (ev: ComplaintEventName, payload: ComplaintEventPayload) => void,
  ttlMs = 15000
): (ev: ComplaintEventName, payload: ComplaintEventPayload) => void {
  const recentDispatched = new Set<string>();
  return (ev: ComplaintEventName, payload: ComplaintEventPayload) => {
    const key = payload.eventId
      ? `id:${payload.eventId}`
      : `${ev}:${payload.mongoId}:${payload.status ?? ""}:${payload.timestamp}`;
    if (recentDispatched.has(key)) return;
    recentDispatched.add(key);
    setTimeout(() => recentDispatched.delete(key), ttlMs).unref();
    onDispatch(ev, payload);
  };
}

let ioInstance: SocketIOServer | null = null;
let subscriberRedis: Redis | null = null;

export async function authenticateSocketToken(
  token?: string
): Promise<SocketUser> {
  if (!token) {
    throw new Error("Authentication required");
  }

  const decoded = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
  }) as TokenPayload;

  const user = await User.findById(decoded.userId)
    .select("_id role assignedWard isActive tokenVersion")
    .lean();

  if (!user) {
    throw new Error("User not found");
  }

  if (user.isActive === false) {
    throw new Error("Account is deactivated");
  }

  const currentTokenVersion = user.tokenVersion ?? 0;
  if (
    typeof decoded.tokenVersion !== "number" ||
    decoded.tokenVersion !== currentTokenVersion
  ) {
    throw new Error("Token has been revoked");
  }

  return {
    id: user._id.toString(),
    role: user.role,
    assignedWard: user.assignedWard ? user.assignedWard.toString() : null,
  };
}

export async function authenticateSocketHandshake(socket: {
  handshake: {
    headers: { cookie?: string };
    auth?: { token?: unknown };
  };
}): Promise<SocketUser> {
  const cookies = parseCookies(socket.handshake.headers.cookie);
  return authenticateSocketToken(cookies.jr_token);
}

export function disconnectUserSockets(
  userId: string,
  io: SocketIOServer | null = ioInstance,
  broadcast = io === ioInstance && io !== null
): number {
  if (broadcast) {
    try {
      const redis = getQueueRedisConnection();
      if (redis.status === "ready") {
        void redis
          .publish(
            EVENTS_CHANNEL,
            JSON.stringify({ control: "user.deactivated", userId })
          )
          .catch(() => {});
      }
    } catch {
      // Best-effort cross-instance broadcast
    }
  }
  if (!io) return 0;
  let disconnected = 0;
  for (const socket of io.sockets.sockets.values()) {
    const authSocket = socket as AuthenticatedSocket;
    if (authSocket.user?.id === userId) {
      authSocket.emit("auth.deactivated", {
        message: "Account has been deactivated",
      });
      authSocket.disconnect(true);
      disconnected++;
    }
  }
  return disconnected;
}

export function initSocketServer(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: env.FRONTEND_URL,
      credentials: true,
    },
  });

  io.use(async (socket: AuthenticatedSocket, next) => {
    try {
      socket.user = await authenticateSocketHandshake(socket);
      next();
    } catch (err) {
      const message =
        err instanceof Error &&
        [
          "Authentication required",
          "User not found",
          "Account is deactivated",
          "Token has been revoked",
        ].includes(err.message)
          ? err.message
          : "Invalid or expired token";
      next(new Error(message));
    }
  });

  io.on("connection", (socket: AuthenticatedSocket) => {
    if (!socket.user) {
      socket.disconnect(true);
      return;
    }

    const rooms = getAuthorizedRoomsForUser(socket.user);
    for (const room of rooms) {
      socket.join(room);
    }

    // Never allow clients to join arbitrary rooms
    socket.on("join", () => {
      socket.emit("error", { message: "Room joining is managed server-side" });
    });

    socket.on("disconnect", () => {
      // Handled by Socket.IO automatically
    });
  });

  const dispatchOnce = createDeduplicatedDispatcher((ev, payload) => {
    dispatchComplaintEventToRooms(io, ev, payload);
  });

  // Pre-warm publisher connection and subscribe to Redis Pub/Sub
  void getQueueRedisConnection();
  subscriberRedis = new Redis(env.REDIS_URL, {
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    keepAlive: REDIS_KEEP_ALIVE_MS,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy(times) {
      if (env.NODE_ENV === "development" && times > 5) {
        console.error(`[SocketIO:RedisSub] stopped retrying after ${times - 1} attempts`);
        return null;
      }
      return Math.min(times * 200, 5000);
    },
  });

  subscriberRedis.on("error", (err) => {
    console.error("[SocketIO:RedisSub] error:", err.message);
  });

  subscriberRedis.on("ready", () => {
    console.log("[SocketIO:RedisSub] ready");
  });

  subscriberRedis.on("reconnecting", (delayMs: number) => {
    console.log(`[SocketIO:RedisSub] reconnecting (delay=${delayMs}ms)`);
  });

  subscriberRedis.subscribe(EVENTS_CHANNEL).catch(() => {});
  subscriberRedis.on("message", (_channel, message) => {
    try {
      const parsed = JSON.parse(message) as {
        control?: string;
        userId?: string;
        event?: ComplaintEventName;
        payload?: ComplaintEventPayload;
      };
      if (parsed?.control === "user.deactivated" && parsed?.userId) {
        disconnectUserSockets(parsed.userId, io, false);
        return;
      }
      if (parsed?.event && parsed?.payload?.complaintId) {
        dispatchOnce(parsed.event, parsed.payload);
      }
    } catch {
      // Ignore malformed messages
    }
  });

  // In-process listener ensures immediate delivery & fallback while deduplicated with Redis Pub/Sub
  const events: ComplaintEventName[] = [
    "complaint.received",
    "complaint.assigned",
    "complaint.manual_review_required",
    "complaint.processing_failed",
    "complaint.status_updated",
  ];
  for (const ev of events) {
    complaintEventBus.on(ev, (payload: ComplaintEventPayload) => {
      dispatchOnce(ev, payload);
    });
  }

  ioInstance = io;
  return io;
}

export async function closeSocketServer(): Promise<void> {
  if (subscriberRedis) {
    await subscriberRedis.quit().catch(() => {});
    subscriberRedis = null;
  }
  if (ioInstance) {
    await new Promise<void>((resolve) => {
      ioInstance?.close(() => resolve());
    });
    ioInstance = null;
  }
}
