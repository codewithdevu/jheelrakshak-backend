import mongoose, { Document, Model, Schema } from "mongoose";

export type RefreshRevokeReason =
  | "rotated"
  | "reuse_detected"
  | "logout"
  | "logout_all"
  | "password_changed"
  | "deactivated"
  | "expired";

export interface IRefreshSession extends Document {
  userId: mongoose.Types.ObjectId;
  familyId: string;
  tokenHash: string;
  tokenVersionSnapshot: number;
  expiresAt: Date;
  isActivated: boolean;
  revokedAt: Date | null;
  rotatedAt: Date | null;
  revokedReason: RefreshRevokeReason | null;
  replacedByHash: string | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const refreshSessionSchema = new Schema<IRefreshSession>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    familyId: {
      type: String,
      required: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    tokenVersionSnapshot: {
      type: Number,
      required: true,
      default: 0,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    // Speculative standalone children remain inactive until predecessor consumption commits
    isActivated: {
      type: Boolean,
      required: true,
      default: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    rotatedAt: {
      type: Date,
      default: null,
    },
    revokedReason: {
      type: String,
      enum: [
        "rotated",
        "reuse_detected",
        "logout",
        "logout_all",
        "password_changed",
        "deactivated",
        "expired",
        null,
      ],
      default: null,
    },
    replacedByHash: {
      type: String,
      default: null,
    },
    lastUsedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

refreshSessionSchema.index({ userId: 1, revokedAt: 1 });
// Purge expired sessions automatically after their expiration timestamp
refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSession: Model<IRefreshSession> =
  mongoose.models.RefreshSession ||
  mongoose.model<IRefreshSession>("RefreshSession", refreshSessionSchema);
