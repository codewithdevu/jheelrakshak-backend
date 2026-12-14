import { Router } from "express";
import {
  createOfficer,
  createWard,
  getAdminAnalytics,
  listOfficers,
  listWards,
  updateOfficer,
  updateWard,
} from "../controllers/adminController.js";
import { authenticate, authorize } from "../middleware/auth.js";

const router = Router();

router.use(authenticate, authorize("admin"));

router.get("/analytics", getAdminAnalytics);
router.get("/wards", listWards);
router.post("/wards", createWard);
router.patch("/wards/:id", updateWard);
router.get("/officers", listOfficers);
router.post("/officers", createOfficer);
router.patch("/officers/:id", updateOfficer);

export default router;
