import { Router } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { createSharedRateLimiter } from "../config/rateLimiter.js";
import {
  createComplaint,
  getAssignedComplaints,
  getComplaintById,
  getManualReviewComplaints,
  getMyComplaints,
  resolveComplaint,
  updateComplaintStatus,
} from "../controllers/complaintController.js";
import { AuthenticatedRequest, authenticate, authorize } from "../middleware/auth.js";
import { uploadComplaintImage } from "../middleware/upload.js";

const router = Router();

export const uploadLimiter = createSharedRateLimiter({
  scope: "upload",
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => {
    const authReq = req as AuthenticatedRequest;
    if (authReq.user?.id) {
      return `user:${authReq.user.id}`;
    }
    return ipKeyGenerator(req.ip || "127.0.0.1");
  },
  message: {
    success: false,
    message: "Too many file upload requests. Please try again later.",
  },
});

router.use(authenticate);

router.post(
  "/",
  authorize("citizen"),
  uploadLimiter,
  uploadComplaintImage.single("image"),
  createComplaint
);

router.get("/my", authorize("citizen"), getMyComplaints);
router.get("/assigned", authorize("officer"), getAssignedComplaints);
router.get("/manual-review", authorize("admin"), getManualReviewComplaints);
router.get("/:id", authorize("citizen", "officer", "admin"), getComplaintById);
router.patch("/:id/status", authorize("officer"), updateComplaintStatus);
router.post(
  "/:id/resolve",
  authorize("officer"),
  uploadLimiter,
  uploadComplaintImage.single("image"),
  resolveComplaint
);

export default router;
