import mongoose, { Document, Model, Schema } from "mongoose";

export type ComplaintStatus = "pending" | "in_progress" | "resolved";
export type ComplaintPriority = "low" | "medium" | "high" | "critical";
export type AssignmentStatus = "unassigned" | "assigned" | "manual_review";
export type ProcessingStatus = "queued" | "processing" | "completed" | "failed";

export interface IProcessingHistoryEntry {
  step: string;
  status: "success" | "failed" | "skipped";
  message?: string;
  timestamp: Date;
}

export interface IStatusHistoryEntry {
  previousStatus?: ComplaintStatus;
  status: ComplaintStatus;
  updatedBy: mongoose.Types.ObjectId;
  updatedByRole?: "citizen" | "officer" | "admin" | "system";
  note?: string;
  timestamp: Date;
}

export interface IComplaint extends Document {
  complaintId: string;
  citizenId: mongoose.Types.ObjectId;
  category: string;
  description: string;
  beforeImage: string;
  beforeImagePublicId: string;
  afterImage?: string;
  afterImagePublicId?: string;
  resolutionNotes?: string;
  location: {
    type: "Point";
    coordinates: [number, number];
  };
  wardId?: mongoose.Types.ObjectId | null;
  assignedOfficer?: mongoose.Types.ObjectId | null;
  assignmentStatus: AssignmentStatus;
  assignedAt?: Date | null;
  manualReviewReason?: string;
  manualReviewCode?:
    | "no_wards_configured"
    | "all_wards_inactive"
    | "outside_jurisdiction"
    | "ward_lookup_error"
    | "demo_fallback"
    | "no_assigned_officer"
    | "awaiting_manual_review"
    | null;
  isOutsideJurisdiction?: boolean;
  requiresManualAssignment: boolean;
  isDemoWardFallback: boolean;
  isDemoZone: boolean;
  priority: ComplaintPriority;
  priorityReason?: string;
  isPotentialDuplicate: boolean;
  duplicateOf?: mongoose.Types.ObjectId | null;
  duplicateDetectionReason?: string;
  processingStatus: ProcessingStatus;
  enqueuedAt?: Date | null;
  processingStartedAt?: Date | null;
  processingHistory: IProcessingHistoryEntry[];
  status: ComplaintStatus;
  statusHistory: IStatusHistoryEntry[];
  resolvedAt?: Date;
  resolvedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const complaintSchema = new Schema<IComplaint>(
  {
    complaintId: {
      type: String,
      required: true,
      unique: true,
    },
    citizenId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    beforeImage: {
      type: String,
      required: true,
    },
    beforeImagePublicId: {
      type: String,
      required: true,
    },
    afterImage: {
      type: String,
    },
    afterImagePublicId: {
      type: String,
    },
    resolutionNotes: {
      type: String,
      trim: true,
    },
    location: {
      type: {
        type: String,
        enum: ["Point"],
        required: true,
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },
    wardId: {
      type: Schema.Types.ObjectId,
      ref: "Ward",
      default: null,
    },
    assignedOfficer: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    assignmentStatus: {
      type: String,
      enum: ["unassigned", "assigned", "manual_review"],
      default: "unassigned",
    },
    assignedAt: {
      type: Date,
      default: null,
    },
    manualReviewReason: {
      type: String,
      trim: true,
    },
    manualReviewCode: {
      type: String,
      enum: [
        "no_wards_configured",
        "all_wards_inactive",
        "outside_jurisdiction",
        "ward_lookup_error",
        "demo_fallback",
        "no_assigned_officer",
        "awaiting_manual_review",
        null,
      ],
      default: null,
    },
    isOutsideJurisdiction: {
      type: Boolean,
      default: false,
    },
    requiresManualAssignment: {
      type: Boolean,
      default: false,
    },
    isDemoWardFallback: {
      type: Boolean,
      default: false,
    },
    isDemoZone: {
      type: Boolean,
      default: false,
    },
    priority: {
      type: String,
      enum: ["low", "medium", "high", "critical"],
      default: "medium",
    },
    priorityReason: {
      type: String,
      trim: true,
    },
    isPotentialDuplicate: {
      type: Boolean,
      default: false,
    },
    duplicateOf: {
      type: Schema.Types.ObjectId,
      ref: "Complaint",
      default: null,
    },
    duplicateDetectionReason: {
      type: String,
      trim: true,
    },
    processingStatus: {
      type: String,
      enum: ["queued", "processing", "completed", "failed"],
      default: "queued",
    },
    enqueuedAt: {
      type: Date,
      default: null,
    },
    processingStartedAt: {
      type: Date,
      default: null,
    },
    processingHistory: [
      {
        step: { type: String, required: true },
        status: {
          type: String,
          enum: ["success", "failed", "skipped"],
          required: true,
        },
        message: String,
        timestamp: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    status: {
      type: String,
      enum: ["pending", "in_progress", "resolved"],
      default: "pending",
    },
    statusHistory: [
      {
        previousStatus: {
          type: String,
          enum: ["pending", "in_progress", "resolved"],
        },
        status: {
          type: String,
          enum: ["pending", "in_progress", "resolved"],
          required: true,
        },
        updatedBy: {
          type: Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        updatedByRole: {
          type: String,
          enum: ["citizen", "officer", "admin", "system"],
        },
        note: String,
        timestamp: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    resolvedAt: {
      type: Date,
    },
    resolvedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

complaintSchema.index({ location: "2dsphere" });
complaintSchema.index({ createdAt: -1 });
complaintSchema.index({ citizenId: 1, createdAt: -1 });
complaintSchema.index({ wardId: 1, createdAt: -1 });
complaintSchema.index({ assignedOfficer: 1, createdAt: -1 });
complaintSchema.index({ assignmentStatus: 1, createdAt: -1 });
complaintSchema.index({ requiresManualAssignment: 1, createdAt: -1 });
complaintSchema.index({ processingStatus: 1, enqueuedAt: 1 });
complaintSchema.index({ isPotentialDuplicate: 1 });
complaintSchema.index({ status: 1, createdAt: -1 });
complaintSchema.index({ status: 1, resolvedAt: 1 });

export const Complaint: Model<IComplaint> =
  mongoose.models.Complaint ||
  mongoose.model<IComplaint>("Complaint", complaintSchema);
