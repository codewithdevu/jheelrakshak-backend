import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { v2 as cloudinary } from "cloudinary";
import { Server as SocketIOServer } from "socket.io";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { DEMO_WARDS } from "../seeds/demoWards.js";
import { lookupWardRouting } from "../services/wardLookupService.js";
import { processComplaintJob } from "../workers/complaintWorker.js";
import {
  createComplaint,
  formatComplaintsForResponse,
  getComplaintById,
} from "../controllers/complaintController.js";
import { getAdminAnalytics } from "../controllers/adminController.js";
import { complaintEventBus } from "../services/eventEmitter.js";
import { dispatchComplaintEventToRooms } from "../sockets/socketServer.js";
import { closeComplaintQueue } from "../queues/complaintQueue.js";
import { closeRedisConnections } from "../config/redis.js";

test.after(async () => {
  await closeComplaintQueue().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

function makeFakeComplaint(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    complaintId: "JR-20261215-TRANS1",
    citizenId: new mongoose.Types.ObjectId(),
    category: "Garbage Dumping",
    location: { type: "Point", coordinates: [73.68, 24.598] },
    processingStatus: "queued",
    processingHistory: [] as Array<{ step: string; status: string; message?: string }>,
    assignmentStatus: "unassigned",
    requiresManualAssignment: false,
    isDemoWardFallback: false,
    isDemoZone: false,
    assignedOfficer: null as mongoose.Types.ObjectId | null,
    wardId: null as mongoose.Types.ObjectId | null,
    manualReviewReason: "",
    priority: "medium",
    priorityReason: "",
    isPotentialDuplicate: false,
    duplicateOf: null,
    duplicateDetectionReason: undefined,
    save: async function () {
      return this;
    },
    ...overrides,
  };
}

test("1. Unseeded DB falls back to DEMO_WARDS only with explicit isDemoWardFallback & never assigns an officer", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFind = User.find;
  const fakeComplaint = makeFakeComplaint();

  try {
    (Ward.find as unknown) = () => ({ lean: async () => [] });
    (Complaint.findOneAndUpdate as unknown) = async () => fakeComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });

    const routing = await lookupWardRouting(24.598, 73.68);
    assert.equal(routing.isDemoFallback, true);
    assert.equal(routing.isDemoZone, true);
    assert.equal(routing.ward?.code, "DEMO-FATEHSAGAR");

    const result = await processComplaintJob({
      complaintId: String(fakeComplaint.complaintId),
      mongoId: fakeComplaint._id.toString(),
    });

    assert.equal(result.status, "manual_review");
    assert.equal(fakeComplaint.assignmentStatus, "manual_review");
    assert.equal(fakeComplaint.assignedOfficer, null);
    assert.equal(fakeComplaint.wardId, null);
    assert.equal(fakeComplaint.isDemoWardFallback, true);
    assert.equal(fakeComplaint.isDemoZone, true);
    assert.ok(
      fakeComplaint.manualReviewReason.includes("illustrative demonstration zone")
    );
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.find = origUserFind;
  }
});

test("2. Inactive configured database wards do NOT silently fall back to DEMO_WARDS", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFind = User.find;
  const fakeComplaint = makeFakeComplaint();

  try {
    (Ward.find as unknown) = () => ({
      lean: async () => [
        {
          _id: new mongoose.Types.ObjectId(),
          name: "Inactive Lake Ward",
          code: "W-INACTIVE",
          boundary: DEMO_WARDS[1].boundary,
          assignedOfficer: new mongoose.Types.ObjectId(),
          isActive: false,
          isDemo: false,
        },
      ],
    });
    (Complaint.findOneAndUpdate as unknown) = async () => fakeComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });

    const routing = await lookupWardRouting(24.598, 73.68);
    assert.equal(routing.ward, null);
    assert.equal(routing.isDemoFallback, false);
    assert.equal(routing.isDemoZone, false);
    assert.equal(routing.hasConfiguredWards, true);
    assert.equal(routing.hasActiveWards, false);

    const res = await processComplaintJob({
      complaintId: String(fakeComplaint.complaintId),
      mongoId: fakeComplaint._id.toString(),
    });

    assert.equal(res.status, "manual_review");
    assert.equal(fakeComplaint.assignmentStatus, "manual_review");
    assert.equal(fakeComplaint.assignedOfficer, null);
    assert.equal(fakeComplaint.isDemoWardFallback, false);
    assert.ok(fakeComplaint.manualReviewReason.includes("currently inactive"));
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.find = origUserFind;
  }
});

test("3. Demo status relies strictly on isDemo boolean metadata, never on ward names", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFindById = User.findById;
  const origNotifFindOneAndUpdate = Notification.findOneAndUpdate;

  const officialWardId = new mongoose.Types.ObjectId();
  const officerId = new mongoose.Types.ObjectId();

  try {
    // Official ward that happens to contain "Demo" in its name (isDemo: false)
    (Ward.find as unknown) = () => ({
      lean: async () => [
        {
          _id: officialWardId,
          name: "Demo Chowk Municipal Ward",
          code: "UDR-99",
          boundary: DEMO_WARDS[1].boundary,
          assignedOfficer: officerId,
          isActive: true,
          isDemo: false,
        },
      ],
    });
    const officialComplaint = makeFakeComplaint();
    (Complaint.findOneAndUpdate as unknown) = async () => officialComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: officerId,
        role: "officer",
        assignedWard: officialWardId,
        isActive: true,
      }),
    });
    (Notification.findOneAndUpdate as unknown) = async () => ({});

    const officialRes = await processComplaintJob({
      complaintId: String(officialComplaint.complaintId),
      mongoId: officialComplaint._id.toString(),
    });
    assert.equal(officialRes.status, "assigned");
    assert.equal(officialComplaint.isDemoWardFallback, false);
    assert.equal(officialComplaint.isDemoZone, false);

    // Demo boundary saved with an ordinary name (isDemo: true)
    (Ward.find as unknown) = () => ({
      lean: async () => [
        {
          _id: officialWardId,
          name: "Fateh Sagar Official Zone",
          code: "ZONE-01",
          boundary: DEMO_WARDS[1].boundary,
          assignedOfficer: officerId,
          isActive: true,
          isDemo: true,
        },
      ],
    });
    const demoComplaint = makeFakeComplaint();
    (Complaint.findOneAndUpdate as unknown) = async () => demoComplaint;

    const demoRes = await processComplaintJob({
      complaintId: String(demoComplaint.complaintId),
      mongoId: demoComplaint._id.toString(),
    });
    assert.equal(demoRes.status, "assigned");
    assert.equal(demoComplaint.isDemoWardFallback, false);
    assert.equal(demoComplaint.isDemoZone, true);
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.findById = origUserFindById;
    Notification.findOneAndUpdate = origNotifFindOneAndUpdate;
  }
});

test("4. Complaint API responses explicitly include isDemoWardFallback & isDemoZone across lifecycle states", async () => {
  const formatted = await formatComplaintsForResponse([
    {
      _id: "c1",
      complaintId: "JR-Q1",
      status: "pending",
      processingStatus: "queued",
      assignmentStatus: "unassigned",
      assignedOfficer: null,
    },
    {
      _id: "c2",
      complaintId: "JR-D1",
      status: "pending",
      processingStatus: "completed",
      assignmentStatus: "manual_review",
      isDemoWardFallback: true,
      assignedOfficer: null,
    },
  ]);

  assert.equal(formatted[0].isDemoWardFallback, false);
  assert.equal(formatted[0].isDemoZone, false);
  assert.equal(formatted[1].isDemoWardFallback, true);
  assert.equal(formatted[1].isDemoZone, true);

  const origFindById = Complaint.findById;
  const citizenId = new mongoose.Types.ObjectId();
  const compId = new mongoose.Types.ObjectId();
  try {
    (Complaint.findById as unknown) = () => ({
      lean: async () => ({
        _id: compId,
        complaintId: "JR-DETAIL-1",
        citizenId,
        status: "pending",
        assignmentStatus: "manual_review",
        isDemoWardFallback: true,
        isDemoZone: true,
        assignedOfficer: null,
        location: { type: "Point", coordinates: [73.68, 24.598] },
      }),
    });

    let body: { data?: { complaint?: Record<string, unknown> } } | undefined;
    await getComplaintById(
      {
        user: { id: citizenId.toString(), role: "citizen" },
        params: { id: compId.toString() },
      } as never,
      {
        status: () => ({
          json(payload: typeof body) {
            body = payload;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(body?.data?.complaint?.isDemoWardFallback, true);
    assert.equal(body?.data?.complaint?.isDemoZone, true);
    assert.equal(body?.data?.complaint?.assignedOfficer, null);
  } finally {
    Complaint.findById = origFindById;
  }
});

test("5. Admin analytics preserves isDemo separation in wardStats and exposes demoFallback count", async () => {
  const origAgg = Complaint.aggregate;
  const origCount = Complaint.countDocuments;
  let aggCall = 0;

  try {
    (Complaint.aggregate as unknown) = async () => {
      aggCall++;
      if (aggCall === 1) {
        return [
          { _id: "pending", count: 3 },
          { _id: "resolved", count: 1 },
        ];
      }
      if (aggCall === 2) return [{ _id: "medium", count: 4 }];
      if (aggCall === 3) return [];
      if (aggCall === 4) {
        return [
          {
            _id: "w-official",
            wardName: "Ward 12 Official",
            wardCode: "UDR-12",
            isDemo: false,
            total: 1,
            resolved: 1,
            pending: 0,
          },
          {
            _id: "w-demo",
            wardName: "Fateh Sagar Demo Zone",
            wardCode: "DEMO-FS",
            isDemo: true,
            total: 2,
            resolved: 0,
            pending: 2,
          },
          {
            _id: null,
            wardName: "Unassigned",
            wardCode: null,
            isDemo: false,
            total: 1,
            resolved: 0,
            pending: 1,
          },
        ];
      }
      return [];
    };

    let countCall = 0;
    (Complaint.countDocuments as unknown) = async () => {
      countCall++;
      return countCall === 1 ? 3 : 2;
    };

    const origFind = Complaint.find;
    (Complaint.find as unknown) = () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({ lean: async () => [] }),
        }),
      }),
    });

    try {
      let body:
        | {
            data?: {
              summary?: { manualReview?: number; demoFallback?: number };
              wardStats?: Array<{ wardName: string; isDemo: boolean }>;
            };
          }
        | undefined;
      await getAdminAnalytics(
        {} as never,
        {
          status: () => ({
            json(payload: typeof body) {
              body = payload;
            },
          }),
        } as never,
        (err) => {
          throw err;
        }
      );

      assert.equal(body?.data?.summary?.manualReview, 3);
      assert.equal(body?.data?.summary?.demoFallback, 2);
      assert.equal(body?.data?.wardStats?.[0]?.isDemo, false);
      assert.equal(body?.data?.wardStats?.[1]?.isDemo, true);
    } finally {
      Complaint.find = origFind;
    }
  } finally {
    Complaint.aggregate = origAgg;
    Complaint.countDocuments = origCount;
  }
});

test("6. manual_review_required socket dispatch notifies citizen room when citizenId is provided", () => {
  const deliveredRooms: string[] = [];
  const fakeIo = {
    to(rooms: string | string[]) {
      return {
        emit() {
          for (const r of Array.isArray(rooms) ? rooms : [rooms]) {
            deliveredRooms.push(r);
          }
        },
      };
    },
  } as unknown as SocketIOServer;

  dispatchComplaintEventToRooms(fakeIo, "complaint.manual_review_required", {
    complaintId: "JR-MR-1",
    mongoId: "m-1",
    citizenId: "cit-99",
    timestamp: new Date().toISOString(),
  });

  assert.deepEqual(deliveredRooms, ["admin", "citizen:cit-99"]);
});

test("7. complaint.received socket dispatch delivers only to owning citizen and admin rooms", () => {
  const roomDeliveries = new Map<string, Array<{ event: string; payload: unknown }>>();
  const fakeIo = {
    to(rooms: string | string[]) {
      const targetRooms = Array.isArray(rooms) ? rooms : [rooms];
      return {
        emit(event: string, payload: unknown) {
          for (const room of targetRooms) {
            const list = roomDeliveries.get(room) ?? [];
            list.push({ event, payload });
            roomDeliveries.set(room, list);
          }
        },
      };
    },
  } as unknown as SocketIOServer;

  const payload = {
    complaintId: "JR-REC-1",
    mongoId: "m-rec-1",
    citizenId: "cit-owner",
    timestamp: new Date().toISOString(),
  };

  dispatchComplaintEventToRooms(fakeIo, "complaint.received", payload);

  assert.equal(roomDeliveries.get("admin")?.length, 1);
  assert.equal(roomDeliveries.get("citizen:cit-owner")?.length, 1);
  assert.equal(roomDeliveries.get("citizen:cit-other"), undefined);
  assert.equal(roomDeliveries.get("officer:off-1"), undefined);

  // Without citizenId, complaint.received notifies admin only and never broadcasts to citizens
  roomDeliveries.clear();
  dispatchComplaintEventToRooms(fakeIo, "complaint.received", {
    complaintId: "JR-REC-2",
    mongoId: "m-rec-2",
    timestamp: new Date().toISOString(),
  });
  assert.deepEqual(Array.from(roomDeliveries.keys()), ["admin"]);
});

test("8. createComplaint emits complaint.received with authenticated citizenId", async () => {
  const origUploadStream = cloudinary.uploader.upload_stream;
  const origCreate = Complaint.create;
  const origFindByIdAndUpdate = Complaint.findByIdAndUpdate;
  const origUserFind = User.find;

  const ownerId = new mongoose.Types.ObjectId();
  const compMongoId = new mongoose.Types.ObjectId();
  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  const emitted: Array<{ complaintId: string; mongoId: string; citizenId?: string | null }> = [];
  const onReceived = (p: { complaintId: string; mongoId: string; citizenId?: string | null }) => {
    emitted.push(p);
  };
  complaintEventBus.on("complaint.received", onReceived);

  try {
    (cloudinary.uploader.upload_stream as unknown) = (
      opts: { folder?: string },
      cb: (err: unknown, res: { secure_url: string; public_id: string }) => void
    ) => ({
      end() {
        cb(null, {
          secure_url: "https://res.cloudinary.com/demo/image/upload/v1/test.png",
          public_id: `${opts.folder || "jheelrakshak/test"}/sample`,
        });
      },
    });

    (Complaint.create as unknown) = async (doc: Record<string, unknown>) => ({
      _id: compMongoId,
      complaintId: doc.complaintId,
      citizenId: doc.citizenId,
      category: doc.category,
      description: doc.description,
      beforeImage: doc.beforeImage,
      beforeImagePublicId: doc.beforeImagePublicId,
      location: doc.location,
      status: "pending",
      processingStatus: "queued",
      assignmentStatus: "unassigned",
      statusHistory: doc.statusHistory,
      toObject() {
        return this;
      },
    });
    (Complaint.findByIdAndUpdate as unknown) = async () => ({});
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });

    let resStatus = 0;
    await createComplaint(
      {
        user: { id: ownerId.toString(), role: "citizen" },
        file: { buffer: validPng },
        body: {
          category: "Garbage Dumping",
          description: "Waste dumped along Pichola ghat steps for regression test",
          latitude: 24.576,
          longitude: 73.681,
        },
      } as never,
      {
        status(code: number) {
          resStatus = code;
          return {
            json() {},
          };
        },
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(resStatus, 201);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].mongoId, compMongoId.toString());
    assert.equal(emitted[0].citizenId, ownerId.toString());
  } finally {
    complaintEventBus.off("complaint.received", onReceived);
    cloudinary.uploader.upload_stream = origUploadStream;
    Complaint.create = origCreate;
    Complaint.findByIdAndUpdate = origFindByIdAndUpdate;
    User.find = origUserFind;
  }
});
