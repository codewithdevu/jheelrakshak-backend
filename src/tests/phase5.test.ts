import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { Server as SocketIOServer } from "socket.io";
import {
  dispatchComplaintEventToRooms,
  getAuthorizedRoomsForUser,
} from "../sockets/socketServer.js";
import { updateComplaintStatus } from "../controllers/complaintController.js";
import { markNotificationAsRead } from "../controllers/notificationController.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { AuthenticatedRequest } from "../middleware/auth.js";

test("1. Room authorization isolates citizen, officer, and admin", () => {
  assert.deepEqual(
    getAuthorizedRoomsForUser({
      id: "cit-1",
      role: "citizen",
      assignedWard: null,
    }),
    ["citizen:cit-1"]
  );

  assert.deepEqual(
    getAuthorizedRoomsForUser({
      id: "off-1",
      role: "officer",
      assignedWard: "ward-1",
    }),
    ["officer:off-1", "ward:ward-1"]
  );

  assert.deepEqual(
    getAuthorizedRoomsForUser({
      id: "adm-1",
      role: "admin",
      assignedWard: null,
    }),
    ["admin"]
  );
});

test("2. dispatchComplaintEventToRooms targets only authorized rooms", () => {
  const emitted: Array<{ room: string; event: string }> = [];
  const fakeIo = {
    to(room: string | string[]) {
      return {
        emit(event: string) {
          const list = Array.isArray(room) ? room : [room];
          for (const r of list) {
            emitted.push({ room: r, event });
          }
        },
      };
    },
  } as unknown as SocketIOServer;

  dispatchComplaintEventToRooms(fakeIo, "complaint.assigned", {
    complaintId: "JR-1",
    mongoId: "m-1",
    citizenId: "cit-1",
    wardId: "ward-1",
    assignedOfficer: "off-1",
    timestamp: new Date().toISOString(),
  });

  assert.deepEqual(
    emitted.map((e) => e.room),
    ["officer:off-1", "ward:ward-1", "citizen:cit-1", "admin"]
  );

  emitted.length = 0;
  dispatchComplaintEventToRooms(fakeIo, "complaint.manual_review_required", {
    complaintId: "JR-2",
    mongoId: "m-2",
    timestamp: new Date().toISOString(),
  });

  assert.deepEqual(
    emitted.map((e) => e.room),
    ["admin"]
  );
});

test("3. updateComplaintStatus rejects unauthorized officer with 403", async () => {
  const origFindById = Complaint.findById;
  try {
    (Complaint.findById as unknown) = async () => ({
      _id: new mongoose.Types.ObjectId(),
      assignedOfficer: new mongoose.Types.ObjectId(),
      wardId: new mongoose.Types.ObjectId(),
      status: "pending",
    });

    const req = {
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        role: "officer",
        assignedWard: new mongoose.Types.ObjectId().toString(),
      },
      params: { id: new mongoose.Types.ObjectId().toString() },
      body: { status: "in_progress" },
    } as unknown as AuthenticatedRequest;

    let capturedErr: { statusCode?: number } | undefined;
    await updateComplaintStatus(req, {} as never, (err) => {
      capturedErr = err as { statusCode?: number };
    });

    assert.equal(capturedErr?.statusCode, 403);
  } finally {
    Complaint.findById = origFindById;
  }
});

test("4. markNotificationAsRead enforces recipient ownership (404 for other user)", async () => {
  const origFindOneAndUpdate = Notification.findOneAndUpdate;
  try {
    (Notification.findOneAndUpdate as unknown) = () => ({
      lean: async () => null,
    });

    const req = {
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        role: "officer",
        assignedWard: null,
      },
      params: { id: new mongoose.Types.ObjectId().toString() },
    } as unknown as AuthenticatedRequest;

    let capturedErr: { statusCode?: number } | undefined;
    await markNotificationAsRead(req, {} as never, (err) => {
      capturedErr = err as { statusCode?: number };
    });

    assert.equal(capturedErr?.statusCode, 404);
  } finally {
    Notification.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test("5. Persisted notifications remain retrievable after missed Pub/Sub events", async () => {
  const origFind = Notification.find;
  const origCountDocuments = Notification.countDocuments;
  try {
    const userId = new mongoose.Types.ObjectId();
    (Notification.find as unknown) = () => ({
      sort: () => ({
        skip: () => ({
          limit: () => ({
            lean: async () => [
              {
                _id: new mongoose.Types.ObjectId(),
                recipientId: userId,
                title: "Missed Real-Time Alert",
                message: "Persisted in MongoDB during Redis outage",
                isRead: false,
              },
            ],
          }),
        }),
      }),
    });
    (Notification.countDocuments as unknown) = async () => 1;

    const { getNotifications } = await import(
      "../controllers/notificationController.js"
    );
    let jsonBody: unknown = null;
    const res = {
      status() {
        return {
          json(body: unknown) {
            jsonBody = body;
          },
        };
      },
    };
    await getNotifications(
      {
        user: { id: userId.toString(), role: "officer", assignedWard: null },
        query: { page: "1", limit: "20" },
      } as unknown as AuthenticatedRequest,
      res as never,
      () => {}
    );

    const parsed = jsonBody as {
      success: boolean;
      data: { unreadCount: number; notifications: Array<{ title: string }> };
    };
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.unreadCount, 1);
    assert.equal(parsed.data.notifications[0].title, "Missed Real-Time Alert");
  } finally {
    Notification.find = origFind;
    Notification.countDocuments = origCountDocuments;
  }
});
