import mongoose from "mongoose";
import { Complaint } from "../models/Complaint.js";

export interface DuplicateCheckResult {
  isPotentialDuplicate: boolean;
  duplicateOf: mongoose.Types.ObjectId | null;
  duplicateDetectionReason?: string;
}

export interface DuplicateCheckOptions {
  maxDistanceMeters?: number;
  timeWindowHours?: number;
}

export async function detectPotentialDuplicate(
  complaintId: mongoose.Types.ObjectId,
  category: string,
  longitude: number,
  latitude: number,
  options: DuplicateCheckOptions = {}
): Promise<DuplicateCheckResult> {
  const maxDistanceMeters = options.maxDistanceMeters ?? 100;
  const timeWindowHours = options.timeWindowHours ?? 24;
  const cutoff = new Date(Date.now() - timeWindowHours * 60 * 60 * 1000);

  const nearby = await Complaint.findOne({
    _id: { $ne: complaintId },
    category,
    createdAt: { $gte: cutoff },
    location: {
      $nearSphere: {
        $geometry: {
          type: "Point",
          coordinates: [longitude, latitude],
        },
        $maxDistance: maxDistanceMeters,
      },
    },
  })
    .select("_id complaintId createdAt")
    .lean();

  if (!nearby) {
    return {
      isPotentialDuplicate: false,
      duplicateOf: null,
    };
  }

  return {
    isPotentialDuplicate: true,
    duplicateOf: nearby._id as mongoose.Types.ObjectId,
    duplicateDetectionReason: `Potential duplicate of ${nearby.complaintId} (${category} within ${maxDistanceMeters}m and ${timeWindowHours}h)`,
  };
}
