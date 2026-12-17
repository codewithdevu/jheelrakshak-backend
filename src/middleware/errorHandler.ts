import { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;

  constructor(message: string, statusCode = 500, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.name = "AppError";
  }
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: err.flatten().fieldErrors,
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Image file size must not exceed 5 MB"
        : err.message;
    res.status(400).json({
      success: false,
      message,
    });
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
    return;
  }

  if (err.name === "CastError") {
    res.status(400).json({
      success: false,
      message: "Invalid resource identifier",
    });
    return;
  }

  if (err.name === "ValidationError") {
    const validationErr = err as Error & { errors?: Record<string, unknown> };
    const invalidFields = validationErr.errors
      ? Object.keys(validationErr.errors)
      : [];
    console.error("[ValidationError]", { fields: invalidFields });
    res.status(400).json({
      success: false,
      message: "Validation failed for submitted data",
    });
    return;
  }

  if ((err as { code?: number }).code === 11000) {
    res.status(409).json({
      success: false,
      message: "Duplicate value violates unique constraint",
    });
    return;
  }

  console.error(
    "Unhandled error:",
    err instanceof Error
      ? `${err.name}: ${err.message.replace(/:\/\/[^/\s]+@/g, "://[REDACTED]@")}`
      : "Unknown error"
  );
  res.status(500).json({
    success: false,
    message: "Internal server error",
  });
}
