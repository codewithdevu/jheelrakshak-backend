import test from "node:test";
import assert from "node:assert/strict";
import { maskMongoUri } from "../config/mongoUri.js";
import {
  ADMIN_ONLY_SEED_CONFIRM_FLAG,
  ADMIN_ONLY_SEED_CONFIRM_TOKEN,
  EXPECTED_PROD_DB_NAME,
  redactAdminSeedSecrets,
  runAdminOnlySeed,
  validateAdminOnlySeedEnvironment,
} from "../scripts/seedAdminOnly.js";
import {
  PRODUCTION_SEED_CONFIRM_FLAG,
  PRODUCTION_SEED_CONFIRM_TOKEN,
  SeedUserModelLike,
  validateSeedEnvironment,
} from "../scripts/seedProduction.js";

function createValidEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    MONGODB_URI:
      "mongodb+srv://produser:SuperSecretPass99@cluster0.example.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority",
    SEED_PRODUCTION_CONFIRM: ADMIN_ONLY_SEED_CONFIRM_TOKEN,
    SEED_ADMIN_NAME: "Municipal Audit Admin",
    SEED_ADMIN_EMAIL: "audit.admin@municipal-lakes.org",
    SEED_ADMIN_PASSWORD: "X9!vK2#mQ8@rT4$zL",
  };
}

function createMockUserStore() {
  const users = new Map<
    string,
    {
      _id: string;
      name: string;
      email: string;
      password: string;
      role: "citizen" | "officer" | "admin";
      isActive: boolean;
    }
  >();

  let findCalls = 0;
  let createCalls = 0;

  const userModel: SeedUserModelLike = {
    async findOne({ email }) {
      findCalls++;
      const u = users.get(email);
      return u ? { _id: u._id, role: u.role, email: u.email } : null;
    },
    async create(doc) {
      createCalls++;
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

  return {
    users,
    userModel,
    counts: () => ({ findCalls, createCalls }),
  };
}

test("1. Rejects non-production NODE_ENV before opening DB connection", async () => {
  for (const nodeEnv of ["test", "development", undefined]) {
    assert.throws(
      () =>
        validateAdminOnlySeedEnvironment(
          {
            ...createValidEnv(),
            NODE_ENV: nodeEnv,
          },
          [ADMIN_ONLY_SEED_CONFIRM_FLAG]
        ),
      /NODE_ENV=production/
    );
  }

  let dbConnected = false;
  const { userModel } = createMockUserStore();
  await assert.rejects(
    () =>
      runAdminOnlySeed({
        envVars: { ...createValidEnv(), NODE_ENV: "development" },
        argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {
          dbConnected = true;
        },
        userModel,
        logger: () => {},
      }),
    /NODE_ENV=production/
  );
  assert.equal(dbConnected, false);
});

test("2. Rejects missing CLI flag or wrong SEED_PRODUCTION_CONFIRM token", () => {
  assert.throws(
    () => validateAdminOnlySeedEnvironment(createValidEnv(), []),
    /Explicit confirmation required/
  );

  assert.throws(
    () =>
      validateAdminOnlySeedEnvironment(createValidEnv(), [
        PRODUCTION_SEED_CONFIRM_FLAG,
      ]),
    /Explicit confirmation required/
  );

  assert.throws(
    () =>
      validateAdminOnlySeedEnvironment(
        {
          ...createValidEnv(),
          SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
        },
        [ADMIN_ONLY_SEED_CONFIRM_FLAG]
      ),
    /Explicit confirmation required/
  );
});

test("3. Enforces exact jheelrakshak_prod database target in MONGODB_URI", () => {
  for (const badUri of [
    "",
    "mongodb+srv://u:<password>@c.mongodb.net/jheelrakshak_prod",
    "mongodb+srv://u:p@c.mongodb.net/",
    "mongodb+srv://u:p@c.mongodb.net/jheelrakshak",
    "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_test",
    "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_staging",
    "mongodb+srv://u:p@c.mongodb.net/admin",
  ]) {
    assert.throws(
      () =>
        validateAdminOnlySeedEnvironment(
          {
            ...createValidEnv(),
            MONGODB_URI: badUri,
          },
          [ADMIN_ONLY_SEED_CONFIRM_FLAG]
        ),
      /MONGODB_URI|jheelrakshak_prod/
    );
  }

  const ok = validateAdminOnlySeedEnvironment(createValidEnv(), [
    ADMIN_ONLY_SEED_CONFIRM_FLAG,
  ]);
  assert.equal(ok.databaseName, EXPECTED_PROD_DB_NAME);
  assert.equal(ok.maskedTarget, maskMongoUri(createValidEnv().MONGODB_URI!));
});

test("4. Enforces existing strong Admin credential validation before DB connection", async () => {
  let dbConnected = false;
  const { userModel } = createMockUserStore();

  for (const badPassword of [
    "Short1!",
    "lessThan12!",
    "ChangeMe!123456",
    "JheelRakshak@2026!",
    "Aaaa1111!@#xyz",
    "alllowercase123456",
  ]) {
    await assert.rejects(
      () =>
        runAdminOnlySeed({
          envVars: { ...createValidEnv(), SEED_ADMIN_PASSWORD: badPassword },
          argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
          connectDatabase: async () => {
            dbConnected = true;
          },
          userModel,
          logger: () => {},
        }),
      /SEED_ADMIN_PASSWORD/
    );
  }

  await assert.rejects(
    () =>
      runAdminOnlySeed({
        envVars: {
          ...createValidEnv(),
          SEED_ADMIN_EMAIL: "admin@example.com",
        },
        argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {
          dbConnected = true;
        },
        userModel,
        logger: () => {},
      }),
    /SEED_ADMIN_EMAIL/
  );

  assert.equal(dbConnected, false);
});

test("5. Aborts if connected database name mismatches jheelrakshak_prod and still disconnects", async () => {
  const { userModel, counts } = createMockUserStore();
  let disconnected = false;

  await assert.rejects(
    () =>
      runAdminOnlySeed({
        envVars: createValidEnv(),
        argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {},
        disconnectDatabase: async () => {
          disconnected = true;
        },
        getConnectedDbName: () => "jheelrakshak_test",
        userModel,
        logger: () => {},
      }),
    /Connected database identity check failed/
  );

  assert.equal(disconnected, true);
  assert.deepEqual(counts(), { findCalls: 0, createCalls: 0 });
});

test("6. Creates one active Admin account without requiring wards and preserves idempotency", async () => {
  const { users, userModel, counts } = createMockUserStore();
  const logs: string[] = [];
  let disconnects = 0;

  const first = await runAdminOnlySeed({
    envVars: createValidEnv(),
    argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {
      disconnects++;
    },
    getConnectedDbName: () => EXPECTED_PROD_DB_NAME,
    userModel,
    logger: (m) => logs.push(m),
  });

  assert.equal(first.databaseName, EXPECTED_PROD_DB_NAME);
  assert.equal(first.adminAction, "created");
  assert.equal(users.size, 1);
  assert.equal(disconnects, 1);

  const created = users.get("audit.admin@municipal-lakes.org");
  assert.ok(created);
  assert.equal(created.role, "admin");
  assert.equal(created.isActive, true);
  assert.equal(created.name, "Municipal Audit Admin");

  // Simulate persisted hashed password, then run a second time
  created.password = "$2b$12$PersistedHashedPasswordMustStayIntact";

  const second = await runAdminOnlySeed({
    envVars: createValidEnv(),
    argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {
      disconnects++;
    },
    getConnectedDbName: () => EXPECTED_PROD_DB_NAME,
    userModel,
    logger: (m) => logs.push(m),
  });

  assert.equal(second.adminAction, "preserved_existing");
  assert.equal(disconnects, 2);
  assert.deepEqual(counts(), { findCalls: 2, createCalls: 1 });
  assert.equal(
    users.get("audit.admin@municipal-lakes.org")?.password,
    "$2b$12$PersistedHashedPasswordMustStayIntact"
  );

  // Never log raw URI credentials or plaintext admin password
  const joined = logs.join("\n");
  assert.equal(joined.includes("SuperSecretPass99"), false);
  assert.equal(joined.includes("produser"), false);
  assert.equal(joined.includes(createValidEnv().SEED_ADMIN_PASSWORD!), false);
});

test("7. Refuses to overwrite or promote an existing non-admin account", async () => {
  const { users, userModel, counts } = createMockUserStore();
  users.set("audit.admin@municipal-lakes.org", {
    _id: "citizen-42",
    name: "Existing Citizen",
    email: "audit.admin@municipal-lakes.org",
    password: "$2b$12$CitizenHash",
    role: "citizen",
    isActive: true,
  });

  let disconnected = false;
  await assert.rejects(
    () =>
      runAdminOnlySeed({
        envVars: createValidEnv(),
        argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
        connectDatabase: async () => {},
        disconnectDatabase: async () => {
          disconnected = true;
        },
        getConnectedDbName: () => EXPECTED_PROD_DB_NAME,
        userModel,
        logger: () => {},
      }),
    /Refusing to provision admin: existing user/
  );

  assert.equal(disconnected, true);
  assert.equal(users.get("audit.admin@municipal-lakes.org")?.role, "citizen");
  assert.deepEqual(counts(), { findCalls: 1, createCalls: 0 });
});

test("8. Handles concurrent E11000 race safely and redacts secrets in errors", async () => {
  let findCalls = 0;
  const racingAdminModel: SeedUserModelLike = {
    async findOne({ email }) {
      findCalls++;
      if (findCalls === 1) return null;
      return { _id: "raced-admin-1", role: "admin", email };
    },
    async create() {
      const err = new Error("E11000 duplicate key") as Error & { code?: number };
      err.code = 11000;
      throw err;
    },
  };

  const raceRes = await runAdminOnlySeed({
    envVars: createValidEnv(),
    argv: [ADMIN_ONLY_SEED_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => EXPECTED_PROD_DB_NAME,
    userModel: racingAdminModel,
    logger: () => {},
  });
  assert.equal(raceRes.adminAction, "preserved_existing");

  const redacted = redactAdminSeedSecrets(
    "Failed connecting to mongodb+srv://u:TopSecretPass@cluster0.mongodb.net/jheelrakshak_prod with AdminSecret#99!",
    ["TopSecretPass", "AdminSecret#99!"]
  );
  assert.equal(redacted.includes("TopSecretPass"), false);
  assert.equal(redacted.includes("AdminSecret#99!"), false);
  assert.equal(redacted.includes("[redacted-mongodb-uri]"), true);
});

test("9. Existing seedProduction validation remains completely unchanged", () => {
  assert.throws(
    () =>
      validateSeedEnvironment(
        {
          NODE_ENV: "production",
          MONGODB_URI: "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_prod",
          SEED_PRODUCTION_CONFIRM: PRODUCTION_SEED_CONFIRM_TOKEN,
        },
        [PRODUCTION_SEED_CONFIRM_FLAG]
      ),
    /SEED_WARDS_FILE/
  );
});

test("10. Accepts quoted MONGODB_URI, special userinfo chars, and single trailing slash while rejecting wrong DB, unbalanced quotes, and multi-segment paths", () => {
  for (const validUri of [
    '"mongodb+srv://produser:p?a/s@word@cluster0.example.mongodb.net/jheelrakshak_prod?retryWrites=true"',
    "'mongodb+srv://produser:SuperSecret@cluster0.example.mongodb.net/jheelrakshak_prod/?retryWrites=true'",
    "mongodb://produser:p%40ss@host1.mongodb.net:27017,host2.mongodb.net:27017/jheelrakshak_prod?replicaSet=rs0",
  ]) {
    const ok = validateAdminOnlySeedEnvironment(
      {
        ...createValidEnv(),
        MONGODB_URI: validUri,
      },
      [ADMIN_ONLY_SEED_CONFIRM_FLAG]
    );
    assert.equal(ok.databaseName, EXPECTED_PROD_DB_NAME);
    assert.equal(ok.maskedTarget.endsWith("/jheelrakshak_prod"), true);
    assert.equal(ok.maskedTarget.includes("produser"), false);
    assert.equal(ok.maskedTarget.includes("SuperSecret"), false);
    assert.equal(ok.maskedTarget.includes("p?a/s@word"), false);
    assert.equal(ok.mongodbUri.startsWith('"'), false);
    assert.equal(ok.mongodbUri.startsWith("'"), false);
  }

  for (const badUri of [
    '"mongodb+srv://produser:Secret@cluster0.example.mongodb.net/jheelrakshak_prod',
    '"mongodb+srv://produser:Secret@cluster0.example.mongodb.net/jheelrakshak_test"',
    "mongodb+srv://produser:Secret@cluster0.example.mongodb.net/jheelrakshak_prod/extra",
    "mongodb+srv://produser:Secret@cluster0.example.mongodb.net/?retryWrites=true",
    "https://cluster0.example.mongodb.net/jheelrakshak_prod",
    "mongodb+srv://host1:27017/wrong_db?next=@evil/jheelrakshak_prod",
  ]) {
    assert.throws(
      () =>
        validateAdminOnlySeedEnvironment(
          {
            ...createValidEnv(),
            MONGODB_URI: badUri,
          },
          [ADMIN_ONLY_SEED_CONFIRM_FLAG]
        ),
      /MONGODB_URI|jheelrakshak_prod/
    );
  }
});
