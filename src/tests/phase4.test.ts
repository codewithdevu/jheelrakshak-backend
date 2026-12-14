import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { DEMO_WARDS } from "../seeds/demoWards.js";
import {
  findWardInList,
  isValidCoordinates,
} from "../services/wardLookupService.js";
import { calculateComplaintPriority } from "../services/priorityService.js";
import { detectPotentialDuplicate } from "../services/duplicateService.js";
import { Complaint } from "../models/Complaint.js";
import { Ward } from "../models/Ward.js";
import { User } from "../models/User.js";
import { Notification } from "../models/Notification.js";
import {
  processComplaintJob,
  recoverUnprocessedComplaints,
} from "../workers/complaintWorker.js";
import { getComplaintQueue } from "../queues/complaintQueue.js";
import { closeRedisConnections } from "../config/redis.js";

test.after(async () => {
  await getComplaintQueue().close().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

test("1. Valid coordinates inside Fateh Sagar Demo Ward", () => {
  const ward = findWardInList(24.598, 73.680, DEMO_WARDS);
  assert.ok(ward);
  assert.equal(ward.code, "DEMO-FATEHSAGAR");
});

test("2. Coordinates outside every demo ward return null", () => {
  const ward = findWardInList(24.700, 73.900, DEMO_WARDS);
  assert.equal(ward, null);
});

test("3. Boundary edge case: point on Pichola Demo Ward edge", () => {
  const ward = findWardInList(24.560, 73.680, DEMO_WARDS);
  assert.ok(ward);
  assert.equal(ward.code, "DEMO-PICHOLA");
});

test("4. Invalid coordinates throw error", () => {
  assert.equal(isValidCoordinates(95, 73.68), false);
  assert.equal(isValidCoordinates(24.59, 185), false);
  assert.throws(() => findWardInList(95, 73.68, DEMO_WARDS));
});

test("5 & 6. Missing ward officer or invalid officer role triggers manual_review", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origNotifInsertMany = Notification.insertMany;

  const fakeComplaint = {
    _id: new mongoose.Types.ObjectId(),
    complaintId: "JR-20261212-TEST0001",
    category: "Garbage Dumping",
    location: { type: "Point", coordinates: [73.68, 24.598] },
    processingStatus: "queued",
    processingHistory: [] as unknown[],
    assignmentStatus: "unassigned",
    requiresManualAssignment: false,
    assignedOfficer: null as unknown,
    wardId: null as unknown,
    manualReviewReason: "",
    priority: "medium",
    priorityReason: "",
    isPotentialDuplicate: false,
    duplicateOf: null as unknown,
    duplicateDetectionReason: undefined as string | undefined,
    save: async () => fakeComplaint,
  };

  try {
    (Ward.find as unknown) = () => ({
      lean: async () => [
        {
          _id: new mongoose.Types.ObjectId(),
          ...DEMO_WARDS[1],
          assignedOfficer: new mongoose.Types.ObjectId(),
        },
      ],
    });
    (Complaint.findOneAndUpdate as unknown) = async () => fakeComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    // Officer has citizen role (invalid)
    (User.findById as unknown) = () => ({
      select: async () => ({ _id: new mongoose.Types.ObjectId(), role: "citizen" }),
    });
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });
    (Notification.insertMany as unknown) = async () => [];

    const result = await processComplaintJob({
      complaintId: fakeComplaint.complaintId,
      mongoId: fakeComplaint._id.toString(),
    });

    assert.equal(result.status, "manual_review");
    assert.equal(fakeComplaint.assignmentStatus, "manual_review");
    assert.equal(fakeComplaint.requiresManualAssignment, true);
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.findById = origUserFindById;
    User.find = origUserFind;
    Notification.insertMany = origNotifInsertMany;
  }
});

test("7. Rule-based priority: HIGH, MEDIUM, and LOW", () => {
  assert.equal(calculateComplaintPriority("Sewage Overflow").priority, "high");
  assert.equal(calculateComplaintPriority("Water Pollution").priority, "high");
  assert.equal(calculateComplaintPriority("Garbage Dumping").priority, "medium");
  assert.equal(calculateComplaintPriority("Plastic Waste").priority, "low");
});

test("8. Duplicate complaint detection flags nearby recent complaint", async () => {
  const origFindOne = Complaint.findOne;
  const existingId = new mongoose.Types.ObjectId();

  try {
    (Complaint.findOne as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: existingId,
          complaintId: "JR-20261212-PREV1234",
          createdAt: new Date(),
        }),
      }),
    });

    const res = await detectPotentialDuplicate(
      new mongoose.Types.ObjectId(),
      "Garbage Dumping",
      73.68,
      24.598
    );

    assert.equal(res.isPotentialDuplicate, true);
    assert.equal(res.duplicateOf?.toString(), existingId.toString());
    assert.ok(res.duplicateDetectionReason?.includes("JR-20261212-PREV1234"));
  } finally {
    Complaint.findOne = origFindOne;
  }
});

test("10. Idempotent job processing skips already completed complaint", async () => {
  const origFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origFindById = Complaint.findById;
  try {
    (Complaint.findOneAndUpdate as unknown) = async () => null;
    (Complaint.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: new mongoose.Types.ObjectId(),
          processingStatus: "completed",
        }),
      }),
    });

    const res = await processComplaintJob({
      complaintId: "JR-20261212-DONE0001",
      mongoId: new mongoose.Types.ObjectId().toString(),
    });
    assert.equal(res.status, "skipped");
  } finally {
    Complaint.findOneAndUpdate = origFindOneAndUpdate;
    Complaint.findById = origFindById;
  }
});

test("11. Failed worker processing throws when complaint is missing", async () => {
  const origFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origFindById = Complaint.findById;
  try {
    (Complaint.findOneAndUpdate as unknown) = async () => null;
    (Complaint.findById as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    await assert.rejects(() =>
      processComplaintJob({
        complaintId: "JR-MISSING",
        mongoId: new mongoose.Types.ObjectId().toString(),
      })
    );
  } finally {
    Complaint.findOneAndUpdate = origFindOneAndUpdate;
    Complaint.findById = origFindById;
  }
});

test("12. Outside-ward complaint enters manual_review", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFind = User.find;
  const origNotifInsertMany = Notification.insertMany;

  const fakeComplaint = {
    _id: new mongoose.Types.ObjectId(),
    complaintId: "JR-20261212-OUTSIDE1",
    category: "Water Pollution",
    location: { type: "Point", coordinates: [73.9, 24.7] },
    processingStatus: "queued",
    processingHistory: [] as unknown[],
    assignmentStatus: "unassigned",
    requiresManualAssignment: false,
    assignedOfficer: null as unknown,
    wardId: null as unknown,
    manualReviewReason: "",
    priority: "medium",
    priorityReason: "",
    isPotentialDuplicate: false,
    duplicateOf: null as unknown,
    duplicateDetectionReason: undefined as string | undefined,
    save: async () => fakeComplaint,
  };

  try {
    (Ward.find as unknown) = () => ({ lean: async () => [] });
    (Complaint.findOneAndUpdate as unknown) = async () => fakeComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });
    (Notification.insertMany as unknown) = async () => [];

    const res = await processComplaintJob({
      complaintId: fakeComplaint.complaintId,
      mongoId: fakeComplaint._id.toString(),
    });

    assert.equal(res.status, "manual_review");
    assert.equal(fakeComplaint.priority, "high");
    assert.equal(fakeComplaint.assignmentStatus, "manual_review");
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.find = origUserFind;
    Notification.insertMany = origNotifInsertMany;
  }
});

test("13. Outbox recovery re-enqueues complaints where Redis enqueue failed", async () => {
  const origFind = Complaint.find;
  const origFindByIdAndUpdate = Complaint.findByIdAndUpdate;
  const queue = getComplaintQueue();
  const origAdd = queue.add.bind(queue);

  const enqueuedIds: string[] = [];
  let findCall = 0;

  try {
    (Complaint.find as unknown) = () => {
      findCall++;
      const rows =
        findCall === 1
          ? [
              {
                _id: new mongoose.Types.ObjectId(),
                complaintId: "JR-OUTBOX-001",
              },
            ]
          : [];
      return {
        select: () => ({
          limit: () => ({
            lean: async () => rows,
          }),
        }),
      };
    };
    (Complaint.findByIdAndUpdate as unknown) = async () => ({});
    (queue.add as unknown) = async (_name: string, data: { complaintId: string }) => {
      enqueuedIds.push(data.complaintId);
      return {};
    };

    const res = await recoverUnprocessedComplaints();
    assert.equal(res.reenqueuedOutbox, 1);
    assert.equal(res.recoveredStale, 0);
    assert.deepEqual(enqueuedIds, ["JR-OUTBOX-001"]);
  } finally {
    Complaint.find = origFind;
    Complaint.findByIdAndUpdate = origFindByIdAndUpdate;
    queue.add = origAdd;
  }
});

test("14. Stale processing recovery resets and re-enqueues crashed worker jobs", async () => {
  const origFind = Complaint.find;
  const origFindOneAndUpdate = Complaint.findOneAndUpdate;
  const queue = getComplaintQueue();
  const origAdd = queue.add.bind(queue);

  const enqueuedIds: string[] = [];
  let findCall = 0;

  try {
    (Complaint.find as unknown) = () => {
      findCall++;
      const rows =
        findCall === 2
          ? [
              {
                _id: new mongoose.Types.ObjectId(),
                complaintId: "JR-STALE-001",
              },
            ]
          : [];
      return {
        select: () => ({
          limit: () => ({
            lean: async () => rows,
          }),
        }),
      };
    };
    (Complaint.findOneAndUpdate as unknown) = async () => ({
      _id: new mongoose.Types.ObjectId(),
      complaintId: "JR-STALE-001",
    });
    (queue.add as unknown) = async (_name: string, data: { complaintId: string }) => {
      enqueuedIds.push(data.complaintId);
      return {};
    };

    const res = await recoverUnprocessedComplaints();
    assert.equal(res.reenqueuedOutbox, 0);
    assert.equal(res.recoveredStale, 1);
    assert.deepEqual(enqueuedIds, ["JR-STALE-001"]);
  } finally {
    Complaint.find = origFind;
    Complaint.findOneAndUpdate = origFindOneAndUpdate;
    queue.add = origAdd;
  }
});
