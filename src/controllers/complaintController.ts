import crypto from "node:crypto";
import { NextFunction, Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../config/env.js";
import { deleteImage, uploadImageBuffer } from "../config/cloudinary.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { isValidImageBuffer } from "../middleware/upload.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { enqueueComplaintProcessing } from "../queues/complaintQueue.js";
import { complaintEventBus } from "../services/eventEmitter.js";

function toPlainComplaint(doc: unknown): Record<string, unknown> {
  if (
    doc &&
    typeof (doc as { toObject?: () => Record<string, unknown> }).toObject ===
      "function"
  ) {
    return (doc as { toObject: () => Record<string, unknown> }).toObject();
  }
  return { ...(doc as Record<string, unknown>) };
}

export async function formatComplaintsForResponse(
  docs: unknown[]
): Promise<Record<string, unknown>[]> {
  const plains = docs.map(toPlainComplaint);
  const wardIdSet = new Set<string>();
  const officerIdSet = new Set<string>();
  for (const p of plains) {
    const rawWardId = p.wardId;
    if (rawWardId && mongoose.isValidObjectId(String(rawWardId))) {
      wardIdSet.add(String(rawWardId));
    }
    const rawOfficerId = p.assignedOfficer;
    if (rawOfficerId && mongoose.isValidObjectId(String(rawOfficerId))) {
      officerIdSet.add(String(rawOfficerId));
    }
  }

  const wardMetaById = new Map<
    string,
    { name: string; code: string; isDemo: boolean }
  >();
  const officerMetaById = new Map<string, { name: string; email: string }>();
  if (mongoose.connection.readyState === 1) {
    const fetchWards =
      wardIdSet.size > 0
        ? Ward.find({ _id: { $in: Array.from(wardIdSet) } })
            .select("_id name code isDemo")
            .lean()
            .then((wards) => {
              if (Array.isArray(wards)) {
                for (const w of wards) {
                  wardMetaById.set(w._id.toString(), {
                    name: w.name,
                    code: w.code,
                    isDemo: w.isDemo === true,
                  });
                }
              }
            })
            .catch(() => {
              // Optional metadata enrichment in unit tests without mocked Ward queries
            })
        : Promise.resolve();

    const fetchOfficers =
      officerIdSet.size > 0
        ? User.find({
            _id: { $in: Array.from(officerIdSet) },
          })
            .select("_id name email")
            .lean()
            .then((officers) => {
              if (Array.isArray(officers)) {
                for (const o of officers) {
                  officerMetaById.set(o._id.toString(), {
                    name: o.name,
                    email: o.email,
                  });
                }
              }
            })
            .catch(() => {
              // Optional metadata enrichment in unit tests without mocked User queries
            })
        : Promise.resolve();

    await Promise.all([fetchWards, fetchOfficers]);
  }

  return plains.map((p) => {
    const wardIdStr = p.wardId ? String(p.wardId) : null;
    const wardMeta = wardIdStr ? wardMetaById.get(wardIdStr) : undefined;
    const officerIdStr = p.assignedOfficer ? String(p.assignedOfficer) : null;
    const officerMeta = officerIdStr
      ? officerMetaById.get(officerIdStr)
      : undefined;
    const isDemoWardFallback = Boolean(p.isDemoWardFallback);
    const isDemoZone = Boolean(
      p.isDemoZone || isDemoWardFallback || wardMeta?.isDemo
    );

    return {
      ...p,
      isDemoWardFallback,
      isDemoZone,
      ...(wardMeta
        ? {
            wardName: wardMeta.name,
            wardCode: wardMeta.code,
          }
        : {}),
      ...(officerMeta
        ? {
            assignedOfficerName: officerMeta.name,
            assignedOfficerEmail: officerMeta.email,
          }
        : {}),
    };
  });
}

export async function formatComplaintForResponse(
  doc: unknown
): Promise<Record<string, unknown>> {
  const [formatted] = await formatComplaintsForResponse([doc]);
  return formatted;
}

export const COMPLAINT_CATEGORIES = [
  "Garbage Dumping",
  "Sewage Overflow",
  "Water Pollution",
  "Plastic Waste",
  "Illegal Encroachment",
  "Drainage Problem",
  "Other Environmental Issues",
] as const;

const createComplaintSchema = z.object({
  category: z.enum(COMPLAINT_CATEGORIES),
  description: z
    .string()
    .trim()
    .min(10, "Description must be at least 10 characters")
    .max(2000, "Description cannot exceed 2000 characters"),
  latitude: z.coerce
    .number()
    .refine((val) => Number.isFinite(val) && val >= -90 && val <= 90, {
      message: "Latitude must be between -90 and 90",
    }),
  longitude: z.coerce
    .number()
    .refine((val) => Number.isFinite(val) && val >= -180 && val <= 180, {
      message: "Longitude must be between -180 and 180",
    }),
});

function generateComplaintId(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randomPart = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `JR-${datePart}-${randomPart}`;
}

export async function createComplaint(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    if (!req.file) {
      throw new AppError("A photograph of the issue is required", 400);
    }

    if (!isValidImageBuffer(req.file.buffer)) {
      throw new AppError(
        "Invalid image file content. Only valid JPEG, PNG, or WebP images are allowed.",
        400
      );
    }

    const parsed = createComplaintSchema.parse(req.body);

    const uploaded = await uploadImageBuffer(
      req.file.buffer,
      env.CLOUDINARY_FOLDER
    );

    let complaint;
    const maxAttempts = 3;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          complaint = await Complaint.create({
            complaintId: generateComplaintId(),
            citizenId: new mongoose.Types.ObjectId(req.user.id),
            category: parsed.category,
            description: parsed.description,
            beforeImage: uploaded.url,
            beforeImagePublicId: uploaded.publicId,
            location: {
              type: "Point",
              coordinates: [parsed.longitude, parsed.latitude],
            },
            status: "pending",
            statusHistory: [
              {
                status: "pending",
                updatedBy: new mongoose.Types.ObjectId(req.user.id),
                note: "Complaint submitted by citizen",
                timestamp: new Date(),
              },
            ],
          });
          break;
        } catch (err) {
          const isDuplicateKey = (err as { code?: number }).code === 11000;
          if (!isDuplicateKey || attempt === maxAttempts) {
            throw err;
          }
        }
      }
    } catch (dbError) {
      await deleteImage(uploaded.publicId);
      throw dbError;
    }

    if (!complaint) {
      throw new AppError("Failed to create complaint", 500);
    }

    complaintEventBus.emitComplaintEvent("complaint.received", {
      complaintId: complaint.complaintId,
      mongoId: complaint._id.toString(),
      citizenId: complaint.citizenId.toString(),
      timestamp: new Date().toISOString(),
    });

    enqueueComplaintProcessing({
      complaintId: complaint.complaintId,
      mongoId: complaint._id.toString(),
    })
      .then(() =>
        Complaint.findByIdAndUpdate(complaint._id, {
          enqueuedAt: new Date(),
        }).catch(() => {})
      )
      .catch((queueErr) => {
        console.error(
          `Failed to enqueue ${complaint.complaintId} (will be recovered by outbox):`,
          queueErr instanceof Error ? queueErr.message : queueErr
        );
      });

    const formattedComplaint = await formatComplaintForResponse(complaint);

    res.status(201).json({
      success: true,
      message: "Complaint submitted successfully",
      data: { complaint: formattedComplaint },
    });
  } catch (error) {
    next(error);
  }
}

export async function getMyComplaints(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const citizenObjectId = new mongoose.Types.ObjectId(req.user.id);

    const [complaints, counts] = await Promise.all([
      Complaint.find({ citizenId: citizenObjectId })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $match: { citizenId: citizenObjectId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const summary = {
      total: 0,
      pending: 0,
      in_progress: 0,
      resolved: 0,
    };

    for (const item of counts) {
      summary.total += item.count;
      if (item._id === "pending") summary.pending = item.count;
      if (item._id === "in_progress") summary.in_progress = item.count;
      if (item._id === "resolved") summary.resolved = item.count;
    }
    if (counts.length === 0 && complaints.length > 0) {
      summary.total = complaints.length;
    }

    const formattedComplaints = await formatComplaintsForResponse(complaints);

    res.status(200).json({
      success: true,
      data: {
        summary,
        complaints: formattedComplaints,
      },
    });
  } catch (error) {
    next(error);
  }
}

export function isOfficerAuthorizedForComplaint(
  user: NonNullable<AuthenticatedRequest["user"]>,
  complaint: {
    wardId?: mongoose.Types.ObjectId | string | null;
    assignedOfficer?: mongoose.Types.ObjectId | string | null;
  }
): boolean {
  if (complaint.wardId) {
    return (
      Boolean(user.assignedWard) &&
      complaint.wardId.toString() === user.assignedWard
    );
  }
  return complaint.assignedOfficer?.toString() === user.id;
}

export async function getComplaintById(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError("Invalid resource identifier", 400);
    }
    const complaint = await Complaint.findById(id).lean();

    if (!complaint) {
      throw new AppError("Complaint not found", 404);
    }

    if (
      req.user.role === "citizen" &&
      complaint.citizenId.toString() !== req.user.id
    ) {
      throw new AppError("Forbidden: you can only view your own complaints", 403);
    }

    if (
      req.user.role === "officer" &&
      !isOfficerAuthorizedForComplaint(req.user, complaint)
    ) {
      throw new AppError(
        "Forbidden: you can only view complaints assigned to you or your ward",
        403
      );
    }

    const formattedComplaint = await formatComplaintForResponse(complaint);

    res.status(200).json({
      success: true,
      data: { complaint: formattedComplaint },
    });
  } catch (error) {
    next(error);
  }
}

export async function getManualReviewComplaints(
  _req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const [complaints, awaitingProcessingCount, failedProcessingCount] =
      await Promise.all([
        Complaint.find({
          status: { $ne: "resolved" },
          $or: [
            { assignmentStatus: "manual_review" },
            { requiresManualAssignment: true },
          ],
        })
          .sort({ createdAt: -1, _id: -1 })
          .limit(100)
          .lean(),
        Complaint.countDocuments({
          status: { $ne: "resolved" },
          assignmentStatus: "unassigned",
          requiresManualAssignment: false,
          processingStatus: { $in: ["queued", "processing"] },
        }),
        Complaint.countDocuments({
          status: { $ne: "resolved" },
          assignmentStatus: "unassigned",
          requiresManualAssignment: false,
          processingStatus: "failed",
        }),
      ]);

    const formattedComplaints = await formatComplaintsForResponse(complaints);

    res.status(200).json({
      success: true,
      data: {
        complaints: formattedComplaints,
        meta: {
          awaitingProcessingCount,
          failedProcessingCount,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getAssignedComplaints(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const officerId = new mongoose.Types.ObjectId(req.user.id);
    const scopeFilter: Record<string, unknown> = req.user.assignedWard
      ? {
          $or: [
            { wardId: new mongoose.Types.ObjectId(req.user.assignedWard) },
            { wardId: null, assignedOfficer: officerId },
          ],
        }
      : { wardId: null, assignedOfficer: officerId };

    const query: Record<string, unknown> = { ...scopeFilter };

    if (
      typeof req.query.status === "string" &&
      ["pending", "in_progress", "resolved"].includes(req.query.status)
    ) {
      query.status = req.query.status;
    }

    if (
      typeof req.query.priority === "string" &&
      ["low", "medium", "high", "critical"].includes(req.query.priority)
    ) {
      query.priority = req.query.priority;
    }

    if (typeof req.query.search === "string" && req.query.search.trim()) {
      const escaped = req.query.search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.complaintId = { $regex: escaped, $options: "i" };
    }

    const [complaints, counts, highPriorityCount] = await Promise.all([
      Complaint.find(query).sort({ createdAt: -1 }).limit(100).lean(),
      Complaint.aggregate<{ _id: string; count: number }>([
        { $match: scopeFilter },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Complaint.countDocuments({
        ...scopeFilter,
        priority: { $in: ["high", "critical"] },
      }),
    ]);

    const summary = {
      total: 0,
      pending: 0,
      in_progress: 0,
      resolved: 0,
      highPriority: highPriorityCount,
    };

    for (const item of counts) {
      summary.total += item.count;
      if (item._id === "pending") summary.pending = item.count;
      if (item._id === "in_progress") summary.in_progress = item.count;
      if (item._id === "resolved") summary.resolved = item.count;
    }

    const formattedComplaints = await formatComplaintsForResponse(complaints);

    res.status(200).json({
      success: true,
      data: { summary, complaints: formattedComplaints },
    });
  } catch (error) {
    next(error);
  }
}

const statusUpdateSchema = z.object({
  status: z.enum(["in_progress"]),
  note: z.string().trim().max(500).optional(),
});

export async function updateComplaintStatus(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError("Invalid resource identifier", 400);
    }
    const parsed = statusUpdateSchema.parse(req.body);
    const complaint = await Complaint.findById(req.params.id);

    if (!complaint) {
      throw new AppError("Complaint not found", 404);
    }

    if (!isOfficerAuthorizedForComplaint(req.user, complaint)) {
      throw new AppError(
        "Forbidden: you are not authorized to update this complaint",
        403
      );
    }

    if (complaint.status !== "pending") {
      throw new AppError(
        `Invalid status transition from '${complaint.status}' to '${parsed.status}'`,
        400
      );
    }

    const now = new Date();
    const previousStatus = complaint.status;
    complaint.status = parsed.status;
    complaint.statusHistory.push({
      previousStatus,
      status: parsed.status,
      updatedBy: new mongoose.Types.ObjectId(req.user.id),
      updatedByRole: req.user.role,
      note: parsed.note || "Officer started working on the complaint",
      timestamp: now,
    });
    await complaint.save();

    await Notification.findOneAndUpdate(
      {
        recipientId: complaint.citizenId,
        complaintId: complaint._id,
        type: "status_updated",
        title: "Complaint In Progress",
      },
      {
        $set: {
          message: `Your complaint ${complaint.complaintId} is now in progress.`,
          isRead: false,
        },
      },
      { upsert: true, returnDocument: "after" }
    );

    complaintEventBus.emitComplaintEvent("complaint.status_updated", {
      complaintId: complaint.complaintId,
      mongoId: complaint._id.toString(),
      citizenId: complaint.citizenId.toString(),
      assignedOfficer: complaint.assignedOfficer?.toString() ?? req.user.id,
      status: complaint.status,
      timestamp: now.toISOString(),
    });

    const formattedComplaint = await formatComplaintForResponse(complaint);

    res.status(200).json({
      success: true,
      message: "Complaint status updated to in_progress",
      data: { complaint: formattedComplaint },
    });
  } catch (error) {
    next(error);
  }
}

export function getResolutionCloudinaryFolder(baseFolder: string): string {
  if (baseFolder === "jheelrakshak/complaints") {
    return "jheelrakshak/resolutions";
  }
  return `${baseFolder.replace(/\/+$/, "")}/resolutions`;
}

const resolveComplaintSchema = z.object({
  resolutionNotes: z
    .string()
    .trim()
    .min(10, "Resolution notes must be at least 10 characters")
    .max(2000, "Resolution notes cannot exceed 2000 characters"),
});

export async function resolveComplaint(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError("Invalid resource identifier", 400);
    }

    if (!req.file) {
      throw new AppError("An after-cleanup photograph is required", 400);
    }

    if (!isValidImageBuffer(req.file.buffer)) {
      throw new AppError(
        "Invalid image file content. Only valid JPEG, PNG, or WebP images are allowed.",
        400
      );
    }

    const parsed = resolveComplaintSchema.parse(req.body);
    const complaint = await Complaint.findById(req.params.id);

    if (!complaint) {
      throw new AppError("Complaint not found", 404);
    }

    if (!isOfficerAuthorizedForComplaint(req.user, complaint)) {
      throw new AppError(
        "Forbidden: you are not authorized to resolve this complaint",
        403
      );
    }

    if (complaint.status === "resolved") {
      throw new AppError("Complaint has already been resolved", 409);
    }

    if (complaint.status !== "in_progress") {
      throw new AppError(
        `Complaint must be in 'in_progress' status before resolving (current: '${complaint.status}')`,
        400
      );
    }

    const uploaded = await uploadImageBuffer(
      req.file.buffer,
      getResolutionCloudinaryFolder(env.CLOUDINARY_FOLDER)
    );

    const now = new Date();
    let updatedComplaint;
    try {
      updatedComplaint = await Complaint.findOneAndUpdate(
        {
          _id: complaint._id,
          status: "in_progress",
        },
        {
          $set: {
            afterImage: uploaded.url,
            afterImagePublicId: uploaded.publicId,
            resolutionNotes: parsed.resolutionNotes,
            status: "resolved",
            resolvedAt: now,
            resolvedBy: new mongoose.Types.ObjectId(req.user.id),
          },
          $push: {
            statusHistory: {
              previousStatus: "in_progress",
              status: "resolved",
              updatedBy: new mongoose.Types.ObjectId(req.user.id),
              updatedByRole: req.user.role,
              note: parsed.resolutionNotes,
              timestamp: now,
            },
          },
        },
        { returnDocument: "after" }
      );
    } catch (dbError) {
      await deleteImage(uploaded.publicId);
      throw dbError;
    }

    if (!updatedComplaint) {
      await deleteImage(uploaded.publicId);
      throw new AppError("Complaint has already been resolved", 409);
    }

    await Notification.findOneAndUpdate(
      {
        recipientId: complaint.citizenId,
        complaintId: complaint._id,
        type: "status_updated",
        title: "Complaint Resolved",
      },
      {
        $set: {
          message: `Your complaint ${complaint.complaintId} has been resolved with cleanup evidence.`,
          isRead: false,
        },
      },
      { upsert: true, returnDocument: "after" }
    );

    complaintEventBus.emitComplaintEvent("complaint.status_updated", {
      complaintId: complaint.complaintId,
      mongoId: complaint._id.toString(),
      citizenId: complaint.citizenId.toString(),
      assignedOfficer: complaint.assignedOfficer?.toString() ?? req.user.id,
      status: "resolved",
      timestamp: now.toISOString(),
    });

    const formattedComplaint = await formatComplaintForResponse(updatedComplaint);

    res.status(200).json({
      success: true,
      message: "Complaint resolved successfully",
      data: { complaint: formattedComplaint },
    });
  } catch (error) {
    next(error);
  }
}
