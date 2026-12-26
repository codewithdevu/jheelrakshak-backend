import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertNoDemoOrTestWardCodes,
  runWardImport,
  validateWardImportEnvironment,
  WARD_IMPORT_CONFIRM_FLAG,
  WARD_IMPORT_CONFIRM_TOKEN,
  WARD_IMPORT_DRY_RUN_FLAG,
  type WardImportModelLike,
} from "../scripts/importWards.js";

const VALID_OFFICIAL_POLY = {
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

const tempFiles: string[] = [];

function writeTempFile(payload: unknown): string {
  const filePath = path.join(
    os.tmpdir(),
    `jr-ward-import-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
  tempFiles.push(filePath);
  return filePath;
}

function makeEnv(wardsFilePath: string): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    MONGODB_URI:
      "mongodb+srv://produser:VerySecretPass99@cluster0.example.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority",
    WARD_IMPORT_CONFIRM: WARD_IMPORT_CONFIRM_TOKEN,
    SEED_WARDS_FILE: wardsFilePath,
  };
}

function makeWardStore() {
  const wards = new Map<
    string,
    {
      _id: string;
      name: string;
      code: string;
      boundary: unknown;
      assignedOfficer: string | null;
      isActive: boolean;
      isDemo: boolean;
    }
  >();
  let indexEnsureCalls = 0;

  const wardModel: WardImportModelLike = {
    async findOne({ code }) {
      const w = wards.get(code);
      return w ? { _id: w._id, code: w.code } : null;
    },
    async updateOne(filter, update) {
      if (wards.has(filter.code)) {
        return { upsertedCount: 0, matchedCount: 1 };
      }
      wards.set(filter.code, {
        _id: `ward-${wards.size + 1}`,
        ...update.$setOnInsert,
      });
      return { upsertedCount: 1, matchedCount: 0 };
    },
    async ensureGeoIndex() {
      indexEnsureCalls++;
      return "boundary_2dsphere";
    },
  };

  return {
    wards,
    wardModel,
    getIndexEnsureCalls: () => indexEnsureCalls,
  };
}

test.afterEach(() => {
  while (tempFiles.length > 0) {
    const f = tempFiles.pop();
    if (f && fs.existsSync(f)) {
      fs.unlinkSync(f);
    }
  }
});

test("1. Rejects non-production env, missing confirmation, and non-prod DB names", () => {
  const file = writeTempFile([
    { name: "Ward 1", code: "UMC-01", boundary: VALID_OFFICIAL_POLY },
  ]);

  assert.throws(
    () =>
      validateWardImportEnvironment(
        { ...makeEnv(file), NODE_ENV: "development" },
        [WARD_IMPORT_CONFIRM_FLAG]
      ),
    /NODE_ENV=production/
  );

  assert.throws(
    () => validateWardImportEnvironment(makeEnv(file), []),
    /Explicit confirmation required/
  );

  assert.throws(
    () =>
      validateWardImportEnvironment(
        {
          ...makeEnv(file),
          MONGODB_URI: "mongodb+srv://u:p@c.mongodb.net/jheelrakshak_test",
        },
        [WARD_IMPORT_CONFIRM_FLAG]
      ),
    /jheelrakshak_prod/
  );
});

test("2. Rejects DEMO- and TEST- ward codes and invalid GeoJSON before connecting to DB", async () => {
  assert.throws(
    () =>
      assertNoDemoOrTestWardCodes([
        { name: "Pichola Demo", code: "DEMO-PICHOLA", boundary: VALID_OFFICIAL_POLY },
      ]),
    /demo\/test ward code/i
  );

  assert.throws(
    () =>
      assertNoDemoOrTestWardCodes([
        { name: "Chinpola Test", code: "TEST-CHINPOLA", boundary: VALID_OFFICIAL_POLY },
      ]),
    /demo\/test ward code/i
  );

  const demoFile = writeTempFile([
    { name: "Pichola Demo", code: "DEMO-PICHOLA", boundary: VALID_OFFICIAL_POLY },
  ]);
  let connected = false;
  await assert.rejects(
    () =>
      runWardImport({
        envVars: makeEnv(demoFile),
        argv: [WARD_IMPORT_CONFIRM_FLAG],
        connectDatabase: async () => {
          connected = true;
        },
        disconnectDatabase: async () => {},
        getConnectedDbName: () => "jheelrakshak_prod",
        logger: () => {},
      }),
    /demo\/test ward code/i
  );
  assert.equal(connected, false);

  const badGeoFile = writeTempFile([
    {
      name: "Unclosed",
      code: "UMC-BAD",
      boundary: {
        type: "Polygon",
        coordinates: [
          [
            [73.68, 24.58],
            [73.69, 24.58],
            [73.69, 24.59],
          ],
        ],
      },
    },
  ]);
  await assert.rejects(
    () =>
      runWardImport({
        envVars: makeEnv(badGeoFile),
        argv: [WARD_IMPORT_CONFIRM_FLAG],
        connectDatabase: async () => {
          connected = true;
        },
        disconnectDatabase: async () => {},
        getConnectedDbName: () => "jheelrakshak_prod",
        logger: () => {},
      }),
    /Invalid GeoJSON/
  );
  assert.equal(connected, false);

  const dupCodeFile = writeTempFile([
    { name: "Ward 1", code: "umc-01", boundary: VALID_OFFICIAL_POLY },
    { name: "Ward 1 Dup", code: "UMC-01", boundary: VALID_OFFICIAL_POLY },
  ]);
  await assert.rejects(
    () =>
      runWardImport({
        envVars: makeEnv(dupCodeFile),
        argv: [WARD_IMPORT_CONFIRM_FLAG],
        connectDatabase: async () => {
          connected = true;
        },
        disconnectDatabase: async () => {},
        getConnectedDbName: () => "jheelrakshak_prod",
        logger: () => {},
      }),
    /Duplicate ward code/
  );
  assert.equal(connected, false);
});

test("3. Dry-run validates official wards with zero database writes", async () => {
  const file = writeTempFile([
    { name: "Official Ward 1", code: "UMC-01", boundary: VALID_OFFICIAL_POLY },
  ]);
  let connected = false;
  const result = await runWardImport({
    envVars: { ...makeEnv(file), WARD_IMPORT_CONFIRM: undefined },
    argv: [WARD_IMPORT_DRY_RUN_FLAG],
    connectDatabase: async () => {
      connected = true;
    },
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    logger: () => {},
  });

  assert.equal(connected, false);
  assert.equal(result.dryRun, true);
  assert.equal(result.totalWardsProcessed, 1);
  assert.equal(result.wardsInserted, 0);
});

test("4. Ensures 2dsphere index non-destructively, preserves existing assignedOfficer, and is idempotent", async () => {
  const file = writeTempFile([
    { name: "Official Ward 1", code: "umc-01", boundary: VALID_OFFICIAL_POLY },
    { name: "Official Ward 2", code: "umc-02", boundary: VALID_OFFICIAL_POLY },
  ]);
  const store = makeWardStore();
  store.wards.set("UMC-01", {
    _id: "existing-w1",
    name: "Official Ward 1",
    code: "UMC-01",
    boundary: VALID_OFFICIAL_POLY,
    assignedOfficer: "officer-existing-42",
    isActive: true,
    isDemo: false,
  });

  const logs: string[] = [];
  const run1 = await runWardImport({
    envVars: makeEnv(file),
    argv: [WARD_IMPORT_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    wardModel: store.wardModel,
    logger: (m) => logs.push(m),
  });

  assert.equal(run1.indexEnsured, true);
  assert.equal(store.getIndexEnsureCalls(), 1);
  assert.equal(run1.wardsInserted, 1);
  assert.equal(run1.wardsPreserved, 1);
  assert.equal(store.wards.get("UMC-01")?.assignedOfficer, "officer-existing-42");
  assert.equal(store.wards.get("UMC-02")?.isDemo, false);
  assert.equal(store.wards.get("UMC-02")?.isActive, true);
  assert.equal(logs.join("\n").includes("VerySecretPass99"), false);

  const run2 = await runWardImport({
    envVars: makeEnv(file),
    argv: [WARD_IMPORT_CONFIRM_FLAG],
    connectDatabase: async () => {},
    disconnectDatabase: async () => {},
    getConnectedDbName: () => "jheelrakshak_prod",
    wardModel: store.wardModel,
    logger: () => {},
  });

  assert.equal(run2.wardsInserted, 0);
  assert.equal(run2.wardsPreserved, 2);
  assert.equal(store.wards.size, 2);
});
