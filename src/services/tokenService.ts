import crypto from "node:crypto";
import jwt, { JwtPayload } from "jsonwebtoken";
import mongoose from "mongoose";
import {
  applySession,
  runWithOptionalTransaction,
  sessionOpts,
} from "../config/db.js";
import { env } from "../config/env.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  RefreshRevokeReason,
  RefreshSession,
} from "../models/RefreshSession.js";
import { User, UserRole } from "../models/User.js";

export const DEFAULT_ACCESS_TOKEN_EXPIRES_IN = "15m";
export const DEFAULT_REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_ROTATION_GRACE_MS = 5_000;

export interface AccessTokenPayload extends JwtPayload {
  userId: string;
  role: UserRole;
  tokenVersion?: number;
}

export interface AuthUserSummary {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  assignedWard: string | null;
  createdAt: Date;
}

export function formatAuthUser(user: {
  _id: mongoose.Types.ObjectId | string;
  name: string;
  email: string;
  role: UserRole;
  assignedWard?: mongoose.Types.ObjectId | string | null;
  createdAt: Date;
}): AuthUserSummary {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
    assignedWard: user.assignedWard ? user.assignedWard.toString() : null,
    createdAt: user.createdAt,
  };
}

export function parseDurationMs(
  expr: string | undefined,
  fallbackMs: number
): number {
  if (!expr || !expr.trim()) return fallbackMs;
  const trimmed = expr.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(trimmed);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackMs;
  const unit = match[2] ?? "s";
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1000
        : unit === "m"
          ? 60 * 1000
          : unit === "h"
            ? 60 * 60 * 1000
            : 24 * 60 * 60 * 1000;
  return Math.floor(amount * multiplier);
}

export function getRefreshTokenTtlMs(): number {
  return parseDurationMs(
    env.JWT_REFRESH_EXPIRES_IN,
    DEFAULT_REFRESH_TOKEN_TTL_MS
  );
}

export function signAccessToken(
  userId: string,
  role: string,
  tokenVersion = 0,
  expiresIn: jwt.SignOptions["expiresIn"] = env.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions["expiresIn"]
): string {
  return jwt.sign({ userId, role, tokenVersion }, env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn,
  });
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  return jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
  }) as AccessTokenPayload;
}

export function generateRawRefreshToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashRefreshToken(rawToken: string): string {
  return crypto
    .createHmac("sha256", env.JWT_SECRET)
    .update(`refresh:${rawToken}`)
    .digest("hex");
}

export async function createRefreshSession(params: {
  userId: string | mongoose.Types.ObjectId;
  tokenVersion: number;
  familyId?: string;
  expiresAt?: Date;
}): Promise<{ rawRefreshToken: string; familyId: string }> {
  const rawRefreshToken = generateRawRefreshToken();
  const tokenHash = hashRefreshToken(rawRefreshToken);
  const familyId = params.familyId ?? crypto.randomUUID();
  const expiresAt =
    params.expiresAt ?? new Date(Date.now() + getRefreshTokenTtlMs());

    await RefreshSession.create({
      userId: new mongoose.Types.ObjectId(params.userId.toString()),
      familyId,
      tokenHash,
      tokenVersionSnapshot: params.tokenVersion,
      expiresAt,
      isActivated: true,
      revokedAt: null,
      rotatedAt: null,
      revokedReason: null,
      replacedByHash: null,
    });

  return { rawRefreshToken, familyId };
}

async function revokeTokenFamily(
  familyId: string,
  reason: RefreshRevokeReason
): Promise<void> {
  await RefreshSession.updateMany(
    { familyId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } }
  );
}

export async function revokeAllUserRefreshSessions(
  userId: string | mongoose.Types.ObjectId,
  reason: Exclude<RefreshRevokeReason, "rotated" | "reuse_detected" | "expired">
): Promise<void> {
  if (mongoose.connection.readyState !== 1 && process.env.NODE_ENV !== "test") {
    return;
  }
  await RefreshSession.updateMany(
    {
      userId: new mongoose.Types.ObjectId(userId.toString()),
      revokedAt: null,
    },
    { $set: { revokedAt: new Date(), revokedReason: reason } }
  );
}

class ConcurrentPredecessorConflictError extends Error {
  constructor() {
    super("Predecessor already consumed");
    this.name = "ConcurrentPredecessorConflictError";
  }
}

async function cleanupSpeculativeChild(
  childId: mongoose.Types.ObjectId,
  familyId: string
): Promise<void> {
  try {
    await RefreshSession.deleteOne({ _id: childId });
  } catch (deleteErr) {
    console.error("[TokenService] failed to delete speculative child session", {
      familyId,
      childId: childId.toString(),
      errorName: deleteErr instanceof Error ? deleteErr.name : "UnknownError",
    });
    try {
      await RefreshSession.updateOne(
        { _id: childId, isActivated: false },
        { $set: { revokedAt: new Date(), revokedReason: "expired" } }
      );
    } catch (revokeErr) {
      console.error("[TokenService] failed fallback revoke for speculative child", {
        familyId,
        childId: childId.toString(),
        errorName: revokeErr instanceof Error ? revokeErr.name : "UnknownError",
      });
    }
  }
}

async function evaluateGraceOrRevokeReuse(params: {
  session: {
    userId: mongoose.Types.ObjectId;
    familyId: string;
    isActivated?: boolean;
    revokedAt: Date | null;
    rotatedAt?: Date | null;
    revokedReason: RefreshRevokeReason | null;
    replacedByHash: string | null;
  };
  now: Date;
  graceWindowMs: number;
}): Promise<never> {
  const { session, now, graceWindowMs } = params;

  const failAsReuse = async (): Promise<never> => {
    await revokeTokenFamily(session.familyId, "reuse_detected");
    throw new AppError("Refresh token reuse detected; session revoked", 401);
  };

  // Only normal rotations qualify; logout/password_changed/deactivated/reuse_detected/expired never qualify
  if (session.revokedReason !== "rotated" || !session.replacedByHash) {
    return failAsReuse();
  }

  const rotatedTimestamp = session.rotatedAt ?? session.revokedAt;
  if (!rotatedTimestamp) {
    return failAsReuse();
  }

  const elapsedMs = now.getTime() - new Date(rotatedTimestamp).getTime();
  if (elapsedMs < 0 || elapsedMs > graceWindowMs) {
    return failAsReuse();
  }

  let child = await RefreshSession.findOne({
    tokenHash: session.replacedByHash,
  });

  // In standalone mode, brief window between predecessor consumption and child activation
  if (child && child.isActivated === false && child.revokedAt === null) {
    await new Promise((r) => setTimeout(r, 25));
    child = await RefreshSession.findOne({
      tokenHash: session.replacedByHash,
    });
  }

  if (
    !child ||
    child.isActivated === false ||
    child.familyId !== session.familyId ||
    child.userId.toString() !== session.userId.toString() ||
    child.revokedAt !== null ||
    child.revokedReason !== null ||
    new Date(child.expiresAt).getTime() <= now.getTime()
  ) {
    return failAsReuse();
  }

  const user = await User.findById(session.userId).select(
    "_id isActive tokenVersion"
  );
  if (!user) {
    await revokeTokenFamily(session.familyId, "logout_all");
    throw new AppError("User no longer exists", 401);
  }

  if (user.isActive === false) {
    await revokeAllUserRefreshSessions(user._id, "deactivated");
    throw new AppError("Account is deactivated. Contact administrator.", 403);
  }

  if ((user.tokenVersion ?? 0) !== child.tokenVersionSnapshot) {
    return failAsReuse();
  }

  throw new AppError(
    "Refresh token was already rotated by a concurrent request",
    409,
    "REFRESH_ALREADY_ROTATED"
  );
}

export async function rotateRefreshSession(
  rawRefreshToken: string,
  options: {
    graceWindowMs?: number;
    now?: Date;
    transactionRunner?: typeof runWithOptionalTransaction;
  } = {}
): Promise<{
  accessToken: string;
  refreshToken: string;
  user: AuthUserSummary;
}> {
  const trimmed = typeof rawRefreshToken === "string" ? rawRefreshToken.trim() : "";
  if (!trimmed) {
    throw new AppError("Refresh token is required", 401);
  }

  const tokenHash = hashRefreshToken(trimmed);
  const session = await RefreshSession.findOne({ tokenHash });
  if (!session) {
    throw new AppError("Invalid or expired refresh token", 401);
  }

  if (session.isActivated === false) {
    // Unactivated speculative orphan from a crashed rotation cannot authenticate
    await cleanupSpeculativeChild(session._id, session.familyId);
    throw new AppError("Invalid or expired refresh token", 401);
  }

  const now = options.now ?? new Date();
  const graceWindowMs = options.graceWindowMs ?? REFRESH_ROTATION_GRACE_MS;

  if (session.revokedAt !== null) {
    return evaluateGraceOrRevokeReuse({ session, now, graceWindowMs });
  }

  if (new Date(session.expiresAt).getTime() <= now.getTime()) {
    await RefreshSession.updateOne(
      { _id: session._id, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: "expired" } }
    );
    throw new AppError("Refresh token expired", 401);
  }

  const user = await User.findById(session.userId).select(
    "_id name email role assignedWard isActive tokenVersion createdAt"
  );
  if (!user) {
    await revokeTokenFamily(session.familyId, "logout_all");
    throw new AppError("User no longer exists", 401);
  }

  if (user.isActive === false) {
    await revokeAllUserRefreshSessions(user._id, "deactivated");
    throw new AppError("Account is deactivated. Contact administrator.", 403);
  }

  const currentTokenVersion = user.tokenVersion ?? 0;
  if (currentTokenVersion !== session.tokenVersionSnapshot) {
    await revokeTokenFamily(session.familyId, "password_changed");
    throw new AppError("Session has been revoked", 401);
  }

  const nextRawRefreshToken = generateRawRefreshToken();
  const nextHash = hashRefreshToken(nextRawRefreshToken);
  const childExpiresAt = new Date(now.getTime() + getRefreshTokenTtlMs());
  const txRunner = options.transactionRunner ?? runWithOptionalTransaction;

  try {
    await txRunner(async (dbSession) => {
      if (dbSession) {
        await RefreshSession.create(
          [
            {
              userId: user._id,
              familyId: session.familyId,
              tokenHash: nextHash,
              tokenVersionSnapshot: currentTokenVersion,
              expiresAt: childExpiresAt,
              isActivated: true,
              revokedAt: null,
              rotatedAt: null,
              revokedReason: null,
              replacedByHash: null,
            },
          ],
          { session: dbSession }
        );

        const consumed = await applySession(
          RefreshSession.findOneAndUpdate(
            { _id: session._id, revokedAt: null, isActivated: { $ne: false } },
            {
              $set: {
                revokedAt: now,
                rotatedAt: now,
                revokedReason: "rotated",
                replacedByHash: nextHash,
                lastUsedAt: now,
              },
            },
            { returnDocument: "after", ...sessionOpts(dbSession) }
          ),
          dbSession
        );

        if (!consumed) {
          throw new ConcurrentPredecessorConflictError();
        }
        return;
      }

      // Standalone MongoDB fallback: insert speculative child with isActivated=false first
      const createdChild = await RefreshSession.create({
        userId: user._id,
        familyId: session.familyId,
        tokenHash: nextHash,
        tokenVersionSnapshot: currentTokenVersion,
        expiresAt: childExpiresAt,
        isActivated: false,
        revokedAt: null,
        rotatedAt: null,
        revokedReason: null,
        replacedByHash: null,
      });

      try {
        const consumed = await RefreshSession.findOneAndUpdate(
          { _id: session._id, revokedAt: null, isActivated: { $ne: false } },
          {
            $set: {
              revokedAt: now,
              rotatedAt: now,
              revokedReason: "rotated",
              replacedByHash: nextHash,
              lastUsedAt: now,
            },
          },
          { returnDocument: "after" }
        );

        if (!consumed) {
          await cleanupSpeculativeChild(createdChild._id, session.familyId);
          throw new ConcurrentPredecessorConflictError();
        }

        const activated = await RefreshSession.findOneAndUpdate(
          { _id: createdChild._id, isActivated: false, revokedAt: null },
          { $set: { isActivated: true } },
          { returnDocument: "after" }
        );

        if (!activated) {
          await cleanupSpeculativeChild(createdChild._id, session.familyId);
          throw new AppError("Failed to activate rotated refresh session", 500);
        }
      } catch (standaloneErr) {
        if (!(standaloneErr instanceof ConcurrentPredecessorConflictError)) {
          await cleanupSpeculativeChild(createdChild._id, session.familyId);
        }
        throw standaloneErr;
      }
    });
  } catch (txErr) {
    if (txErr instanceof ConcurrentPredecessorConflictError) {
      const latestSession = await RefreshSession.findOne({ tokenHash });
      if (!latestSession) {
        await revokeTokenFamily(session.familyId, "reuse_detected");
        throw new AppError("Refresh token reuse detected; session revoked", 401);
      }
      return evaluateGraceOrRevokeReuse({
        session: latestSession,
        now,
        graceWindowMs,
      });
    }
    throw txErr;
  }

  const accessToken = signAccessToken(
    user._id.toString(),
    user.role,
    currentTokenVersion
  );

  return {
    accessToken,
    refreshToken: nextRawRefreshToken,
    user: formatAuthUser(user),
  };
}

export async function revokeRefreshSession(
  rawRefreshToken: string,
  reason: RefreshRevokeReason = "logout",
  expectedUserId?: string
): Promise<string> {
  const trimmed = typeof rawRefreshToken === "string" ? rawRefreshToken.trim() : "";
  if (!trimmed) {
    throw new AppError("Invalid or expired refresh token", 401);
  }

  const tokenHash = hashRefreshToken(trimmed);
  const session = await RefreshSession.findOne({ tokenHash });
  if (!session) {
    throw new AppError("Invalid or expired refresh token", 401);
  }

  if (expectedUserId && session.userId.toString() !== expectedUserId) {
    throw new AppError(
      "Forbidden: session does not belong to authenticated user",
      403
    );
  }

  await revokeTokenFamily(session.familyId, reason);
  return session.userId.toString();
}
