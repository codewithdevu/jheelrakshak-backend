import { Router } from "express";
import { createSharedRateLimiter } from "../config/rateLimiter.js";
import {
  getMe,
  login,
  logout,
  logoutAll,
  refresh,
  register,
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

router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/refresh", refreshLimiter, refresh);
router.post("/logout", logout);
router.post("/logout-all", authenticate, logoutAll);
router.get("/me", authenticate, getMe);

export default router;
