import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { User, UserRole } from "../models/User.js";
import {
  AccessTokenPayload,
  verifyAccessToken,
} from "../services/tokenService.js";
import { AppError } from "./errorHandler.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: UserRole;
    assignedWard?: string | null;
  };
}

export function extractBearerToken(
  authorizationHeader?: string | string[]
): string | null {
  if (typeof authorizationHeader !== "string") {
    return null;
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    return null;
  }
  return match[1];
}

export async function verifyBearerAccessToken(token: string): Promise<{
  id: string;
  role: UserRole;
  assignedWard: string | null;
}> {
  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch (err) {
    if (err instanceof Error && err.name === "TokenExpiredError") {
      throw new AppError("Access token expired", 401);
    }
    throw new AppError("Invalid or expired token", 401);
  }

  if (!decoded || typeof decoded.userId !== "string" || !decoded.userId) {
    throw new AppError("Invalid or expired token", 401);
  }

  const user = await User.findById(decoded.userId)
    .select("_id role assignedWard isActive tokenVersion")
    .lean();

  if (!user) {
    throw new AppError("User no longer exists", 401);
  }

  if (user.isActive === false) {
    throw new AppError("Account is deactivated", 403);
  }

  const currentTokenVersion = user.tokenVersion ?? 0;
  if (
    typeof decoded.tokenVersion !== "number" ||
    decoded.tokenVersion !== currentTokenVersion
  ) {
    throw new AppError("Token has been revoked", 401);
  }

  return {
    id: user._id.toString(),
    role: user.role,
    assignedWard: user.assignedWard ? user.assignedWard.toString() : null,
  };
}

export function extractUserIdFromAccessTokenAllowExpired(
  token: string
): string {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
      ignoreExpiration: true,
    }) as AccessTokenPayload;
    if (!decoded || typeof decoded.userId !== "string" || !decoded.userId) {
      throw new AppError("Invalid or expired token", 401);
    }
    return decoded.userId;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("Invalid or expired token", 401);
  }
}

export async function authenticate(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req.headers?.authorization);
    if (!token) {
      throw new AppError("Authentication required", 401);
    }

    req.user = await verifyBearerAccessToken(token);
    next();
  } catch (error) {
    if (error instanceof AppError) {
      next(error);
      return;
    }
    next(new AppError("Invalid or expired token", 401));
  }
}

export function authorize(...allowedRoles: UserRole[]) {
  return (
    req: AuthenticatedRequest,
    _res: Response,
    next: NextFunction
  ): void => {
    if (!req.user) {
      next(new AppError("Authentication required", 401));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(new AppError("Forbidden: insufficient permissions", 403));
      return;
    }

    next();
  };
}
