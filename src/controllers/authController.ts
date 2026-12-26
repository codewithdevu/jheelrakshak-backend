import { NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { User } from "../models/User.js";
import {
  PasswordResetToken,
  generateRawPasswordResetToken,
  hashPasswordResetToken,
} from "../models/PasswordResetToken.js";
import { env } from "../config/env.js";
import {
  AuthenticatedRequest,
  extractBearerToken,
  extractUserIdFromAccessTokenAllowExpired,
  verifyBearerAccessToken,
} from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { disconnectUserSockets } from "../sockets/socketServer.js";
import {
  assertEmailServiceConfigured,
  sendPasswordResetEmail,
} from "../services/emailService.js";
import { verifyGoogleIdToken } from "../services/googleAuthService.js";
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

const googleAuthSchema = z
  .object({
    idToken: z.string().trim().min(1, "Google ID token is required").optional(),
    credential: z
      .string()
      .trim()
      .min(1, "Google ID token is required")
      .optional(),
  })
  .refine((data) => Boolean(data.idToken || data.credential), {
    message: "Google ID token is required",
    path: ["idToken"],
  });

const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Invalid email address").toLowerCase(),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(1, "Reset token is required"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password cannot exceed 128 characters"),
});

const GENERIC_FORGOT_PASSWORD_MESSAGE =
  "If an account exists for that email address, a password reset link has been sent.";

const GENERIC_RESET_TOKEN_ERROR = "Invalid or expired password reset token";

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

    const [isThrottled, user] = await Promise.all([
      isAccountLoginThrottled(data.email),
      User.findOne({ email: data.email }).select("+password"),
    ]);

    if (isThrottled) {
      throw new AppError(
        "Too many failed login attempts for this account. Please try again later.",
        429
      );
    }

    if (!user) {
      await recordFailedAccountLogin(data.email);
      throw new AppError("Invalid email or password", 401);
    }

    const isMatch = await user.comparePassword(data.password);
    if (!isMatch) {
      await recordFailedAccountLogin(data.email);
      throw new AppError("Invalid email or password", 401);
    }

    if (user.isActive === false) {
      await clearAccountLoginAttempts(data.email);
      throw new AppError("Account is deactivated. Contact administrator.", 403);
    }

    const tokenVersion = user.tokenVersion ?? 0;
    const accessToken = signAccessToken(
      user._id.toString(),
      user.role,
      tokenVersion
    );
    const [, { rawRefreshToken: refreshToken }] = await Promise.all([
      clearAccountLoginAttempts(data.email),
      createRefreshSession({
        userId: user._id,
        tokenVersion,
      }),
    ]);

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

export async function googleLogin(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const data = googleAuthSchema.parse(req.body ?? {});
    const idToken = data.idToken ?? data.credential ?? "";
    const googleUser = await verifyGoogleIdToken(idToken);

    let user = await User.findOne({ googleId: googleUser.googleId }).select(
      "+googleId +password"
    );
    let isNewUser = false;

    if (user) {
      if (user.role !== "citizen") {
        throw new AppError(
          "Google Sign-In is available for citizen accounts only.",
          403,
          "GOOGLE_ROLE_NOT_ALLOWED"
        );
      }
      if (user.isActive === false) {
        throw new AppError("Account is deactivated. Contact administrator.", 403);
      }
      if (user.email !== googleUser.email) {
        const conflictingEmailUser = await User.findOne({
          email: googleUser.email,
        });
        if (
          conflictingEmailUser &&
          conflictingEmailUser._id.toString() !== user._id.toString()
        ) {
          throw new AppError(
            "This Google identity is already connected to another account.",
            409,
            "GOOGLE_IDENTITY_IN_USE"
          );
        }
      }
    } else {
      const existingByEmail = await User.findOne({
        email: googleUser.email,
      }).select("+googleId +password");

      if (existingByEmail) {
        if (existingByEmail.role !== "citizen") {
          throw new AppError(
            "Google Sign-In is available for citizen accounts only.",
            403,
            "GOOGLE_ROLE_NOT_ALLOWED"
          );
        }
        if (existingByEmail.isActive === false) {
          throw new AppError(
            "Account is deactivated. Contact administrator.",
            403
          );
        }
        if (
          existingByEmail.googleId &&
          existingByEmail.googleId !== googleUser.googleId
        ) {
          throw new AppError(
            "This account is already linked to a different Google identity.",
            409,
            "GOOGLE_ALREADY_LINKED"
          );
        }
        const isUnverifiedLocalAccount = existingByEmail.emailVerified !== true;

        try {
          const updateDoc = isUnverifiedLocalAccount
            ? {
                $set: {
                  googleId: googleUser.googleId,
                  authProvider: "google" as const,
                  emailVerified: true,
                },
                $unset: { password: 1 as const },
                $inc: { tokenVersion: 1 },
              }
            : {
                $set: {
                  googleId: googleUser.googleId,
                  emailVerified: true,
                },
              };

          const linkedUser = await User.findOneAndUpdate(
            {
              _id: existingByEmail._id,
              role: "citizen",
              isActive: { $ne: false },
              $or: [{ googleId: { $exists: false } }, { googleId: null }],
            },
            updateDoc,
            { returnDocument: "after" }
          );

          if (!linkedUser) {
            throw new AppError(
              "Unable to link Google identity. Account may already be linked.",
              409,
              "GOOGLE_ALREADY_LINKED"
            );
          }

          if (isUnverifiedLocalAccount) {
            // Neutralize pre-account takeover risk: revoke sessions, disconnect sockets,
            // and clear login throttle tied to the removed unverified local password.
            await revokeAllUserRefreshSessions(
              linkedUser._id,
              "password_changed"
            );
            disconnectUserSockets(linkedUser._id.toString());
            await clearAccountLoginAttempts(linkedUser.email);
          }

          user = linkedUser;
        } catch (linkErr) {
          if ((linkErr as { code?: number }).code === 11000) {
            throw new AppError(
              "This Google identity is already connected to another account.",
              409,
              "GOOGLE_IDENTITY_IN_USE"
            );
          }
          throw linkErr;
        }
      } else {
        try {
          user = await User.create({
            name: googleUser.name,
            email: googleUser.email,
            googleId: googleUser.googleId,
            authProvider: "google",
            emailVerified: true,
            role: "citizen",
          });
          isNewUser = true;
        } catch (createErr) {
          if ((createErr as { code?: number }).code === 11000) {
            throw new AppError(
              "An account with this email or Google identity already exists.",
              409,
              "GOOGLE_IDENTITY_IN_USE"
            );
          }
          throw createErr;
        }
      }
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

    res.status(isNewUser ? 201 : 200).json({
      success: true,
      message: isNewUser
        ? "Google registration successful"
        : "Google login successful",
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

export async function forgotPassword(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const data = forgotPasswordSchema.parse(req.body ?? {});

    // Fail closed uniformly before querying user records so missing email config
    // never reveals account existence or pretends an email was sent.
    assertEmailServiceConfigured();

    const user = await User.findOne({ email: data.email });
    if (!user || user.isActive === false) {
      // Perform comparable crypto work to reduce timing discrepancies
      hashPasswordResetToken(generateRawPasswordResetToken());
      res.status(200).json({
        success: true,
        message: GENERIC_FORGOT_PASSWORD_MESSAGE,
      });
      return;
    }

    const expiresInMinutes = env.PASSWORD_RESET_TOKEN_TTL_MINUTES;
    const rawToken = generateRawPasswordResetToken();
    const tokenHash = hashPasswordResetToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresInMinutes * 60 * 1000);

    await PasswordResetToken.updateMany(
      { userId: user._id, usedAt: null },
      { $set: { usedAt: now } }
    );

    const createdToken = await PasswordResetToken.create({
      userId: user._id,
      tokenHash,
      expiresAt,
      usedAt: null,
    });

    try {
      await sendPasswordResetEmail({
        to: user.email,
        name: user.name,
        rawToken,
        expiresInMinutes,
      });
    } catch (sendErr) {
      await PasswordResetToken.updateOne(
        { _id: createdToken._id },
        { $set: { usedAt: new Date() } }
      ).catch(() => {});
      throw sendErr;
    }

    res.status(200).json({
      success: true,
      message: GENERIC_FORGOT_PASSWORD_MESSAGE,
    });
  } catch (error) {
    next(error);
  }
}

export async function resetPassword(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const data = resetPasswordSchema.parse(req.body ?? {});
    const tokenHash = hashPasswordResetToken(data.token);
    const now = new Date();

    // Atomic single-use token consumption prevents concurrent replay races.
    const consumedToken = await PasswordResetToken.findOneAndUpdate(
      {
        tokenHash,
        usedAt: null,
        expiresAt: { $gt: now },
      },
      { $set: { usedAt: now } },
      { returnDocument: "after" }
    );

    if (!consumedToken) {
      throw new AppError(GENERIC_RESET_TOKEN_ERROR, 400, "INVALID_RESET_TOKEN");
    }

    const user = await User.findById(consumedToken.userId).select("+password");
    if (!user || user.isActive === false) {
      throw new AppError(GENERIC_RESET_TOKEN_ERROR, 400, "INVALID_RESET_TOKEN");
    }

    // Triggers User pre("save") bcrypt hashing (cost 12) and tokenVersion increment.
    user.password = data.password;
    await user.save();

    // Explicitly invalidate all remaining reset tokens, refresh sessions, sockets, and login throttle.
    await PasswordResetToken.updateMany(
      { userId: user._id, usedAt: null },
      { $set: { usedAt: now } }
    );
    await revokeAllUserRefreshSessions(user._id, "password_changed");
    disconnectUserSockets(user._id.toString());
    await clearAccountLoginAttempts(user.email);

    res.status(200).json({
      success: true,
      message:
        "Password has been reset successfully. Please sign in with your new password.",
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

    await Promise.all([
      User.findByIdAndUpdate(req.user.id, { $inc: { tokenVersion: 1 } }),
      revokeAllUserRefreshSessions(req.user.id, "logout_all"),
    ]);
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

    const user = await User.findById(req.user.id).select("-password").lean();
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
