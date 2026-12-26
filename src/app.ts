import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import { createSharedRateLimiter } from "./config/rateLimiter.js";
import { createReadinessHandler } from "./config/readiness.js";
import adminRoutes from "./routes/adminRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import complaintRoutes from "./routes/complaintRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import publicRoutes from "./routes/publicRoutes.js";
import { errorHandler } from "./middleware/errorHandler.js";

const app = express();

app.set("trust proxy", 1);
app.use(helmet());
app.use(
  cors({
    origin: (origin, callback) => {
      if (origin && origin === env.FRONTEND_URL) {
        callback(null, env.FRONTEND_URL);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
    maxAge: 600,
  })
);
// Origin / Referer verification before Redis rate limiter and JSON body parsing
app.use((req, res, next) => {
  const result = validateCsrfRequest(req, env.FRONTEND_URL);
  if (!result.allowed) {
    res.status(403).json({
      success: false,
      message: result.message || "Forbidden: cross-origin request blocked",
    });
    return;
  }
  next();
});
app.use(
  createSharedRateLimiter({
    scope: "global",
    windowMs: 15 * 60 * 1000,
    max: 300,
    skip: (req) =>
      req.path === "/api/health" || req.path === "/api/health/ready",
  })
);
app.use(express.json({ limit: "1mb" }));

function parseHeaderOrigin(value: string | string[] | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  try {
    const url = new URL(value.trim());
    if (url.origin === "null") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function validateCsrfRequest(
  req: {
    method: string;
    headers: { origin?: string | string[]; referer?: string | string[] };
  },
  allowedFrontendUrl = env.FRONTEND_URL
): { allowed: boolean; message?: string } {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase())) {
    return { allowed: true };
  }

  const allowedOrigin = parseHeaderOrigin(allowedFrontendUrl);
  if (!allowedOrigin) {
    return { allowed: false, message: "Forbidden: invalid server origin configuration" };
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    const parsedOrigin = parseHeaderOrigin(rawOrigin);
    if (!parsedOrigin || parsedOrigin !== allowedOrigin) {
      return { allowed: false, message: "Forbidden: cross-origin request blocked" };
    }
    return { allowed: true };
  }

  if (req.headers.referer !== undefined) {
    const parsedRefererOrigin = parseHeaderOrigin(req.headers.referer);
    if (!parsedRefererOrigin || parsedRefererOrigin !== allowedOrigin) {
      return {
        allowed: false,
        message: "Forbidden: missing or invalid request origin",
      };
    }
  }

  return { allowed: true };
}

app.get("/api/health", (_req, res) => {
  res.status(200).json({
    success: true,
    service: "jheelrakshak-backend",
    status: "ok",
  });
});

app.get("/api/health/ready", createReadinessHandler());

app.use("/api/auth", authRoutes);
app.use("/api/complaints", complaintRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/public", publicRoutes);

app.use(errorHandler);

export default app;
