import { NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { User } from "../models/User.js";
import {
  AuthenticatedRequest,
  extractBearerToken,
  extractUserIdFromAccessTokenAllowExpired,
  verifyBearerAccessToken,
} from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { disconnectUserSockets } from "../sockets/socketServer.js";
import {
  ACCOUNT_LOGIN_MAX_ATTEMPTS,
  ACCOUNT_LOGIN_WINDOW_MS,
  clearAccountLoginAttempts,
  isAccountLoginThrottled,
  recordFailedAccountLogin,
  resetAccountLoginThrottleForTests,
} from "../services/loginThrottle.js";
import {
  createRefreshSession,
  formatAuthUser,
  revokeAllUserRefreshSessions,
  revokeRefreshSession,
  rotateRefreshSession,
  signAccessToken,
} from "../services/tokenService.js";

export {
  ACCOUNT_LOGIN_MAX_ATTEMPTS,
  ACCOUNT_LOGIN_WINDOW_MS,
  clearAccountLoginAttempts,
  isAccountLoginThrottled,
  recordFailedAccountLogin,
  resetAccountLoginThrottleForTests,
};

const registerSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  email: z.string().trim().email("Invalid email address").toLowerCase(),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password cannot exceed 128 characters"),
});

const loginSchema = z.object({
  email: z.string().trim().email("Invalid email address").toLowerCase(),
  password: z.string().min(1, "Password is required"),
});

const refreshSchema = z.object({
  refreshToken: z.string().trim().min(1, "Refresh token is required"),
});

const logoutSchema = z.object({
  refreshToken: z.string().trim().min(1).optional(),
});

export function signToken(
  userId: string,
  role: string,
  tokenVersion = 0
): string {
  return signAccessToken(userId, role, tokenVersion);
}

const GENERIC_REGISTRATION_ERROR =
  "Unable to complete registration. Please check your details or sign in.";

export async function register(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const data = registerSchema.parse(req.body);

    const existingUser = await User.findOne({ email: data.email });
    if (existingUser) {
      // Perform equivalent bcrypt work to reduce timing discrepancies on duplicate emails
      await bcrypt.hash(data.password, 12);
      throw new AppError(GENERIC_REGISTRATION_ERROR, 400);
    }

    let user;
    try {
      user = await User.create({
        name: data.name,
        email: data.email,
        password: data.password,
        role: "citizen",
      });
    } catch (createErr) {
      if ((createErr as { code?: number }).code === 11000) {
        throw new AppError(GENERIC_REGISTRATION_ERROR, 400);
      }
      throw createErr;
    }

    const tokenVersion = user.tokenVersion ?? 0;
    const accessToken = signAccessToken(
      user._id.toString(),
      user.role,
      tokenVersion
    );
    const { rawRefreshToken: refreshToken } = await createRefreshSession({
      userId: user._id,
      tokenVersion,
    });

    res.status(201).json({
      success: true,
      message: "Registration successful",
      data: {
        user: formatAuthUser(user),
        accessToken,
        refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function login(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const data = loginSchema.parse(req.body);

    if (await isAccountLoginThrottled(data.email)) {
      throw new AppError(
        "Too many failed login attempts for this account. Please try again later.",
        429
      );
    }

    const user = await User.findOne({ email: data.email }).select("+password");
    if (!user) {
      await recordFailedAccountLogin(data.email);
      throw new AppError("Invalid email or password", 401);
    }

    const isMatch = await user.comparePassword(data.password);
    if (!isMatch) {
      await recordFailedAccountLogin(data.email);
      throw new AppError("Invalid email or password", 401);
    }

    await clearAccountLoginAttempts(data.email);

    if (user.isActive === false) {
      throw new AppError("Account is deactivated. Contact administrator.", 403);
    }

    const tokenVersion = user.tokenVersion ?? 0;
    const accessToken = signAccessToken(
      user._id.toString(),
      user.role,
      tokenVersion
    );
    const { rawRefreshToken: refreshToken } = await createRefreshSession({
      userId: user._id,
      tokenVersion,
    });

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        user: formatAuthUser(user),
        accessToken,
        refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function refresh(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { refreshToken } = refreshSchema.parse(req.body ?? {});
    const rotated = await rotateRefreshSession(refreshToken);

    res.status(200).json({
      success: true,
      message: "Token refreshed successfully",
      data: {
        user: rotated.user,
        accessToken: rotated.accessToken,
        refreshToken: rotated.refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function logout(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const parsedBody = logoutSchema.parse(req.body ?? {});
    const bearerToken = extractBearerToken(req.headers?.authorization);

    let verifiedUserId: string | undefined;
    if (bearerToken) {
      try {
        const authUser = await verifyBearerAccessToken(bearerToken);
        verifiedUserId = authUser.id;
      } catch (err) {
        // Allow logout when access token is expired if valid HS256 signature & refreshToken are provided
        if (
          parsedBody.refreshToken &&
          err instanceof AppError &&
          err.message === "Access token expired"
        ) {
          verifiedUserId = extractUserIdFromAccessTokenAllowExpired(bearerToken);
        } else {
          throw err;
        }
      }
    }

    if (parsedBody.refreshToken) {
      await revokeRefreshSession(
        parsedBody.refreshToken,
        "logout",
        verifiedUserId
      );
    } else if (!verifiedUserId) {
      throw new AppError("Authentication required", 401);
    }

    res.status(200).json({
      success: true,
      message: "Logged out successfully",
    });
  } catch (error) {
    next(error);
  }
}

export async function logoutAll(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    await User.findByIdAndUpdate(req.user.id, { $inc: { tokenVersion: 1 } });
    await revokeAllUserRefreshSessions(req.user.id, "logout_all");
    disconnectUserSockets(req.user.id);

    res.status(200).json({
      success: true,
      message: "Logged out from all sessions successfully",
    });
  } catch (error) {
    next(error);
  }
}

export async function getMe(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const user = await User.findById(req.user.id).select("-password");
    if (!user) {
      throw new AppError("User not found", 404);
    }

    res.status(200).json({
      success: true,
      data: {
        user: {
          id: user._id.toString(),
          name: user.name,
          email: user.email,
          role: user.role,
          assignedWard: user.assignedWard ?? null,
          createdAt: user.createdAt,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}
