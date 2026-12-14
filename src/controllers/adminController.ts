import { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../config/env.js";
import { AppError } from "../middleware/errorHandler.js";
import { Complaint } from "../models/Complaint.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { withDistributedLock } from "../services/distributedLock.js";
import { isValidWardGeometry } from "../services/wardLookupService.js";
import { disconnectUserSockets } from "../sockets/socketServer.js";

export async function withAssignmentLock<T>(
  fn: () => Promise<T>,
  lockKey = `lock:${env.BULLMQ_QUEUE_PREFIX}:ward-assignment`
): Promise<T> {
  return withDistributedLock({ key: lockKey }, fn);
}

function sessionOpts(session: mongoose.ClientSession | null) {
  return session ? { session } : {};
}

function applySession<T>(query: T, session: mongoose.ClientSession | null): T {
  if (
    session &&
    typeof (query as { session?: (s: mongoose.ClientSession) => T }).session ===
      "function"
  ) {
    return (query as { session: (s: mongoose.ClientSession) => T }).session(
      session
    );
  }
  return query;
}

async function runWithOptionalTransaction<T>(
  fn: (session: mongoose.ClientSession | null) => Promise<T>
): Promise<T> {
  if (mongoose.connection.readyState !== 1) {
    return fn(null);
  }

  let session: mongoose.ClientSession | null = null;
  try {
    session = await mongoose.startSession();
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    const code = (err as { code?: number }).code;
    const msg = err instanceof Error ? err.message : "";
    const isStandaloneUnsupported =
      code === 20 ||
      msg.includes("Transaction numbers are only allowed on a replica set") ||
      msg.includes("does not support retryable writes");
    if (isStandaloneUnsupported) {
      return fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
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
      resolutionTimeAgg,
      wardStats,
      dailyTrend,
      officerPerf,
      hotspots,
      recentComplaints,
    ] = await Promise.all([
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$priority", count: { $sum: 1 } } },
      ]),
      Complaint.countDocuments({ assignmentStatus: "manual_review" }),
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
            total: 1,
            resolved: 1,
            pending: 1,
          },
        },
      ]),
      Complaint.aggregate<{ _id: string; count: number }>([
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
        .select("complaintId category status priority createdAt assignmentStatus")
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

    const summary = {
      total: 0,
      pending: 0,
      inProgress: 0,
      resolved: 0,
      manualReview: manualReviewCount,
      highPriority: 0,
      resolutionRate: 0,
      avgResolutionHours: 0,
    };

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

    res.status(200).json({
      success: true,
      data: { wards },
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

    if (!isValidWardGeometry(parsed.boundary)) {
      throw new AppError("Invalid GeoJSON Polygon/MultiPolygon geometry", 400);
    }

    const ward = await withAssignmentLock(() =>
      runWithOptionalTransaction(async (session) => {
        if (parsed.assignedOfficer) {
          const officer = await applySession(
            User.findById(parsed.assignedOfficer).select("role isActive"),
            session
          );
          if (!officer || officer.role !== "officer") {
            throw new AppError("Assigned user must have officer role", 400);
          }
          if (officer.isActive === false) {
            throw new AppError("Assigned officer account is deactivated", 400);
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

        return created;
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

        if (parsed.assignedOfficer !== undefined) {
          const nextOfficerId = parsed.assignedOfficer || null;
          if (nextOfficerId) {
            const officer = await applySession(
              User.findById(nextOfficerId).select("role isActive"),
              session
            );
            if (!officer || officer.role !== "officer") {
              throw new AppError("Assigned user must have officer role", 400);
            }
            if (officer.isActive === false) {
              throw new AppError("Assigned officer account is deactivated", 400);
            }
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
        }

        const updatedWard = await Ward.findByIdAndUpdate(
          existingWard._id,
          { $set: parsed },
          { new: true, ...sessionOpts(session) }
        );
        if (!updatedWard) {
          throw new AppError("Ward not found", 404);
        }
        return updatedWard;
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
        if (targetWardId) {
          const targetWard = await applySession(
            Ward.findById(targetWardId).select("_id assignedOfficer isActive"),
            session
          );
          if (!targetWard) {
            throw new AppError("Ward not found", 404);
          }
          if (targetWard.isActive === false) {
            throw new AppError("Cannot assign officer to an inactive ward", 400);
          }
          targetWardId = targetWard._id.toString();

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

        return createdOfficer;
      })
    );

    res.status(201).json({
      success: true,
      data: {
        officer: {
          id: officer._id.toString(),
          name: officer.name,
          email: officer.email,
          role: officer.role,
          assignedWard: officer.assignedWard ?? null,
          isActive: officer.isActive,
          createdAt: officer.createdAt,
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

        if (parsed.assignedWard !== undefined) {
          const nextWardId = parsed.assignedWard || null;
          const prevWardId = existingOfficer.assignedWard?.toString() ?? null;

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
              Ward.findById(nextWardId).select("_id assignedOfficer isActive"),
              session
            );
            if (!targetWard) {
              throw new AppError("Ward not found", 404);
            }
            if (targetWard.isActive === false) {
              throw new AppError("Cannot assign officer to an inactive ward", 400);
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
          }
        }

        const updatePayload: {
          $set: typeof parsed;
          $inc?: { tokenVersion: number };
        } = { $set: parsed };
        if (parsed.isActive === false) {
          updatePayload.$inc = { tokenVersion: 1 };
        }

        const updatedOfficer = await applySession(
          User.findOneAndUpdate(
            { _id: existingOfficer._id, role: "officer" },
            updatePayload,
            { new: true, ...sessionOpts(session) }
          ).select("-password"),
          session
        );
        if (!updatedOfficer) {
          throw new AppError("Officer not found", 404);
        }
        return updatedOfficer.toObject ? updatedOfficer.toObject() : updatedOfficer;
      })
    );

    if (parsed.isActive === false || officer.isActive === false) {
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
