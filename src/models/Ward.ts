import mongoose, { Document, Model, Schema } from "mongoose";

export interface IWard extends Document {
  name: string;
  code: string;
  boundary: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  };
  assignedOfficer?: mongoose.Types.ObjectId | null;
  isActive: boolean;
  isDemo: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const wardSchema = new Schema<IWard>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
    },
    boundary: {
      type: {
        type: String,
        enum: ["Polygon", "MultiPolygon"],
        required: true,
      },
      coordinates: {
        type: Schema.Types.Mixed,
        required: true,
      },
    },
    assignedOfficer: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    isDemo: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

wardSchema.index({ boundary: "2dsphere" });
wardSchema.index({ assignedOfficer: 1 });
wardSchema.index({ name: 1 });

export const Ward: Model<IWard> =
  mongoose.models.Ward || mongoose.model<IWard>("Ward", wardSchema);
