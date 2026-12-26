import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { closeRedisConnections } from "../config/redis.js";
import { createWard } from "../controllers/adminController.js";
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

test.after(async () => {
  await closeRedisConnections();
});
