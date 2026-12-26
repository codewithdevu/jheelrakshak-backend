import mongoose, { Document, Model, Schema } from "mongoose";

export type NotificationType =
  | "complaint_assigned"
  | "status_updated"
  | "manual_review_required"
  | "processing_failed"
  | "system";

export interface INotification extends Document {
  recipientId: mongoose.Types.ObjectId;
  complaintId: mongoose.Types.ObjectId;
  title: string;
  message: string;
  type: NotificationType;
  isRead: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    recipientId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    complaintId: {
      type: Schema.Types.ObjectId,
      ref: "Complaint",
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      default: "Complaint Update",
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    type: {
      type: String,
      enum: [
        "complaint_assigned",
        "status_updated",
        "manual_review_required",
        "processing_failed",
        "system",
      ],
      default: "system",
    },
    isRead: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

notificationSchema.index({ recipientId: 1, createdAt: -1 });
notificationSchema.index({ recipientId: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ recipientId: 1, complaintId: 1, type: 1 });

export const Notification: Model<INotification> =
  mongoose.models.Notification ||
  mongoose.model<INotification>("Notification", notificationSchema);
