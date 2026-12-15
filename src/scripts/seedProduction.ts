import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { z } from "zod";
import { extractMongoDatabaseName, maskMongoUri } from "../config/mongoUri.js";
import { User, UserRole } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import {
  isValidWardGeometry,
  WardCandidate,
} from "../services/wardLookupService.js";

export const PRODUCTION_SEED_CONFIRM_TOKEN = "CONFIRM_PRODUCTION_SEED";
export const PRODUCTION_SEED_CONFIRM_FLAG = "--confirm-production-seed";

const FORBIDDEN_DB_NAMES = new Set([
  "jheelrakshak",
  "jheelrakshak_test",
  "test",
  "local",
  "admin",
  "config",
]);

const IDENTITY_PLACEHOLDER_TOKENS = [
  "password",
  "changeme",
  "replace_with",
  "your_",
  "admin123",
  "123456",
  "qwerty",
  "letmein",
  "placeholder",
  "default",
];

const PASSWORD_WEAK_TOKENS = [
  ...IDENTITY_PLACEHOLDER_TOKENS,
  "jheelrakshak",
];

const PLACEHOLDER_EMAIL_DOMAINS = [
  "@example.com",
  "@example.org",
  "@example.net",
  "@your-municipal-domain.org",
];

export interface SeedAdminInput {
  name: string;
  email: string;
  password: string;
}

export interface ValidatedSeedWard {
  name: string;
  code: string;
  boundary: WardCandidate["boundary"];
}

export interface SeedUserModelLike {
  findOne(query: { email: string }): Promise<{
    _id: unknown;
    role: UserRole;
    email: string;
  } | null>;
  create(doc: {
    name: string;
    email: string;
    password: string;
    role: "admin";
    isActive: boolean;
  }): Promise<{ _id: unknown; role: UserRole; email: string }>;
}

export interface SeedWardModelLike {
  updateOne(
    filter: { code: string },
    update: {
      $setOnInsert: {
        name: string;
        code: string;
        boundary: WardCandidate["boundary"];
        assignedOfficer: null;
        isActive: boolean;
        isDemo: false;
      };
    },
    options: { upsert: true }
  ): Promise<{ upsertedCount?: number; matchedCount?: number }>;
}

export interface ProductionSeedDependencies {
  envVars?: Record<string, string | undefined>;
  argv?: string[];
  cwd?: string;
  connectDatabase?: (uri: string) => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  getConnectedDbName?: () => string | undefined;
  userModel?: SeedUserModelLike;
  wardModel?: SeedWardModelLike;
  logger?: (message: string) => void;
}

export interface ProductionSeedResult {
  maskedTarget: string;
  databaseName: string;
  adminAction: "created" | "preserved_existing";
  wardsInserted: number;
  wardsPreserved: number;
  totalWardsProcessed: number;
}

function containsToken(value: string, tokens: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return tokens.some((token) => lower.includes(token));
}

export function validateSeedAdminCredentials(
  envVars: Record<string, string | undefined>
): SeedAdminInput {
  const name = envVars.SEED_ADMIN_NAME?.trim() ?? "";
  const email = envVars.SEED_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
  const password = envVars.SEED_ADMIN_PASSWORD ?? "";

  if (
    !name ||
    name.length < 2 ||
    name.length > 100 ||
    containsToken(name, IDENTITY_PLACEHOLDER_TOKENS)
  ) {
    throw new Error(
      "SEED_ADMIN_NAME is missing, invalid, or uses a placeholder value"
    );
  }

  const emailSchema = z.string().email();
  if (
    !emailSchema.safeParse(email).success ||
    PLACEHOLDER_EMAIL_DOMAINS.some((domain) => email.endsWith(domain)) ||
    containsToken(email, IDENTITY_PLACEHOLDER_TOKENS)
  ) {
    throw new Error(
      "SEED_ADMIN_EMAIL is missing, invalid, or uses a non-production/placeholder domain"
    );
  }

  if (password.length < 12 || password.length > 128) {
    throw new Error(
      "SEED_ADMIN_PASSWORD must be between 12 and 128 characters"
    );
  }

  if (
    containsToken(password, PASSWORD_WEAK_TOKENS) ||
    /(.)\1{3,}/.test(password)
  ) {
    throw new Error(
      "SEED_ADMIN_PASSWORD is weak or contains a placeholder/repeated pattern"
    );
  }

  const classCount = [
    /[A-Z]/.test(password),
    /[a-z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;

  if (classCount < 3) {
    throw new Error(
      "SEED_ADMIN_PASSWORD must include at least 3 character classes (uppercase, lowercase, digit, symbol)"
    );
  }

  return { name, email, password };
}

export function validateSeedEnvironment(
  envVars: Record<string, string | undefined>,
  argv: string[] = []
): {
  mongodbUri: string;
  databaseName: string;
  maskedTarget: string;
  wardsFilePath: string;
} {
  if (envVars.NODE_ENV !== "production") {
    throw new Error(
      `Production seeding requires NODE_ENV=production (received '${envVars.NODE_ENV ?? "undefined"}')`
    );
  }

  if (
    !argv.includes(PRODUCTION_SEED_CONFIRM_FLAG) ||
    envVars.SEED_PRODUCTION_CONFIRM !== PRODUCTION_SEED_CONFIRM_TOKEN
  ) {
    throw new Error(
      `Explicit confirmation required: pass ${PRODUCTION_SEED_CONFIRM_FLAG} and set SEED_PRODUCTION_CONFIRM=${PRODUCTION_SEED_CONFIRM_TOKEN}`
    );
  }

  const mongodbUri = envVars.MONGODB_URI?.trim() ?? "";
  if (!mongodbUri) {
    throw new Error("MONGODB_URI is required for production seeding");
  }

  const dbName = extractMongoDatabaseName(mongodbUri);
  if (!dbName) {
    throw new Error(
      "Invalid MONGODB_URI: unable to determine target database name"
    );
  }

  if (FORBIDDEN_DB_NAMES.has(dbName.toLowerCase())) {
    throw new Error(
      `Refusing to seed forbidden/non-production database '${dbName}'`
    );
  }

  const wardsFilePath = envVars.SEED_WARDS_FILE?.trim() ?? "";
  if (!wardsFilePath) {
    throw new Error(
      "SEED_WARDS_FILE must be set to an official validated ward GeoJSON JSON file"
    );
  }

  return {
    mongodbUri,
    databaseName: dbName,
    maskedTarget: maskMongoUri(mongodbUri),
    wardsFilePath,
  };
}

const rawWardEntrySchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: z.string().trim().min(2).max(60),
  boundary: z.object({
    type: z.enum(["Polygon", "MultiPolygon"]),
    coordinates: z.unknown(),
  }),
});

export function parseAndValidateSeedWards(rawJson: unknown): ValidatedSeedWard[] {
  const entriesUnknown =
    Array.isArray(rawJson)
      ? rawJson
      : typeof rawJson === "object" &&
          rawJson !== null &&
          "wards" in rawJson &&
          Array.isArray((rawJson as { wards: unknown }).wards)
        ? (rawJson as { wards: unknown[] }).wards
        : null;

  if (!entriesUnknown || entriesUnknown.length === 0) {
    throw new Error(
      "Ward seed payload must be a non-empty array or { wards: [...] }"
    );
  }

  const seenCodes = new Set<string>();
  const validated: ValidatedSeedWard[] = [];

  for (let i = 0; i < entriesUnknown.length; i++) {
    const parsed = rawWardEntrySchema.safeParse(entriesUnknown[i]);
    if (!parsed.success) {
      throw new Error(`Invalid ward entry at index ${i}`);
    }

    const code = parsed.data.code.toUpperCase();
    if (seenCodes.has(code)) {
      throw new Error(`Duplicate ward code '${code}' in SEED_WARDS_FILE`);
    }
    seenCodes.add(code);

    const boundary = parsed.data.boundary as WardCandidate["boundary"];
    if (!isValidWardGeometry(boundary)) {
      throw new Error(`Invalid GeoJSON boundary geometry for ward '${code}'`);
    }

    validated.push({
      name: parsed.data.name,
      code,
      boundary,
    });
  }

  return validated;
}

export function loadAndValidateSeedWardsFile(
  filePath: string,
  cwd = process.cwd()
): ValidatedSeedWard[] {
  const resolved = path.resolve(cwd, filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`SEED_WARDS_FILE not found: ${resolved}`);
  }
  const content = fs.readFileSync(resolved, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error(`SEED_WARDS_FILE is not valid JSON: ${resolved}`);
  }
  return parseAndValidateSeedWards(raw);
}

export async function runProductionSeed(
  deps: ProductionSeedDependencies = {}
): Promise<ProductionSeedResult> {
  const envVars = deps.envVars ?? process.env;
  const argv = deps.argv ?? process.argv.slice(2);
  const cwd = deps.cwd ?? process.cwd();
  const logger = deps.logger ?? ((msg: string) => console.log(msg));

  // Validate environment, credentials, DB target, and ALL GeoJSON wards before touching MongoDB
  const targetEnv = validateSeedEnvironment(envVars, argv);
  const adminInput = validateSeedAdminCredentials(envVars);
  const wards = loadAndValidateSeedWardsFile(targetEnv.wardsFilePath, cwd);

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

  const wardModel: SeedWardModelLike = deps.wardModel ?? Ward;

  logger(`[SeedProduction] Target database: ${targetEnv.maskedTarget}`);

  await connectDatabase(targetEnv.mongodbUri);
  try {
    const connectedDb = getConnectedDbName();
    if (
      !connectedDb ||
      connectedDb !== targetEnv.databaseName ||
      FORBIDDEN_DB_NAMES.has(connectedDb.toLowerCase())
    ) {
      throw new Error(
        `Connected database identity check failed (expected '${targetEnv.databaseName}', got '${connectedDb ?? "unknown"}')`
      );
    }

    // 1. Idempotent Admin creation (never resets existing Admin password or changes non-admin role)
    let adminAction: "created" | "preserved_existing" = "preserved_existing";
    const existingUser = await userModel.findOne({ email: adminInput.email });

    if (existingUser) {
      if (existingUser.role !== "admin") {
        throw new Error(
          `Refusing to seed admin: existing user for target email has role '${existingUser.role}'`
        );
      }
      adminAction = "preserved_existing";
      logger("[SeedProduction] Existing admin account preserved (password untouched)");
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
        logger("[SeedProduction] Initial admin account created");
      } catch (err) {
        if ((err as { code?: number }).code === 11000) {
          const raced = await userModel.findOne({ email: adminInput.email });
          if (raced?.role === "admin") {
            adminAction = "preserved_existing";
            logger("[SeedProduction] Existing admin preserved after concurrent write");
          } else {
            throw new Error(
              "Duplicate key conflict while seeding admin for non-admin account",
              { cause: err }
            );
          }
        } else {
          throw err;
        }
      }
    }

    // 2. Idempotent Ward upsert via $setOnInsert (preserves existing assignedOfficer and fields)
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

    const summary: ProductionSeedResult = {
      maskedTarget: targetEnv.maskedTarget,
      databaseName: connectedDb,
      adminAction,
      wardsInserted,
      wardsPreserved,
      totalWardsProcessed: wards.length,
    };

    logger(
      `[SeedProduction] Completed safely (${summary.maskedTarget}): admin=${summary.adminAction}, wardsInserted=${summary.wardsInserted}, wardsPreserved=${summary.wardsPreserved}`
    );

    return summary;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}

if (typeof require !== "undefined" && require.main === module) {
  runProductionSeed()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        "[SeedProduction] Aborted:",
        err instanceof Error ? err.message : "Unknown seeding error"
      );
      process.exit(1);
    });
}
