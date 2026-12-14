import { Router } from "express";
import { createSharedRateLimiter } from "../config/rateLimiter.js";
import { getMe, login, logout, register } from "../controllers/authController.js";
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

router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);

export default router;
