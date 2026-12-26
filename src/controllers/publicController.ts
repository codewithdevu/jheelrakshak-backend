import { NextFunction, Request, Response } from "express";
import { Complaint } from "../models/Complaint.js";
import { COMPLAINT_CATEGORIES } from "./complaintController.js";

export async function getPublicStats(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const counts = await Complaint.aggregate<{ _id: string; count: number }>([
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]);

    const stats = {
      total: 0,
      pending: 0,
      in_progress: 0,
      resolved: 0,
    };

    for (const c of counts) {
      stats.total += c.count;
      if (c._id === "pending") stats.pending = c.count;
      if (c._id === "in_progress") stats.in_progress = c.count;
      if (c._id === "resolved") stats.resolved = c.count;
    }

    res.set("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
    res.status(200).json({
      success: true,
      data: { stats },
    });
  } catch (error) {
    next(error);
  }
}

export function roundCoordinate(value: number, decimals = 3): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function sanitizePublicLocation(location: unknown): {
  type: "Point";
  coordinates: [number, number];
} | null {
  if (!location || typeof location !== "object") {
    return null;
  }
  const coords = (location as { coordinates?: unknown }).coordinates;
  if (!Array.isArray(coords) || coords.length < 2) {
    return null;
  }
  const [lng, lat] = coords;
  if (
    typeof lng !== "number" ||
    typeof lat !== "number" ||
    !Number.isFinite(lng) ||
    !Number.isFinite(lat)
  ) {
    return null;
  }
  return {
    type: "Point",
    coordinates: [roundCoordinate(lng, 3), roundCoordinate(lat, 3)],
  };
}

export async function getPublicComplaints(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query: Record<string, unknown> = {};

    if (
      typeof req.query.status === "string" &&
      ["pending", "in_progress", "resolved"].includes(req.query.status)
    ) {
      query.status = req.query.status;
    }

    if (
      typeof req.query.category === "string" &&
      (COMPLAINT_CATEGORIES as readonly string[]).includes(req.query.category)
    ) {
      query.category = req.query.category;
    }

    // Explicit allowlist projection: never expose citizenId, descriptions, or internal notes
    const rawComplaints = await Complaint.find(query)
      .select("complaintId category status priority location createdAt resolvedAt")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const complaints = rawComplaints.flatMap((c) => {
      const sanitizedLocation = sanitizePublicLocation(
        (c as { location?: unknown }).location
      );
      if (!sanitizedLocation) {
        return [];
      }
      return [{ ...c, location: sanitizedLocation }];
    });

    res.set("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
    res.status(200).json({
      success: true,
      data: { complaints },
    });
  } catch (error) {
    next(error);
  }
}
