import { Router } from "express";
import {
  getPublicComplaints,
  getPublicStats,
} from "../controllers/publicController.js";

const router = Router();

router.get("/stats", getPublicStats);
router.get("/complaints", getPublicComplaints);

export default router;
