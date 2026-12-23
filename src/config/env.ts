import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import { extractMongoDatabaseName } from "./mongoUri.js";
import {
  containsSecretPlaceholder,
  containsUriPlaceholder,
  isLocalHostname,
  isStrongProductionJwtSecret,
  validateRedisConnectionUrl,
} from "./validation.js";

export { extractMongoDatabaseName };

const isTestEnv = process.env.NODE_ENV === "test";
const envPath = path.resolve(
  __dirname,
  "../../",
  isTestEnv ? ".env.test" : ".env"
);
dotenv.config({ path: envPath });

const FORBIDDEN_PROD_DB_NAMES = new Set([
  "jheelrakshak_test",
  "test",
  "local",
  "admin",
  "config",
]);

function buildEnvSchema(rawEnv: Record<string, string | undefined>) {
  return z
    .object({
      PORT: z.coerce.number().int().positive().default(5000),
      NODE_ENV: z
        .enum(["development", "test", "production"])
        .default("development"),
      MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
      JWT_SECRET: z
        .string()
        .min(32, "JWT_SECRET must be at least 32 characters"),
      JWT_EXPIRES_IN: z.string().default("7d"),
      JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
      JWT_REFRESH_EXPIRES_IN: z.string().optional(),
      FRONTEND_URL: z.string().default("http://localhost:3000"),
      CLOUDINARY_CLOUD_NAME: z.string().optional(),
      CLOUDINARY_API_KEY: z.string().optional(),
      CLOUDINARY_API_SECRET: z.string().optional(),
      CLOUDINARY_FOLDER: z.string().optional(),
      REDIS_URL: z.string().default("redis://localhost:6379"),
      BULLMQ_QUEUE_PREFIX: z.string().optional(),
      GOOGLE_CLIENT_ID: z.string().optional(),
      RESEND_API_KEY: z.string().optional(),
      EMAIL_FROM: z.string().optional(),
      PASSWORD_RESET_TOKEN_TTL_MINUTES: z.coerce
        .number()
        .int()
        .min(5)
        .max(60)
        .default(15),
    })
    .superRefine((data, ctx) => {
      const redisCheck = validateRedisConnectionUrl(
        data.REDIS_URL,
        data.NODE_ENV === "production"
      );
      if (!redisCheck.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["REDIS_URL"],
          message: redisCheck.reason || "Invalid REDIS_URL",
        });
      }

      if (data.NODE_ENV === "test") {
        const dbName = extractMongoDatabaseName(data.MONGODB_URI);
        if (dbName === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["MONGODB_URI"],
            message:
              "Invalid MONGODB_URI format or missing database name in test mode",
          });
        } else if (dbName !== "jheelrakshak_test") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["MONGODB_URI"],
            message:
              "In test mode, MONGODB_URI database name must be exactly 'jheelrakshak_test'",
          });
        }

        if (data.BULLMQ_QUEUE_PREFIX !== "jheelrakshak_test") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["BULLMQ_QUEUE_PREFIX"],
            message:
              "In test mode, BULLMQ_QUEUE_PREFIX must be explicitly set to 'jheelrakshak_test'",
          });
        }

        const folder = data.CLOUDINARY_FOLDER;
        if (
          !folder ||
          (folder !== "jheelrakshak/test" &&
            !folder.startsWith("jheelrakshak/test/"))
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["CLOUDINARY_FOLDER"],
            message:
              "In test mode, CLOUDINARY_FOLDER must be 'jheelrakshak/test' or a subfolder",
          });
        }
        return;
      }

      if (data.NODE_ENV === "production") {
        const dbName = extractMongoDatabaseName(data.MONGODB_URI);
        if (dbName === null || containsUriPlaceholder(data.MONGODB_URI)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["MONGODB_URI"],
            message:
              "Production MONGODB_URI must be valid with a database name and no placeholders",
          });
        } else if (FORBIDDEN_PROD_DB_NAMES.has(dbName.toLowerCase())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["MONGODB_URI"],
            message: "Production MONGODB_URI cannot target a test or system database",
          });
        }

        if (!rawEnv.REDIS_URL?.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["REDIS_URL"],
            message: "REDIS_URL must be explicitly configured in production",
          });
        }

        if (!isStrongProductionJwtSecret(data.JWT_SECRET)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["JWT_SECRET"],
            message:
              "Production JWT_SECRET must be strong (>= 32 chars, high character variety, no placeholders)",
          });
        }

        if (!rawEnv.FRONTEND_URL?.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["FRONTEND_URL"],
            message: "FRONTEND_URL must be explicitly configured in production",
          });
        } else {
          try {
            const parsedFrontend = new URL(data.FRONTEND_URL);
            if (
              parsedFrontend.protocol !== "https:" ||
              parsedFrontend.origin !== data.FRONTEND_URL ||
              isLocalHostname(parsedFrontend.hostname)
            ) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["FRONTEND_URL"],
                message:
                  "Production FRONTEND_URL must be an exact non-local https:// origin (no trailing slash or path)",
              });
            }
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["FRONTEND_URL"],
              message: "Production FRONTEND_URL must be a valid HTTPS origin URL",
            });
          }
        }

        const cloudinaryFields = [
          ["CLOUDINARY_CLOUD_NAME", data.CLOUDINARY_CLOUD_NAME],
          ["CLOUDINARY_API_KEY", data.CLOUDINARY_API_KEY],
          ["CLOUDINARY_API_SECRET", data.CLOUDINARY_API_SECRET],
        ] as const;
        for (const [key, val] of cloudinaryFields) {
          if (!val?.trim() || containsSecretPlaceholder(val)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: `${key} is required in production and cannot be a placeholder`,
            });
          }
        }

        if (
          data.CLOUDINARY_FOLDER &&
          (data.CLOUDINARY_FOLDER === "jheelrakshak/test" ||
            data.CLOUDINARY_FOLDER.startsWith("jheelrakshak/test/"))
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["CLOUDINARY_FOLDER"],
            message: "Production CLOUDINARY_FOLDER cannot use test folder",
          });
        }

        if (data.BULLMQ_QUEUE_PREFIX === "jheelrakshak_test") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["BULLMQ_QUEUE_PREFIX"],
            message: "Production BULLMQ_QUEUE_PREFIX cannot be 'jheelrakshak_test'",
          });
        }

        const optionalProdFields = [
          ["GOOGLE_CLIENT_ID", data.GOOGLE_CLIENT_ID],
          ["RESEND_API_KEY", data.RESEND_API_KEY],
          ["EMAIL_FROM", data.EMAIL_FROM],
        ] as const;
        for (const [key, val] of optionalProdFields) {
          if (val !== undefined && val.trim() !== "" && containsSecretPlaceholder(val)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: `${key} cannot contain placeholder values in production`,
            });
          }
        }
      }
    });
}

export function validateEnvObject(
  rawEnv: Record<string, string | undefined>
) {
  return buildEnvSchema(rawEnv).safeParse(rawEnv);
}

const parsed = validateEnvObject(process.env);

if (!parsed.success) {
  console.error(
    "Invalid environment variables:",
    parsed.error.flatten().fieldErrors
  );
  process.exit(1);
}

export const env = {
  ...parsed.data,
  JWT_ACCESS_EXPIRES_IN: parsed.data.JWT_ACCESS_EXPIRES_IN || "15m",
  JWT_REFRESH_EXPIRES_IN:
    parsed.data.JWT_REFRESH_EXPIRES_IN || parsed.data.JWT_EXPIRES_IN || "7d",
  CLOUDINARY_FOLDER: parsed.data.CLOUDINARY_FOLDER || "jheelrakshak/complaints",
  BULLMQ_QUEUE_PREFIX: parsed.data.BULLMQ_QUEUE_PREFIX || "bull",
  PASSWORD_RESET_TOKEN_TTL_MINUTES:
    parsed.data.PASSWORD_RESET_TOKEN_TTL_MINUTES ?? 15,
};
