import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { resolveComplaint } from "../controllers/complaintController.js";
import { Complaint } from "../models/Complaint.js";
import { AuthenticatedRequest } from "../middleware/auth.js";

const VALID_PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

test("1. resolveComplaint rejects missing after-cleanup image with 400", async () => {
  const req = {
    user: { id: new mongoose.Types.ObjectId().toString(), role: "officer" },
    params: { id: new mongoose.Types.ObjectId().toString() },
    body: { resolutionNotes: "Cleaned up the lake shore completely." },
  } as unknown as AuthenticatedRequest;

  let capturedErr: { statusCode?: number } | undefined;
  await resolveComplaint(req, {} as never, (err) => {
    capturedErr = err as { statusCode?: number };
  });
  assert.equal(capturedErr?.statusCode, 400);
});

test("2. resolveComplaint rejects invalid image magic bytes with 400", async () => {
  const req = {
    user: { id: new mongoose.Types.ObjectId().toString(), role: "officer" },
    params: { id: new mongoose.Types.ObjectId().toString() },
    file: { buffer: Buffer.from("not-an-image-at-all") },
    body: { resolutionNotes: "Cleaned up the lake shore completely." },
  } as unknown as AuthenticatedRequest;

  let capturedErr: { statusCode?: number } | undefined;
  await resolveComplaint(req, {} as never, (err) => {
    capturedErr = err as { statusCode?: number };
  });
  assert.equal(capturedErr?.statusCode, 400);
});

test("3. resolveComplaint rejects unauthorized officer with 403", async () => {
  const origFindById = Complaint.findById;
  try {
    (Complaint.findById as unknown) = async () => ({
      _id: new mongoose.Types.ObjectId(),
      assignedOfficer: new mongoose.Types.ObjectId(),
      wardId: new mongoose.Types.ObjectId(),
      status: "in_progress",
    });

    const req = {
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        role: "officer",
        assignedWard: new mongoose.Types.ObjectId().toString(),
      },
      params: { id: new mongoose.Types.ObjectId().toString() },
      file: { buffer: VALID_PNG_HEADER },
      body: { resolutionNotes: "Cleaned up the lake shore completely." },
    } as unknown as AuthenticatedRequest;

    let capturedErr: { statusCode?: number } | undefined;
    await resolveComplaint(req, {} as never, (err) => {
      capturedErr = err as { statusCode?: number };
    });
    assert.equal(capturedErr?.statusCode, 403);
  } finally {
    Complaint.findById = origFindById;
  }
});

test("4. resolveComplaint prevents duplicate resolution with 409", async () => {
  const origFindById = Complaint.findById;
  const officerId = new mongoose.Types.ObjectId();
  try {
    (Complaint.findById as unknown) = async () => ({
      _id: new mongoose.Types.ObjectId(),
      assignedOfficer: officerId,
      status: "resolved",
    });

    const req = {
      user: { id: officerId.toString(), role: "officer", assignedWard: null },
      params: { id: new mongoose.Types.ObjectId().toString() },
      file: { buffer: VALID_PNG_HEADER },
      body: { resolutionNotes: "Cleaned up the lake shore completely." },
    } as unknown as AuthenticatedRequest;

    let capturedErr: { statusCode?: number } | undefined;
    await resolveComplaint(req, {} as never, (err) => {
      capturedErr = err as { statusCode?: number };
    });
    assert.equal(capturedErr?.statusCode, 409);
  } finally {
    Complaint.findById = origFindById;
  }
});

test("5. resolveComplaint rejects resolution from pending status with 400", async () => {
  const origFindById = Complaint.findById;
  const officerId = new mongoose.Types.ObjectId();
  try {
    (Complaint.findById as unknown) = async () => ({
      _id: new mongoose.Types.ObjectId(),
      assignedOfficer: officerId,
      status: "pending",
    });

    const req = {
      user: { id: officerId.toString(), role: "officer", assignedWard: null },
      params: { id: new mongoose.Types.ObjectId().toString() },
      file: { buffer: VALID_PNG_HEADER },
      body: { resolutionNotes: "Cleaned up the lake shore completely." },
    } as unknown as AuthenticatedRequest;

    let capturedErr: { statusCode?: number } | undefined;
    await resolveComplaint(req, {} as never, (err) => {
      capturedErr = err as { statusCode?: number };
    });
    assert.equal(capturedErr?.statusCode, 400);
  } finally {
    Complaint.findById = origFindById;
  }
});
