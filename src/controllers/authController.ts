import { NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env.js";
import { User } from "../models/User.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  ACCOUNT_LOGIN_MAX_ATTEMPTS,
  ACCOUNT_LOGIN_WINDOW_MS,
  clearAccountLoginAttempts,
  isAccountLoginThrottled,
  recordFailedAccountLogin,
  resetAccountLoginThrottleForTests,
} from "../services/loginThrottle.js";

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

export function signToken(
  userId: string,
  role: string,
  tokenVersion = 0
): string {
  return jwt.sign({ userId, role, tokenVersion }, env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
}

function getCookieOptions() {
  const isProd = env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? "none" : "lax") as "none" | "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  };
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

    const token = signToken(
      user._id.toString(),
      user.role,
      user.tokenVersion ?? 0
    );
    res.cookie("jr_token", token, getCookieOptions());

    res.status(201).json({
      success: true,
      message: "Registration successful",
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

    const token = signToken(
      user._id.toString(),
      user.role,
      user.tokenVersion ?? 0
    );
    res.cookie("jr_token", token, getCookieOptions());

    res.status(200).json({
      success: true,
      message: "Login successful",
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

export async function logout(_req: Request, res: Response): Promise<void> {
  const isProd = env.NODE_ENV === "production";
  res.clearCookie("jr_token", {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/",
  });
  res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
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
