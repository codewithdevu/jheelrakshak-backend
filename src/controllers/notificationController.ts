import { NextFunction, Response } from "express";
import mongoose from "mongoose";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { Notification } from "../models/Notification.js";

export async function getNotifications(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;
    const recipientId = new mongoose.Types.ObjectId(req.user.id);

    const [notifications, total, unreadCount] = await Promise.all([
      Notification.find({ recipientId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments({ recipientId }),
      Notification.countDocuments({ recipientId, isRead: false }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        notifications,
        unreadCount,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        total,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function markNotificationAsRead(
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

    const notification = await Notification.findOneAndUpdate(
      {
        _id: req.params.id,
        recipientId: new mongoose.Types.ObjectId(req.user.id),
      },
      { $set: { isRead: true } },
      { returnDocument: "after" }
    ).lean();

    if (!notification) {
      throw new AppError("Notification not found", 404);
    }

    res.status(200).json({
      success: true,
      data: { notification },
    });
  } catch (error) {
    next(error);
  }
}

export async function markAllNotificationsAsRead(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError("Authentication required", 401);
    }

    const result = await Notification.updateMany(
      {
        recipientId: new mongoose.Types.ObjectId(req.user.id),
        isRead: false,
      },
      { $set: { isRead: true } }
    );

    res.status(200).json({
      success: true,
      message: "All notifications marked as read",
      data: { modifiedCount: result.modifiedCount },
    });
  } catch (error) {
    next(error);
  }
}
