import crypto from "node:crypto";
import { Router } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { createSharedRateLimiter } from "../config/rateLimiter.js";
import {
  forgotPassword,
  getMe,
  googleLogin,
  login,
  logout,
  logoutAll,
  refresh,
  register,
  resetPassword,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/auth.js";

const router = Router();

const authLimiter = createSharedRateLimiter({
  scope: "auth",
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: {
    success: false,
    message: "Too many authentication attempts. Please try again later.",
  },
});

const refreshLimiter = createSharedRateLimiter({
  scope: "auth_refresh",
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: {
    success: false,
    message: "Too many token refresh attempts. Please try again later.",
  },
});

const forgotPasswordIpLimiter = createSharedRateLimiter({
  scope: "auth_forgot_ip",
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: {
    success: false,
    message: "Too many password reset requests. Please try again later.",
  },
});

const forgotPasswordEmailLimiter = createSharedRateLimiter({
  scope: "auth_forgot_email",
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => {
    const rawEmail = (req.body as { email?: unknown } | undefined)?.email;
    if (typeof rawEmail === "string") {
      const normalized = rawEmail.trim().toLowerCase();
      if (normalized) {
        return crypto.createHash("sha256").update(normalized).digest("hex");
      }
    }
    return ipKeyGenerator(req.ip || "unknown");
  },
  message: {
    success: false,
    message:
      "Too many password reset requests for this email. Please try again later.",
  },
});

const resetPasswordLimiter = createSharedRateLimiter({
  scope: "auth_reset",
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: {
    success: false,
    message: "Too many password reset attempts. Please try again later.",
  },
});

router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/google", authLimiter, googleLogin);
router.post(
  "/forgot-password",
  forgotPasswordIpLimiter,
  forgotPasswordEmailLimiter,
  forgotPassword
);
router.post("/reset-password", resetPasswordLimiter, resetPassword);
router.post("/refresh", refreshLimiter, refresh);
router.post("/logout", logout);
router.post("/logout-all", authenticate, logoutAll);
router.get("/me", authenticate, getMe);

export default router;
