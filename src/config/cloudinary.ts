import { v2 as cloudinary } from "cloudinary";
import { env } from "./env.js";
import { AppError } from "../middleware/errorHandler.js";
import { sanitizeImageBuffer } from "../middleware/upload.js";

if (
  env.CLOUDINARY_CLOUD_NAME &&
  env.CLOUDINARY_API_KEY &&
  env.CLOUDINARY_API_SECRET
) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
  });
}

export const SANITIZED_IMAGE_UPLOAD_OPTIONS = {
  resource_type: "image" as const,
  exif: false,
  image_metadata: false,
};

export async function uploadImageBuffer(
  buffer: Buffer,
  folder = env.CLOUDINARY_FOLDER
): Promise<{ url: string; publicId: string }> {
  if (
    env.NODE_ENV === "test" &&
    folder !== "jheelrakshak/test" &&
    !folder.startsWith("jheelrakshak/test/")
  ) {
    throw new AppError(
      "Invalid Cloudinary folder in test environment",
      500
    );
  }

  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    throw new AppError(
      "Image upload service is not configured on the server",
      503
    );
  }

  const sanitized = sanitizeImageBuffer(buffer);
  const transformation = sanitized.rotationAngle
    ? [{ angle: sanitized.rotationAngle, flags: "strip_profile" }]
    : [{ flags: "strip_profile" }];

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        ...SANITIZED_IMAGE_UPLOAD_OPTIONS,
        transformation,
      },
      (error, result) => {
        if (error || !result) {
          reject(new AppError("Failed to upload image to Cloudinary", 502));
          return;
        }
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
        });
      }
    );

    stream.end(sanitized.buffer);
  });
}

export async function deleteImage(publicId: string): Promise<void> {
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    return;
  }

  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: "image" });
  } catch (err) {
    console.error("Failed to delete orphaned Cloudinary image:", publicId, err);
  }
}
