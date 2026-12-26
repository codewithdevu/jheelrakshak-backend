import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { updateOfficer } from "../controllers/adminController.js";
import { login, signToken } from "../controllers/authController.js";
import { AuthenticatedRequest, authenticate } from "../middleware/auth.js";
import { User } from "../models/User.js";
import { authenticateSocketToken } from "../sockets/socketServer.js";

test("1. User model defaults tokenVersion to 0 and signToken embeds tokenVersion in HS256 JWT", () => {
  const newUser = new User({
    name: "Token Test User",
    email: "token.user@example.com",
    password: "StrongPassword!123",
  });
  assert.equal(newUser.tokenVersion, 0);

  const token = signToken(newUser._id.toString(), "citizen", 2);
  const decoded = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
  }) as jwt.JwtPayload;
  assert.equal(decoded.tokenVersion, 2);
});

test("2. REST authenticate rejects stale and missing tokenVersion with 401 and accepts current tokenVersion", async () => {
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: userId,
          role: "citizen",
          assignedWard: null,
          isActive: true,
          tokenVersion: 2,
        }),
      }),
    });

    // Valid current tokenVersion succeeds
    const validToken = signToken(userId.toString(), "citizen", 2);
    const validReq = {
      headers: { authorization: `Bearer ${validToken}` },
    } as unknown as AuthenticatedRequest;
    let validErr: unknown;
    await authenticate(validReq, {} as never, (err) => {
      validErr = err;
    });
    assert.equal(validErr, undefined);
    assert.equal(validReq.user?.id, userId.toString());

    // Stale pre-reset tokenVersion (0 < 2) fails with 401
    const staleToken = signToken(userId.toString(), "citizen", 0);
    const staleReq = {
      headers: { authorization: `Bearer ${staleToken}` },
    } as unknown as AuthenticatedRequest;
    let staleErr: { statusCode?: number; message?: string } | undefined;
    await authenticate(staleReq, {} as never, (err) => {
      staleErr = err as { statusCode?: number; message?: string };
    });
    assert.equal(staleErr?.statusCode, 401);
    assert.equal(staleErr?.message, "Token has been revoked");

    // Legacy token missing tokenVersion fails with 401
    const noVerToken = jwt.sign(
      { userId: userId.toString(), role: "citizen" },
      env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: "1h" }
    );
    const noVerReq = {
      headers: { authorization: `Bearer ${noVerToken}` },
    } as unknown as AuthenticatedRequest;
    let noVerErr: { statusCode?: number } | undefined;
    await authenticate(noVerReq, {} as never, (err) => {
      noVerErr = err as { statusCode?: number };
    });
    assert.equal(noVerErr?.statusCode, 401);
  } finally {
    User.findById = origFindById;
  }
});

test("3. Socket.IO authenticateSocketToken rejects stale and missing tokenVersion and accepts current tokenVersion", async () => {
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: userId,
          role: "officer",
          assignedWard: null,
          isActive: true,
          tokenVersion: 3,
        }),
      }),
    });

    const validToken = signToken(userId.toString(), "officer", 3);
    const socketUser = await authenticateSocketToken(validToken);
    assert.equal(socketUser.id, userId.toString());
    assert.equal(socketUser.role, "officer");

    const staleToken = signToken(userId.toString(), "officer", 1);
    await assert.rejects(
      () => authenticateSocketToken(staleToken),
      (err: Error) => err.message === "Token has been revoked"
    );

    const noVerToken = jwt.sign(
      { userId: userId.toString(), role: "officer" },
      env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: "1h" }
    );
    await assert.rejects(
      () => authenticateSocketToken(noVerToken),
      (err: Error) => err.message === "Token has been revoked"
    );
  } finally {
    User.findById = origFindById;
  }
});

import { RefreshSession } from "../models/RefreshSession.js";

test("4. Login embeds DB tokenVersion, and password change / officer deactivation increments tokenVersion", async () => {
  const origFindOne = User.findOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;
  const origRefreshCreate = RefreshSession.create;
  const userId = new mongoose.Types.ObjectId();

  try {
    // Login issues token carrying user's tokenVersion
    (User.findOne as unknown) = () => ({
      select: async () => ({
        _id: userId,
        name: "Versioned User",
        email: "versioned@example.com",
        role: "citizen",
        assignedWard: null,
        isActive: true,
        tokenVersion: 4,
        createdAt: new Date(),
        comparePassword: async () => true,
      }),
    });
    (RefreshSession.create as unknown) = async () => ({});

    let issuedAccessToken = "";
    let issuedRefreshToken = "";
    await login(
      {
        body: { email: "versioned@example.com", password: "ValidPassword!1" },
      } as never,
      {
        status: () => ({
          json: (payload: {
            data?: { accessToken?: string; refreshToken?: string };
          }) => {
            issuedAccessToken = payload.data?.accessToken || "";
            issuedRefreshToken = payload.data?.refreshToken || "";
          },
        }),
      } as never,
      (e) => {
        throw e;
      }
    );

    const verified = jwt.verify(issuedAccessToken, env.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as jwt.JwtPayload;
    assert.equal(verified.tokenVersion, 4);
    assert.ok(issuedRefreshToken.length > 20);

    // Existing User pre-save hook increments tokenVersion when password changes
    const doc = new User({
      name: "Reset User",
      email: "reset@example.com",
      password: "InitialPassword!1",
      tokenVersion: 1,
    });
    doc.isNew = false;
    doc.password = "RotatedPassword!2";
    // Invoke Mongoose registered pre('save') middleware directly without DB write
    const hooks = (
      User.schema as unknown as {
        s: { hooks: { _pres: Map<string, Array<{ fn: (this: unknown) => Promise<void> }>> } };
      }
    ).s.hooks._pres.get("save") || [];
    for (const hook of hooks) {
      await hook.fn.call(doc);
    }
    assert.equal(doc.tokenVersion, 2);

    // updateOfficer with isActive: false atomically passes $inc: { tokenVersion: 1 }
    let capturedUpdate: Record<string, unknown> | undefined;
    (User.findOne as unknown) = async () => ({
      _id: userId,
      role: "officer",
      assignedWard: null,
    });
    (User.findOneAndUpdate as unknown) = (
      _filter: unknown,
      update: Record<string, unknown>
    ) => {
      capturedUpdate = update;
      return {
        select: async () => ({
          _id: userId,
          role: "officer",
          isActive: false,
          tokenVersion: 5,
          toObject: () => ({ _id: userId, role: "officer", isActive: false }),
        }),
      };
    };

    await updateOfficer(
      { params: { id: userId.toString() }, body: { isActive: false } } as never,
      { status: () => ({ json: () => {} }) } as never,
      (e) => {
        throw e;
      }
    );
    assert.deepEqual(capturedUpdate?.$inc, { tokenVersion: 1 });
  } finally {
    User.findOne = origFindOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
    RefreshSession.create = origRefreshCreate;
  }
});

import { v2 as cloudinary } from "cloudinary";
import { uploadImageBuffer } from "../config/cloudinary.js";
import {
  createComplaint,
  getResolutionCloudinaryFolder,
  resolveComplaint,
} from "../controllers/complaintController.js";
import { isValidImageBuffer, sanitizeImageBuffer } from "../middleware/upload.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { closeRedisConnections } from "../config/redis.js";
import { getComplaintQueue } from "../queues/complaintQueue.js";

test.after(async () => {
  await getComplaintQueue().close().catch(() => {});
  await closeRedisConnections().catch(() => {});
});

function makeExifJpeg(orientation = 6): Buffer {
  const baseJpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==",
    "base64"
  );
  const makeStr = Buffer.from("TestPhoneMaker\0", "ascii");
  const ifd0Offset = 8;
  const ifd0Size = 2 + 2 * 12 + 4;
  const makeOffset = ifd0Offset + ifd0Size;
  const tiff = Buffer.alloc(makeOffset + makeStr.length);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(ifd0Offset, 4);
  tiff.writeUInt16LE(2, ifd0Offset);
  // Make
  tiff.writeUInt16LE(0x010f, ifd0Offset + 2);
  tiff.writeUInt16LE(2, ifd0Offset + 4);
  tiff.writeUInt32LE(makeStr.length, ifd0Offset + 6);
  tiff.writeUInt32LE(makeOffset, ifd0Offset + 10);
  // Orientation
  tiff.writeUInt16LE(0x0112, ifd0Offset + 14);
  tiff.writeUInt16LE(3, ifd0Offset + 16);
  tiff.writeUInt32LE(1, ifd0Offset + 18);
  tiff.writeUInt16LE(orientation, ifd0Offset + 22);
  tiff.writeUInt32LE(0, ifd0Offset + 26);
  makeStr.copy(tiff, makeOffset);

  const payload = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0xff;
  hdr[1] = 0xe1;
  hdr.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([baseJpeg.subarray(0, 2), hdr, payload, baseJpeg.subarray(2)]);
}

test("5. PNG validation checks all 8 signature bytes and preserves valid JPEG, PNG, and WebP", () => {
  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  // First 4 PNG bytes match, but bytes 4-7 are malformed
  const malformedPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const validJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const validWebp = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);

  assert.equal(isValidImageBuffer(validPng), true);
  assert.equal(isValidImageBuffer(validJpeg), true);
  assert.equal(isValidImageBuffer(validWebp), true);
  assert.equal(isValidImageBuffer(malformedPng), false);
  assert.equal(isValidImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47])), false);
});

test("6. sanitizeImageBuffer strips EXIF/GPS/device metadata across JPEG, PNG, and WebP while preserving orientation", () => {
  const exifJpeg = makeExifJpeg(6);
  assert.equal(exifJpeg.includes("TestPhoneMaker"), true);
  const sanitizedJpeg = sanitizeImageBuffer(exifJpeg);
  assert.equal(sanitizedJpeg.rotationAngle, 90);
  assert.equal(sanitizedJpeg.buffer.includes("Exif\0\0"), false);
  assert.equal(sanitizedJpeg.buffer.includes("TestPhoneMaker"), false);
  assert.equal(isValidImageBuffer(sanitizedJpeg.buffer), true);

  assert.equal(sanitizeImageBuffer(makeExifJpeg(3)).rotationAngle, 180);
  assert.equal(sanitizeImageBuffer(makeExifJpeg(8)).rotationAngle, 270);

  // PNG with eXIf and tEXt chunks
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mkChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const pngWithMeta = Buffer.concat([
    pngSig,
    mkChunk("IHDR", Buffer.alloc(13)),
    mkChunk("eXIf", Buffer.from("SecretGPS", "ascii")),
    mkChunk("tEXt", Buffer.from("Device=PhoneX", "ascii")),
    mkChunk("IEND", Buffer.alloc(0)),
  ]);
  const sanitizedPng = sanitizeImageBuffer(pngWithMeta);
  assert.equal(sanitizedPng.buffer.includes("SecretGPS"), false);
  assert.equal(sanitizedPng.buffer.includes("Device=PhoneX"), false);
  assert.equal(isValidImageBuffer(sanitizedPng.buffer), true);

  // WebP with VP8X + EXIF chunk
  const vp8x = Buffer.alloc(18);
  vp8x.write("VP8X", 0, "ascii");
  vp8x.writeUInt32LE(10, 4);
  vp8x[8] = 0x08; // EXIF bit set
  const exifWebpChunk = Buffer.concat([
    Buffer.from("EXIF", "ascii"),
    Buffer.from([0x04, 0x00, 0x00, 0x00]),
    Buffer.from("GPS!", "ascii"),
  ]);
  const vp8Data = Buffer.concat([
    Buffer.from("VP8 ", "ascii"),
    Buffer.from([0x04, 0x00, 0x00, 0x00]),
    Buffer.from([1, 2, 3, 4]),
  ]);
  const riffBody = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8x, exifWebpChunk, vp8Data]);
  const riffHdr = Buffer.alloc(8);
  riffHdr.write("RIFF", 0, "ascii");
  riffHdr.writeUInt32LE(riffBody.length, 4);
  const sanitizedWebp = sanitizeImageBuffer(Buffer.concat([riffHdr, riffBody]));
  assert.equal(sanitizedWebp.buffer.includes("EXIF"), false);
  assert.equal(sanitizedWebp.buffer.includes("GPS!"), false);
  assert.equal(isValidImageBuffer(sanitizedWebp.buffer), true);
  // VP8X EXIF flag cleared
  assert.equal(sanitizedWebp.buffer[20] & 0x08, 0);
});

test("7. Complaint and resolution uploads enforce 8-byte PNG check, test-folder isolation, and EXIF-stripped upload", async () => {
  // Malformed PNG header rejected with 400 on createComplaint and resolveComplaint
  const malformedPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0d,
  ]);
  let createErr: { statusCode?: number } | undefined;
  await createComplaint(
    {
      user: { id: new mongoose.Types.ObjectId().toString(), role: "citizen" },
      file: { buffer: malformedPng },
      body: {},
    } as never,
    {} as never,
    (e) => {
      createErr = e as { statusCode?: number };
    }
  );
  assert.equal(createErr?.statusCode, 400);

  let resolveErr: { statusCode?: number } | undefined;
  await resolveComplaint(
    {
      user: { id: new mongoose.Types.ObjectId().toString(), role: "officer" },
      params: { id: new mongoose.Types.ObjectId().toString() },
      file: { buffer: malformedPng },
      body: { resolutionNotes: "Attempted upload with invalid PNG bytes" },
    } as never,
    {} as never,
    (e) => {
      resolveErr = e as { statusCode?: number };
    }
  );
  assert.equal(resolveErr?.statusCode, 400);

  // uploadImageBuffer rejects non-test folders when NODE_ENV=test
  if (env.NODE_ENV === "test") {
    await assert.rejects(() =>
      uploadImageBuffer(makeExifJpeg(1), "jheelrakshak/complaints")
    );
  }

  // Resolution upload passes sanitized buffer and test resolution folder to Cloudinary
  const origUploadStream = cloudinary.uploader.upload_stream;
  const origFindById = Complaint.findById;
  const origFindOneAndUpdate = Complaint.findOneAndUpdate;
  const origNotifUpdate = Notification.findOneAndUpdate;

  const officerId = new mongoose.Types.ObjectId();
  const compId = new mongoose.Types.ObjectId();
  let uploadedFolder = "";
  let uploadedBytes: Buffer = Buffer.alloc(0);

  try {
    (cloudinary.uploader.upload_stream as unknown) = (
      opts: { folder?: string },
      cb: (err: unknown, res: { secure_url: string; public_id: string }) => void
    ) => {
      uploadedFolder = opts.folder || "";
      const chunks: Buffer[] = [];
      return {
        end(buf: Buffer) {
          chunks.push(buf);
          uploadedBytes = Buffer.concat(chunks);
          cb(null, {
            secure_url: "https://res.cloudinary.com/demo/image/upload/v1/test.jpg",
            public_id: `${uploadedFolder}/sample123`,
          });
        },
      };
    };

    (Complaint.findById as unknown) = async () => ({
      _id: compId,
      complaintId: "JR-RES-EXIF-1",
      citizenId: new mongoose.Types.ObjectId(),
      assignedOfficer: officerId,
      status: "in_progress",
    });
    (Complaint.findOneAndUpdate as unknown) = async () => ({
      _id: compId,
      status: "resolved",
      afterImagePublicId: `${uploadedFolder}/sample123`,
    });
    (Notification.findOneAndUpdate as unknown) = async () => null;

    let resStatus = 0;
    await resolveComplaint(
      {
        user: { id: officerId.toString(), role: "officer", assignedWard: null },
        params: { id: compId.toString() },
        file: { buffer: makeExifJpeg(6) },
        body: { resolutionNotes: "Cleaned shoreline and verified water clarity." },
      } as never,
      {
        status(code: number) {
          resStatus = code;
          return { json() {} };
        },
      } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(resStatus, 200);
    assert.equal(uploadedFolder, getResolutionCloudinaryFolder(env.CLOUDINARY_FOLDER));
    if (env.NODE_ENV === "test") {
      assert.equal(uploadedFolder, "jheelrakshak/test/resolutions");
    }
    assert.equal(uploadedBytes.includes("TestPhoneMaker"), false);
    assert.equal(uploadedBytes.includes("Exif\0\0"), false);
  } finally {
    cloudinary.uploader.upload_stream = origUploadStream;
    Complaint.findById = origFindById;
    Complaint.findOneAndUpdate = origFindOneAndUpdate;
    Notification.findOneAndUpdate = origNotifUpdate;
  }
});

import { getComplaintById } from "../controllers/complaintController.js";
import {
  getPublicComplaints,
  roundCoordinate,
  sanitizePublicLocation,
} from "../controllers/publicController.js";

test("8. getPublicComplaints rounds coordinates to 3 decimals without mutating source records and preserves GeoJSON compatibility", async () => {
  const origFind = Complaint.find;
  const exactLng = 73.681492;
  const exactLat = 24.598765;
  const dbRecord = {
    _id: new mongoose.Types.ObjectId(),
    complaintId: "JR-PUB-ROUND-1",
    category: "Garbage Dumping",
    status: "pending",
    priority: "medium",
    location: { type: "Point" as const, coordinates: [exactLng, exactLat] },
    createdAt: new Date("2026-12-14T00:00:00.000Z"),
  };

  try {
    (Complaint.find as unknown) = () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [dbRecord],
          }),
        }),
      }),
    });

    let statusCode = 0;
    let body:
      | {
          success?: boolean;
          data?: {
            complaints?: Array<{
              complaintId: string;
              category: string;
              status: string;
              priority: string;
              location: { type: string; coordinates: [number, number] } | null;
            }>;
          };
        }
      | undefined;

    await getPublicComplaints(
      { query: {} } as never,
      {
        set() {},
        status(code: number) {
          statusCode = code;
          return {
            json(payload: unknown) {
              body = payload as typeof body;
            },
          };
        },
      } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(statusCode, 200);
    assert.equal(body?.success, true);
    const returned = body?.data?.complaints?.[0];
    assert.ok(returned);
    assert.equal(returned.complaintId, "JR-PUB-ROUND-1");
    assert.equal(returned.location?.type, "Point");
    assert.deepEqual(returned.location?.coordinates, [73.681, 24.599]);

    // Source DB record coordinates remain exact and unmutated
    assert.deepEqual(dbRecord.location.coordinates, [exactLng, exactLat]);
    assert.equal(roundCoordinate(-0.0001, 3), 0);
  } finally {
    Complaint.find = origFind;
  }
});

test("9. getPublicComplaints and sanitizePublicLocation handle missing, null, and malformed coordinates safely", async () => {
  assert.equal(sanitizePublicLocation(null), null);
  assert.equal(sanitizePublicLocation(undefined), null);
  assert.equal(sanitizePublicLocation({ type: "Point" }), null);
  assert.equal(sanitizePublicLocation({ type: "Point", coordinates: [] }), null);
  assert.equal(
    sanitizePublicLocation({ type: "Point", coordinates: [NaN, 24.5] }),
    null
  );
  assert.equal(
    sanitizePublicLocation({ type: "Point", coordinates: ["73.68", null] }),
    null
  );

  const origFind = Complaint.find;
  try {
    (Complaint.find as unknown) = () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [
              {
                _id: new mongoose.Types.ObjectId(),
                complaintId: "JR-PUB-NULL-1",
                category: "Plastic Waste",
                status: "pending",
                priority: "low",
                location: null,
                createdAt: new Date(),
              },
              {
                _id: new mongoose.Types.ObjectId(),
                complaintId: "JR-PUB-BAD-2",
                category: "Plastic Waste",
                status: "pending",
                priority: "low",
                location: { type: "Point", coordinates: [Infinity, 24.5] },
                createdAt: new Date(),
              },
            ],
          }),
        }),
      }),
    });

    let statusCode = 0;
    let body: { data?: { complaints?: Array<{ location: unknown }> } } | undefined;
    await getPublicComplaints(
      { query: {} } as never,
      {
        set() {},
        status(code: number) {
          statusCode = code;
          return {
            json(payload: unknown) {
              body = payload as typeof body;
            },
          };
        },
      } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(statusCode, 200);
    assert.equal(body?.data?.complaints?.length, 0);
  } finally {
    Complaint.find = origFind;
  }
});

test("10. Authenticated getComplaintById preserves exact unrounded coordinates for Citizen, Officer, and Admin", async () => {
  const origFindById = Complaint.findById;
  const citizenId = new mongoose.Types.ObjectId();
  const wardId = new mongoose.Types.ObjectId();
  const compId = new mongoose.Types.ObjectId();
  const exactCoords: [number, number] = [73.681492, 24.598765];

  try {
    (Complaint.findById as unknown) = () => ({
      lean: async () => ({
        _id: compId,
        complaintId: "JR-EXACT-1",
        citizenId,
        wardId,
        assignedOfficer: null,
        location: { type: "Point", coordinates: exactCoords },
      }),
    });

    for (const user of [
      { id: citizenId.toString(), role: "citizen" as const },
      {
        id: new mongoose.Types.ObjectId().toString(),
        role: "officer" as const,
        assignedWard: wardId.toString(),
      },
      { id: new mongoose.Types.ObjectId().toString(), role: "admin" as const },
    ]) {
      let returnedCoords: number[] | undefined;
      await getComplaintById(
        { user, params: { id: compId.toString() } } as never,
        {
          status: () => ({
            json(payload: { data?: { complaint?: { location?: { coordinates?: number[] } } } }) {
              returnedCoords = payload.data?.complaint?.location?.coordinates;
            },
          }),
        } as never,
        (e) => {
          throw e;
        }
      );
      assert.deepEqual(returnedCoords, exactCoords);
    }
  } finally {
    Complaint.findById = origFindById;
  }
});

import { ZodError, z } from "zod";
import { register } from "../controllers/authController.js";
import { AppError, errorHandler } from "../middleware/errorHandler.js";

test("11. Normal citizen registration creates account, establishes refresh session, and returns Bearer tokens with 201", async () => {
  const origFindOne = User.findOne;
  const origCreate = User.create;
  const origRefreshCreate = RefreshSession.create;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findOne as unknown) = async () => null;
    (User.create as unknown) = async (payload: {
      name: string;
      email: string;
      role: string;
    }) => ({
      _id: userId,
      name: payload.name,
      email: payload.email,
      role: payload.role,
      assignedWard: null,
      tokenVersion: 0,
      createdAt: new Date("2026-12-14T00:00:00.000Z"),
    });
    let storedHash = "";
    (RefreshSession.create as unknown) = async (doc: { tokenHash: string }) => {
      storedHash = doc.tokenHash;
      return doc;
    };

    let cookieCalled = false;
    let statusCode = 0;
    let body:
      | {
          success?: boolean;
          data?: {
            user?: { role?: string };
            accessToken?: string;
            refreshToken?: string;
          };
        }
      | undefined;

    await register(
      {
        body: {
          name: "New Citizen",
          email: "new.citizen@example.com",
          password: "StrongPassword!123",
        },
      } as never,
      {
        cookie() {
          cookieCalled = true;
        },
        status(code: number) {
          statusCode = code;
          return {
            json(payload: unknown) {
              body = payload as typeof body;
            },
          };
        },
      } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(statusCode, 201);
    assert.equal(cookieCalled, false);
    assert.equal(body?.success, true);
    assert.equal(body?.data?.user?.role, "citizen");
    assert.ok(body?.data?.accessToken);
    assert.ok(body?.data?.refreshToken);
    assert.ok(storedHash.length === 64);
    assert.notEqual(storedHash, body?.data?.refreshToken);
  } finally {
    User.findOne = origFindOne;
    User.create = origCreate;
    RefreshSession.create = origRefreshCreate;
  }
});

test("12. Duplicate email registration mitigates enumeration and prevents duplicate account creation", async () => {
  const origFindOne = User.findOne;
  const origCreate = User.create;
  const origRefreshCreate = RefreshSession.create;

  try {
    let createCalls = 0;
    let refreshCalls = 0;
    (User.findOne as unknown) = async () => ({ _id: new mongoose.Types.ObjectId() });
    (User.create as unknown) = async () => {
      createCalls++;
      return {};
    };
    (RefreshSession.create as unknown) = async () => {
      refreshCalls++;
      return {};
    };

    let dupErr: { statusCode?: number; message?: string } | undefined;
    await register(
      {
        body: {
          name: "Duplicate Citizen",
          email: "existing@example.com",
          password: "StrongPassword!123",
        },
      } as never,
      {} as never,
      (e) => {
        dupErr = e as { statusCode?: number; message?: string };
      }
    );

    assert.equal(createCalls, 0);
    assert.equal(refreshCalls, 0);
    assert.equal(dupErr?.statusCode, 400);
    assert.equal(
      dupErr?.message,
      "Unable to complete registration. Please check your details or sign in."
    );
    assert.equal(dupErr?.message?.toLowerCase().includes("already exists"), false);

    // Concurrent race condition hitting MongoDB 11000 produces identical non-revealing error
    (User.findOne as unknown) = async () => null;
    (User.create as unknown) = async () => {
      const err = new Error("E11000 duplicate key error collection: jheelrakshak.users") as Error & {
        code: number;
      };
      err.code = 11000;
      throw err;
    };

    let raceErr: { statusCode?: number; message?: string } | undefined;
    await register(
      {
        body: {
          name: "Race Citizen",
          email: "existing@example.com",
          password: "StrongPassword!123",
        },
      } as never,
      {} as never,
      (e) => {
        raceErr = e as { statusCode?: number; message?: string };
      }
    );

    assert.equal(refreshCalls, 0);
    assert.equal(raceErr?.statusCode, dupErr?.statusCode);
    assert.equal(raceErr?.message, dupErr?.message);
  } finally {
    User.findOne = origFindOne;
    User.create = origCreate;
    RefreshSession.create = origRefreshCreate;
  }
});

test("13. errorHandler sanitizes Mongoose ValidationError and unhandled errors while preserving existing error handling", () => {
  const invokeHandler = (err: Error) => {
    let statusCode = 0;
    let jsonBody: Record<string, unknown> = {};
    errorHandler(
      err,
      {} as never,
      {
        status(code: number) {
          statusCode = code;
          return {
            json(payload: Record<string, unknown>) {
              jsonBody = payload;
            },
          };
        },
      } as never,
      (() => {}) as never
    );
    return { statusCode, jsonBody };
  };

  // Mongoose ValidationError must NOT leak model names or schema paths
  const mongooseValErr = new Error(
    "User validation failed: assignedWard: Cast to ObjectId failed for path \"assignedWard\" on model \"User\""
  ) as Error & { errors?: Record<string, unknown> };
  mongooseValErr.name = "ValidationError";
  mongooseValErr.errors = { assignedWard: {} };
  const valRes = invokeHandler(mongooseValErr);
  assert.equal(valRes.statusCode, 400);
  assert.equal(valRes.jsonBody.success, false);
  assert.equal(valRes.jsonBody.message, "Validation failed for submitted data");
  assert.equal(JSON.stringify(valRes.jsonBody).includes("assignedWard"), false);
  assert.equal(JSON.stringify(valRes.jsonBody).includes("User"), false);

  // ZodError preserved
  let zodErr!: ZodError;
  try {
    z.object({ email: z.string().email() }).parse({ email: "bad" });
  } catch (e) {
    zodErr = e as ZodError;
  }
  const zodRes = invokeHandler(zodErr);
  assert.equal(zodRes.statusCode, 400);
  assert.equal(zodRes.jsonBody.message, "Validation failed");

  // AppError preserved
  const appRes = invokeHandler(new AppError("Forbidden resource", 403));
  assert.equal(appRes.statusCode, 403);
  assert.equal(appRes.jsonBody.message, "Forbidden resource");

  // CastError preserved
  const castErr = new Error("Cast to ObjectId failed");
  castErr.name = "CastError";
  const castRes = invokeHandler(castErr);
  assert.equal(castRes.statusCode, 400);
  assert.equal(castRes.jsonBody.message, "Invalid resource identifier");

  // Duplicate key 11000 preserved
  const dupKeyErr = new Error("E11000") as Error & { code: number };
  dupKeyErr.code = 11000;
  const dupRes = invokeHandler(dupKeyErr);
  assert.equal(dupRes.statusCode, 409);

  // Unhandled error returns generic 500 without stack/details
  const rawErr = new Error("mongodb+srv://secret:leak@cluster.mongodb.net/fail");
  const serverRes = invokeHandler(rawErr);
  assert.equal(serverRes.statusCode, 500);
  assert.equal(serverRes.jsonBody.message, "Internal server error");
  assert.equal(JSON.stringify(serverRes.jsonBody).includes("mongodb"), false);
});

import { authorize } from "../middleware/auth.js";
import { authenticateSocketHandshake } from "../sockets/socketServer.js";

test("14. REST authenticate accepts valid Authorization Bearer token and rejects missing, invalid, cookie-only, and stale-tokenVersion requests", async () => {
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: userId,
          role: "officer",
          assignedWard: null,
          isActive: true,
          tokenVersion: 2,
        }),
      }),
    });

    const validToken = signToken(userId.toString(), "officer", 2);

    // Valid Authorization: Bearer token succeeds
    const okReq = {
      headers: { authorization: `Bearer ${validToken}` },
    } as unknown as AuthenticatedRequest;
    let okErr: unknown;
    await authenticate(okReq, {} as never, (e) => {
      okErr = e;
    });
    assert.equal(okErr, undefined);
    assert.equal(okReq.user?.role, "officer");

    // Missing Authorization header -> 401
    let missingErr: { statusCode?: number } | undefined;
    await authenticate(
      { headers: {} } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        missingErr = e as { statusCode?: number };
      }
    );
    assert.equal(missingErr?.statusCode, 401);

    // Invalid Bearer token -> 401
    let badBearerErr: { statusCode?: number } | undefined;
    await authenticate(
      {
        headers: { authorization: "Bearer invalid.jwt.token" },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        badBearerErr = e as { statusCode?: number };
      }
    );
    assert.equal(badBearerErr?.statusCode, 401);

    // Cookie-only request (no Bearer header) -> 401
    let cookieOnlyErr: { statusCode?: number; message?: string } | undefined;
    await authenticate(
      {
        cookies: { jr_token: validToken },
        headers: {},
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        cookieOnlyErr = e as { statusCode?: number; message?: string };
      }
    );
    assert.equal(cookieOnlyErr?.statusCode, 401);
    assert.equal(cookieOnlyErr?.message, "Authentication required");

    // Stale tokenVersion in Bearer token -> 401
    const staleToken = signToken(userId.toString(), "officer", 1);
    let staleErr: { statusCode?: number; message?: string } | undefined;
    await authenticate(
      {
        headers: { authorization: `Bearer ${staleToken}` },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        staleErr = e as { statusCode?: number; message?: string };
      }
    );
    assert.equal(staleErr?.statusCode, 401);
    assert.equal(staleErr?.message, "Token has been revoked");
  } finally {
    User.findById = origFindById;
  }
});

test("15. Socket.IO authenticateSocketHandshake enforces handshake.auth.token, rejects cookie-only, and enforces tokenVersion", async () => {
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => ({
          _id: userId,
          role: "admin",
          assignedWard: null,
          isActive: true,
          tokenVersion: 1,
        }),
      }),
    });

    const validToken = signToken(userId.toString(), "admin", 1);

    // Valid handshake.auth.token succeeds
    const user = await authenticateSocketHandshake({
      handshake: { headers: {}, auth: { token: validToken } },
    });
    assert.equal(user.id, userId.toString());
    assert.equal(user.role, "admin");

    // Cookie-only (no handshake.auth.token) rejected
    await assert.rejects(
      () =>
        authenticateSocketHandshake({
          handshake: {
            headers: { cookie: `jr_token=${encodeURIComponent(validToken)}` },
          },
        }),
      (err: Error) => err.message === "Authentication required"
    );

    // Invalid auth.token rejected
    await assert.rejects(() =>
      authenticateSocketHandshake({
        handshake: { headers: {}, auth: { token: "tampered.token.here" } },
      })
    );

    // Stale tokenVersion in auth.token rejected
    const staleToken = signToken(userId.toString(), "admin", 0);
    await assert.rejects(
      () =>
        authenticateSocketHandshake({
          handshake: { headers: {}, auth: { token: staleToken } },
        }),
      (err: Error) => err.message === "Token has been revoked"
    );
  } finally {
    User.findById = origFindById;
  }
});

test("16. Citizen, Officer, and Admin role authorization remains enforced after removing token fallbacks", () => {
  const roles = ["citizen", "officer", "admin"] as const;
  for (const requiredRole of roles) {
    const guard = authorize(requiredRole);
    for (const actualRole of roles) {
      let err: { statusCode?: number } | undefined;
      guard(
        { user: { id: "u-1", role: actualRole } } as unknown as AuthenticatedRequest,
        {} as never,
        (e) => {
          err = e as { statusCode?: number };
        }
      );
      if (actualRole === requiredRole) {
        assert.equal(err, undefined);
      } else {
        assert.equal(err?.statusCode, 403);
      }
    }
  }
});
