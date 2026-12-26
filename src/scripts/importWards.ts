import mongoose from "mongoose";
import {
  extractMongoDatabaseName,
  maskMongoUri,
  stripMatchingOuterQuotes,
} from "../config/mongoUri.js";
import { containsUriPlaceholder } from "../config/validation.js";
import { Ward } from "../models/Ward.js";
import {
  loadAndValidateSeedWardsFile,
  SeedWardModelLike,
  ValidatedSeedWard,
} from "./seedProduction.js";

export const WARD_IMPORT_CONFIRM_TOKEN = "CONFIRM_WARD_IMPORT";
export const WARD_IMPORT_CONFIRM_FLAG = "--confirm-ward-import";
export const WARD_IMPORT_DRY_RUN_FLAG = "--dry-run";
export const EXPECTED_PROD_DB_NAME = "jheelrakshak_prod";

const DISALLOWED_PROD_CODE_PREFIXES = ["DEMO-", "TEST-"];

export interface WardImportModelLike extends SeedWardModelLike {
  findOne(query: { code: string }): Promise<{ _id: unknown; code: string } | null>;
  ensureGeoIndex?: () => Promise<string>;
}

export interface WardImportDependencies {
  envVars?: Record<string, string | undefined>;
  argv?: string[];
  cwd?: string;
  connectDatabase?: (uri: string) => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  getConnectedDbName?: () => string | undefined;
  wardModel?: WardImportModelLike;
  logger?: (message: string) => void;
}

export interface WardImportResult {
  maskedTarget: string;
  databaseName: string;
  dryRun: boolean;
  indexEnsured: boolean;
  wardsInserted: number;
  wardsPreserved: number;
  totalWardsProcessed: number;
}

/**
 * Strips any MongoDB URI credentials from error strings before printing.
 */
export function redactWardImportSecrets(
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
 * Rejects demo/test ward prefixes so illustrative boundaries cannot accidentally
 * enter production as official municipal wards.
 */
export function assertNoDemoOrTestWardCodes(
  wards: readonly ValidatedSeedWard[]
): void {
  for (const ward of wards) {
    const upperCode = ward.code.toUpperCase();
    if (
      DISALLOWED_PROD_CODE_PREFIXES.some((prefix) =>
        upperCode.startsWith(prefix)
      )
    ) {
      throw new Error(
        `Refusing to import demo/test ward code '${ward.code}' into production`
      );
    }
  }
}

/**
 * Validates required production guards before opening any database connection.
 */
export function validateWardImportEnvironment(
  envVars: Record<string, string | undefined>,
  argv: string[] = []
): {
  mongodbUri: string;
  databaseName: string;
  maskedTarget: string;
  wardsFilePath: string;
  dryRun: boolean;
} {
  const dryRun = argv.includes(WARD_IMPORT_DRY_RUN_FLAG);

  if (envVars.NODE_ENV !== "production") {
    throw new Error(
      `Production ward import requires NODE_ENV=production (received '${envVars.NODE_ENV ?? "undefined"}')`
    );
  }

  if (
    !dryRun &&
    (!argv.includes(WARD_IMPORT_CONFIRM_FLAG) ||
      envVars.WARD_IMPORT_CONFIRM !== WARD_IMPORT_CONFIRM_TOKEN)
  ) {
    throw new Error(
      `Explicit confirmation required: pass ${WARD_IMPORT_CONFIRM_FLAG} and set WARD_IMPORT_CONFIRM=${WARD_IMPORT_CONFIRM_TOKEN} (or pass ${WARD_IMPORT_DRY_RUN_FLAG} to validate only)`
    );
  }

  const wardsFilePath = envVars.SEED_WARDS_FILE?.trim() ?? "";
  if (!wardsFilePath) {
    throw new Error(
      "SEED_WARDS_FILE must be set to an approved official ward GeoJSON JSON file"
    );
  }

  const mongodbUri = stripMatchingOuterQuotes(envVars.MONGODB_URI ?? "");
  if (!mongodbUri) {
    throw new Error("MONGODB_URI is required for production ward import");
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
      `Refusing ward import: target database must be exactly '${EXPECTED_PROD_DB_NAME}' (got '${dbName}')`
    );
  }

  return {
    mongodbUri,
    databaseName: dbName,
    maskedTarget: maskMongoUri(mongodbUri),
    wardsFilePath,
    dryRun,
  };
}

/**
 * Safely imports approved official municipal wards into `jheelrakshak_prod`
 * without touching Admin, Officers, Complaints, or existing ward assignments.
 * Uses $setOnInsert idempotency and non-destructive 2dsphere index creation.
 */
export async function runWardImport(
  deps: WardImportDependencies = {}
): Promise<WardImportResult> {
  const envVars = deps.envVars ?? process.env;
  const argv = deps.argv ?? process.argv.slice(2);
  const cwd = deps.cwd ?? process.cwd();
  const logger = deps.logger ?? ((msg: string) => console.log(msg));

  const targetEnv = validateWardImportEnvironment(envVars, argv);
  const wards = loadAndValidateSeedWardsFile(targetEnv.wardsFilePath, cwd);
  assertNoDemoOrTestWardCodes(wards);

  if (targetEnv.dryRun) {
    logger(
      `[ImportWards] Dry run validated ${wards.length} official ward(s) for ${targetEnv.maskedTarget}; zero database writes performed`
    );
    return {
      maskedTarget: targetEnv.maskedTarget,
      databaseName: targetEnv.databaseName,
      dryRun: true,
      indexEnsured: false,
      wardsInserted: 0,
      wardsPreserved: 0,
      totalWardsProcessed: wards.length,
    };
  }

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

  const wardModel: WardImportModelLike =
    deps.wardModel ??
    ({
      findOne: (query) => Ward.findOne(query).select("_id code").lean(),
      updateOne: (filter, update, options) =>
        Ward.updateOne(filter, update, options),
      ensureGeoIndex: () =>
        Ward.collection.createIndex(
          { boundary: "2dsphere" },
          { name: "boundary_2dsphere" }
        ),
    } satisfies WardImportModelLike);

  logger(`[ImportWards] Target database: ${targetEnv.maskedTarget}`);

  await connectDatabase(targetEnv.mongodbUri);
  try {
    const connectedDb = getConnectedDbName();
    if (connectedDb !== EXPECTED_PROD_DB_NAME) {
      throw new Error(
        `Connected database identity check failed (expected '${EXPECTED_PROD_DB_NAME}', got '${connectedDb ?? "unknown"}')`
      );
    }

    let indexEnsured = false;
    if (wardModel.ensureGeoIndex) {
      await wardModel.ensureGeoIndex();
      indexEnsured = true;
      logger("[ImportWards] Verified non-destructive boundary_2dsphere index");
    }

    let wardsInserted = 0;
    let wardsPreserved = 0;

    for (const ward of wards) {
      const res = await wardModel.updateOne(
        { code: ward.code },
        {
          $setOnInsert: {
            name: ward.name,
            code: ward.code,
            boundary: ward.boundary,
            assignedOfficer: null,
            isActive: true,
            isDemo: false,
          },
        },
        { upsert: true }
      );
      if ((res.upsertedCount ?? 0) > 0) {
        wardsInserted++;
      } else {
        wardsPreserved++;
      }
    }

    const summary: WardImportResult = {
      maskedTarget: targetEnv.maskedTarget,
      databaseName: connectedDb,
      dryRun: false,
      indexEnsured,
      wardsInserted,
      wardsPreserved,
      totalWardsProcessed: wards.length,
    };

    logger(
      `[ImportWards] Completed safely (${summary.maskedTarget}): inserted=${summary.wardsInserted}, preserved=${summary.wardsPreserved}, total=${summary.totalWardsProcessed}`
    );

    return summary;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}

if (typeof require !== "undefined" && require.main === module) {
  runWardImport()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      const rawMessage =
        err instanceof Error ? err.message : "Unknown ward import error";
      console.error(
        "[ImportWards] Aborted:",
        redactWardImportSecrets(rawMessage, [process.env.MONGODB_URI])
      );
      process.exit(1);
    });
}
