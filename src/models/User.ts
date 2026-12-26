import mongoose, { Document, Model, Schema } from "mongoose";
import bcrypt from "bcryptjs";
import { RefreshSession } from "./RefreshSession.js";

export type UserRole = "citizen" | "officer" | "admin";
export type AuthProvider = "local" | "google";

export interface IUser extends Document {
  name: string;
  email: string;
  password?: string;
  googleId?: string | null;
  authProvider: AuthProvider;
  emailVerified: boolean;
  role: UserRole;
  assignedWard?: mongoose.Types.ObjectId | null;
  isActive: boolean;
  tokenVersion: number;
  createdAt: Date;
  updatedAt: Date;
  comparePassword(candidatePassword: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>(
  {
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
      minlength: [2, "Name must be at least 2 characters"],
      maxlength: [100, "Name cannot exceed 100 characters"],
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, "Please provide a valid email address"],
    },
    password: {
      type: String,
      required: [
        function (this: IUser) {
          return this.authProvider !== "google";
        },
        "Password is required",
      ],
      minlength: [8, "Password must be at least 8 characters"],
      select: false,
    },
    googleId: {
      type: String,
      default: undefined,
      unique: true,
      sparse: true,
      trim: true,
      select: false,
    },
    authProvider: {
      type: String,
      enum: ["local", "google"],
      default: "local",
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    role: {
      type: String,
      enum: ["citizen", "officer", "admin"],
      default: "citizen",
    },
    assignedWard: {
      type: Schema.Types.ObjectId,
      ref: "Ward",
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

userSchema.pre("save", async function () {
  if (!this.isModified("password") || !this.password) return;
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  if (!this.isNew) {
    this.tokenVersion = (this.tokenVersion ?? 0) + 1;
    this.$locals.passwordChanged = true;
  }
});

userSchema.post("save", async function (doc) {
  if (doc.$locals?.passwordChanged && mongoose.connection.readyState === 1) {
    await RefreshSession.updateMany(
      { userId: doc._id, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "password_changed" } }
    ).catch(() => {});
  }
});

userSchema.methods.comparePassword = async function (
  candidatePassword: string
): Promise<boolean> {
  if (!this.password || !candidatePassword) {
    return false;
  }
  return bcrypt.compare(candidatePassword, this.password);
};

userSchema.index({ role: 1, createdAt: -1 });

export const User: Model<IUser> =
  mongoose.models.User || mongoose.model<IUser>("User", userSchema);
