import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { env } from "../config/env.js";
import { User, UserRole } from "../models/User.js";
import { AppError } from "./errorHandler.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: UserRole;
    assignedWard?: string | null;
  };
}

interface TokenPayload extends JwtPayload {
  userId: string;
  role: UserRole;
  tokenVersion?: number;
}

export async function authenticate(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = req.cookies?.jr_token as string | undefined;
    if (!token) {
      throw new AppError("Authentication required", 401);
    }

    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as TokenPayload;
    const user = await User.findById(decoded.userId).select(
      "_id role assignedWard isActive tokenVersion"
    );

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

    req.user = {
      id: user._id.toString(),
      role: user.role,
      assignedWard: user.assignedWard ? user.assignedWard.toString() : null,
    };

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
