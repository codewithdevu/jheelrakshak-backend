import mongoose from "mongoose";
import {
  extractMongoDatabaseName,
  maskMongoUri,
  stripMatchingOuterQuotes,
} from "../config/mongoUri.js";
import { containsUriPlaceholder } from "../config/validation.js";
import { User } from "../models/User.js";
import {
  SeedUserModelLike,
  validateSeedAdminCredentials,
} from "./seedProduction.js";

export const ADMIN_ONLY_SEED_CONFIRM_TOKEN = "CONFIRM_ADMIN_ONLY";
export const ADMIN_ONLY_SEED_CONFIRM_FLAG = "--confirm-admin-only";
export const EXPECTED_PROD_DB_NAME = "jheelrakshak_prod";

export interface AdminOnlySeedDependencies {
  envVars?: Record<string, string | undefined>;
  argv?: string[];
  connectDatabase?: (uri: string) => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  getConnectedDbName?: () => string | undefined;
  userModel?: SeedUserModelLike;
  logger?: (message: string) => void;
}

export interface AdminOnlySeedResult {
  maskedTarget: string;
  databaseName: string;
  adminAction: "created" | "preserved_existing";
}

/**
 * Strips any MongoDB URI credentials or plaintext admin password from error strings
 * before logging to stderr/stdout.
 */
export function redactAdminSeedSecrets(
  message: string,
  secrets: readonly (string | undefined)[] = []
): string {
  let sanitized = message.replace(
    /mongodb(?:\+srv)?:\/\/\S+/gi,
    "[redacted-mongodb-uri]"
  );
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[redacted]");
    }
  }
  return sanitized;
}

/**
 * Validates production runtime flags and confirms MONGODB_URI targets exactly
 * `jheelrakshak_prod` before opening any database connection.
 */
export function validateAdminOnlySeedEnvironment(
  envVars: Record<string, string | undefined>,
  argv: string[] = []
): {
  mongodbUri: string;
  databaseName: string;
  maskedTarget: string;
} {
  if (envVars.NODE_ENV !== "production") {
    throw new Error(
      `Admin-only production provisioning requires NODE_ENV=production (received '${envVars.NODE_ENV ?? "undefined"}')`
    );
  }

  if (
    !argv.includes(ADMIN_ONLY_SEED_CONFIRM_FLAG) ||
    envVars.SEED_PRODUCTION_CONFIRM !== ADMIN_ONLY_SEED_CONFIRM_TOKEN
  ) {
    throw new Error(
      `Explicit confirmation required: pass ${ADMIN_ONLY_SEED_CONFIRM_FLAG} and set SEED_PRODUCTION_CONFIRM=${ADMIN_ONLY_SEED_CONFIRM_TOKEN}`
    );
  }

  const mongodbUri = stripMatchingOuterQuotes(envVars.MONGODB_URI ?? "");
  if (!mongodbUri) {
    throw new Error("MONGODB_URI is required for admin-only provisioning");
  }

  if (containsUriPlaceholder(mongodbUri)) {
    throw new Error("MONGODB_URI contains placeholder values");
  }

  const dbName = extractMongoDatabaseName(mongodbUri);
  if (!dbName) {
    throw new Error(
      "Invalid MONGODB_URI: unable to determine target database name"
    );
  }

  if (dbName !== EXPECTED_PROD_DB_NAME) {
    throw new Error(
      `Refusing admin-only provisioning: target database must be exactly '${EXPECTED_PROD_DB_NAME}' (got '${dbName}')`
    );
  }

  return {
    mongodbUri,
    databaseName: dbName,
    maskedTarget: maskMongoUri(mongodbUri),
  };
}

/**
 * Creates a single active Admin user in `jheelrakshak_prod` idempotently without
 * touching wards, complaints, notifications, sessions, Redis, or existing non-admin users.
 */
export async function runAdminOnlySeed(
  deps: AdminOnlySeedDependencies = {}
): Promise<AdminOnlySeedResult> {
  const envVars = deps.envVars ?? process.env;
  const argv = deps.argv ?? process.argv.slice(2);
  const logger = deps.logger ?? ((msg: string) => console.log(msg));

  const targetEnv = validateAdminOnlySeedEnvironment(envVars, argv);
  const adminInput = validateSeedAdminCredentials(envVars);

  const connectDatabase =
    deps.connectDatabase ??
    (async (uri: string) => {
      await mongoose.connect(uri);
    });
  const disconnectDatabase =
    deps.disconnectDatabase ??
    (async () => {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
    });
  const getConnectedDbName =
    deps.getConnectedDbName ?? (() => mongoose.connection.db?.databaseName);

  const userModel: SeedUserModelLike =
    deps.userModel ??
    ({
      findOne: (query) => User.findOne(query).select("_id role email").lean(),
      create: (doc) => User.create(doc),
    } satisfies SeedUserModelLike);

  logger(`[SeedAdminOnly] Target database: ${targetEnv.maskedTarget}`);

  await connectDatabase(targetEnv.mongodbUri);
  try {
    const connectedDb = getConnectedDbName();
    if (connectedDb !== EXPECTED_PROD_DB_NAME) {
      throw new Error(
        `Connected database identity check failed (expected '${EXPECTED_PROD_DB_NAME}', got '${connectedDb ?? "unknown"}')`
      );
    }

    let adminAction: "created" | "preserved_existing" = "preserved_existing";
    const existingUser = await userModel.findOne({ email: adminInput.email });

    if (existingUser) {
      if (existingUser.role !== "admin") {
        throw new Error(
          `Refusing to provision admin: existing user for target email has role '${existingUser.role}'`
        );
      }
      adminAction = "preserved_existing";
      logger("[SeedAdminOnly] Existing admin account preserved (unmodified)");
    } else {
      try {
        await userModel.create({
          name: adminInput.name,
          email: adminInput.email,
          password: adminInput.password,
          role: "admin",
          isActive: true,
        });
        adminAction = "created";
        logger("[SeedAdminOnly] Dedicated admin account created");
      } catch (err) {
        if ((err as { code?: number }).code === 11000) {
          const raced = await userModel.findOne({ email: adminInput.email });
          if (raced?.role === "admin") {
            adminAction = "preserved_existing";
            logger("[SeedAdminOnly] Existing admin preserved after concurrent write");
          } else {
            throw new Error(
              "Duplicate key conflict while provisioning admin for non-admin account",
              { cause: err }
            );
          }
        } else {
          throw err;
        }
      }
    }

    const summary: AdminOnlySeedResult = {
      maskedTarget: targetEnv.maskedTarget,
      databaseName: connectedDb,
      adminAction,
    };

    logger(
      `[SeedAdminOnly] Completed safely (${summary.maskedTarget}): admin=${summary.adminAction}`
    );

    return summary;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}

if (typeof require !== "undefined" && require.main === module) {
  runAdminOnlySeed()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      const rawMessage =
        err instanceof Error ? err.message : "Unknown provisioning error";
      console.error(
        "[SeedAdminOnly] Aborted:",
        redactAdminSeedSecrets(rawMessage, [
          process.env.MONGODB_URI,
          process.env.SEED_ADMIN_PASSWORD,
        ])
      );
      process.exit(1);
    });
}
