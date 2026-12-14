import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { ZodError } from "zod";
import { validateCsrfRequest } from "../app.js";
import { closeRedisConnections } from "../config/redis.js";
import {
  createOfficer,
  createWard,
  updateOfficer,
  updateWard,
} from "../controllers/adminController.js";
import {
  login,
  resetAccountLoginThrottleForTests,
} from "../controllers/authController.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";
import { uploadLimiter } from "../routes/complaintRoutes.js";
import { isValidWardGeometry } from "../services/wardLookupService.js";

test.after(async () => {
  await closeRedisConnections().catch(() => {});
});

test("1. CSRF protection blocks cross-origin, null origin, missing origin, and lookalike Referer prefixes", () => {
  const allowed = "http://localhost:3000";

  // Cross-origin Origin header
  assert.equal(
    validateCsrfRequest(
      { method: "POST", headers: { origin: "https://evil.example" } },
      allowed
    ).allowed,
    false
  );

  // Origin: null
  assert.equal(
    validateCsrfRequest({ method: "POST", headers: { origin: "null" } }, allowed)
      .allowed,
    false
  );

  // Lookalike Referer prefix bypass attempt when cookie is present
  assert.equal(
    validateCsrfRequest(
      {
        method: "PATCH",
        headers: { referer: "http://localhost:3000.evil.example/attack" },
        cookies: { jr_token: "cookie-val" },
      },
      allowed
    ).allowed,
    false
  );

  // Missing Origin and missing Referer with auth cookie on state-changing method
  assert.equal(
    validateCsrfRequest(
      {
        method: "DELETE",
        headers: {},
        cookies: { jr_token: "cookie-val" },
      },
      allowed
    ).allowed,
    false
  );

  // Legitimate Origin / Referer and safe GET allowed
  assert.equal(
    validateCsrfRequest(
      { method: "POST", headers: { origin: "http://localhost:3000" } },
      allowed
    ).allowed,
    true
  );
  assert.equal(
    validateCsrfRequest(
      {
        method: "POST",
        headers: { referer: "http://localhost:3000/citizen/report" },
        cookies: { jr_token: "cookie-val" },
      },
      allowed
    ).allowed,
    true
  );
  assert.equal(
    validateCsrfRequest({ method: "GET", headers: {} }, allowed).allowed,
    true
  );
});

test("2. Per-account login throttling returns 429 after 5 failed attempts without affecting other accounts", async () => {
  const origFindOne = User.findOne;
  await resetAccountLoginThrottleForTests();
  try {
    (User.findOne as unknown) = () => ({
      select: async () => null,
    });

    for (let i = 0; i < 5; i++) {
      let err: { statusCode?: number } | undefined;
      await login(
        { body: { email: "victim@example.com", password: "wrong-password" } } as never,
        {} as never,
        (e) => {
          err = e as { statusCode?: number };
        }
      );
      assert.equal(err?.statusCode, 401);
    }

    // 6th attempt for locked-out email returns 429
    let lockErr: { statusCode?: number; message?: string } | undefined;
    await login(
      { body: { email: "victim@example.com", password: "wrong-password" } } as never,
      {} as never,
      (e) => {
        lockErr = e as { statusCode?: number; message?: string };
      }
    );
    assert.equal(lockErr?.statusCode, 429);

    // Unrelated account still receives normal 401 (not throttled)
    let otherErr: { statusCode?: number } | undefined;
    await login(
      { body: { email: "other@example.com", password: "wrong-password" } } as never,
      {} as never,
      (e) => {
        otherErr = e as { statusCode?: number };
      }
    );
    assert.equal(otherErr?.statusCode, 401);
  } finally {
    await resetAccountLoginThrottleForTests();
    User.findOne = origFindOne;
  }
});

test("3. Upload rate limiter enforces 429 after 20 uploads for the same user while allowing another user", async () => {
  const app = express();
  app.use((req, _res, next) => {
    const uid = req.headers["x-test-user"] as string | undefined;
    (req as { user?: { id: string } }).user = uid ? { id: uid } : undefined;
    next();
  });
  app.post("/upload-test", uploadLimiter, (_req, res) => {
    res.status(201).json({ ok: true });
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const u1 = `u1-${Date.now()}`;
    const u2 = `u2-${Date.now()}`;

    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${baseUrl}/upload-test`, {
        method: "POST",
        headers: { "x-test-user": u1 },
      });
      assert.equal(r.status, 201);
    }

    const blocked = await fetch(`${baseUrl}/upload-test`, {
      method: "POST",
      headers: { "x-test-user": u1 },
    });
    assert.equal(blocked.status, 429);

    const otherUserAllowed = await fetch(`${baseUrl}/upload-test`, {
      method: "POST",
      headers: { "x-test-user": u2 },
    });
    assert.equal(otherUserAllowed.status, 201);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("4. GeoJSON validator rejects malformed Polygon and MultiPolygon geometries and accepts valid ones", async () => {
  // Invalid latitude out of range in Polygon
  assert.equal(
    isValidWardGeometry({
      type: "Polygon",
      coordinates: [
        [
          [73.68, 95],
          [73.69, 24.59],
          [73.69, 24.6],
          [73.68, 95],
        ],
      ],
    }),
    false
  );

  // Malformed MultiPolygon (empty ring)
  assert.equal(
    isValidWardGeometry({
      type: "MultiPolygon",
      coordinates: [[[]]],
    }),
    false
  );

  // Malformed MultiPolygon (unclosed ring)
  assert.equal(
    isValidWardGeometry({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [73.66, 24.58],
            [73.69, 24.58],
            [73.69, 24.61],
            [73.66, 24.61],
          ],
        ],
      ],
    }),
    false
  );

  // createWard rejects malformed MultiPolygon with 400
  let err: { statusCode?: number } | undefined;
  await createWard(
    {
      body: {
        name: "Bad MultiPolygon Ward",
        code: "BAD-MP",
        boundary: { type: "MultiPolygon", coordinates: [[[]]] },
      },
    } as never,
    {} as never,
    (e) => {
      err = e as { statusCode?: number };
    }
  );
  assert.equal(err?.statusCode, 400);

  // Valid MultiPolygon passes
  assert.equal(
    isValidWardGeometry({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [73.66, 24.58],
            [73.69, 24.58],
            [73.69, 24.61],
            [73.66, 24.58],
          ],
        ],
      ],
    }),
    true
  );
});

test("5. Admin endpoints reject invalid assignedWard ObjectId, nonexistent Ward (404), inactive Ward (400), and invalid params.id", async () => {
  const origWardFindById = Ward.findById;
  const origUserFindOne = User.findOne;
  try {
    // Malformed assignedWard ObjectId -> ZodError
    let zodErr: unknown;
    await createOfficer(
      {
        body: {
          name: "Bad Officer",
          email: "bad.ward@example.com",
          password: "StrongPassword!123",
          assignedWard: "not-a-valid-object-id",
        },
      } as never,
      {} as never,
      (e) => {
        zodErr = e;
      }
    );
    assert.ok(zodErr instanceof ZodError);

    // Nonexistent Ward ObjectId -> 404
    (User.findOne as unknown) = async () => null;
    (Ward.findById as unknown) = () => ({
      select: async () => null,
    });
    let notFoundErr: { statusCode?: number } | undefined;
    await createOfficer(
      {
        body: {
          name: "Missing Ward Officer",
          email: "missing.ward@example.com",
          password: "StrongPassword!123",
          assignedWard: new mongoose.Types.ObjectId().toString(),
        },
      } as never,
      {} as never,
      (e) => {
        notFoundErr = e as { statusCode?: number };
      }
    );
    assert.equal(notFoundErr?.statusCode, 404);

    // Inactive Ward -> 400
    (Ward.findById as unknown) = () => ({
      select: async () => ({
        _id: new mongoose.Types.ObjectId(),
        assignedOfficer: null,
        isActive: false,
      }),
    });
    let inactiveErr: { statusCode?: number } | undefined;
    await createOfficer(
      {
        body: {
          name: "Inactive Ward Officer",
          email: "inactive.ward@example.com",
          password: "StrongPassword!123",
          assignedWard: new mongoose.Types.ObjectId().toString(),
        },
      } as never,
      {} as never,
      (e) => {
        inactiveErr = e as { statusCode?: number };
      }
    );
    assert.equal(inactiveErr?.statusCode, 400);

    // Malformed params.id on updateWard & updateOfficer -> 400
    let badWardParamErr: { statusCode?: number } | undefined;
    await updateWard(
      { params: { id: "bad-id" }, body: { name: "Test" } } as never,
      {} as never,
      (e) => {
        badWardParamErr = e as { statusCode?: number };
      }
    );
    assert.equal(badWardParamErr?.statusCode, 400);

    let badOffParamErr: { statusCode?: number } | undefined;
    await updateOfficer(
      { params: { id: "bad-id" }, body: { name: "Test" } } as never,
      {} as never,
      (e) => {
        badOffParamErr = e as { statusCode?: number };
      }
    );
    assert.equal(badOffParamErr?.statusCode, 400);
  } finally {
    Ward.findById = origWardFindById;
    User.findOne = origUserFindOne;
  }
});
