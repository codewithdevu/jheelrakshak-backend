import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import mongoose from "mongoose";
import type { Worker } from "bullmq";
import { closeRedisConnections } from "../config/redis.js";
import { updateOfficer, updateWard } from "../controllers/adminController.js";
import {
  getAssignedComplaints,
  getComplaintById,
  getMyComplaints,
  resolveComplaint,
  updateComplaintStatus,
} from "../controllers/complaintController.js";
import { markNotificationAsRead } from "../controllers/notificationController.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import {
  enqueueComplaintProcessing,
  getComplaintQueue,
  ProcessComplaintJobData,
} from "../queues/complaintQueue.js";
import { complaintEventBus } from "../services/eventEmitter.js";
import {
  startComplaintWorker,
  stopComplaintWorker,
} from "../workers/complaintWorker.js";

test.after(async () => {
  await getComplaintQueue().close().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

test("1. Deactivating an assigned officer via updateOfficer clears ward binding and returns open complaints to manual_review", async () => {
  const origWardUpdateOne = Ward.updateOne;
  const origUserFindOne = User.findOne;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origComplaintUpdateMany = Complaint.updateMany;

  const wardId = new mongoose.Types.ObjectId();
  const officerId = new mongoose.Types.ObjectId();

  const ward = {
    _id: wardId,
    name: "North Lake Zone",
    code: "NLZ-01",
    assignedOfficer: officerId as mongoose.Types.ObjectId | null,
    isActive: true,
  };
  const officer = {
    _id: officerId,
    name: "Officer One",
    email: "officer1@test.local",
    role: "officer" as const,
    assignedWard: wardId as mongoose.Types.ObjectId | null,
    isActive: true,
    tokenVersion: 0,
  };
  const complaints = [
    {
      _id: new mongoose.Types.ObjectId(),
      status: "pending",
      wardId,
      assignedOfficer: officerId as mongoose.Types.ObjectId | null,
      assignmentStatus: "assigned",
      requiresManualAssignment: false,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      status: "resolved",
      wardId,
      assignedOfficer: officerId as mongoose.Types.ObjectId | null,
      assignmentStatus: "assigned",
      requiresManualAssignment: false,
    },
  ];

  try {
    (User.findOne as unknown) = async (filter: { _id?: string; role?: string }) =>
      String(filter._id) === officerId.toString() && filter.role === "officer"
        ? { ...officer }
        : null;

    (Ward.updateOne as unknown) = async (
      filter: { _id?: unknown; assignedOfficer?: unknown },
      update: { $set?: Record<string, unknown> }
    ) => {
      if (
        String(filter._id) === ward._id.toString() &&
        String(filter.assignedOfficer) === officer._id.toString() &&
        update.$set &&
        "assignedOfficer" in update.$set
      ) {
        ward.assignedOfficer = update.$set.assignedOfficer as mongoose.Types.ObjectId | null;
      }
      return { modifiedCount: 1 };
    };

    (Complaint.updateMany as unknown) = async (
      filter: { assignedOfficer?: unknown; status?: { $ne?: string } },
      update: { $set?: Record<string, unknown> }
    ) => {
      let modified = 0;
      for (const c of complaints) {
        const matchesOfficer =
          String(c.assignedOfficer) === String(filter.assignedOfficer);
        const matchesStatus =
          !filter.status?.$ne || c.status !== filter.status.$ne;
        if (matchesOfficer && matchesStatus && update.$set) {
          Object.assign(c, update.$set);
          modified++;
        }
      }
      return { modifiedCount: modified };
    };

    (User.findOneAndUpdate as unknown) = (
      _filter: unknown,
      update: { $set?: Record<string, unknown>; $inc?: { tokenVersion?: number } }
    ) => ({
      select: async () => {
        if (update.$set) {
          Object.assign(officer, update.$set);
        }
        if (update.$inc?.tokenVersion) {
          officer.tokenVersion += update.$inc.tokenVersion;
        }
        return {
          ...officer,
          toObject: () => ({ ...officer }),
        };
      },
    });

    let resStatus = 0;
    let resBody: { data?: { officer?: Record<string, unknown> } } = {};
    await updateOfficer(
      {
        params: { id: officerId.toString() },
        body: { isActive: false },
      } as never,
      {
        status(code: number) {
          resStatus = code;
          return {
            json(payload: typeof resBody) {
              resBody = payload;
            },
          };
        },
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(resStatus, 200);
    assert.equal(officer.isActive, false);
    assert.equal(officer.assignedWard, null);
    assert.equal(officer.tokenVersion, 1);
    assert.equal(resBody.data?.officer?.assignedWard, null);
    assert.equal(ward.assignedOfficer, null);
    assert.equal(complaints[0].assignedOfficer, null);
    assert.equal(complaints[0].assignmentStatus, "manual_review");
    assert.equal(complaints[0].requiresManualAssignment, true);
    assert.equal(complaints[1].assignedOfficer?.toString(), officerId.toString());
  } finally {
    Ward.updateOne = origWardUpdateOne;
    User.findOne = origUserFindOne;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    Complaint.updateMany = origComplaintUpdateMany;
  }
});

test("2. Deactivating an assigned ward via updateWard clears officer binding and returns open complaints to manual_review", async () => {
  const origWardFindById = Ward.findById;
  const origWardFindByIdAndUpdate = Ward.findByIdAndUpdate;
  const origUserUpdateOne = User.updateOne;
  const origComplaintUpdateMany = Complaint.updateMany;

  const wardId = new mongoose.Types.ObjectId();
  const officerId = new mongoose.Types.ObjectId();

  const ward = {
    _id: wardId,
    name: "South Lake Zone",
    code: "SLZ-02",
    assignedOfficer: officerId as mongoose.Types.ObjectId | null,
    isActive: true,
  };
  const officer = {
    _id: officerId,
    assignedWard: wardId as mongoose.Types.ObjectId | null,
  };
  const openComplaint = {
    _id: new mongoose.Types.ObjectId(),
    wardId,
    status: "in_progress",
    assignedOfficer: officerId as mongoose.Types.ObjectId | null,
    assignmentStatus: "assigned",
    requiresManualAssignment: false,
  };

  try {
    (Ward.findById as unknown) = async (id: string) =>
      String(id) === wardId.toString() ? { ...ward } : null;

    (User.updateOne as unknown) = async (
      filter: { _id?: unknown; assignedWard?: unknown },
      update: { $set?: Record<string, unknown> }
    ) => {
      if (
        String(filter._id) === officerId.toString() &&
        String(filter.assignedWard) === wardId.toString() &&
        update.$set &&
        "assignedWard" in update.$set
      ) {
        officer.assignedWard = update.$set.assignedWard as mongoose.Types.ObjectId | null;
      }
      return { modifiedCount: 1 };
    };

    (Complaint.updateMany as unknown) = async (
      filter: { wardId?: unknown; status?: { $ne?: string } },
      update: { $set?: Record<string, unknown> }
    ) => {
      if (
        String(filter.wardId) === wardId.toString() &&
        openComplaint.status !== filter.status?.$ne &&
        update.$set
      ) {
        Object.assign(openComplaint, update.$set);
      }
      return { modifiedCount: 1 };
    };

    (Ward.findByIdAndUpdate as unknown) = async (
      _id: unknown,
      update: { $set?: Record<string, unknown> }
    ) => {
      if (update.$set) {
        Object.assign(ward, update.$set);
      }
      return {
        ...ward,
        toObject: () => ({ ...ward }),
      };
    };

    let resStatus = 0;
    let resBody: { data?: { ward?: Record<string, unknown> } } = {};
    await updateWard(
      {
        params: { id: wardId.toString() },
        body: { isActive: false },
      } as never,
      {
        status(code: number) {
          resStatus = code;
          return {
            json(payload: typeof resBody) {
              resBody = payload;
            },
          };
        },
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(resStatus, 200);
    assert.equal(ward.isActive, false);
    assert.equal(ward.assignedOfficer, null);
    assert.equal(resBody.data?.ward?.assignedOfficer, null);
    assert.equal(officer.assignedWard, null);
    assert.equal(openComplaint.assignedOfficer, null);
    assert.equal(openComplaint.assignmentStatus, "manual_review");
    assert.equal(openComplaint.requiresManualAssignment, true);
  } finally {
    Ward.findById = origWardFindById;
    Ward.findByIdAndUpdate = origWardFindByIdAndUpdate;
    User.updateOne = origUserUpdateOne;
    Complaint.updateMany = origComplaintUpdateMany;
  }
});

test("3. enqueueComplaintProcessing forceRequeue removes terminal failed job before re-adding", async () => {
  const queue = getComplaintQueue();
  const origGetJob = queue.getJob.bind(queue);
  const origAdd = queue.add.bind(queue);

  let removedCount = 0;
  let addCalls = 0;

  try {
    (queue.getJob as unknown) = async (jobId: string) => {
      if (jobId === "JR-REQUEUE-FAIL") {
        return {
          getState: async () => "failed",
          remove: async () => {
            removedCount++;
          },
        };
      }
      if (jobId === "JR-REQUEUE-WAIT") {
        return {
          getState: async () => "waiting",
          remove: async () => {
            removedCount++;
          },
        };
      }
      return null;
    };

    (queue.add as unknown) = async () => {
      addCalls++;
      return {};
    };

    await enqueueComplaintProcessing(
      { complaintId: "JR-REQUEUE-FAIL", mongoId: "m1" },
      { forceRequeue: true }
    );
    assert.equal(removedCount, 1);
    assert.equal(addCalls, 1);

    await enqueueComplaintProcessing(
      { complaintId: "JR-REQUEUE-WAIT", mongoId: "m2" },
      { forceRequeue: true }
    );
    assert.equal(removedCount, 1);
    assert.equal(addCalls, 2);
  } finally {
    queue.getJob = origGetJob;
    queue.add = origAdd;
  }
});

test("4. Worker failed handler keeps retryable failures queued and emits processing_failed only when exhausted", async () => {
  const origFindByIdAndUpdate = Complaint.findByIdAndUpdate;
  const updates: Array<Record<string, unknown>> = [];
  const emittedFailed: string[] = [];

  class FakeWorker extends EventEmitter {
    async close() {}
  }

  const fakeWorker = new FakeWorker();
  const listener = (payload: { complaintId: string }) => {
    emittedFailed.push(payload.complaintId);
  };
  complaintEventBus.on("complaint.processing_failed", listener);

  try {
    (Complaint.findByIdAndUpdate as unknown) = async (
      _id: string,
      update: Record<string, unknown>
    ) => {
      updates.push(update);
      return {};
    };

    startComplaintWorker({
      workerFactory: () => fakeWorker as unknown as Worker<ProcessComplaintJobData>,
    });

    // Attempt 1 of 3 fails transiently
    fakeWorker.emit(
      "failed",
      {
        id: "JR-RETRY-1",
        attemptsMade: 1,
        opts: { attempts: 3 },
        data: { complaintId: "JR-RETRY-1", mongoId: "mongo-1" },
      },
      new Error("Temporary Redis timeout")
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(updates.length, 1);
    assert.equal(updates[0].processingStatus, "queued");
    assert.equal(emittedFailed.length, 0);

    // Final attempt 3 of 3 exhausted
    fakeWorker.emit(
      "failed",
      {
        id: "JR-RETRY-1",
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: { complaintId: "JR-RETRY-1", mongoId: "mongo-1" },
      },
      new Error("Permanent processing error")
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(updates.length, 2);
    assert.equal(updates[1].processingStatus, "failed");
    assert.deepEqual(emittedFailed, ["JR-RETRY-1"]);
  } finally {
    complaintEventBus.off("complaint.processing_failed", listener);
    Complaint.findByIdAndUpdate = origFindByIdAndUpdate;
    await stopComplaintWorker(fakeWorker as unknown as Worker<ProcessComplaintJobData>);
  }
});

test("5. Malformed ObjectId params fail fast with 400 before hitting database models", async () => {
  const origComplaintFindById = Complaint.findById;
  const origNotificationFindOneAndUpdate = Notification.findOneAndUpdate;
  let dbTouched = false;

  try {
    (Complaint.findById as unknown) = async () => {
      dbTouched = true;
      return null;
    };
    (Notification.findOneAndUpdate as unknown) = async () => {
      dbTouched = true;
      return null;
    };

    const user = { id: new mongoose.Types.ObjectId().toString(), role: "admin" as const, assignedWard: null };
    const officer = { id: new mongoose.Types.ObjectId().toString(), role: "officer" as const, assignedWard: null };

    const errors: Array<{ statusCode?: number; message?: string }> = [];
    const capture = (err: unknown) => {
      errors.push(err as { statusCode?: number; message?: string });
    };

    await getComplaintById({ user, params: { id: "not-an-id" } } as unknown as AuthenticatedRequest, {} as never, capture);
    await updateComplaintStatus({ user: officer, params: { id: "not-an-id" }, body: { status: "in_progress" } } as unknown as AuthenticatedRequest, {} as never, capture);
    await resolveComplaint({ user: officer, params: { id: "not-an-id" }, body: {} } as unknown as AuthenticatedRequest, {} as never, capture);
    await markNotificationAsRead({ user, params: { id: "not-an-id" } } as unknown as AuthenticatedRequest, {} as never, capture);

    assert.equal(dbTouched, false);
    assert.equal(errors.length, 4);
    for (const err of errors) {
      assert.equal(err.statusCode, 400);
      assert.equal(err.message, "Invalid resource identifier");
    }
  } finally {
    Complaint.findById = origComplaintFindById;
    Notification.findOneAndUpdate = origNotificationFindOneAndUpdate;
  }
});

test("6. getMyComplaints bounds query to 100 and counts totals cleanly, getAssignedComplaints includes critical priority, and updateComplaintStatus records previousStatus + updatedByRole", async () => {
  const origFind = Complaint.find;
  const origAggregate = Complaint.aggregate;
  const origCountDocuments = Complaint.countDocuments;
  const origFindById = Complaint.findById;
  const origNotifFindOneAndUpdate = Notification.findOneAndUpdate;

  let capturedLimit: number | undefined;
  let capturedHighPriorityFilter: Record<string, unknown> | undefined;

  try {
    (Complaint.find as unknown) = () => ({
      sort: () => ({
        limit: (n: number) => {
          capturedLimit = n;
          return {
            lean: async () => [],
          };
        },
      }),
    });
    (Complaint.aggregate as unknown) = async () => [
      { _id: "pending", count: 80 },
      { _id: "resolved", count: 40 },
    ];

    let myBody: { data?: { summary?: { total: number; pending: number; resolved: number } } } = {};
    await getMyComplaints(
      { user: { id: new mongoose.Types.ObjectId().toString(), role: "citizen", assignedWard: null } } as unknown as AuthenticatedRequest,
      {
        status: () => ({
          json: (payload: typeof myBody) => {
            myBody = payload;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(capturedLimit, 100);
    assert.equal(myBody.data?.summary?.total, 120);

    (Complaint.countDocuments as unknown) = async (filter: Record<string, unknown>) => {
      capturedHighPriorityFilter = filter;
      return 4;
    };

    let assignedBody: { data?: { summary?: { highPriority: number } } } = {};
    await getAssignedComplaints(
      { user: { id: new mongoose.Types.ObjectId().toString(), role: "officer", assignedWard: null }, query: {} } as unknown as AuthenticatedRequest,
      {
        status: () => ({
          json: (payload: typeof assignedBody) => {
            assignedBody = payload;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.deepEqual(capturedHighPriorityFilter?.priority, { $in: ["high", "critical"] });
    assert.equal(assignedBody.data?.summary?.highPriority, 4);

    const officerId = new mongoose.Types.ObjectId();
    const fakeDoc = {
      _id: new mongoose.Types.ObjectId(),
      complaintId: "JR-STATUS-1",
      citizenId: new mongoose.Types.ObjectId(),
      assignedOfficer: officerId,
      wardId: null,
      status: "pending",
      statusHistory: [] as Array<Record<string, unknown>>,
      save: async () => {},
      toObject() {
        return { ...this };
      },
    };
    (Complaint.findById as unknown) = async () => fakeDoc;
    (Notification.findOneAndUpdate as unknown) = async () => ({});

    await updateComplaintStatus(
      {
        user: { id: officerId.toString(), role: "officer", assignedWard: null },
        params: { id: fakeDoc._id.toString() },
        body: { status: "in_progress", note: "Field inspection started" },
      } as unknown as AuthenticatedRequest,
      { status: () => ({ json: () => {} }) } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(fakeDoc.statusHistory.length, 1);
    assert.equal(fakeDoc.statusHistory[0].previousStatus, "pending");
    assert.equal(fakeDoc.statusHistory[0].status, "in_progress");
    assert.equal(fakeDoc.statusHistory[0].updatedByRole, "officer");
  } finally {
    Complaint.find = origFind;
    Complaint.aggregate = origAggregate;
    Complaint.countDocuments = origCountDocuments;
    Complaint.findById = origFindById;
    Notification.findOneAndUpdate = origNotifFindOneAndUpdate;
  }
});
