import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { Server as SocketIOServer } from "socket.io";
import { env } from "../config/env.js";
import {
  updateOfficer,
  updateWard,
} from "../controllers/adminController.js";
import {
  getAssignedComplaints,
  getComplaintById,
  resolveComplaint,
  updateComplaintStatus,
} from "../controllers/complaintController.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { DEMO_WARDS } from "../seeds/demoWards.js";
import {
  authenticateSocketToken,
  disconnectUserSockets,
} from "../sockets/socketServer.js";
import { processComplaintJob } from "../workers/complaintWorker.js";
import { getComplaintQueue } from "../queues/complaintQueue.js";
import { closeRedisConnections } from "../config/redis.js";

test.after(async () => {
  await getComplaintQueue().close().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

const VALID_PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeInMemoryStores() {
  const ward1Id = new mongoose.Types.ObjectId();
  const ward2Id = new mongoose.Types.ObjectId();
  const off1Id = new mongoose.Types.ObjectId();
  const off2Id = new mongoose.Types.ObjectId();
  const comp1Id = new mongoose.Types.ObjectId();

  const wards = new Map<
    string,
    {
      _id: mongoose.Types.ObjectId;
      name: string;
      code: string;
      assignedOfficer: mongoose.Types.ObjectId | null;
      isActive: boolean;
    }
  >([
    [
      ward1Id.toString(),
      {
        _id: ward1Id,
        name: "Ward One",
        code: "W1",
        assignedOfficer: off1Id,
        isActive: true,
      },
    ],
    [
      ward2Id.toString(),
      {
        _id: ward2Id,
        name: "Ward Two",
        code: "W2",
        assignedOfficer: null,
        isActive: true,
      },
    ],
  ]);

  const users = new Map<
    string,
    {
      _id: mongoose.Types.ObjectId;
      name: string;
      email: string;
      role: "officer" | "citizen" | "admin";
      assignedWard: mongoose.Types.ObjectId | null;
      isActive: boolean;
    }
  >([
    [
      off1Id.toString(),
      {
        _id: off1Id,
        name: "Officer One",
        email: "off1@example.com",
        role: "officer",
        assignedWard: ward1Id,
        isActive: true,
      },
    ],
    [
      off2Id.toString(),
      {
        _id: off2Id,
        name: "Officer Two",
        email: "off2@example.com",
        role: "officer",
        assignedWard: null,
        isActive: true,
      },
    ],
  ]);

  const complaints = new Map<
    string,
    {
      _id: mongoose.Types.ObjectId;
      complaintId: string;
      citizenId: mongoose.Types.ObjectId;
      wardId: mongoose.Types.ObjectId | null;
      assignedOfficer: mongoose.Types.ObjectId | null;
      assignmentStatus: string;
      requiresManualAssignment: boolean;
      status: "pending" | "in_progress" | "resolved";
    }
  >([
    [
      comp1Id.toString(),
      {
        _id: comp1Id,
        complaintId: "JR-P1-0001",
        citizenId: new mongoose.Types.ObjectId(),
        wardId: ward1Id,
        assignedOfficer: off1Id,
        assignmentStatus: "assigned",
        requiresManualAssignment: false,
        status: "pending",
      },
    ],
  ]);

  return { ward1Id, ward2Id, off1Id, off2Id, comp1Id, wards, users, complaints };
}

function patchAdminModels(stores: ReturnType<typeof makeInMemoryStores>) {
  const origWardFindById = Ward.findById;
  const origWardUpdateOne = Ward.updateOne;
  const origWardUpdateMany = Ward.updateMany;
  const origWardFindByIdAndUpdate = Ward.findByIdAndUpdate;
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;
  const origUserUpdateOne = User.updateOne;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origComplaintUpdateMany = Complaint.updateMany;
  const origComplaintFindById = Complaint.findById;
  const origComplaintFind = Complaint.find;
  const origComplaintAggregate = Complaint.aggregate;
  const origComplaintCountDocuments = Complaint.countDocuments;

  (Ward.findById as unknown) = (id: string) => ({
    select: () => stores.wards.get(id.toString()) ?? null,
    ...((stores.wards.get(id.toString()) as object) ?? {}),
    then(resolve: (v: unknown) => void) {
      resolve(stores.wards.get(id.toString()) ?? null);
    },
  });
  (Ward.updateOne as unknown) = async (
    filter: { _id: mongoose.Types.ObjectId | string; assignedOfficer?: mongoose.Types.ObjectId },
    update: { $set: Record<string, unknown> }
  ) => {
    const w = stores.wards.get(filter._id.toString());
    if (!w) return { modifiedCount: 0 };
    if (
      filter.assignedOfficer &&
      w.assignedOfficer?.toString() !== filter.assignedOfficer.toString()
    ) {
      return { modifiedCount: 0 };
    }
    Object.assign(w, update.$set);
    return { modifiedCount: 1 };
  };
  (Ward.updateMany as unknown) = async (
    filter: { _id?: { $ne?: mongoose.Types.ObjectId }; assignedOfficer?: string },
    update: { $set: Record<string, unknown> }
  ) => {
    for (const w of stores.wards.values()) {
      const neOk = !filter._id?.$ne || w._id.toString() !== filter._id.$ne.toString();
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
    const w = stores.wards.get(id.toString());
    if (!w) return null;
    if (update.$set.assignedOfficer !== undefined) {
      w.assignedOfficer = update.$set.assignedOfficer
        ? new mongoose.Types.ObjectId(String(update.$set.assignedOfficer))
        : null;
    }
    return w;
  };

  (User.findById as unknown) = (id: string) => ({
    select: async () => stores.users.get(id.toString()) ?? null,
  });
  (User.findOne as unknown) = async (filter: {
    _id: string;
    role?: string;
  }) => {
    const u = stores.users.get(filter._id.toString());
    if (!u) return null;
    if (filter.role && u.role !== filter.role) return null;
    return u;
  };
  (User.updateOne as unknown) = async (
    filter: { _id: mongoose.Types.ObjectId | string; assignedWard?: mongoose.Types.ObjectId },
    update: { $set: Record<string, unknown> }
  ) => {
    const u = stores.users.get(filter._id.toString());
    if (!u) return { modifiedCount: 0 };
    if (
      filter.assignedWard &&
      u.assignedWard?.toString() !== filter.assignedWard.toString()
    ) {
      return { modifiedCount: 0 };
    }
    if (update.$set.assignedWard !== undefined) {
      u.assignedWard = update.$set.assignedWard
        ? new mongoose.Types.ObjectId(String(update.$set.assignedWard))
        : null;
    }
    return { modifiedCount: 1 };
  };
  (User.findOneAndUpdate as unknown) = (
    filter: { _id: mongoose.Types.ObjectId | string; role?: string },
    update: { $set: Record<string, unknown> }
  ) => ({
    select: async () => {
      const u = stores.users.get(filter._id.toString());
      if (!u) return null;
      if (update.$set.assignedWard !== undefined) {
        u.assignedWard = update.$set.assignedWard
          ? new mongoose.Types.ObjectId(String(update.$set.assignedWard))
          : null;
      }
      if (update.$set.isActive !== undefined) {
        u.isActive = Boolean(update.$set.isActive);
      }
      return { ...u, toObject: () => ({ ...u }) };
    },
  });

  (Complaint.updateMany as unknown) = async (
    filter: {
      wardId?: mongoose.Types.ObjectId | string;
      assignedOfficer?: mongoose.Types.ObjectId;
      status?: { $ne?: string };
    },
    update: { $set: Record<string, unknown> }
  ) => {
    for (const c of stores.complaints.values()) {
      const wardOk = !filter.wardId || c.wardId?.toString() === filter.wardId.toString();
      const offOk =
        !filter.assignedOfficer ||
        c.assignedOfficer?.toString() === filter.assignedOfficer.toString();
      const statusOk = !filter.status?.$ne || c.status !== filter.status.$ne;
      if (wardOk && offOk && statusOk) Object.assign(c, update.$set);
    }
    return { modifiedCount: 1 };
  };

  (Complaint.findById as unknown) = (id: string) => {
    const doc = stores.complaints.get(id.toString()) ?? null;
    return {
      lean: async () => doc,
      then(resolve: (v: unknown) => void) {
        resolve(doc);
      },
    };
  };

  (Complaint.find as unknown) = (query: Record<string, unknown>) => ({
    sort: () => ({
      limit: () => ({
        lean: async () => {
          const orList = (query.$or as Array<Record<string, unknown>>) || [query];
          return Array.from(stores.complaints.values()).filter((c) =>
            orList.some((cond) => {
              if ("wardId" in cond) {
                if (cond.wardId === null) {
                  if (c.wardId !== null) return false;
                } else if (c.wardId?.toString() !== cond.wardId?.toString()) {
                  return false;
                }
              }
              if ("assignedOfficer" in cond) {
                if (c.assignedOfficer?.toString() !== cond.assignedOfficer?.toString()) {
                  return false;
                }
              }
              return true;
            })
          );
        },
      }),
    }),
  });
  (Complaint.aggregate as unknown) = async () => [];
  (Complaint.countDocuments as unknown) = async () => 0;

  return () => {
    Ward.findById = origWardFindById;
    Ward.updateOne = origWardUpdateOne;
    Ward.updateMany = origWardUpdateMany;
    Ward.findByIdAndUpdate = origWardFindByIdAndUpdate;
    User.findById = origUserFindById;
    User.findOne = origUserFindOne;
    User.updateOne = origUserUpdateOne;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    Complaint.updateMany = origComplaintUpdateMany;
    Complaint.findById = origComplaintFindById;
    Complaint.find = origComplaintFind;
    Complaint.aggregate = origComplaintAggregate;
    Complaint.countDocuments = origComplaintCountDocuments;
  };
}

test("1. Reassigning a ward clears previous officer's assignedWard and enforces 403 on read/update/resolve", async () => {
  const stores = makeInMemoryStores();
  const restore = patchAdminModels(stores);
  try {
    let adminErr: unknown;
    await updateWard(
      {
        params: { id: stores.ward1Id.toString() },
        body: { assignedOfficer: stores.off2Id.toString() },
      } as never,
      { status: () => ({ json: () => {} }) } as never,
      (e) => {
        adminErr = e;
      }
    );
    assert.equal(adminErr, undefined);

    const off1 = stores.users.get(stores.off1Id.toString())!;
    const off2 = stores.users.get(stores.off2Id.toString())!;
    const ward1 = stores.wards.get(stores.ward1Id.toString())!;
    const comp1 = stores.complaints.get(stores.comp1Id.toString())!;

    assert.equal(off1.assignedWard, null);
    assert.equal(off2.assignedWard?.toString(), stores.ward1Id.toString());
    assert.equal(ward1.assignedOfficer?.toString(), stores.off2Id.toString());
    assert.equal(comp1.assignedOfficer?.toString(), stores.off2Id.toString());

    const formerOfficerReqUser = {
      id: stores.off1Id.toString(),
      role: "officer" as const,
      assignedWard: null,
    };

    // Former officer receives 403 on GET /complaints/:id
    let getErr: { statusCode?: number } | undefined;
    await getComplaintById(
      {
        user: formerOfficerReqUser,
        params: { id: stores.comp1Id.toString() },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        getErr = e as { statusCode?: number };
      }
    );
    assert.equal(getErr?.statusCode, 403);

    // Former officer receives 403 on PATCH /complaints/:id/status
    let statusErr: { statusCode?: number } | undefined;
    await updateComplaintStatus(
      {
        user: formerOfficerReqUser,
        params: { id: stores.comp1Id.toString() },
        body: { status: "in_progress" },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        statusErr = e as { statusCode?: number };
      }
    );
    assert.equal(statusErr?.statusCode, 403);

    // Former officer receives 403 on POST /complaints/:id/resolve
    comp1.status = "in_progress";
    let resolveErr: { statusCode?: number } | undefined;
    await resolveComplaint(
      {
        user: formerOfficerReqUser,
        params: { id: stores.comp1Id.toString() },
        file: { buffer: VALID_PNG_HEADER },
        body: { resolutionNotes: "Attempted unauthorized resolution after removal" },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        resolveErr = e as { statusCode?: number };
      }
    );
    assert.equal(resolveErr?.statusCode, 403);

    // Former officer sees 0 complaints from old ward in GET /complaints/assigned
    let listPayload: { data?: { complaints?: unknown[] } } | undefined;
    await getAssignedComplaints(
      { user: formerOfficerReqUser, query: {} } as unknown as AuthenticatedRequest,
      {
        status: () => ({
          json: (body: unknown) => {
            listPayload = body as { data?: { complaints?: unknown[] } };
          },
        }),
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(listPayload?.data?.complaints?.length, 0);
  } finally {
    restore();
  }
});

test("2. Moving officer to another ward or null clears previous ward's assignedOfficer and blocks old ward access (403)", async () => {
  const stores = makeInMemoryStores();
  const restore = patchAdminModels(stores);
  try {
    // Move Officer 1 from Ward 1 to Ward 2
    await updateOfficer(
      {
        params: { id: stores.off1Id.toString() },
        body: { assignedWard: stores.ward2Id.toString() },
      } as never,
      { status: () => ({ json: () => {} }) } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(stores.wards.get(stores.ward1Id.toString())!.assignedOfficer, null);
    assert.equal(
      stores.wards.get(stores.ward2Id.toString())!.assignedOfficer?.toString(),
      stores.off1Id.toString()
    );
    assert.equal(
      stores.users.get(stores.off1Id.toString())!.assignedWard?.toString(),
      stores.ward2Id.toString()
    );

    // Officer 1 moved to Ward 2 cannot read or update Ward 1 complaint
    let err: { statusCode?: number } | undefined;
    await getComplaintById(
      {
        user: {
          id: stores.off1Id.toString(),
          role: "officer",
          assignedWard: stores.ward2Id.toString(),
        },
        params: { id: stores.comp1Id.toString() },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        err = e as { statusCode?: number };
      }
    );
    assert.equal(err?.statusCode, 403);

    // Clear officer assignment via assignedWard: null
    await updateOfficer(
      {
        params: { id: stores.off1Id.toString() },
        body: { assignedWard: null },
      } as never,
      { status: () => ({ json: () => {} }) } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(stores.wards.get(stores.ward2Id.toString())!.assignedOfficer, null);
    assert.equal(stores.users.get(stores.off1Id.toString())!.assignedWard, null);
  } finally {
    restore();
  }
});

test("3. Concurrent assignment calls maintain consistent bidirectional Ward <-> Officer links", async () => {
  const stores = makeInMemoryStores();
  const restore = patchAdminModels(stores);
  try {
    await Promise.all([
      updateWard(
        {
          params: { id: stores.ward1Id.toString() },
          body: { assignedOfficer: stores.off2Id.toString() },
        } as never,
        { status: () => ({ json: () => {} }) } as never,
        (e) => {
          throw e;
        }
      ),
      updateOfficer(
        {
          params: { id: stores.off1Id.toString() },
          body: { assignedWard: stores.ward2Id.toString() },
        } as never,
        { status: () => ({ json: () => {} }) } as never,
        (e) => {
          throw e;
        }
      ),
    ]);

    for (const ward of stores.wards.values()) {
      if (ward.assignedOfficer) {
        const officer = stores.users.get(ward.assignedOfficer.toString());
        assert.equal(officer?.assignedWard?.toString(), ward._id.toString());
      }
    }
    for (const user of stores.users.values()) {
      if (user.assignedWard) {
        const ward = stores.wards.get(user.assignedWard.toString());
        assert.equal(ward?.assignedOfficer?.toString(), user._id.toString());
      }
    }
  } finally {
    restore();
  }
});

test("4. Deactivated officer cannot establish a Socket.IO connection", async () => {
  const origFindById = User.findById;
  const offId = new mongoose.Types.ObjectId();
  try {
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: offId,
          role: "officer",
          assignedWard: null,
          isActive: false,
        }),
      }),
    });

    const token = jwt.sign({ userId: offId.toString(), role: "officer" }, env.JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
    });

    await assert.rejects(
      () => authenticateSocketToken(token),
      (err: Error) => err.message === "Account is deactivated"
    );
  } finally {
    User.findById = origFindById;
  }
});

test("5. Existing authenticated Socket.IO connections disconnect immediately on officer deactivation", async () => {
  const offId = new mongoose.Types.ObjectId();
  let disconnectedCount = 0;
  let emittedEvent = "";

  const fakeIo = {
    sockets: {
      sockets: new Map([
        [
          "sock-1",
          {
            user: { id: offId.toString(), role: "officer", assignedWard: "ward-1" },
            emit: (ev: string) => {
              emittedEvent = ev;
            },
            disconnect: (close?: boolean) => {
              if (close) disconnectedCount++;
            },
          },
        ],
        [
          "sock-other",
          {
            user: {
              id: new mongoose.Types.ObjectId().toString(),
              role: "officer",
              assignedWard: "ward-2",
            },
            emit: () => {},
            disconnect: () => {
              throw new Error("Should not disconnect unrelated user socket");
            },
          },
        ],
      ]),
    },
  } as unknown as SocketIOServer;

  const count = disconnectUserSockets(offId.toString(), fakeIo, false);
  assert.equal(count, 1);
  assert.equal(disconnectedCount, 1);
  assert.equal(emittedEvent, "auth.deactivated");
});

test("6. Background worker rejects inactive officer and routes complaint to manual_review", async () => {
  const origWardFind = Ward.find;
  const origComplaintFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origComplaintFindOne = Complaint.findOne;
  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origNotifFindOneAndUpdate = Notification.findOneAndUpdate;

  const wardId = new mongoose.Types.ObjectId();
  const inactiveOfficerId = new mongoose.Types.ObjectId();

  const fakeComplaint = {
    _id: new mongoose.Types.ObjectId(),
    complaintId: "JR-P1-INACTIVE-1",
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
          _id: wardId,
          ...DEMO_WARDS[1],
          assignedOfficer: inactiveOfficerId,
        },
      ],
    });
    (Complaint.findOneAndUpdate as unknown) = async () => fakeComplaint;
    (Complaint.findOne as unknown) = () => ({
      select: () => ({ lean: async () => null }),
    });
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: inactiveOfficerId,
        role: "officer",
        assignedWard: wardId,
        isActive: false,
      }),
    });
    (User.find as unknown) = () => ({
      select: () => ({ lean: async () => [] }),
    });
    (Notification.findOneAndUpdate as unknown) = async () => null;

    const result = await processComplaintJob({
      complaintId: fakeComplaint.complaintId,
      mongoId: fakeComplaint._id.toString(),
    });

    assert.equal(result.status, "manual_review");
    assert.equal(fakeComplaint.assignmentStatus, "manual_review");
    assert.equal(fakeComplaint.assignedOfficer, null);
    assert.equal(fakeComplaint.requiresManualAssignment, true);
    assert.ok(fakeComplaint.manualReviewReason.includes("deactivated"));
  } finally {
    Ward.find = origWardFind;
    Complaint.findOneAndUpdate = origComplaintFindOneAndUpdate;
    Complaint.findOne = origComplaintFindOne;
    User.findById = origUserFindById;
    User.find = origUserFind;
    Notification.findOneAndUpdate = origNotifFindOneAndUpdate;
  }
});
