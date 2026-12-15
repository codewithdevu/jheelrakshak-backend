import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskMongoUri } from "../config/mongoUri.js";
import {
  PRODUCTION_SEED_CONFIRM_FLAG,
  PRODUCTION_SEED_CONFIRM_TOKEN,
  parseAndValidateSeedWards,
  runProductionSeed,
  SeedUserModelLike,
  SeedWardModelLike,
  validateSeedAdminCredentials,
  validateSeedEnvironment,
} from "../scripts/seedProduction.js";

const VALID_TEST_POLYGON = {
  type: "Polygon" as const,
  coordinates: [
    [
      [73.68, 24.58],
      [73.69, 24.58],
      [73.69, 24.59],
      [73.68, 24.59],
      [73.68, 24.58],
    ],
  ],
};

const VALID_TEST_MULTIPOLYGON = {
  type: "MultiPolygon" as const,
  coordinates: [
    [
      [
        [73.70, 24.57],
        [73.71, 24.57],
        [73.71, 24.58],
        [73.70, 24.58],
        [73.70, 24.57],
      ],
    ],
  ],
};

const tempFiles: string[] = [];

function writeTempWardsFile(payload: unknown): string {
  const filePath = path.join(
    os.tmpdir(),
    `jr-seed-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
  tempFiles.push(filePath);
  return filePath;
}

function createValidEnv(wardsFilePath: string): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    MONGODB_URI:
      "mongodb+srv://produser:SuperSecretPass99@cluster0.example.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority",
    SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
    SEED_ADMIN_NAME: "Municipal Control Admin",
    SEED_ADMIN_EMAIL: "control.admin@municipal-lakes.org",
    SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
    SEED_WARDS_FILE: wardsFilePath,
  };
}

function createMockStores() {
  const users = new Map<
    string,
    { _id: string; name: string; email: string; password: string; role: "citizen" | "officer" | "admin"; isActive: boolean }
  >();
  const wards = new Map<
    string,
    {
      name: string;
      code: string;
      boundary: unknown;
      assignedOfficer: string | null;
      isActive: boolean;
      isDemo: boolean;
    }
  >();

  const userModel: SeedUserModelLike = {
    async findOne({ email }) {
      const u = users.get(email);
      return u ? { _id: u._id, role: u.role, email: u.email } : null;
    },
    async create(doc) {
      if (users.has(doc.email)) {
        const err = new Error("Duplicate key") as Error & { code?: number };
        err.code = 11000;
        throw err;
      }
      const saved = {
        _id: `admin-${users.size + 1}`,
        ...doc,
      };
      users.set(doc.email, saved);
      return { _id: saved._id, role: saved.role, email: saved.email };
    },
  };

  const wardModel: SeedWardModelLike = {
    async updateOne(filter, update) {
      if (wards.has(filter.code)) {
        return { upsertedCount: 0, matchedCount: 1 };
      }
      wards.set(filter.code, {
        ...update.$setOnInsert,
      });
      return { upsertedCount: 1, matchedCount: 0 };
    },
  };

  return { users, wards, userModel, wardModel };
}

test.afterEach(() => {
  while (tempFiles.length > 0) {
    const f = tempFiles.pop();
    if (f && fs.existsSync(f)) {
      fs.unlinkSync(f);
    }
  }
});

test("1. Missing or invalid admin credentials are rejected fail-fast", () => {
  assert.throws(
    () =>
      validateSeedAdminCredentials({
        SEED_ADMIN_NAME: "",
        SEED_ADMIN_EMAIL: "control@municipal.org",
        SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
      }),
    /SEED_ADMIN_NAME/
  );

  assert.throws(
    () =>
      validateSeedAdminCredentials({
        SEED_ADMIN_NAME: "Municipal Admin",
        SEED_ADMIN_EMAIL: "admin@example.com",
        SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
      }),
    /SEED_ADMIN_EMAIL/
  );

  assert.throws(
    () =>
      validateSeedAdminCredentials({
        SEED_ADMIN_NAME: "Municipal Admin",
        SEED_ADMIN_EMAIL: "control@municipal.org",
        SEED_ADMIN_PASSWORD: "Short1!",
      }),
    /between 12 and 128/
  );
});

test("2. Weak or placeholder admin passwords are rejected", () => {
  for (const badPassword of [
    "ChangeMe!123456",
    "Admin123456789!",
    "my_password_is_long_123",
    "alllowercaseletters12",
    "Aaaa1111!@#xyz",
  ]) {
    assert.throws(
      () =>
        validateSeedAdminCredentials({
          SEED_ADMIN_NAME: "Municipal Admin",
          SEED_ADMIN_EMAIL: "control@municipal.org",
          SEED_ADMIN_PASSWORD: badPassword,
        }),
      /weak|character classes|repeated/i
    );
  }
});

test("3. Invalid GeoJSON ward geometry is rejected before any database writes", async () => {
  assert.throws(
    () =>
      parseAndValidateSeedWards([
        {
          name: "Unclosed Ward",
          code: "W-BAD-1",
          boundary: {
            type: "Polygon",
            coordinates: [
              [
                [73.68, 24.58],
                [73.69, 24.58],
                [73.69, 24.59],
                [73.68, 24.59],
              ],
            ],
          },
        },
      ]),
    /Invalid GeoJSON/
  );

  const badFile = writeTempWardsFile([
    {
      name: "Bad Lat Ward",
      code: "W-BAD-2",
      boundary: {
        type: "Polygon",
        coordinates: [
          [
            [73.68, 124.58],
            [73.69, 24.58],
            [73.69, 24.59],
            [73.68, 24.58],
          ],
        ],
      },
    },
  ]);

  let dbConnected = false;
  const { userModel, wardModel } = createMockStores();
  await assert.rejects(
    () =>
      runProductionSeed({
        envVars: createValidEnv(badFile),
        argv: [PRODUCTION_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {
          dbConnected = true;
        },
        disconnectDatabase: async () => {},
        getConnectedDbName: () => "jheelrakshak_prod",
        userModel,
        wardModel,
        logger: () => {},
      }),
    /Invalid GeoJSON/
  );
  assert.equal(dbConnected, false);
});

test("4. Wrong environment, missing confirmation, or forbidden DB (jheelrakshak / jheelrakshak_test) is rejected and URI is masked", () => {
  for (const nodeEnv of ["test", "development", undefined]) {
    assert.throws(
      () =>
        validateSeedEnvironment(
          {
            NODE_ENV: nodeEnv,
            MONGODB_URI: "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_prod",
            SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
            SEED_WARDS_FILE: "wards.json",
          },
          [PRODUCTION_SEED_CONFIRM_FLAG]
        ),
      /NODE_ENV=production/
    );
  }

  assert.throws(
    () =>
      validateSeedEnvironment(
        {
          NODE_ENV: "production",
          MONGODB_URI: "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_prod",
          SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
          SEED_WARDS_FILE: "wards.json",
        },
        []
      ),
    /Explicit confirmation required/
  );

  for (const forbiddenDb of ["jheelrakshak", "jheelrakshak_test"]) {
    assert.throws(
      () =>
        validateSeedEnvironment(
          {
            NODE_ENV: "production",
            MONGODB_URI: `mongodb+srv://u:p@c.mongodb.net/${forbiddenDb}`,
            SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
            SEED_WARDS_FILE: "wards.json",
          },
          [PRODUCTION_SEED_CONFIRM_FLAG]
        ),
      /forbidden\/non-production database/
    );
  }

  const masked = maskMongoUri(
    "mongodb+srv://secretuser:SuperSecretPassword@prodcluster.abc12.mongodb.net/jheelrakshak_prod?retryWrites=true"
  );
  assert.equal(masked.includes("secretuser"), false);
  assert.equal(masked.includes("SuperSecretPassword"), false);
  assert.equal(masked.endsWith("/jheelrakshak_prod"), true);
});

test("5. Existing Admin password is never reset and non-admin user role is never silently changed", async () => {
  const wardsFile = writeTempWardsFile([
    { name: "Ward A", code: "PROD-W1", boundary: VALID_TEST_POLYGON },
  ]);
  const envVars = createValidEnv(wardsFile);
  const { users, userModel, wardModel } = createMockStores();

  // Case A: Existing admin preserves original password
  users.set("control.admin@municipal-lakes.org", {
    _id: "existing-admin-1",
    name: "Original Admin",
    email: "control.admin@municipal-lakes.org",
    password: "$2b$12$OriginalHashedPasswordNeverOverwritten",
    role: "admin",
    isActive: true,
  });

  const res = await runProductionSeed({
    envVars,
    argv: [PRODUCTION_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    userModel,
    wardModel,
    logger: () => {},
  });

  assert.equal(res.adminAction, "preserved_existing");
  assert.equal(
    users.get("control.admin@municipal-lakes.org")?.password,
    "$2b$12$OriginalHashedPasswordNeverOverwritten"
  );

  // Case B: Existing citizen with target email cannot be promoted silently
  users.set("control.admin@municipal-lakes.org", {
    _id: "citizen-1",
    name: "Regular Citizen",
    email: "control.admin@municipal-lakes.org",
    password: "$2b$12$CitizenHash",
    role: "citizen",
    isActive: true,
  });

  await assert.rejects(
    () =>
      runProductionSeed({
        envVars,
        argv: [PRODUCTION_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {},
        disconnectDatabase: async () => {},
        getConnectedDbName: () => "jheelrakshak_prod",
        userModel,
        wardModel,
        logger: () => {},
      }),
    /Refusing to seed admin: existing user/
  );
  assert.equal(users.get("control.admin@municipal-lakes.org")?.role, "citizen");
});

test("6. Existing Ward assignedOfficer is preserved, duplicate Admin prevented, and repeated seeding is idempotent", async () => {
  const wardsFile = writeTempWardsFile([
    { name: "Pichola Official", code: "udaipur-01", boundary: VALID_TEST_POLYGON },
    { name: "Fateh Sagar Official", code: "udaipur-02", boundary: VALID_TEST_MULTIPOLYGON },
  ]);
  const envVars = createValidEnv(wardsFile);
  const { users, wards, userModel, wardModel } = createMockStores();

  // Pre-seed one existing ward with an assigned officer
  wards.set("UDAIPUR-01", {
    name: "Pichola Official",
    code: "UDAIPUR-01",
    boundary: VALID_TEST_POLYGON,
    assignedOfficer: "officer-object-id-99",
    isActive: true,
    isDemo: false,
  });

  const logs: string[] = [];
  const firstRun = await runProductionSeed({
    envVars,
    argv: [PRODUCTION_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    userModel,
    wardModel,
    logger: (m) => logs.push(m),
  });

  assert.equal(firstRun.adminAction, "created");
  assert.equal(firstRun.wardsInserted, 1);
  assert.equal(firstRun.wardsPreserved, 1);
  assert.equal(wards.get("UDAIPUR-01")?.assignedOfficer, "officer-object-id-99");
  assert.equal(wards.get("UDAIPUR-02")?.isDemo, false);
  assert.equal(wards.get("UDAIPUR-02")?.assignedOfficer, null);
  assert.equal(users.size, 1);

  // Repeat run must be completely idempotent
  const secondRun = await runProductionSeed({
    envVars,
    argv: [PRODUCTION_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    userModel,
    wardModel,
    logger: (m) => logs.push(m),
  });

  assert.equal(secondRun.adminAction, "preserved_existing");
  assert.equal(secondRun.wardsInserted, 0);
  assert.equal(secondRun.wardsPreserved, 2);
  assert.equal(wards.get("UDAIPUR-01")?.assignedOfficer, "officer-object-id-99");
  assert.equal(users.size, 1);

  // Verify no logs leak password or raw URI credentials
  const joinedLogs = logs.join("\n");
  assert.equal(joinedLogs.includes("SuperSecretPass99"), false);
  assert.equal(joinedLogs.includes(envVars.SEED_ADMIN_PASSWORD!), false);
});

test("7. Concurrent 11000 duplicate key conflict preserves existing Admin cleanly without duplication", async () => {
  const wardsFile = writeTempWardsFile([
    { name: "Pichola Official", code: "udaipur-01", boundary: VALID_TEST_POLYGON },
  ]);
  const envVars = createValidEnv(wardsFile);
  const { wards, wardModel } = createMockStores();

  let findCalls = 0;
  const racingUserModel: SeedUserModelLike = {
    async findOne({ email }) {
      findCalls++;
      if (findCalls === 1) return null;
      return { _id: "raced-admin-id", role: "admin", email };
    },
    async create() {
      const err = new Error("E11000 duplicate key") as Error & { code?: number };
      err.code = 11000;
      throw err;
    },
  };

  const result = await runProductionSeed({
    envVars,
    argv: [PRODUCTION_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    userModel: racingUserModel,
    wardModel,
    logger: () => {},
  });

  assert.equal(result.adminAction, "preserved_existing");
  assert.equal(wards.get("UDAIPUR-01")?.isDemo, false);
});

test("8. Legitimate JheelRakshak admin name and email domain are accepted while placeholders remain rejected", async () => {
  const accepted = validateSeedAdminCredentials({
    SEED_ADMIN_NAME: "JheelRakshak Admin",
    SEED_ADMIN_EMAIL: "admin@jheelrakshak.org",
    SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
  });
  assert.equal(accepted.name, "JheelRakshak Admin");
  assert.equal(accepted.email, "admin@jheelrakshak.org");

  for (const badName of ["", "   ", "Default Admin", "Placeholder Admin", "your_name"]) {
    assert.throws(
      () =>
        validateSeedAdminCredentials({
          SEED_ADMIN_NAME: badName,
          SEED_ADMIN_EMAIL: "admin@jheelrakshak.org",
          SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
        }),
      /SEED_ADMIN_NAME/
    );
  }

  for (const badEmail of [
    "",
    "admin@example.com",
    "admin@your-municipal-domain.org",
    "placeholder@jheelrakshak.org",
    "changeme@jheelrakshak.org",
  ]) {
    assert.throws(
      () =>
        validateSeedAdminCredentials({
          SEED_ADMIN_NAME: "JheelRakshak Admin",
          SEED_ADMIN_EMAIL: badEmail,
          SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
        }),
      /SEED_ADMIN_EMAIL/
    );
  }

  for (const weakPass of ["JheelRakshak@2026!", "replace_with_Strong1!"]) {
    assert.throws(
      () =>
        validateSeedAdminCredentials({
          SEED_ADMIN_NAME: "JheelRakshak Admin",
          SEED_ADMIN_EMAIL: "admin@jheelrakshak.org",
          SEED_ADMIN_PASSWORD: weakPass,
        }),
      /SEED_ADMIN_PASSWORD/
    );
  }

  const wardsFile = writeTempWardsFile([
    { name: "Pichola Official", code: "udaipur-01", boundary: VALID_TEST_POLYGON },
  ]);
  const envVars = {
    ...createValidEnv(wardsFile),
    SEED_ADMIN_NAME: "JheelRakshak Admin",
    SEED_ADMIN_EMAIL: "admin@jheelrakshak.org",
  };
  const { users, userModel, wardModel } = createMockStores();

  const seeded = await runProductionSeed({
    envVars,
    argv: [PRODUCTION_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    userModel,
    wardModel,
    logger: () => {},
  });

  assert.equal(seeded.adminAction, "created");
  assert.equal(users.get("admin@jheelrakshak.org")?.name, "JheelRakshak Admin");
  assert.equal(users.get("admin@jheelrakshak.org")?.role, "admin");
});
