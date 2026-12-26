import { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import {
  applySession,
  runWithOptionalTransaction,
  sessionOpts,
} from "../config/db.js";
import { env } from "../config/env.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { withDistributedLock } from "../services/distributedLock.js";
import { complaintEventBus } from "../services/eventEmitter.js";
import { isValidWardGeometry } from "../services/wardLookupService.js";
import { disconnectUserSockets } from "../sockets/socketServer.js";
import { revokeAllUserRefreshSessions } from "../services/tokenService.js";
import {
  COMPLAINT_CATEGORIES,
  formatComplaintForResponse,
  formatComplaintsForResponse,
} from "./complaintController.js";

export async function withAssignmentLock<T>(
  fn: () => Promise<T>,
  lockKey = `lock:${env.BULLMQ_QUEUE_PREFIX}:ward-assignment`
): Promise<T> {
  return withDistributedLock({ key: lockKey }, fn);
}

export async function getAdminAnalytics(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const [
      statusCounts,
      priorityCounts,
      manualReviewCount,
      demoFallbackCount,
      resolutionTimeAgg,
      wardStats,
      dailyTrend,
      officerPerf,
      hotspots,
      recentComplaints,
      processingCounts,
    ] = await Promise.all([
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$priority", count: { $sum: 1 } } },
      ]),
      Complaint.countDocuments({ assignmentStatus: "manual_review" }),
      Complaint.countDocuments({ isDemoWardFallback: true }),
      Complaint.aggregate<{ avgMs: number }>([
        {
          $match: {
            status: "resolved",
            resolvedAt: { $ne: null },
          },
        },
        {
          $project: {
            durationMs: { $subtract: ["$resolvedAt", "$createdAt"] },
          },
        },
        { $group: { _id: null, avgMs: { $avg: "$durationMs" } } },
      ]),
      Complaint.aggregate<{
        _id: mongoose.Types.ObjectId | null;
        wardName: string;
        wardCode: string | null;
        isDemo: boolean;
        total: number;
        resolved: number;
        pending: number;
      }>([
        {
          $group: {
            _id: "$wardId",
            total: { $sum: 1 },
            resolved: {
              $sum: { $cond: [{ $eq: ["$status", "resolved"] }, 1, 0] },
            },
            pending: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
          },
        },
        {
          $lookup: {
            from: "wards",
            localField: "_id",
            foreignField: "_id",
            as: "ward",
          },
        },
        {
          $project: {
            wardName: {
              $ifNull: [{ $arrayElemAt: ["$ward.name", 0] }, "Unassigned"],
            },
            wardCode: {
              $ifNull: [{ $arrayElemAt: ["$ward.code", 0] }, null],
            },
            isDemo: {
              $ifNull: [{ $arrayElemAt: ["$ward.isDemo", 0] }, false],
            },
            total: 1,
            resolved: 1,
            pending: 1,
          },
        },
      ]),
      Complaint.aggregate<{ _id: string; count: number }>([
        {
          $match: {
            createdAt: {
              $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000),
            },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: -1 } },
        { $limit: 14 },
        { $sort: { _id: 1 } },
      ]),
      Complaint.aggregate<{
        _id: mongoose.Types.ObjectId;
        assigned: number;
        resolved: number;
      }>([
        { $match: { assignedOfficer: { $ne: null } } },
        {
          $group: {
            _id: "$assignedOfficer",
            assigned: { $sum: 1 },
            resolved: {
              $sum: { $cond: [{ $eq: ["$status", "resolved"] }, 1, 0] },
            },
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "_id",
            foreignField: "_id",
            as: "officer",
          },
        },
        {
          $project: {
            name: { $arrayElemAt: ["$officer.name", 0] },
            email: { $arrayElemAt: ["$officer.email", 0] },
            assigned: 1,
            resolved: 1,
          },
        },
      ]),
      // Geospatial grid clustering (~1km cells) for hotspot detection
      Complaint.aggregate<{
        _id: { lng: number; lat: number };
        count: number;
        categories: string[];
      }>([
        {
          $project: {
            lngCell: {
              $round: [{ $arrayElemAt: ["$location.coordinates", 0] }, 2],
            },
            latCell: {
              $round: [{ $arrayElemAt: ["$location.coordinates", 1] }, 2],
            },
            category: 1,
          },
        },
        {
          $group: {
            _id: { lng: "$lngCell", lat: "$latCell" },
            count: { $sum: 1 },
            categories: { $addToSet: "$category" },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ]),
      Complaint.find()
        .select(
          "complaintId category status priority createdAt assignmentStatus processingStatus requiresManualAssignment"
        )
        .sort({ createdAt: -1, _id: -1 })
        .limit(10)
        .lean(),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$processingStatus", count: { $sum: 1 } } },
      ]),
    ]);

    const summary = {
      total: 0,
      pending: 0,
      inProgress: 0,
      resolved: 0,
      manualReview: manualReviewCount,
      demoFallback: demoFallbackCount,
      queued: 0,
      processing: 0,
      failed: 0,
      highPriority: 0,
      resolutionRate: 0,
      avgResolutionHours: 0,
    };

    for (const ps of processingCounts) {
      if (ps._id === "queued") summary.queued = ps.count;
      if (ps._id === "processing") summary.processing = ps.count;
      if (ps._id === "failed") summary.failed = ps.count;
    }

    for (const s of statusCounts) {
      summary.total += s.count;
      if (s._id === "pending") summary.pending = s.count;
      if (s._id === "in_progress") summary.inProgress = s.count;
      if (s._id === "resolved") summary.resolved = s.count;
    }

    for (const p of priorityCounts) {
      if (p._id === "high" || p._id === "critical") {
        summary.highPriority += p.count;
      }
    }

    if (summary.total > 0) {
      summary.resolutionRate = Math.round(
        (summary.resolved / summary.total) * 100
      );
    }

    if (resolutionTimeAgg[0]?.avgMs) {
      summary.avgResolutionHours = Number(
        (resolutionTimeAgg[0].avgMs / (1000 * 60 * 60)).toFixed(1)
      );
    }

    res.status(200).json({
      success: true,
      data: {
        summary,
        priorityCounts,
        wardStats,
        dailyTrend,
        officerPerformance: officerPerf,
        hotspots,
        recentComplaints,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function listAdminComplaints(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawPage = Number(req.query.page);
    const rawLimit = Number(req.query.limit);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const limit =
      Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(100, Math.floor(rawLimit))
        : 20;
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};

    if (
      typeof req.query.status === "string" &&
      ["pending", "in_progress", "resolved"].includes(req.query.status)
    ) {
      filter.status = req.query.status;
    }

    if (
      typeof req.query.processingStatus === "string" &&
      ["queued", "processing", "completed", "failed"].includes(
        req.query.processingStatus
      )
    ) {
      filter.processingStatus = req.query.processingStatus;
    }

    if (
      typeof req.query.assignmentStatus === "string" &&
      ["unassigned", "assigned", "manual_review"].includes(
        req.query.assignmentStatus
      )
    ) {
      filter.assignmentStatus = req.query.assignmentStatus;
    }

    if (
      typeof req.query.priority === "string" &&
      ["low", "medium", "high", "critical"].includes(req.query.priority)
    ) {
      filter.priority = req.query.priority;
    }

    if (
      typeof req.query.category === "string" &&
      (COMPLAINT_CATEGORIES as readonly string[]).includes(req.query.category)
    ) {
      filter.category = req.query.category;
    }

    if (typeof req.query.search === "string" && req.query.search.trim()) {
      const escaped = req.query.search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { complaintId: { $regex: escaped, $options: "i" } },
        { category: { $regex: escaped, $options: "i" } },
      ];
    }

    const [complaints, total, processingAgg, assignmentAgg] = await Promise.all([
      Complaint.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Complaint.countDocuments(filter),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$processingStatus", count: { $sum: 1 } } },
      ]),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$assignmentStatus", count: { $sum: 1 } } },
      ]),
    ]);

    const summary = {
      total: 0,
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      unassigned: 0,
      manualReview: 0,
      assigned: 0,
    };

    for (const p of processingAgg) {
      summary.total += p.count;
      if (p._id === "queued") summary.queued = p.count;
      if (p._id === "processing") summary.processing = p.count;
      if (p._id === "completed") summary.completed = p.count;
      if (p._id === "failed") summary.failed = p.count;
    }

    for (const a of assignmentAgg) {
      if (a._id === "unassigned") summary.unassigned = a.count;
      if (a._id === "manual_review") summary.manualReview = a.count;
      if (a._id === "assigned") summary.assigned = a.count;
    }

    const formattedComplaints = await formatComplaintsForResponse(complaints);

    res.status(200).json({
      success: true,
      data: {
        complaints: formattedComplaints,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
        summary,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function listWards(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const wards = await Ward.find()
      .populate("assignedOfficer", "name email isActive")
      .sort({ name: 1 })
      .lean();

    const activeCount = wards.filter((w) => w.isActive !== false).length;
    const inactiveCount = wards.length - activeCount;

    res.status(200).json({
      success: true,
      data: {
        wards,
        meta: {
          total: wards.length,
          activeCount,
          inactiveCount,
          isEmpty: wards.length === 0,
          databaseChecked: true,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

const optionalObjectIdSchema = z
  .string()
  .refine((val) => mongoose.isValidObjectId(val), {
    message: "Invalid resource identifier",
  })
  .nullable()
  .optional();

const wardSchema = z.object({
  name: z.string().trim().min(2).max(100),
  code: z.string().trim().min(2).max(40).toUpperCase(),
  boundary: z.object({
    type: z.enum(["Polygon", "MultiPolygon"]),
    coordinates: z.any(),
  }),
  assignedOfficer: optionalObjectIdSchema,
  isActive: z.boolean().optional(),
  isDemo: z.boolean().optional(),
});

export async function createWard(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const parsed = wardSchema.parse(req.body);

    if (
      env.NODE_ENV === "production" &&
      (parsed.code.startsWith("DEMO-") || parsed.code.startsWith("TEST-"))
    ) {
      throw new AppError(
        "Demo or test ward codes cannot be created in production",
        400
      );
    }

    if (!isValidWardGeometry(parsed.boundary)) {
      throw new AppError("Invalid GeoJSON Polygon/MultiPolygon geometry", 400);
    }

    const ward = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        if (parsed.assignedOfficer && parsed.isActive === false) {
          throw new AppError("Cannot assign officer to an inactive ward", 400);
        }

        let assignedOfficerSummary: {
          _id: mongoose.Types.ObjectId;
          name: string;
          email: string;
          isActive: boolean;
        } | null = null;

        if (parsed.assignedOfficer) {
          const officer = await applySession(
            User.findById(parsed.assignedOfficer).select("name email role isActive"),
            session
          );
          if (!officer || officer.role !== "officer") {
            throw new AppError("Assigned user must have officer role", 400);
          }
          if (officer.isActive === false) {
            throw new AppError("Assigned officer account is deactivated", 400);
          }
          if (officer.name) {
            assignedOfficerSummary = {
              _id: officer._id,
              name: officer.name,
              email: officer.email,
              isActive: officer.isActive,
            };
          }
        }

        const [created] = await Ward.create(
          [
            {
              ...parsed,
              assignedOfficer: parsed.assignedOfficer || null,
            },
          ],
          sessionOpts(session)
        );

        if (parsed.assignedOfficer) {
          await Ward.updateMany(
            { _id: { $ne: created._id }, assignedOfficer: parsed.assignedOfficer },
            { $set: { assignedOfficer: null } },
            sessionOpts(session)
          );
          await User.updateOne(
            { _id: parsed.assignedOfficer },
            { $set: { assignedWard: created._id } },
            sessionOpts(session)
          );
        }

        const plainWard = created.toObject ? created.toObject() : { ...created };
        if (assignedOfficerSummary) {
          return { ...plainWard, assignedOfficer: assignedOfficerSummary };
        }
        return plainWard;
      })
    );

    res.status(201).json({
      success: true,
      data: { ward },
    });
  } catch (error) {
    next(error);
  }
}

export async function updateWard(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError("Invalid resource identifier", 400);
    }
    const parsed = wardSchema.partial().parse(req.body);

    if (parsed.boundary && !isValidWardGeometry(parsed.boundary)) {
      throw new AppError("Invalid GeoJSON Polygon/MultiPolygon geometry", 400);
    }

    const ward = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        const existingWard = await applySession(
          Ward.findById(req.params.id),
          session
        );
        if (!existingWard) {
          throw new AppError("Ward not found", 404);
        }

        const effectiveIsActive =
          parsed.isActive !== undefined
            ? parsed.isActive
            : existingWard.isActive !== false;

        let assignedOfficerSummary: {
          _id: mongoose.Types.ObjectId;
          name: string;
          email: string;
          isActive: boolean;
        } | null | undefined = undefined;
        let forcedOfficerUnassign = false;

        if (parsed.assignedOfficer !== undefined) {
          const nextOfficerId = parsed.assignedOfficer || null;
          if (nextOfficerId && !effectiveIsActive) {
            throw new AppError(
              "Cannot assign officer to an inactive ward",
              400
            );
          }
          if (nextOfficerId) {
            const officer = await applySession(
              User.findById(nextOfficerId).select("name email role isActive"),
              session
            );
            if (!officer || officer.role !== "officer") {
              throw new AppError("Assigned user must have officer role", 400);
            }
            if (officer.isActive === false) {
              throw new AppError("Assigned officer account is deactivated", 400);
            }
            if (officer.name) {
              assignedOfficerSummary = {
                _id: officer._id,
                name: officer.name,
                email: officer.email,
                isActive: officer.isActive,
              };
            }
          } else {
            assignedOfficerSummary = null;
          }

          const prevOfficerId = existingWard.assignedOfficer?.toString() ?? null;
          if (prevOfficerId && prevOfficerId !== nextOfficerId) {
            await User.updateOne(
              { _id: prevOfficerId, assignedWard: existingWard._id },
              { $set: { assignedWard: null } },
              sessionOpts(session)
            );
          }

          if (nextOfficerId) {
            await Ward.updateMany(
              { _id: { $ne: existingWard._id }, assignedOfficer: nextOfficerId },
              { $set: { assignedOfficer: null } },
              sessionOpts(session)
            );
            await User.updateOne(
              { _id: nextOfficerId },
              { $set: { assignedWard: existingWard._id } },
              sessionOpts(session)
            );
            await Complaint.updateMany(
              { wardId: existingWard._id, status: { $ne: "resolved" } },
              {
                $set: {
                  assignedOfficer: new mongoose.Types.ObjectId(nextOfficerId),
                  assignmentStatus: "assigned",
                  requiresManualAssignment: false,
                },
              },
              sessionOpts(session)
            );
          } else if (prevOfficerId) {
            await Complaint.updateMany(
              { wardId: existingWard._id, status: { $ne: "resolved" } },
              {
                $set: {
                  assignedOfficer: null,
                  assignmentStatus: "manual_review",
                  requiresManualAssignment: true,
                },
              },
              sessionOpts(session)
            );
          }
        } else if (!effectiveIsActive && existingWard.assignedOfficer) {
          // Deactivating a ward clears its officer binding and returns open complaints to manual review
          const prevOfficerId = existingWard.assignedOfficer.toString();
          forcedOfficerUnassign = true;
          assignedOfficerSummary = null;
          await User.updateOne(
            { _id: prevOfficerId, assignedWard: existingWard._id },
            { $set: { assignedWard: null } },
            sessionOpts(session)
          );
          await Complaint.updateMany(
            { wardId: existingWard._id, status: { $ne: "resolved" } },
            {
              $set: {
                assignedOfficer: null,
                assignmentStatus: "manual_review",
                requiresManualAssignment: true,
              },
            },
            sessionOpts(session)
          );
        }

        const wardUpdate = forcedOfficerUnassign
          ? { ...parsed, assignedOfficer: null }
          : parsed;

        const updatedWard = await Ward.findByIdAndUpdate(
          existingWard._id,
          { $set: wardUpdate },
          { returnDocument: "after", ...sessionOpts(session) }
        );
        if (!updatedWard) {
          throw new AppError("Ward not found", 404);
        }

        const plainWard =
          typeof (updatedWard as { toObject?: () => Record<string, unknown> })
            .toObject === "function"
            ? (updatedWard as { toObject: () => Record<string, unknown> }).toObject()
            : { ...(updatedWard as unknown as Record<string, unknown>) };

        if (assignedOfficerSummary !== undefined) {
          return { ...plainWard, assignedOfficer: assignedOfficerSummary };
        }

        if (
          plainWard.assignedOfficer &&
          mongoose.connection.readyState === 1
        ) {
          try {
            const currentOff = await User.findById(
              String(plainWard.assignedOfficer)
            )
              .select("_id name email isActive")
              .lean();
            if (currentOff) {
              return { ...plainWard, assignedOfficer: currentOff };
            }
          } catch {
            // Optional population when DB is active
          }
        }

        return plainWard;
      })
    );

    res.status(200).json({
      success: true,
      data: { ward },
    });
  } catch (error) {
    next(error);
  }
}

export async function listOfficers(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const officers = await User.find({ role: "officer" })
      .select("-password")
      .populate("assignedWard", "name code")
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({
      success: true,
      data: { officers },
    });
  } catch (error) {
    next(error);
  }
}

const createOfficerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().toLowerCase(),
  password: z.string().min(8).max(128),
  assignedWard: optionalObjectIdSchema,
});

export async function createOfficer(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const parsed = createOfficerSchema.parse(req.body);

    const officer = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        const existing = await applySession(
          User.findOne({ email: parsed.email }),
          session
        );
        if (existing) {
          throw new AppError("An account with this email already exists", 409);
        }

        let targetWardId: string | null = parsed.assignedWard || null;
        let targetWardSummary: {
          _id: mongoose.Types.ObjectId;
          name: string;
          code: string;
        } | null = null;
        if (targetWardId) {
          const targetWard = await applySession(
            Ward.findById(targetWardId).select("_id name code assignedOfficer isActive"),
            session
          );
          if (!targetWard) {
            throw new AppError("Ward not found", 404);
          }
          if (targetWard.isActive === false) {
            throw new AppError("Cannot assign officer to an inactive ward", 400);
          }
          targetWardId = targetWard._id.toString();
          if (targetWard.name) {
            targetWardSummary = {
              _id: targetWard._id,
              name: targetWard.name,
              code: targetWard.code ?? "",
            };
          }

          if (targetWard.assignedOfficer) {
            await User.updateOne(
              { _id: targetWard.assignedOfficer, assignedWard: targetWard._id },
              { $set: { assignedWard: null } },
              sessionOpts(session)
            );
          }
        }

        const [createdOfficer] = await User.create(
          [
            {
              name: parsed.name,
              email: parsed.email,
              password: parsed.password,
              role: "officer",
              assignedWard: targetWardId,
              isActive: true,
            },
          ],
          sessionOpts(session)
        );

        if (targetWardId) {
          await Ward.updateOne(
            { _id: targetWardId },
            { $set: { assignedOfficer: createdOfficer._id } },
            sessionOpts(session)
          );
          await Complaint.updateMany(
            { wardId: targetWardId, status: { $ne: "resolved" } },
            {
              $set: {
                assignedOfficer: createdOfficer._id,
                assignmentStatus: "assigned",
                requiresManualAssignment: false,
              },
            },
            sessionOpts(session)
          );
        }

        return { createdOfficer, targetWardSummary };
      })
    );

    res.status(201).json({
      success: true,
      data: {
        officer: {
          _id: officer.createdOfficer._id.toString(),
          id: officer.createdOfficer._id.toString(),
          name: officer.createdOfficer.name,
          email: officer.createdOfficer.email,
          role: officer.createdOfficer.role,
          assignedWard:
            officer.targetWardSummary ??
            (officer.createdOfficer.assignedWard ?? null),
          isActive: officer.createdOfficer.isActive,
          createdAt: officer.createdOfficer.createdAt,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

const updateOfficerSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  assignedWard: optionalObjectIdSchema,
  isActive: z.boolean().optional(),
});

export async function updateOfficer(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError("Invalid resource identifier", 400);
    }
    const parsed = updateOfficerSchema.parse(req.body);

    const officer = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        const existingOfficer = await applySession(
          User.findOne({ _id: req.params.id, role: "officer" }),
          session
        );
        if (!existingOfficer) {
          throw new AppError("Officer not found", 404);
        }

        const effectiveIsActive =
          parsed.isActive !== undefined
            ? parsed.isActive
            : existingOfficer.isActive !== false;

        let targetWardSummary:
          | { _id: mongoose.Types.ObjectId; name: string; code: string }
          | null
          | undefined = undefined;
        let forcedWardUnassign = false;
        const prevWardId = existingOfficer.assignedWard?.toString() ?? null;

        if (parsed.assignedWard !== undefined) {
          const nextWardId = parsed.assignedWard || null;

          if (nextWardId && !effectiveIsActive) {
            throw new AppError(
              "Cannot assign a ward to an inactive officer",
              400
            );
          }

          if (prevWardId && prevWardId !== nextWardId) {
            await Ward.updateOne(
              { _id: prevWardId, assignedOfficer: existingOfficer._id },
              { $set: { assignedOfficer: null } },
              sessionOpts(session)
            );
            await Complaint.updateMany(
              {
                wardId: prevWardId,
                assignedOfficer: existingOfficer._id,
                status: { $ne: "resolved" },
              },
              {
                $set: {
                  assignedOfficer: null,
                  assignmentStatus: "manual_review",
                  requiresManualAssignment: true,
                },
              },
              sessionOpts(session)
            );
          }

          if (nextWardId) {
            const targetWard = await applySession(
              Ward.findById(nextWardId).select("_id name code assignedOfficer isActive"),
              session
            );
            if (!targetWard) {
              throw new AppError("Ward not found", 404);
            }
            if (targetWard.isActive === false) {
              throw new AppError("Cannot assign officer to an inactive ward", 400);
            }
            if (targetWard.name) {
              targetWardSummary = {
                _id: targetWard._id,
                name: targetWard.name,
                code: targetWard.code ?? "",
              };
            }

            if (
              targetWard.assignedOfficer &&
              targetWard.assignedOfficer.toString() !==
                existingOfficer._id.toString()
            ) {
              await User.updateOne(
                { _id: targetWard.assignedOfficer, assignedWard: targetWard._id },
                { $set: { assignedWard: null } },
                sessionOpts(session)
              );
            }

            await Ward.updateOne(
              { _id: targetWard._id },
              { $set: { assignedOfficer: existingOfficer._id } },
              sessionOpts(session)
            );
            await Complaint.updateMany(
              { wardId: targetWard._id, status: { $ne: "resolved" } },
              {
                $set: {
                  assignedOfficer: existingOfficer._id,
                  assignmentStatus: "assigned",
                  requiresManualAssignment: false,
                },
              },
              sessionOpts(session)
            );
          } else {
            targetWardSummary = null;
          }
        } else if (!effectiveIsActive && (prevWardId || mongoose.connection.readyState === 1)) {
          // Deactivating an officer clears their ward binding and returns open complaints to manual review
          if (prevWardId) {
            forcedWardUnassign = true;
            targetWardSummary = null;
            await Ward.updateOne(
              { _id: prevWardId, assignedOfficer: existingOfficer._id },
              { $set: { assignedOfficer: null } },
              sessionOpts(session)
            );
          }
          await Complaint.updateMany(
            {
              assignedOfficer: existingOfficer._id,
              status: { $ne: "resolved" },
            },
            {
              $set: {
                assignedOfficer: null,
                assignmentStatus: "manual_review",
                requiresManualAssignment: true,
              },
            },
            sessionOpts(session)
          );
        }

        const updatePayload: {
          $set: typeof parsed;
          $inc?: { tokenVersion: number };
        } = {
          $set: forcedWardUnassign ? { ...parsed, assignedWard: null } : parsed,
        };
        if (parsed.isActive === false) {
          updatePayload.$inc = { tokenVersion: 1 };
        }

        const updatedOfficer = await applySession(
          User.findOneAndUpdate(
            { _id: existingOfficer._id, role: "officer" },
            updatePayload,
            { returnDocument: "after", ...sessionOpts(session) }
          ).select("-password"),
          session
        );
        if (!updatedOfficer) {
          throw new AppError("Officer not found", 404);
        }
        const plainOfficer = updatedOfficer.toObject
          ? updatedOfficer.toObject()
          : { ...updatedOfficer };

        if (targetWardSummary !== undefined) {
          return { ...plainOfficer, assignedWard: targetWardSummary };
        }
        if (
          plainOfficer.assignedWard &&
          mongoose.connection.readyState === 1
        ) {
          try {
            const currentWard = await Ward.findById(
              String(plainOfficer.assignedWard)
            )
              .select("_id name code")
              .lean();
            if (currentWard) {
              return { ...plainOfficer, assignedWard: currentWard };
            }
          } catch {
            // Optional population when DB is active
          }
        }
        return plainOfficer;
      })
    );

    if (parsed.isActive === false || officer.isActive === false) {
      await revokeAllUserRefreshSessions(
        officer._id.toString(),
        "deactivated"
      ).catch(() => {});
      disconnectUserSockets(officer._id.toString());
    }

    res.status(200).json({
      success: true,
      data: { officer },
    });
  } catch (error) {
    next(error);
  }
}

const manualAssignComplaintSchema = z.object({
  wardId: z.string().refine((val) => mongoose.isValidObjectId(val), {
    message: "Invalid ward identifier",
  }),
  officerId: z.string().refine((val) => mongoose.isValidObjectId(val), {
    message: "Invalid officer identifier",
  }),
  note: z.string().trim().max(500).optional(),
});

export async function manualAssignComplaint(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }
    if (req.user.role !== "admin") {
      throw new AppError("Forbidden: insufficient permissions", 403);
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError("Invalid resource identifier", 400);
    }

    const parsed = manualAssignComplaintSchema.parse(req.body);
    const adminObjectId = new mongoose.Types.ObjectId(req.user.id);

    const assignmentResult = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        const ward = await applySession(
          Ward.findById(parsed.wardId).select(
            "_id name code assignedOfficer isActive isDemo"
          ),
          session
        );
        if (!ward) {
          throw new AppError("Ward not found", 404);
        }
        if (ward.isActive === false) {
          throw new AppError(
            "Cannot assign complaint to an inactive ward",
            400
          );
        }

        const officer = await applySession(
          User.findById(parsed.officerId).select(
            "_id name email role assignedWard isActive"
          ),
          session
        );
        if (!officer) {
          throw new AppError("Officer not found", 404);
        }
        if (officer.role !== "officer") {
          throw new AppError("Selected user must have officer role", 400);
        }
        if (officer.isActive === false) {
          throw new AppError(
            "Cannot assign complaint to an inactive officer",
            400
          );
        }

        const officerWardId = officer.assignedWard?.toString() ?? null;
        if (!officerWardId || officerWardId !== ward._id.toString()) {
          throw new AppError(
            "Selected officer is not assigned to the selected ward",
            400
          );
        }
        if (
          ward.assignedOfficer &&
          ward.assignedOfficer.toString() !== officer._id.toString()
        ) {
          throw new AppError(
            "Selected ward is assigned to a different officer",
            400
          );
        }

        const existingComplaint = await applySession(
          Complaint.findById(req.params.id),
          session
        );
        if (!existingComplaint) {
          throw new AppError("Complaint not found", 404);
        }
        if (existingComplaint.status === "resolved") {
          throw new AppError(
            "Cannot manually assign an already resolved complaint",
            409
          );
        }
        if (
          existingComplaint.assignmentStatus === "assigned" &&
          !existingComplaint.requiresManualAssignment
        ) {
          throw new AppError(
            "Complaint is already assigned and not awaiting manual review",
            409
          );
        }
        if (
          existingComplaint.assignmentStatus !== "manual_review" &&
          !existingComplaint.requiresManualAssignment
        ) {
          throw new AppError(
            "Complaint is not currently awaiting manual review",
            409
          );
        }

        const now = new Date();
        const assignmentNote =
          parsed.note?.trim() ||
          `Manually assigned to ${ward.name} (${ward.code}) — Officer ${officer.name}`;

        const updatedComplaint = await Complaint.findOneAndUpdate(
          {
            _id: existingComplaint._id,
            status: { $ne: "resolved" },
            $or: [
              { assignmentStatus: "manual_review" },
              { requiresManualAssignment: true },
            ],
          },
          {
            $set: {
              wardId: ward._id,
              assignedOfficer: officer._id,
              assignmentStatus: "assigned",
              assignedAt: now,
              requiresManualAssignment: false,
              processingStatus: "completed",
              isDemoWardFallback: false,
              isDemoZone: Boolean(ward.isDemo),
            },
            $push: {
              processingHistory: {
                step: "manual_assignment",
                status: "success",
                message: `Manually assigned by admin ${req.user!.id} to ${ward.name} (${ward.code}) / officer ${officer.name}`,
                timestamp: now,
              },
              statusHistory: {
                previousStatus: existingComplaint.status,
                status: existingComplaint.status,
                updatedBy: adminObjectId,
                updatedByRole: "admin",
                note: assignmentNote,
                timestamp: now,
              },
            },
          },
          { returnDocument: "after", ...sessionOpts(session) }
        );

        if (!updatedComplaint) {
          throw new AppError(
            "Complaint is already assigned or no longer awaits manual review",
            409
          );
        }

        await Notification.findOneAndUpdate(
          {
            recipientId: officer._id,
            complaintId: updatedComplaint._id,
            type: "complaint_assigned",
          },
          {
            $set: {
              title: `New ${String(updatedComplaint.priority || "medium").toUpperCase()} Priority Assignment`,
              message: `Complaint ${updatedComplaint.complaintId} (${updatedComplaint.category}) has been manually assigned to you in ${ward.name}.`,
              isRead: false,
            },
          },
          { upsert: true, returnDocument: "after", ...sessionOpts(session) }
        );

        if (updatedComplaint.citizenId) {
          await Notification.findOneAndUpdate(
            {
              recipientId: updatedComplaint.citizenId,
              complaintId: updatedComplaint._id,
              type: "complaint_assigned",
            },
            {
              $set: {
                title: "Complaint Assigned to Officer",
                message: `Your complaint ${updatedComplaint.complaintId} has been assigned to Officer ${officer.name} (${ward.name}).`,
                isRead: false,
              },
            },
            { upsert: true, returnDocument: "after", ...sessionOpts(session) }
          );
        }

        return { updatedComplaint, ward, officer, now };
      })
    );

    complaintEventBus.emitComplaintEvent("complaint.assigned", {
      complaintId: assignmentResult.updatedComplaint.complaintId,
      mongoId: assignmentResult.updatedComplaint._id.toString(),
      citizenId:
        assignmentResult.updatedComplaint.citizenId?.toString?.() ?? null,
      wardId: assignmentResult.ward._id.toString(),
      assignedOfficer: assignmentResult.officer._id.toString(),
      status: assignmentResult.updatedComplaint.status,
      timestamp: assignmentResult.now.toISOString(),
    });

    const formattedComplaint = await formatComplaintForResponse(
      assignmentResult.updatedComplaint
    );

    res.status(200).json({
      success: true,
      message: "Complaint manually assigned successfully",
      data: {
        complaint: {
          ...formattedComplaint,
          wardName: assignmentResult.ward.name,
          wardCode: assignmentResult.ward.code,
          assignedOfficerName: assignmentResult.officer.name,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}
