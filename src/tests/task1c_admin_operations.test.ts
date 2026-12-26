import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { ZodError } from "zod";
import { closeRedisConnections } from "../config/redis.js";
import {
  createOfficer,
  manualAssignComplaint,
  updateOfficer,
  updateWard,
} from "../controllers/adminController.js";
import { getManualReviewComplaints } from "../controllers/complaintController.js";
import { AuthenticatedRequest, authorize } from "../middleware/auth.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { getComplaintQueue } from "../queues/complaintQueue.js";
import { complaintEventBus } from "../services/eventEmitter.js";

test.after(async () => {
  await getComplaintQueue().close().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

interface StoreWard {
  _id: mongoose.Types.ObjectId;
  name: string;
  code: string;
  assignedOfficer: mongoose.Types.ObjectId | null;
  isActive: boolean;
  isDemo: boolean;
}

interface StoreUser {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string;
  role: "citizen" | "officer" | "admin";
  assignedWard: mongoose.Types.ObjectId | null;
  isActive: boolean;
  createdAt: Date;
}

interface StoreComplaint {
  _id: mongoose.Types.ObjectId;
  complaintId: string;
  citizenId: mongoose.Types.ObjectId;
  category: string;
  priority: "low" | "medium" | "high" | "critical";
  status: "pending" | "in_progress" | "resolved";
  wardId: mongoose.Types.ObjectId | null;
  assignedOfficer: mongoose.Types.ObjectId | null;
  assignmentStatus: "unassigned" | "assigned" | "manual_review";
  assignedAt: Date | null;
  requiresManualAssignment: boolean;
  manualReviewReason?: string;
  processingStatus: "queued" | "processing" | "completed" | "failed";
  isDemoWardFallback: boolean;
  isDemoZone: boolean;
  processingHistory: Array<Record<string, unknown>>;
  statusHistory: Array<Record<string, unknown>>;
}

interface StoredNotification {
  recipientId: string;
  complaintId: string;
  type: string;
  title: string;
  message: string;
  isRead: boolean;
}

function makeManualReviewFixtures() {
  const adminId = new mongoose.Types.ObjectId();
  const citizenId = new mongoose.Types.ObjectId();
  const ward1Id = new mongoose.Types.ObjectId();
  const ward2Id = new mongoose.Types.ObjectId();
  const inactiveWardId = new mongoose.Types.ObjectId();
  const officer1Id = new mongoose.Types.ObjectId();
  const officer2Id = new mongoose.Types.ObjectId();
  const inactiveOfficerId = new mongoose.Types.ObjectId();
  const complaintId = new mongoose.Types.ObjectId();
  const assignedComplaintId = new mongoose.Types.ObjectId();
  const resolvedComplaintId = new mongoose.Types.ObjectId();

  const wards = new Map<string, StoreWard>([
    [
      ward1Id.toString(),
      {
        _id: ward1Id,
        name: "North Lake Zone",
        code: "NLZ-01",
        assignedOfficer: officer1Id,
        isActive: true,
        isDemo: false,
      },
    ],
    [
      ward2Id.toString(),
      {
        _id: ward2Id,
        name: "South Lake Zone",
        code: "SLZ-02",
        assignedOfficer: officer2Id,
        isActive: true,
        isDemo: false,
      },
    ],
    [
      inactiveWardId.toString(),
      {
        _id: inactiveWardId,
        name: "Inactive Zone",
        code: "INACT-03",
        assignedOfficer: null,
        isActive: false,
        isDemo: false,
      },
    ],
  ]);

  const users = new Map<string, StoreUser>([
    [
      adminId.toString(),
      {
        _id: adminId,
        name: "System Admin",
        email: "admin@jheelrakshak.local",
        role: "admin",
        assignedWard: null,
        isActive: true,
        createdAt: new Date(),
      },
    ],
    [
      citizenId.toString(),
      {
        _id: citizenId,
        name: "Concerned Citizen",
        email: "citizen@jheelrakshak.local",
        role: "citizen",
        assignedWard: null,
        isActive: true,
        createdAt: new Date(),
      },
    ],
    [
      officer1Id.toString(),
      {
        _id: officer1Id,
        name: "Officer Asha",
        email: "asha@jheelrakshak.local",
        role: "officer",
        assignedWard: ward1Id,
        isActive: true,
        createdAt: new Date(),
      },
    ],
    [
      officer2Id.toString(),
      {
        _id: officer2Id,
        name: "Officer Vikram",
        email: "vikram@jheelrakshak.local",
        role: "officer",
        assignedWard: ward2Id,
        isActive: true,
        createdAt: new Date(),
      },
    ],
    [
      inactiveOfficerId.toString(),
      {
        _id: inactiveOfficerId,
        name: "Inactive Officer",
        email: "inactive.off@jheelrakshak.local",
        role: "officer",
        assignedWard: ward1Id,
        isActive: false,
        createdAt: new Date(),
      },
    ],
  ]);

  const complaints = new Map<string, StoreComplaint>([
    [
      complaintId.toString(),
      {
        _id: complaintId,
        complaintId: "JR-20261215-MR001",
        citizenId,
        category: "Sewage Overflow",
        priority: "high",
        status: "pending",
        wardId: null,
        assignedOfficer: null,
        assignmentStatus: "manual_review",
        assignedAt: null,
        requiresManualAssignment: true,
        manualReviewReason: "Coordinates fall outside all configured ward polygons",
        processingStatus: "completed",
        isDemoWardFallback: true,
        isDemoZone: true,
        processingHistory: [
          {
            step: "officer_assignment",
            status: "skipped",
            message: "Coordinates fall outside all configured ward polygons",
            timestamp: new Date(),
          },
        ],
        statusHistory: [
          {
            status: "pending",
            updatedBy: citizenId,
            note: "Complaint submitted by citizen",
            timestamp: new Date(),
          },
        ],
      },
    ],
    [
      assignedComplaintId.toString(),
      {
        _id: assignedComplaintId,
        complaintId: "JR-20261215-AS002",
        citizenId,
        category: "Garbage Dumping",
        priority: "medium",
        status: "pending",
        wardId: ward1Id,
        assignedOfficer: officer1Id,
        assignmentStatus: "assigned",
        assignedAt: new Date(),
        requiresManualAssignment: false,
        processingStatus: "completed",
        isDemoWardFallback: false,
        isDemoZone: false,
        processingHistory: [],
        statusHistory: [],
      },
    ],
    [
      resolvedComplaintId.toString(),
      {
        _id: resolvedComplaintId,
        complaintId: "JR-20261215-RS003",
        citizenId,
        category: "Plastic Waste",
        priority: "low",
        status: "resolved",
        wardId: ward1Id,
        assignedOfficer: officer1Id,
        assignmentStatus: "assigned",
        assignedAt: new Date(),
        requiresManualAssignment: false,
        processingStatus: "completed",
        isDemoWardFallback: false,
        isDemoZone: false,
        processingHistory: [],
        statusHistory: [],
      },
    ],
  ]);

  const notifications: StoredNotification[] = [];

  return {
    adminId,
    citizenId,
    ward1Id,
    ward2Id,
    inactiveWardId,
    officer1Id,
    officer2Id,
    inactiveOfficerId,
    complaintId,
    assignedComplaintId,
    resolvedComplaintId,
    wards,
    users,
    complaints,
    notifications,
  };
}

function patchStores(stores: ReturnType<typeof makeManualReviewFixtures>) {
  const origWardFindById = Ward.findById;
  const origWardUpdateOne = Ward.updateOne;
  const origWardUpdateMany = Ward.updateMany;
  const origWardFindByIdAndUpdate = Ward.findByIdAndUpdate;
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;
  const origUserUpdateOne = User.updateOne;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origComplaintFindById = Complaint.findById;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintUpdateMany = Complaint.updateMany;
  const origComplaintFind = Complaint.find;
  const origComplaintCountDocuments = Complaint.countDocuments;
  const origNotificationFindOneAndUpdate = Notification.findOneAndUpdate;

  (Ward.findById as unknown) = (id: string) => ({
    select: () => ({
      lean: async () => stores.wards.get(String(id)) ?? null,
      then(resolve: (val: unknown) => void) {
        resolve(stores.wards.get(String(id)) ?? null);
      },
    }),
    then(resolve: (val: unknown) => void) {
      resolve(stores.wards.get(String(id)) ?? null);
    },
  });

  (Ward.updateOne as unknown) = async (
    filter: { _id: mongoose.Types.ObjectId | string },
    update: { $set: Record<string, unknown> }
  ) => {
    const w = stores.wards.get(String(filter._id));
    if (!w) return { modifiedCount: 0 };
    Object.assign(w, update.$set);
    return { modifiedCount: 1 };
  };

  (Ward.updateMany as unknown) = async (
    filter: { _id?: { $ne?: mongoose.Types.ObjectId }; assignedOfficer?: string },
    update: { $set: Record<string, unknown> }
  ) => {
    for (const w of stores.wards.values()) {
      const neOk =
        !filter._id?.$ne || w._id.toString() !== filter._id.$ne.toString();
      const offOk =
        !filter.assignedOfficer ||
        w.assignedOfficer?.toString() === filter.assignedOfficer.toString();
      if (neOk && offOk) Object.assign(w, update.$set);
    }
    return { modifiedCount: 1 };
  };

  (Ward.findByIdAndUpdate as unknown) = async (
    id: mongoose.Types.ObjectId | string,
    update: { $set: Record<string, unknown> }
  ) => {
    const w = stores.wards.get(String(id));
    if (!w) return null;
    Object.assign(w, update.$set);
    return w;
  };

  (User.findById as unknown) = (id: string) => ({
    select: () => ({
      lean: async () => stores.users.get(String(id)) ?? null,
      then(resolve: (val: unknown) => void) {
        resolve(stores.users.get(String(id)) ?? null);
      },
    }),
  });

  (User.findOne as unknown) = async (filter: {
    _id?: string;
    email?: string;
    role?: string;
  }) => {
    if (filter.email) {
      for (const u of stores.users.values()) {
        if (u.email === filter.email) return u;
      }
      return null;
    }
    if (filter._id) {
      const u = stores.users.get(String(filter._id));
      if (!u) return null;
      if (filter.role && u.role !== filter.role) return null;
      return u;
    }
    return null;
  };

  (User.create as unknown) = async (docs: Array<Record<string, unknown>>) => {
    return docs.map((d) => {
      const _id = new mongoose.Types.ObjectId();
      const created: StoreUser = {
        _id,
        name: String(d.name),
        email: String(d.email),
        role: (d.role as StoreUser["role"]) ?? "officer",
        assignedWard: d.assignedWard
          ? new mongoose.Types.ObjectId(String(d.assignedWard))
          : null,
        isActive: d.isActive !== false,
        createdAt: new Date(),
      };
      stores.users.set(_id.toString(), created);
      return created;
    });
  };

  (User.updateOne as unknown) = async (
    filter: { _id: mongoose.Types.ObjectId | string },
    update: { $set: Record<string, unknown> }
  ) => {
    const u = stores.users.get(String(filter._id));
    if (!u) return { modifiedCount: 0 };
    if (update.$set.assignedWard !== undefined) {
      u.assignedWard = update.$set.assignedWard
        ? new mongoose.Types.ObjectId(String(update.$set.assignedWard))
        : null;
    }
    return { modifiedCount: 1 };
  };

  (User.findOneAndUpdate as unknown) = (
    filter: { _id: mongoose.Types.ObjectId | string },
    update: { $set: Record<string, unknown> },
    options?: Record<string, unknown>
  ) => {
    assert.equal(options?.returnDocument, "after");
    assert.equal(options?.new, undefined);
    return {
    select: async () => {
      const u = stores.users.get(String(filter._id));
      if (!u) return null;
      if (update.$set.assignedWard !== undefined) {
        u.assignedWard = update.$set.assignedWard
          ? new mongoose.Types.ObjectId(String(update.$set.assignedWard))
          : null;
      }
      if (update.$set.isActive !== undefined) {
        u.isActive = Boolean(update.$set.isActive);
      }
      if (update.$set.name !== undefined) {
        u.name = String(update.$set.name);
      }
      return { ...u, toObject: () => ({ ...u }) };
    },
  };
  };

  (Complaint.findById as unknown) = (id: string) => ({
    lean: async () => stores.complaints.get(String(id)) ?? null,
    then(resolve: (val: unknown) => void) {
      resolve(stores.complaints.get(String(id)) ?? null);
    },
  });

  (Complaint.findOneAndUpdate as unknown) = async (
    filter: {
      _id: mongoose.Types.ObjectId | string;
      status?: { $ne?: string };
      $or?: Array<{
        assignmentStatus?: string;
        requiresManualAssignment?: boolean;
      }>;
    },
    update: {
      $set?: Record<string, unknown>;
      $push?: Record<string, Record<string, unknown>>;
    },
    options?: Record<string, unknown>
  ) => {
    assert.equal(options?.returnDocument, "after");
    assert.equal(options?.new, undefined);
    const c = stores.complaints.get(String(filter._id));
    if (!c) return null;
    if (filter.status?.$ne && c.status === filter.status.$ne) {
      return null;
    }
    if (filter.$or) {
      const matched = filter.$or.some(
        (cond) =>
          (cond.assignmentStatus !== undefined &&
            c.assignmentStatus === cond.assignmentStatus) ||
          (cond.requiresManualAssignment !== undefined &&
            c.requiresManualAssignment === cond.requiresManualAssignment)
      );
      if (!matched) return null;
    }
    if (update.$set) {
      Object.assign(c, update.$set);
    }
    if (update.$push?.processingHistory) {
      c.processingHistory.push(update.$push.processingHistory);
    }
    if (update.$push?.statusHistory) {
      c.statusHistory.push(update.$push.statusHistory);
    }
    return c;
  };

  (Complaint.updateMany as unknown) = async () => ({ modifiedCount: 0 });

  (Complaint.find as unknown) = () => ({
    sort: () => ({
      limit: () => ({
        lean: async () =>
          Array.from(stores.complaints.values()).filter(
            (c) =>
              c.status !== "resolved" &&
              (c.assignmentStatus === "manual_review" ||
                c.requiresManualAssignment)
          ),
      }),
    }),
  });

  (Complaint.countDocuments as unknown) = async () => 0;

  (Notification.findOneAndUpdate as unknown) = async (
    filter: {
      recipientId: mongoose.Types.ObjectId | string;
      complaintId: mongoose.Types.ObjectId | string;
      type: string;
    },
    update: { $set: { title: string; message: string; isRead: boolean } },
    options?: Record<string, unknown>
  ) => {
    assert.equal(options?.returnDocument, "after");
    assert.equal(options?.new, undefined);
    const entry: StoredNotification = {
      recipientId: String(filter.recipientId),
      complaintId: String(filter.complaintId),
      type: filter.type,
      title: update.$set.title,
      message: update.$set.message,
      isRead: update.$set.isRead,
    };
    const existingIdx = stores.notifications.findIndex(
      (n) =>
        n.recipientId === entry.recipientId &&
        n.complaintId === entry.complaintId &&
        n.type === entry.type
    );
    if (existingIdx >= 0) {
      stores.notifications[existingIdx] = entry;
    } else {
      stores.notifications.push(entry);
    }
    return entry;
  };

  return () => {
    Ward.findById = origWardFindById;
    Ward.updateOne = origWardUpdateOne;
    Ward.updateMany = origWardUpdateMany;
    Ward.findByIdAndUpdate = origWardFindByIdAndUpdate;
    User.findById = origUserFindById;
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
    User.updateOne = origUserUpdateOne;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    Complaint.findById = origComplaintFindById;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.updateMany = origComplaintUpdateMany;
    Complaint.find = origComplaintFind;
    Complaint.countDocuments = origComplaintCountDocuments;
    Notification.findOneAndUpdate = origNotificationFindOneAndUpdate;
  };
}

test("1. Successful manual assignment updates complaint fields, processingHistory, statusHistory, and creates citizen & officer notifications", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const onAssigned = (payload: unknown) =>
    emitted.push({ event: "complaint.assigned", payload });
  complaintEventBus.on("complaint.assigned", onAssigned);

  try {
    let statusCode = 0;
    let body: {
      success?: boolean;
      data?: {
        complaint?: {
          assignmentStatus?: string;
          wardName?: string;
          wardCode?: string;
          assignedOfficerName?: string;
          requiresManualAssignment?: boolean;
          isDemoWardFallback?: boolean;
        };
      };
    } = {};

    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
          note: "Verified GPS near North Lake Zone",
        },
      } as unknown as AuthenticatedRequest,
      {
        status(code: number) {
          statusCode = code;
          return {
            json(payload: unknown) {
              body = payload as typeof body;
            },
          };
        },
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.equal(statusCode, 200);
    assert.equal(body.success, true);
    assert.equal(body.data?.complaint?.assignmentStatus, "assigned");
    assert.equal(body.data?.complaint?.requiresManualAssignment, false);
    assert.equal(body.data?.complaint?.isDemoWardFallback, false);
    assert.equal(body.data?.complaint?.wardName, "North Lake Zone");
    assert.equal(body.data?.complaint?.wardCode, "NLZ-01");
    assert.equal(body.data?.complaint?.assignedOfficerName, "Officer Asha");

    const updated = stores.complaints.get(stores.complaintId.toString())!;
    assert.equal(updated.wardId?.toString(), stores.ward1Id.toString());
    assert.equal(
      updated.assignedOfficer?.toString(),
      stores.officer1Id.toString()
    );
    assert.equal(updated.assignmentStatus, "assigned");
    assert.equal(updated.requiresManualAssignment, false);
    assert.ok(updated.assignedAt instanceof Date);

    // Processing history updated atomically
    const manualStep = updated.processingHistory.find(
      (h) => h.step === "manual_assignment"
    );
    assert.ok(manualStep);
    assert.equal(manualStep.status, "success");

    // Status history updated atomically with admin audit trail
    const lastStatusEntry =
      updated.statusHistory[updated.statusHistory.length - 1];
    assert.equal(lastStatusEntry.status, "pending");
    assert.equal(lastStatusEntry.previousStatus, "pending");
    assert.equal(
      String(lastStatusEntry.updatedBy),
      stores.adminId.toString()
    );
    assert.equal(lastStatusEntry.updatedByRole, "admin");
    assert.equal(lastStatusEntry.note, "Verified GPS near North Lake Zone");

    // Notifications created for BOTH Officer and Citizen
    assert.equal(stores.notifications.length, 2);
    const officerNotif = stores.notifications.find(
      (n) => n.recipientId === stores.officer1Id.toString()
    );
    const citizenNotif = stores.notifications.find(
      (n) => n.recipientId === stores.citizenId.toString()
    );
    assert.ok(officerNotif);
    assert.equal(officerNotif.type, "complaint_assigned");
    assert.ok(officerNotif.message.includes("JR-20261215-MR001"));
    assert.ok(citizenNotif);
    assert.equal(citizenNotif.type, "complaint_assigned");
    assert.ok(citizenNotif.message.includes("Officer Asha"));

    // Socket event emitted
    assert.equal(emitted.length, 1);

    // Queue query no longer returns the newly assigned complaint
    let queueBody: { data?: { complaints?: unknown[] } } = {};
    await getManualReviewComplaints(
      { user: { id: stores.adminId.toString(), role: "admin" } } as AuthenticatedRequest,
      {
        status: () => ({
          json: (payload: unknown) => {
            queueBody = payload as typeof queueBody;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );
    assert.equal(queueBody.data?.complaints?.length, 0);
  } finally {
    complaintEventBus.off("complaint.assigned", onAssigned);
    restore();
  }
});

test("2. Unauthorized Citizen and Officer access is rejected (403) at both middleware and controller", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    const adminOnly = authorize("admin");

    for (const role of ["citizen", "officer"] as const) {
      let mwErr: { statusCode?: number } | undefined;
      adminOnly(
        { user: { id: stores.citizenId.toString(), role } } as AuthenticatedRequest,
        {} as never,
        (err) => {
          mwErr = err as { statusCode?: number };
        }
      );
      assert.equal(mwErr?.statusCode, 403);

      let ctrlErr: { statusCode?: number } | undefined;
      await manualAssignComplaint(
        {
          user: { id: stores.citizenId.toString(), role },
          params: { id: stores.complaintId.toString() },
          body: {
            wardId: stores.ward1Id.toString(),
            officerId: stores.officer1Id.toString(),
          },
        } as unknown as AuthenticatedRequest,
        {} as never,
        (err) => {
          ctrlErr = err as { statusCode?: number };
        }
      );
      assert.equal(ctrlErr?.statusCode, 403);
    }
  } finally {
    restore();
  }
});

test("3. Invalid Officer ID, invalid Ward ID, and invalid Complaint ID are rejected cleanly", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    // Malformed complaint ID -> 400
    let badCompErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: "not-a-mongo-id" },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        badCompErr = err as { statusCode?: number };
      }
    );
    assert.equal(badCompErr?.statusCode, 400);

    // Malformed officerId -> ZodError (400)
    let badOfficerZod: unknown;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: "bad-officer-id",
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        badOfficerZod = err;
      }
    );
    assert.ok(badOfficerZod instanceof ZodError);

    // Malformed wardId -> ZodError (400)
    let badWardZod: unknown;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: "bad-ward-id",
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        badWardZod = err;
      }
    );
    assert.ok(badWardZod instanceof ZodError);

    // Nonexistent wardId -> 404
    let missingWardErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: new mongoose.Types.ObjectId().toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        missingWardErr = err as { statusCode?: number };
      }
    );
    assert.equal(missingWardErr?.statusCode, 404);

    // Nonexistent officerId -> 404
    let missingOffErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: new mongoose.Types.ObjectId().toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        missingOffErr = err as { statusCode?: number };
      }
    );
    assert.equal(missingOffErr?.statusCode, 404);

    // Citizen ID supplied as officerId -> 400
    let wrongRoleErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.citizenId.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        wrongRoleErr = err as { statusCode?: number };
      }
    );
    assert.equal(wrongRoleErr?.statusCode, 400);
  } finally {
    restore();
  }
});

test("4. Inactive Officer and Inactive Ward are rejected across manual assignment and officer/ward assignment", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    // Inactive Officer in manualAssignComplaint -> 400
    let inactiveOffErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.inactiveOfficerId.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        inactiveOffErr = err as { statusCode?: number };
      }
    );
    assert.equal(inactiveOffErr?.statusCode, 400);

    // Inactive Ward in manualAssignComplaint -> 400
    let inactiveWardErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.inactiveWardId.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        inactiveWardErr = err as { statusCode?: number };
      }
    );
    assert.equal(inactiveWardErr?.statusCode, 400);

    // Assigning a ward to an inactive officer via updateOfficer -> 400
    let updateInactiveOffErr: { statusCode?: number } | undefined;
    await updateOfficer(
      {
        params: { id: stores.inactiveOfficerId.toString() },
        body: { assignedWard: stores.ward2Id.toString() },
      } as never,
      {} as never,
      (err) => {
        updateInactiveOffErr = err as { statusCode?: number };
      }
    );
    assert.equal(updateInactiveOffErr?.statusCode, 400);

    // Assigning an officer to an inactive ward via updateWard -> 400
    let updateInactiveWardErr: { statusCode?: number } | undefined;
    await updateWard(
      {
        params: { id: stores.inactiveWardId.toString() },
        body: { assignedOfficer: stores.officer1Id.toString() },
      } as never,
      {} as never,
      (err) => {
        updateInactiveWardErr = err as { statusCode?: number };
      }
    );
    assert.equal(updateInactiveWardErr?.statusCode, 400);
  } finally {
    restore();
  }
});

test("5. Officer-Ward mismatch is rejected (400) without mutating complaint or creating notifications", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    // Officer 2 belongs to Ward 2, not Ward 1
    let mismatchErr: { statusCode?: number; message?: string } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer2Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        mismatchErr = err as { statusCode?: number; message?: string };
      }
    );
    assert.equal(mismatchErr?.statusCode, 400);
    assert.ok(mismatchErr?.message?.includes("not assigned to the selected ward"));
    assert.equal(stores.notifications.length, 0);
    assert.equal(
      stores.complaints.get(stores.complaintId.toString())?.assignmentStatus,
      "manual_review"
    );
  } finally {
    restore();
  }
});

test("6. Duplicate and conflicting assignments are rejected with 409", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    // Already assigned complaint -> 409
    let dupErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.assignedComplaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        dupErr = err as { statusCode?: number };
      }
    );
    assert.equal(dupErr?.statusCode, 409);

    // Already resolved complaint -> 409
    let resolvedErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.resolvedComplaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        resolvedErr = err as { statusCode?: number };
      }
    );
    assert.equal(resolvedErr?.statusCode, 409);

    // Second manual assignment attempt after first succeeds -> 409 and no extra notifications
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      { status: () => ({ json: () => {} }) } as never,
      (err) => {
        throw err;
      }
    );
    assert.equal(stores.notifications.length, 2);

    let secondAttemptErr: { statusCode?: number } | undefined;
    await manualAssignComplaint(
      {
        user: { id: stores.adminId.toString(), role: "admin" },
        params: { id: stores.complaintId.toString() },
        body: {
          wardId: stores.ward1Id.toString(),
          officerId: stores.officer1Id.toString(),
        },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        secondAttemptErr = err as { statusCode?: number };
      }
    );
    assert.equal(secondAttemptErr?.statusCode, 409);
    assert.equal(stores.notifications.length, 2);
  } finally {
    restore();
  }
});

test("7. createOfficer and updateOfficer return populated assignedWard metadata and sync bidirectional links", async () => {
  const stores = makeManualReviewFixtures();
  const restore = patchStores(stores);
  try {
    let createdPayload: {
      data?: {
        officer?: {
          _id?: string;
          assignedWard?: { _id?: unknown; name?: string; code?: string };
        };
      };
    } = {};

    await createOfficer(
      {
        body: {
          name: "New Ward Officer",
          email: "new.officer@jheelrakshak.local",
          password: "StrongPassword!123",
          assignedWard: stores.ward2Id.toString(),
        },
      } as never,
      {
        status: () => ({
          json: (payload: unknown) => {
            createdPayload = payload as typeof createdPayload;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );

    assert.ok(createdPayload.data?.officer?._id);
    assert.equal(createdPayload.data?.officer?.assignedWard?.name, "South Lake Zone");
    assert.equal(createdPayload.data?.officer?.assignedWard?.code, "SLZ-02");
    assert.equal(
      stores.wards.get(stores.ward2Id.toString())?.assignedOfficer?.toString(),
      createdPayload.data?.officer?._id
    );
    // Previous officer on Ward 2 (officer2Id) was cleanly unassigned
    assert.equal(
      stores.users.get(stores.officer2Id.toString())?.assignedWard,
      null
    );

    // Reassign officer2Id to Ward 1 via updateOfficer
    let updatedPayload: {
      data?: {
        officer?: {
          assignedWard?: { name?: string; code?: string };
        };
      };
    } = {};
    await updateOfficer(
      {
        params: { id: stores.officer2Id.toString() },
        body: { assignedWard: stores.ward1Id.toString() },
      } as never,
      {
        status: () => ({
          json: (payload: unknown) => {
            updatedPayload = payload as typeof updatedPayload;
          },
        }),
      } as never,
      (err) => {
        throw err;
      }
    );
    assert.equal(updatedPayload.data?.officer?.assignedWard?.name, "North Lake Zone");
    assert.equal(
      stores.wards.get(stores.ward1Id.toString())?.assignedOfficer?.toString(),
      stores.officer2Id.toString()
    );
  } finally {
    restore();
  }
});
