import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Server as SocketIOServer } from "socket.io";
import { getResolutionCloudinaryFolder } from "../controllers/complaintController.js";
import { publishEventWithFallback } from "../services/eventEmitter.js";
import {
  createDeduplicatedDispatcher,
  dispatchComplaintEventToRooms,
} from "../sockets/socketServer.js";

test("1. getResolutionCloudinaryFolder isolates test uploads and preserves production folder", () => {
  assert.equal(
    getResolutionCloudinaryFolder("jheelrakshak/test"),
    "jheelrakshak/test/resolutions"
  );
  assert.equal(
    getResolutionCloudinaryFolder("jheelrakshak/test/sub"),
    "jheelrakshak/test/sub/resolutions"
  );
  assert.equal(
    getResolutionCloudinaryFolder("jheelrakshak/complaints"),
    "jheelrakshak/resolutions"
  );
});

test("2. publishEventWithFallback publishes while Redis is connecting (does not skip first event)", async () => {
  let published = false;
  let fallbackCalled = false;
  const connectingRedis = {
    status: "connecting" as const,
    async publish() {
      published = true;
      return 1;
    },
  };

  const result = await publishEventWithFallback(
    connectingRedis,
    "jheelrakshak:events",
    "{}",
    () => {
      fallbackCalled = true;
    },
    500
  );

  assert.equal(result, "redis");
  assert.equal(published, true);
  assert.equal(fallbackCalled, false);
});

test("3. publishEventWithFallback triggers fallback once on timeout and handles late rejection safely", async () => {
  let fallbackCount = 0;
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount++;
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const lateRejectRedis = {
      status: "connecting" as const,
      publish() {
        return new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("late redis failure")), 80);
        });
      },
    };

    const res = await publishEventWithFallback(
      lateRejectRedis,
      "jheelrakshak:events",
      "{}",
      () => {
        fallbackCount++;
      },
      20
    );

    assert.equal(res, "fallback");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fallbackCount, 1);
    assert.equal(unhandledCount, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("4. createDeduplicatedDispatcher deduplicates identical eventId and allows distinct eventIds in same ms", () => {
  const delivered: string[] = [];
  const dispatch = createDeduplicatedDispatcher((_ev, payload) => {
    delivered.push(payload.eventId ?? "none");
  }, 5000);

  const sharedTs = "2026-12-13T15:30:00.000Z";
  dispatch("complaint.status_updated", {
    eventId: "ev-1",
    complaintId: "JR-1",
    mongoId: "m-1",
    status: "in_progress",
    timestamp: sharedTs,
  });
  // Duplicate delivery of ev-1 (e.g. local + Redis Pub/Sub)
  dispatch("complaint.status_updated", {
    eventId: "ev-1",
    complaintId: "JR-1",
    mongoId: "m-1",
    status: "in_progress",
    timestamp: sharedTs,
  });
  // Distinct event in the same millisecond
  dispatch("complaint.status_updated", {
    eventId: "ev-2",
    complaintId: "JR-1",
    mongoId: "m-1",
    status: "in_progress",
    timestamp: sharedTs,
  });

  assert.deepEqual(delivered, ["ev-1", "ev-2"]);
});

test("5. dispatchComplaintEventToRooms delivers once to officer in both officer and ward rooms", async () => {
  const httpServer = createServer();
  const io = new SocketIOServer(httpServer);
  let receivedCount = 0;

  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const ws = new WebSocket(
    `ws://localhost:${port}/socket.io/?EIO=4&transport=websocket`
  );

  try {
    const joined = new Promise<void>((resolve) => {
      io.on("connection", (socket) => {
        socket.join(["officer:off-1", "ward:ward-1"]);
        resolve();
      });
    });

    ws.addEventListener("message", (ev) => {
      const msg = String(ev.data);
      if (msg.startsWith("0")) {
        ws.send("40");
      } else if (msg.startsWith('42["complaint.assigned"')) {
        receivedCount++;
      }
    });

    await joined;

    dispatchComplaintEventToRooms(io, "complaint.assigned", {
      eventId: "ev-multi-1",
      complaintId: "JR-MULTI",
      mongoId: "m-multi",
      assignedOfficer: "off-1",
      wardId: "ward-1",
      citizenId: "cit-1",
      timestamp: new Date().toISOString(),
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(receivedCount, 1);
  } finally {
    ws.close();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
