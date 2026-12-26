import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { v2 as cloudinary } from "cloudinary";
import { env } from "../config/env.js";
import { closeRedisConnections } from "../config/redis.js";
import { createWard } from "../controllers/adminController.js";
import {
  resolveComplaint,
  updateComplaintStatus,
} from "../controllers/complaintController.js";
import { Ward } from "../models/Ward.js";
import { complaintEventBus } from "../services/eventEmitter.js";
import {
  isWithinUdaipurJurisdiction,
  resolveManualReviewClassification,
} from "../services/jurisdiction.js";
import { lookupWardRouting } from "../services/wardLookupService.js";
import { Complaint } from "../models/Complaint.js";
import { User } from "../models/User.js";
import { Notification } from "../models/Notification.js";
import { processComplaintJob } from "../workers/complaintWorker.js";

const VALID_UDAIPUR_POLYGON = {
  type: "Polygon" as const,
  coordinates: [
    [
      [73.67, 24.57],
      [73.71, 24.57],
      [73.71, 24.61],
      [73.67, 24.61],
      [73.67, 24.57],
    ],
  ],
};

function stubMethod<T extends object, K extends keyof T>(
  obj: T,
  key: K,
  replacement: T[K]
): () => void {
  const original = obj[key];
  Object.defineProperty(obj, key, {
    value: replacement,
    writable: true,
    configurable: true,
  });
  return () => {
    Object.defineProperty(obj, key, {
      value: original,
      writable: true,
      configurable: true,
    });
  };
}

test("1. isWithinUdaipurJurisdiction flags Jaipur outside and Udaipur inside", () => {
  // Live complaint JR-20261226-83E04A7E coordinates (Jaipur)
  assert.equal(isWithinUdaipurJurisdiction(26.9044, 75.8323), false);
  // Udaipur center & Lake Pichola
  assert.equal(isWithinUdaipurJurisdiction(24.5854, 73.7125), true);
  assert.equal(isWithinUdaipurJurisdiction(24.599, 73.681), true);
  // Invalid values
  assert.equal(isWithinUdaipurJurisdiction(NaN, 73.7125), false);
  assert.equal(isWithinUdaipurJurisdiction(73.7125, 24.5854), false);
});

test("2. resolveManualReviewClassification distinguishes all operational failure modes", () => {
  assert.equal(
    resolveManualReviewClassification({
      lookupFailed: true,
      hasConfiguredWards: true,
      hasActiveWards: true,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction: false,
      hasValidOfficer: false,
    }).code,
    "ward_lookup_error"
  );

  assert.equal(
    resolveManualReviewClassification({
      hasConfiguredWards: false,
      hasActiveWards: false,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction: true,
      hasValidOfficer: false,
    }).code,
    "outside_jurisdiction"
  );

  assert.equal(
    resolveManualReviewClassification({
      hasConfiguredWards: false,
      hasActiveWards: false,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction: false,
      hasValidOfficer: false,
    }).code,
    "no_wards_configured"
  );

  assert.equal(
    resolveManualReviewClassification({
      hasConfiguredWards: true,
      hasActiveWards: false,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction: false,
      hasValidOfficer: false,
    }).code,
    "all_wards_inactive"
  );

  assert.equal(
    resolveManualReviewClassification({
      hasConfiguredWards: true,
      hasActiveWards: true,
      matchedWard: true,
      isDemoFallback: true,
      isOutsideJurisdiction: false,
      hasValidOfficer: false,
    }).code,
    "demo_fallback"
  );

  assert.equal(
    resolveManualReviewClassification({
      hasConfiguredWards: true,
      hasActiveWards: true,
      matchedWard: true,
      isDemoFallback: false,
      isOutsideJurisdiction: false,
      hasValidOfficer: false,
    }).code,
    "no_assigned_officer"
  );
});

test("3. lookupWardRouting flags Jaipur as outside jurisdiction and never assigns Udaipur ward", async () => {
  const restoreFind = stubMethod(
    Ward,
    "find",
    (() => ({
      lean: async () => [
        {
          _id: new mongoose.Types.ObjectId(),
          name: "Lake Pichola Ward",
          code: "UMC-01",
          boundary: VALID_UDAIPUR_POLYGON,
          assignedOfficer: new mongoose.Types.ObjectId(),
          isActive: true,
          isDemo: false,
        },
      ],
    })) as unknown as typeof Ward.find
  );
  const restoreFindOne = stubMethod(
    Ward,
    "findOne",
    (() => ({
      lean: async () => null,
    })) as unknown as typeof Ward.findOne
  );

  try {
    const jaipurResult = await lookupWardRouting(26.9044, 75.8323);
    assert.equal(jaipurResult.ward, null);
    assert.equal(jaipurResult.isOutsideJurisdiction, true);
    assert.equal(jaipurResult.isDemoFallback, false);

    const udaipurResult = await lookupWardRouting(24.59, 73.69);
    assert.equal(udaipurResult.ward?.code, "UMC-01");
    assert.equal(udaipurResult.isOutsideJurisdiction, false);
  } finally {
    restoreFind();
    restoreFindOne();
  }
});

test("4. createWard rejects DEMO- and TEST- codes when NODE_ENV is production", async () => {
  const origEnv = env.NODE_ENV;
  Object.defineProperty(env, "NODE_ENV", {
    value: "production",
    writable: true,
    configurable: true,
  });

  try {
    for (const badCode of ["DEMO-PICHOLA", "TEST-CHINPOLA"]) {
      let capturedErr: unknown = null;
      await createWard(
        {
          body: {
            name: "Should Reject Ward",
            code: badCode,
            boundary: VALID_UDAIPUR_POLYGON,
          },
        } as Parameters<typeof createWard>[0],
        {} as Parameters<typeof createWard>[1],
        (err?: unknown) => {
          capturedErr = err ?? null;
        }
      );
      assert.ok(capturedErr instanceof Error, `Expected error for ${badCode}`);
      assert.equal(
        (capturedErr as { statusCode?: number }).statusCode,
        400
      );
    }
  } finally {
    Object.defineProperty(env, "NODE_ENV", {
      value: origEnv,
      writable: true,
      configurable: true,
    });
  }
});

test("5. processComplaintJob preserves Jaipur coordinates and routes to outside_jurisdiction manual review when ward DB is empty", async () => {
  const mongoId = new mongoose.Types.ObjectId();
  const citizenId = new mongoose.Types.ObjectId();
  let saved = false;

  const mockComplaint = {
    _id: mongoId,
    complaintId: "JR-20261226-83E04A7E",
    citizenId,
    category: "Garbage Dumping",
    location: { type: "Point", coordinates: [75.8323, 26.9044] as [number, number] },
    status: "pending",
    priority: "medium",
    processingStatus: "processing",
    processingHistory: [] as Array<{ step: string; status: string; message?: string; timestamp: Date }>,
    statusHistory: [
      {
        status: "pending",
        updatedBy: citizenId,
        note: "Complaint submitted by citizen",
        timestamp: new Date(),
      },
    ],
    isDemoWardFallback: false,
    isDemoZone: false,
    isOutsideJurisdiction: false,
    wardId: null as mongoose.Types.ObjectId | null,
    assignedOfficer: null as mongoose.Types.ObjectId | null,
    assignmentStatus: "unassigned",
    requiresManualAssignment: false,
    manualReviewReason: undefined as string | undefined,
    manualReviewCode: null as string | null,
    save: async () => {
      saved = true;
    },
  };

  const restores = [
    stubMethod(
      Complaint,
      "findOneAndUpdate",
      (async () => mockComplaint) as unknown as typeof Complaint.findOneAndUpdate
    ),
    stubMethod(
      Complaint,
      "findOne",
      (() => ({
        select: () => ({
          lean: async () => null,
        }),
      })) as unknown as typeof Complaint.findOne
    ),
    stubMethod(
      Ward,
      "find",
      (() => ({
        lean: async () => [],
      })) as unknown as typeof Ward.find
    ),
    stubMethod(
      Ward,
      "findOne",
      (() => ({
        lean: async () => null,
      })) as unknown as typeof Ward.findOne
    ),
    stubMethod(
      User,
      "find",
      (() => ({
        select: () => ({
          lean: async () => [],
        }),
      })) as unknown as typeof User.find
    ),
    stubMethod(
      Notification,
      "findOneAndUpdate",
      (async () => null) as unknown as typeof Notification.findOneAndUpdate
    ),
    stubMethod(
      complaintEventBus,
      "emitComplaintEvent",
      (() => {}) as typeof complaintEventBus.emitComplaintEvent
    ),
  ];

  try {
    const res = await processComplaintJob({
      mongoId: mongoId.toString(),
      complaintId: mockComplaint.complaintId,
    });
    assert.equal(res.status, "manual_review");
    assert.equal(saved, true);
    assert.deepEqual(mockComplaint.location.coordinates, [75.8323, 26.9044]);
    assert.equal(mockComplaint.isOutsideJurisdiction, true);
    assert.equal(mockComplaint.manualReviewCode, "outside_jurisdiction");
    assert.equal(mockComplaint.wardId, null);
    assert.equal(mockComplaint.assignedOfficer, null);
    assert.equal(mockComplaint.statusHistory.length, 1);
    assert.ok(
      mockComplaint.processingHistory.some((h) => h.step === "ward_lookup")
    );
  } finally {
    for (const r of restores) r();
  }
});

test("6. updateComplaintStatus and resolveComplaint upsert distinct notifications with independent timestamps", async () => {
  const officerId = new mongoose.Types.ObjectId();
  const citizenId = new mongoose.Types.ObjectId();
  const wardId = new mongoose.Types.ObjectId();
  const mongoId = new mongoose.Types.ObjectId();

  const storedNotifs: Array<{
    key: string;
    filter: Record<string, unknown>;
    doc: Record<string, unknown>;
  }> = [];

  const mockComplaint = {
    _id: mongoId,
    complaintId: "JR-20261226-NOTIF1",
    citizenId,
    wardId,
    assignedOfficer: officerId,
    assignmentStatus: "assigned",
    category: "Garbage Dumping",
    status: "pending" as "pending" | "in_progress" | "resolved",
    priority: "medium",
    location: { type: "Point", coordinates: [73.673, 24.6] },
    statusHistory: [] as Array<Record<string, unknown>>,
    processingHistory: [] as Array<Record<string, unknown>>,
    save: async () => {},
    toObject() {
      return { ...this };
    },
  };

  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
    0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
    0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  const origCloudName = env.CLOUDINARY_CLOUD_NAME;
  const origCloudKey = env.CLOUDINARY_API_KEY;
  const origCloudSecret = env.CLOUDINARY_API_SECRET;
  const origCloudFolder = env.CLOUDINARY_FOLDER;
  Object.defineProperty(env, "CLOUDINARY_CLOUD_NAME", { value: "demo", writable: true, configurable: true });
  Object.defineProperty(env, "CLOUDINARY_API_KEY", { value: "key", writable: true, configurable: true });
  Object.defineProperty(env, "CLOUDINARY_API_SECRET", { value: "secret", writable: true, configurable: true });
  Object.defineProperty(env, "CLOUDINARY_FOLDER", { value: "jheelrakshak/test", writable: true, configurable: true });

  const restores = [
    stubMethod(
      Complaint,
      "findById",
      (async () => mockComplaint) as unknown as typeof Complaint.findById
    ),
    stubMethod(
      Complaint,
      "findOneAndUpdate",
      (async () => {
        mockComplaint.status = "resolved";
        return mockComplaint;
      }) as unknown as typeof Complaint.findOneAndUpdate
    ),
    stubMethod(
      Ward,
      "find",
      (() => ({
        select: () => ({ lean: async () => [] }),
      })) as unknown as typeof Ward.find
    ),
    stubMethod(
      User,
      "find",
      (() => ({
        select: () => ({ lean: async () => [] }),
      })) as unknown as typeof User.find
    ),
    stubMethod(
      cloudinary.uploader,
      "upload_stream",
      ((
        _opts: unknown,
        cb: (err: unknown, result?: { secure_url: string; public_id: string }) => void
      ) => ({
        end: () =>
          cb(null, {
            secure_url: "https://res.cloudinary.com/demo/image/upload/after.png",
            public_id: "jheelrakshak/test/resolutions/after",
          }),
      })) as unknown as typeof cloudinary.uploader.upload_stream
    ),
    stubMethod(
      Notification,
      "findOneAndUpdate",
      (async (
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> }
      ) => {
        const key = `${String(filter.recipientId)}|${String(filter.complaintId)}|${String(filter.type)}|${String(filter.title)}`;
        const existing = storedNotifs.find((n) => n.key === key);
        const now = new Date();
        if (existing) {
          existing.doc = { ...existing.doc, ...update.$set, updatedAt: now };
          return existing.doc;
        }
        const doc = {
          ...filter,
          ...update.$set,
          createdAt: now,
          updatedAt: now,
        };
        storedNotifs.push({ key, filter, doc });
        return doc;
      }) as unknown as typeof Notification.findOneAndUpdate
    ),
    stubMethod(
      complaintEventBus,
      "emitComplaintEvent",
      (() => {}) as typeof complaintEventBus.emitComplaintEvent
    ),
  ];

  const makeRes = () => ({
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  });

  try {
    let err1: unknown = null;
    await updateComplaintStatus(
      {
        params: { id: mongoId.toString() },
        user: {
          id: officerId.toString(),
          role: "officer",
          assignedWard: wardId.toString(),
        },
        body: { status: "in_progress" },
      } as unknown as Parameters<typeof updateComplaintStatus>[0],
      makeRes() as unknown as Parameters<typeof updateComplaintStatus>[1],
      (err?: unknown) => {
        err1 = err ?? null;
      }
    );
    assert.equal(err1, null);

    await new Promise((r) => setTimeout(r, 15));

    let err2: unknown = null;
    await resolveComplaint(
      {
        params: { id: mongoId.toString() },
        user: {
          id: officerId.toString(),
          role: "officer",
          assignedWard: wardId.toString(),
        },
        body: { resolutionNotes: "Garbage cleared from the Fateh Sagar shoreline and area inspected." },
        file: { buffer: validPng, mimetype: "image/png" },
      } as unknown as Parameters<typeof resolveComplaint>[0],
      makeRes() as unknown as Parameters<typeof resolveComplaint>[1],
      (err?: unknown) => {
        err2 = err ?? null;
      }
    );
    assert.equal(err2, null);

    assert.equal(storedNotifs.length, 2);
    assert.equal(storedNotifs[0].filter.title, "Complaint In Progress");
    assert.equal(storedNotifs[1].filter.title, "Complaint Resolved");
    const inProgressCreated = (storedNotifs[0].doc.createdAt as Date).getTime();
    const resolvedCreated = (storedNotifs[1].doc.createdAt as Date).getTime();
    assert.ok(
      resolvedCreated > inProgressCreated,
      "Expected Resolved notification createdAt to be later than In Progress"
    );
  } finally {
    for (const r of restores) r();
    Object.defineProperty(env, "CLOUDINARY_CLOUD_NAME", { value: origCloudName, writable: true, configurable: true });
    Object.defineProperty(env, "CLOUDINARY_API_KEY", { value: origCloudKey, writable: true, configurable: true });
    Object.defineProperty(env, "CLOUDINARY_API_SECRET", { value: origCloudSecret, writable: true, configurable: true });
    Object.defineProperty(env, "CLOUDINARY_FOLDER", { value: origCloudFolder, writable: true, configurable: true });
  }
});

test.after(async () => {
  await closeRedisConnections();
});
