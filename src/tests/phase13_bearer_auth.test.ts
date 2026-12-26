import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import app from "../app.js";
import { runWithOptionalTransaction } from "../config/db.js";
import { env } from "../config/env.js";
import { closeRedisConnections } from "../config/redis.js";
import { updateOfficer } from "../controllers/adminController.js";
import {
  login,
  logout,
  logoutAll,
  refresh,
  register,
  resetAccountLoginThrottleForTests,
} from "../controllers/authController.js";
import {
  AuthenticatedRequest,
  authenticate,
  authorize,
  extractBearerToken,
} from "../middleware/auth.js";
import { RefreshSession } from "../models/RefreshSession.js";
import { User } from "../models/User.js";
import {
  createRefreshSession,
  hashRefreshToken,
  rotateRefreshSession,
  signAccessToken,
} from "../services/tokenService.js";
import { authenticateSocketHandshake } from "../sockets/socketServer.js";

test.after(async () => {
  await closeRedisConnections().catch(() => {});
});

interface InMemorySession {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  familyId: string;
  tokenHash: string;
  tokenVersionSnapshot: number;
  expiresAt: Date;
  isActivated: boolean;
  revokedAt: Date | null;
  rotatedAt: Date | null;
  revokedReason: string | null;
  replacedByHash: string | null;
  lastUsedAt: Date | null;
}

function createInMemorySessionMocks() {
  const sessions: InMemorySession[] = [];

  const origCreate = RefreshSession.create;
  const origFindOne = RefreshSession.findOne;
  const origFindOneAndUpdate = RefreshSession.findOneAndUpdate;
  const origUpdateOne = RefreshSession.updateOne;
  const origUpdateMany = RefreshSession.updateMany;
  const origDeleteOne = RefreshSession.deleteOne;

  (RefreshSession.create as unknown) = async (
    input:
      | {
          userId: mongoose.Types.ObjectId;
          familyId: string;
          tokenHash: string;
          tokenVersionSnapshot: number;
          expiresAt: Date;
          isActivated?: boolean;
          rotatedAt?: Date | null;
        }
      | Array<{
          userId: mongoose.Types.ObjectId;
          familyId: string;
          tokenHash: string;
          tokenVersionSnapshot: number;
          expiresAt: Date;
          isActivated?: boolean;
          rotatedAt?: Date | null;
        }>
  ) => {
    const buildRow = (doc: {
      userId: mongoose.Types.ObjectId;
      familyId: string;
      tokenHash: string;
      tokenVersionSnapshot: number;
      expiresAt: Date;
      isActivated?: boolean;
      rotatedAt?: Date | null;
    }): InMemorySession => ({
      _id: new mongoose.Types.ObjectId(),
      userId: doc.userId,
      familyId: doc.familyId,
      tokenHash: doc.tokenHash,
      tokenVersionSnapshot: doc.tokenVersionSnapshot,
      expiresAt: doc.expiresAt,
      isActivated: doc.isActivated ?? true,
      revokedAt: null,
      rotatedAt: doc.rotatedAt ?? null,
      revokedReason: null,
      replacedByHash: null,
      lastUsedAt: null,
    });

    if (Array.isArray(input)) {
      const rows = input.map(buildRow);
      sessions.push(...rows);
      return rows;
    }
    const row = buildRow(input);
    sessions.push(row);
    return row;
  };

  (RefreshSession.findOne as unknown) = async (filter: { tokenHash?: string }) =>
    sessions.find((s) => s.tokenHash === filter.tokenHash) ?? null;

  (RefreshSession.findOneAndUpdate as unknown) = async (
    filter: {
      _id?: mongoose.Types.ObjectId;
      revokedAt?: null;
      isActivated?: boolean | { $ne?: boolean };
    },
    update: { $set?: Partial<InMemorySession> }
  ) => {
    const target = sessions.find((s) => {
      if (filter._id && s._id.toString() !== filter._id.toString()) return false;
      if (filter.revokedAt === null && s.revokedAt !== null) return false;
      if (typeof filter.isActivated === "boolean" && s.isActivated !== filter.isActivated) {
        return false;
      }
      if (
        filter.isActivated &&
        typeof filter.isActivated === "object" &&
        "$ne" in filter.isActivated &&
        s.isActivated === filter.isActivated.$ne
      ) {
        return false;
      }
      return true;
    });
    if (!target) return null;
    if (update.$set) Object.assign(target, update.$set);
    return target;
  };

  (RefreshSession.deleteOne as unknown) = async (filter: {
    _id?: mongoose.Types.ObjectId;
  }) => {
    const idx = sessions.findIndex(
      (s) => s._id.toString() === filter._id?.toString()
    );
    if (idx >= 0) {
      sessions.splice(idx, 1);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  };

  (RefreshSession.updateOne as unknown) = async (
    filter: { _id?: mongoose.Types.ObjectId; revokedAt?: null },
    update: { $set?: Partial<InMemorySession> }
  ) => {
    const target = sessions.find(
      (s) =>
        s._id.toString() === filter._id?.toString() &&
        (filter.revokedAt === null ? s.revokedAt === null : true)
    );
    if (target && update.$set) Object.assign(target, update.$set);
    return { modifiedCount: target ? 1 : 0 };
  };

  (RefreshSession.updateMany as unknown) = async (
    filter: {
      familyId?: string;
      userId?: mongoose.Types.ObjectId;
      revokedAt?: null;
    },
    update: { $set?: Partial<InMemorySession> }
  ) => {
    let modifiedCount = 0;
    for (const s of sessions) {
      const matchesFamily =
        !filter.familyId || s.familyId === filter.familyId;
      const matchesUser =
        !filter.userId || s.userId.toString() === filter.userId.toString();
      const matchesRevoked =
        filter.revokedAt === null ? s.revokedAt === null : true;
      if (matchesFamily && matchesUser && matchesRevoked && update.$set) {
        Object.assign(s, update.$set);
        modifiedCount++;
      }
    }
    return { modifiedCount };
  };

  return {
    sessions,
    restore() {
      RefreshSession.create = origCreate;
      RefreshSession.findOne = origFindOne;
      RefreshSession.findOneAndUpdate = origFindOneAndUpdate;
      RefreshSession.updateOne = origUpdateOne;
      RefreshSession.updateMany = origUpdateMany;
      RefreshSession.deleteOne = origDeleteOne;
    },
  };
}

test("1. Bearer token extraction and verification enforce strict Header-only, expiry, signature, active status, and tokenVersion", async () => {
  assert.equal(extractBearerToken(undefined), null);
  assert.equal(extractBearerToken("Basic abc123"), null);
  assert.equal(extractBearerToken("Bearer "), null);
  assert.equal(extractBearerToken("Bearer one two"), null);
  assert.equal(extractBearerToken("Bearer valid.jwt.token"), "valid.jwt.token");

  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    let mockUser = {
      _id: userId,
      role: "citizen" as const,
      assignedWard: null,
      isActive: true,
      tokenVersion: 1,
    };
    (User.findById as unknown) = () => ({
      select: () => ({
        lean: async () => mockUser,
      }),
    });

    // Short-lived default token (15m = 900s)
    const validToken = signAccessToken(userId.toString(), "citizen", 1);
    const decoded = jwt.verify(validToken, env.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as jwt.JwtPayload;
    assert.equal((decoded.exp ?? 0) - (decoded.iat ?? 0), 900);

    // Valid Bearer succeeds
    const okReq = {
      headers: { authorization: `Bearer ${validToken}` },
      query: {},
    } as unknown as AuthenticatedRequest;
    let okErr: unknown;
    await authenticate(okReq, {} as never, (e) => {
      okErr = e;
    });
    assert.equal(okErr, undefined);
    assert.equal(okReq.user?.id, userId.toString());

    // Query parameter token without Authorization header is ignored/rejected
    let queryErr: { statusCode?: number } | undefined;
    await authenticate(
      {
        headers: {},
        query: { token: validToken },
      } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        queryErr = e as { statusCode?: number };
      }
    );
    assert.equal(queryErr?.statusCode, 401);

    // Expired access token -> 401
    const expiredToken = jwt.sign(
      { userId: userId.toString(), role: "citizen", tokenVersion: 1 },
      env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: -10 }
    );
    let expErr: { statusCode?: number; message?: string } | undefined;
    await authenticate(
      { headers: { authorization: `Bearer ${expiredToken}` } } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        expErr = e as { statusCode?: number; message?: string };
      }
    );
    assert.equal(expErr?.statusCode, 401);
    assert.equal(expErr?.message, "Access token expired");

    // Wrong signature -> 401
    const wrongSig = jwt.sign(
      { userId: userId.toString(), role: "citizen", tokenVersion: 1 },
      "different_secret_not_used_by_server_123456",
      { algorithm: "HS256", expiresIn: "15m" }
    );
    let sigErr: { statusCode?: number } | undefined;
    await authenticate(
      { headers: { authorization: `Bearer ${wrongSig}` } } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        sigErr = e as { statusCode?: number };
      }
    );
    assert.equal(sigErr?.statusCode, 401);

    // Inactive user -> 403
    mockUser = { ...mockUser, isActive: false };
    let inactiveErr: { statusCode?: number; message?: string } | undefined;
    await authenticate(
      { headers: { authorization: `Bearer ${validToken}` } } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        inactiveErr = e as { statusCode?: number; message?: string };
      }
    );
    assert.equal(inactiveErr?.statusCode, 403);
    assert.equal(inactiveErr?.message, "Account is deactivated");
  } finally {
    User.findById = origFindById;
  }
});

test("2. Refresh token rotation issues new tokens, stores only hashed tokens, and detects reuse", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  let userState = {
    _id: userId,
    name: "Citizen One",
    email: "citizen1@example.com",
    role: "citizen" as const,
    assignedWard: null,
    isActive: true,
    tokenVersion: 2,
    createdAt: new Date("2026-12-15T00:00:00.000Z"),
  };

  try {
    (User.findById as unknown) = () => ({
      select: async () => userState,
    });

    const { rawRefreshToken: rt1, familyId } = await createRefreshSession({
      userId,
      tokenVersion: 2,
    });
    assert.equal(sessionStore.sessions.length, 1);
    assert.notEqual(sessionStore.sessions[0].tokenHash, rt1);
    assert.equal(sessionStore.sessions[0].tokenHash, hashRefreshToken(rt1));

    // Rotate 1 -> 2
    const rotated = await rotateRefreshSession(rt1);
    assert.ok(rotated.accessToken);
    assert.ok(rotated.refreshToken);
    assert.notEqual(rotated.refreshToken, rt1);
    assert.equal(sessionStore.sessions.length, 2);
    assert.equal(sessionStore.sessions[0].revokedReason, "rotated");
    assert.equal(
      sessionStore.sessions[0].replacedByHash,
      hashRefreshToken(rotated.refreshToken)
    );
    assert.equal(sessionStore.sessions[1].familyId, familyId);
    assert.equal(sessionStore.sessions[1].revokedAt, null);

    // Reusing old rt1 OUTSIDE the grace interval revokes entire family including rt2
    const futureNow = new Date(Date.now() + 6_000);
    await assert.rejects(
      () => rotateRefreshSession(rt1, { now: futureNow }),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 401 && /reuse detected/i.test(err.message || "")
    );
    assert.equal(sessionStore.sessions[1].revokedReason, "reuse_detected");

    // Subsequent use of rt2 is also rejected
    await assert.rejects(
      () => rotateRefreshSession(rotated.refreshToken),
      (err: { statusCode?: number }) => err.statusCode === 401
    );

    // Expired refresh token is rejected and marked expired
    const { rawRefreshToken: expiredRt } = await createRefreshSession({
      userId,
      tokenVersion: 2,
      expiresAt: new Date(Date.now() - 5_000),
    });
    await assert.rejects(
      () => rotateRefreshSession(expiredRt),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 401 && /expired/i.test(err.message || "")
    );

    // Password change (tokenVersion increment) invalidates active refresh sessions
    const { rawRefreshToken: beforeResetRt } = await createRefreshSession({
      userId,
      tokenVersion: 2,
    });
    userState = { ...userState, tokenVersion: 3 };
    await assert.rejects(
      () => rotateRefreshSession(beforeResetRt),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 401 && /revoked/i.test(err.message || "")
    );
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("3. Logout supports valid and already-expired access tokens with valid refreshToken; logoutAll increments tokenVersion", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const origFindByIdAndUpdate = User.findByIdAndUpdate;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: userId,
        role: "citizen",
        assignedWard: null,
        isActive: true,
        tokenVersion: 0,
      }),
    });

    const { rawRefreshToken } = await createRefreshSession({
      userId,
      tokenVersion: 0,
    });

    // Expired access token + valid refreshToken succeeds and revokes session
    const expiredAccess = jwt.sign(
      { userId: userId.toString(), role: "citizen", tokenVersion: 0 },
      env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: -60 }
    );

    let logoutStatus = 0;
    await logout(
      {
        headers: { authorization: `Bearer ${expiredAccess}` },
        body: { refreshToken: rawRefreshToken },
      } as never,
      {
        status(code: number) {
          logoutStatus = code;
          return { json() {} };
        },
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(logoutStatus, 200);
    assert.equal(sessionStore.sessions[0].revokedReason, "logout");

    // Unauthenticated logout with no token -> 401
    let missingErr: { statusCode?: number } | undefined;
    await logout(
      { headers: {}, body: {} } as never,
      {} as never,
      (e) => {
        missingErr = e as { statusCode?: number };
      }
    );
    assert.equal(missingErr?.statusCode, 401);

    // logoutAll increments tokenVersion and revokes all user sessions
    const { rawRefreshToken: activeRt } = await createRefreshSession({
      userId,
      tokenVersion: 0,
    });
    assert.ok(activeRt);

    let incTokenVersionCalled = false;
    (User.findByIdAndUpdate as unknown) = async (
      id: string,
      update: { $inc?: { tokenVersion?: number } }
    ) => {
      if (id === userId.toString() && update.$inc?.tokenVersion === 1) {
        incTokenVersionCalled = true;
      }
      return {};
    };

    let allStatus = 0;
    await logoutAll(
      { user: { id: userId.toString(), role: "citizen" } } as unknown as AuthenticatedRequest,
      {
        status(code: number) {
          allStatus = code;
          return { json() {} };
        },
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(allStatus, 200);
    assert.equal(incTokenVersionCalled, true);
    assert.equal(sessionStore.sessions[1].revokedReason, "logout_all");
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
    User.findByIdAndUpdate = origFindByIdAndUpdate;
  }
});

test("4. Officer deactivation revokes active refresh sessions alongside incrementing tokenVersion", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindOne = User.findOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;
  const officerId = new mongoose.Types.ObjectId();

  try {
    await createRefreshSession({ userId: officerId, tokenVersion: 0 });

    (User.findOne as unknown) = async () => ({
      _id: officerId,
      role: "officer",
      assignedWard: null,
    });
    (User.findOneAndUpdate as unknown) = () => ({
      select: async () => ({
        _id: officerId,
        role: "officer",
        isActive: false,
        tokenVersion: 1,
        toObject: () => ({ _id: officerId, role: "officer", isActive: false }),
      }),
    });

    await updateOfficer(
      { params: { id: officerId.toString() }, body: { isActive: false } } as never,
      { status: () => ({ json: () => {} }) } as never,
      (e) => {
        throw e;
      }
    );

    assert.equal(sessionStore.sessions[0].revokedReason, "deactivated");
  } finally {
    sessionStore.restore();
    User.findOne = origFindOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test("5. Full HTTP login/register/refresh controllers and RBAC work without Set-Cookie", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindOne = User.findOne;
  const origCreate = User.create;
  const origFindById = User.findById;
  await resetAccountLoginThrottleForTests();
  const userId = new mongoose.Types.ObjectId();

  try {
    const userDoc = {
      _id: userId,
      name: "Flow User",
      email: "flow@example.com",
      role: "citizen" as const,
      assignedWard: null,
      isActive: true,
      tokenVersion: 0,
      createdAt: new Date("2026-12-17T00:00:00.000Z"),
      comparePassword: async () => true,
    };

    let regBody: { data?: { accessToken?: string; refreshToken?: string } } = {};
    (User.findOne as unknown) = async () => null;
    (User.create as unknown) = async () => userDoc;
    await register(
      {
        body: {
          name: "Flow User",
          email: "flow@example.com",
          password: "ValidPassword!1",
        },
      } as never,
      {
        status: () => ({
          json: (payload: typeof regBody) => {
            regBody = payload;
          },
        }),
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.ok(regBody.data?.accessToken);
    assert.ok(regBody.data?.refreshToken);

    (User.findOne as unknown) = () => ({ select: async () => userDoc });
    (User.findById as unknown) = () => ({ select: async () => userDoc });

    let loginBody: { data?: { accessToken?: string; refreshToken?: string } } = {};
    await login(
      { body: { email: "flow@example.com", password: "ValidPassword!1" } } as never,
      {
        status: () => ({
          json: (payload: typeof loginBody) => {
            loginBody = payload;
          },
        }),
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.ok(loginBody.data?.accessToken);
    assert.ok(loginBody.data?.refreshToken);

    let refreshBody: { data?: { accessToken?: string; refreshToken?: string } } = {};
    await refresh(
      { body: { refreshToken: loginBody.data.refreshToken } } as never,
      {
        status: () => ({
          json: (payload: typeof refreshBody) => {
            refreshBody = payload;
          },
        }),
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.ok(refreshBody.data?.accessToken);
    assert.ok(refreshBody.data?.refreshToken);
    assert.notEqual(refreshBody.data.refreshToken, loginBody.data.refreshToken);

    // Role guard remains enforced
    let roleErr: { statusCode?: number } | undefined;
    authorize("admin")(
      { user: { id: userId.toString(), role: "citizen" } } as unknown as AuthenticatedRequest,
      {} as never,
      (e) => {
        roleErr = e as { statusCode?: number };
      }
    );
    assert.equal(roleErr?.statusCode, 403);
  } finally {
    sessionStore.restore();
    User.findOne = origFindOne;
    User.create = origCreate;
    User.findById = origFindById;
  }
});

test("6. CORS OPTIONS preflight allows exact FRONTEND_URL, Authorization header, and sets credentials=false", async () => {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const preflightRes = await fetch(`${baseUrl}/api/auth/me`, {
      method: "OPTIONS",
      headers: {
        Origin: env.FRONTEND_URL,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
      },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(
      preflightRes.headers.get("access-control-allow-origin"),
      env.FRONTEND_URL
    );
    const allowHeaders = (
      preflightRes.headers.get("access-control-allow-headers") || ""
    ).toLowerCase();
    assert.ok(allowHeaders.includes("authorization"));
    assert.ok(allowHeaders.includes("content-type"));
    const allowMethods =
      preflightRes.headers.get("access-control-allow-methods") || "";
    assert.ok(allowMethods.includes("PATCH"));
    assert.ok(allowMethods.includes("DELETE"));
    assert.equal(
      preflightRes.headers.get("access-control-allow-credentials"),
      null
    );

    // Disallowed cross-origin POST is rejected cleanly
    const evilRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

    // Socket.IO handshake also rejects missing auth token
    await assert.rejects(() =>
      authenticateSocketHandshake({ handshake: { headers: {}, auth: {} } })
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("7. Concurrent rotation grace returns 409 REFRESH_ALREADY_ROTATED within 5s without revoking child RT2", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: userId,
        name: "Concurrent User",
        email: "race@example.com",
        role: "citizen" as const,
        assignedWard: null,
        isActive: true,
        tokenVersion: 1,
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      }),
    });

    const t0 = new Date();
    const { rawRefreshToken: rt1 } = await createRefreshSession({
      userId,
      tokenVersion: 1,
      expiresAt: new Date(t0.getTime() + 60_000),
    });

    // Simultaneous Tab A and Tab B race on RT1
    const [resA, resB] = await Promise.allSettled([
      rotateRefreshSession(rt1, { now: t0 }),
      rotateRefreshSession(rt1, { now: new Date(t0.getTime() + 500) }),
    ]);

    assert.equal(resA.status, "fulfilled");
    assert.equal(resB.status, "rejected");
    const errB = (resB as PromiseRejectedResult).reason as {
      statusCode?: number;
      code?: string;
    };
    assert.equal(errB.statusCode, 409);
    assert.equal(errB.code, "REFRESH_ALREADY_ROTATED");

    // Child RT2 stays active and valid for future rotation RT2 -> RT3
    const rt2 = (resA as PromiseFulfilledResult<{ refreshToken: string }>).value
      .refreshToken;
    const activeChild = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(rt2)
    );
    assert.ok(activeChild);
    assert.equal(activeChild.revokedAt, null);

    // HTTP POST /api/auth/refresh also surfaces HTTP 409 code REFRESH_ALREADY_ROTATED cleanly
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const httpRes = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, {
        method: "POST",
        headers: {
          Origin: env.FRONTEND_URL,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refreshToken: rt1 }),
      });
      assert.equal(httpRes.status, 409);
      const httpBody = (await httpRes.json()) as {
        success?: boolean;
        code?: string;
        data?: unknown;
      };
      assert.equal(httpBody.success, false);
      assert.equal(httpBody.code, "REFRESH_ALREADY_ROTATED");
      assert.equal(httpBody.data, undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const resNext = await rotateRefreshSession(rt2, {
      now: new Date(t0.getTime() + 1_000),
    });
    assert.ok(resNext.accessToken);
    assert.notEqual(resNext.refreshToken, rt2);
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("8. Ancestor replay (RT0 after RT0->RT1->RT2) and post-grace replay revoke entire family", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: userId,
        name: "Chain User",
        email: "chain@example.com",
        role: "citizen" as const,
        assignedWard: null,
        isActive: true,
        tokenVersion: 0,
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      }),
    });

    const t0 = new Date("2026-12-17T10:00:00.000Z");
    const { rawRefreshToken: rt0 } = await createRefreshSession({
      userId,
      tokenVersion: 0,
      expiresAt: new Date(t0.getTime() + 600_000),
    });
    const r1 = await rotateRefreshSession(rt0, { now: t0 });
    const r2 = await rotateRefreshSession(r1.refreshToken, {
      now: new Date(t0.getTime() + 100),
    });

    // Even 200ms after RT0 rotation (well inside 5s!), RT0's child RT1 is already revoked -> revoke family!
    await assert.rejects(
      () =>
        rotateRefreshSession(rt0, {
          now: new Date(t0.getTime() + 200),
        }),
      (err: { statusCode?: number; code?: string }) =>
        err.statusCode === 401 && err.code === undefined
    );
    const rt2Row = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(r2.refreshToken)
    );
    assert.equal(rt2Row?.revokedReason, "reuse_detected");

    // Fresh chain for post-grace replay (> 5000ms)
    const { rawRefreshToken: fresh0 } = await createRefreshSession({
      userId,
      tokenVersion: 0,
      expiresAt: new Date(t0.getTime() + 600_000),
    });
    const fresh1 = await rotateRefreshSession(fresh0, { now: t0 });
    await assert.rejects(
      () =>
        rotateRefreshSession(fresh0, {
          now: new Date(t0.getTime() + 5_001),
        }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );
    const fresh1Row = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(fresh1.refreshToken)
    );
    assert.equal(fresh1Row?.revokedReason, "reuse_detected");
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("9. Grace never applies to logout/password/deactivated/tokenVersion-mismatched/expired-child/broken-hash tokens", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const userId = new mongoose.Types.ObjectId();

  let userState = {
    _id: userId,
    name: "Edge User",
    email: "edge@example.com",
    role: "officer" as const,
    assignedWard: null,
    isActive: true,
    tokenVersion: 2,
    createdAt: new Date("2026-12-17T00:00:00.000Z"),
  };

  try {
    (User.findById as unknown) = () => ({ select: async () => userState });

    const t0 = new Date("2026-12-17T10:00:00.000Z");

    // A) Logout-revoked token -> 401 (no grace)
    const { rawRefreshToken: logRt } = await createRefreshSession({
      userId,
      tokenVersion: 2,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    sessionStore.sessions[sessionStore.sessions.length - 1].revokedAt = t0;
    sessionStore.sessions[sessionStore.sessions.length - 1].revokedReason = "logout";
    await assert.rejects(
      () => rotateRefreshSession(logRt, { now: new Date(t0.getTime() + 100) }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );

    // B) Password-change-revoked token -> 401 (no grace)
    const { rawRefreshToken: pwRt } = await createRefreshSession({
      userId,
      tokenVersion: 2,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    sessionStore.sessions[sessionStore.sessions.length - 1].revokedAt = t0;
    sessionStore.sessions[sessionStore.sessions.length - 1].revokedReason =
      "password_changed";
    await assert.rejects(
      () => rotateRefreshSession(pwRt, { now: new Date(t0.getTime() + 100) }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );

    // C) Deactivated user during grace -> 403
    const { rawRefreshToken: deactParent } = await createRefreshSession({
      userId,
      tokenVersion: 2,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    await rotateRefreshSession(deactParent, { now: t0 });
    userState = { ...userState, isActive: false };
    await assert.rejects(
      () =>
        rotateRefreshSession(deactParent, {
          now: new Date(t0.getTime() + 200),
        }),
      (err: { statusCode?: number }) => err.statusCode === 403
    );

    // D) tokenVersion mismatch on child -> 401 + revokes child
    userState = { ...userState, isActive: true, tokenVersion: 2 };
    const { rawRefreshToken: verParent } = await createRefreshSession({
      userId,
      tokenVersion: 2,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    const verChild = await rotateRefreshSession(verParent, { now: t0 });
    userState = { ...userState, tokenVersion: 3 };
    await assert.rejects(
      () =>
        rotateRefreshSession(verParent, { now: new Date(t0.getTime() + 200) }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );
    const verChildRow = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(verChild.refreshToken)
    );
    assert.equal(verChildRow?.revokedReason, "reuse_detected");

    // E) Child session expired during grace -> 401 + revokes family
    userState = { ...userState, isActive: true, tokenVersion: 3 };
    const { rawRefreshToken: expParent } = await createRefreshSession({
      userId,
      tokenVersion: 3,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    const expChild = await rotateRefreshSession(expParent, { now: t0 });
    const expChildRow = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(expChild.refreshToken)
    )!;
    expChildRow.expiresAt = new Date(t0.getTime() + 50);
    await assert.rejects(
      () =>
        rotateRefreshSession(expParent, { now: new Date(t0.getTime() + 200) }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );
    assert.equal(expChildRow.revokedReason, "reuse_detected");

    // F) Invalid/mismatched child hash relationship triggers genuine reuse protection
    const { rawRefreshToken: badChildParent } = await createRefreshSession({
      userId,
      tokenVersion: 3,
      expiresAt: new Date(t0.getTime() + 60_000),
    });
    const pRow = sessionStore.sessions[sessionStore.sessions.length - 1];
    pRow.revokedAt = t0;
    pRow.rotatedAt = t0;
    pRow.revokedReason = "rotated";
    pRow.replacedByHash = "non-existent-child-hash";
    await assert.rejects(
      () =>
        rotateRefreshSession(badChildParent, {
          now: new Date(t0.getTime() + 100),
        }),
      (err: { statusCode?: number }) => err.statusCode === 401
    );
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("10. Replica-set transaction runner rolls back on write error and falls back cleanly on standalone code 20", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const origFindOneAndUpdate = RefreshSession.findOneAndUpdate;
  const userId = new mongoose.Types.ObjectId();

  try {
    // A) runWithOptionalTransaction commits and rolls back properly with mocked replica-set session
    let committed = false;
    let rolledBack = false;
    let ended = false;
    await runWithOptionalTransaction(
      async (sess) => {
        assert.ok(sess);
        return "ok";
      },
      {
        readyState: 1,
        startSession: async () => ({
          withTransaction: async (cb) => {
            await cb();
            committed = true;
          },
          endSession: async () => {
            ended = true;
          },
        }),
      }
    );
    assert.equal(committed, true);
    assert.equal(ended, true);

    await assert.rejects(() =>
      runWithOptionalTransaction(
        async () => {
          throw new Error("Simulated write failure");
        },
        {
          readyState: 1,
          startSession: async () => ({
            withTransaction: async (cb) => {
              try {
                await cb();
              } catch (err) {
                rolledBack = true;
                throw err;
              }
            },
            endSession: async () => {},
          }),
        }
      )
    );
    assert.equal(rolledBack, true);

    // B) Code 20 (standalone MongoDB) falls back to fn(null)
    let seenNullSession = false;
    await runWithOptionalTransaction(
      async (sess) => {
        seenNullSession = sess === null;
        return "fallback";
      },
      {
        readyState: 1,
        startSession: async () => ({
          withTransaction: async () => {
            const err = new Error("Transaction numbers are only allowed on a replica set") as Error & {
              code: number;
            };
            err.code = 20;
            throw err;
          },
          endSession: async () => {},
        }),
      }
    );
    assert.equal(seenNullSession, true);

    // C) Failed transaction in rotateRefreshSession rolls back speculative child completely
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: userId,
        name: "Tx User",
        email: "tx@example.com",
        role: "citizen" as const,
        assignedWard: null,
        isActive: true,
        tokenVersion: 0,
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      }),
    });

    const { rawRefreshToken: rt1 } = await createRefreshSession({
      userId,
      tokenVersion: 0,
    });
    assert.equal(sessionStore.sessions.length, 1);

    (RefreshSession.findOneAndUpdate as unknown) = async () => {
      throw new Error("MongoNetworkTimeoutError");
    };

    const transactionalRunner: typeof runWithOptionalTransaction = async (fn) => {
      const snapshot = sessionStore.sessions.map((s) => ({ ...s }));
      try {
        return await fn({} as mongoose.ClientSession);
      } catch (err) {
        sessionStore.sessions.splice(0, sessionStore.sessions.length, ...snapshot);
        throw err;
      }
    };

    await assert.rejects(() =>
      rotateRefreshSession(rt1, { transactionRunner: transactionalRunner })
    );
    // Child rolled back completely and RT1 stays unconsumed
    assert.equal(sessionStore.sessions.length, 1);
    assert.equal(sessionStore.sessions[0].revokedAt, null);
  } finally {
    RefreshSession.findOneAndUpdate = origFindOneAndUpdate;
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("11. Standalone fallback creates inactive child, cleans up on DB failure, rejects crashed orphans, and logs cleanup errors safely", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const origFindOneAndUpdate = RefreshSession.findOneAndUpdate;
  const origDeleteOne = RefreshSession.deleteOne;
  const origConsoleError = console.error;
  const userId = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = () => ({
      select: async () => ({
        _id: userId,
        name: "Standalone User",
        email: "standalone@example.com",
        role: "citizen" as const,
        assignedWard: null,
        isActive: true,
        tokenVersion: 0,
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      }),
    });

    const { rawRefreshToken: rt1, familyId } = await createRefreshSession({
      userId,
      tokenVersion: 0,
    });

    // A) Predecessor consumption throws DB error -> speculative child deleted, RT1 stays valid
    const realFindOneAndUpdate = RefreshSession.findOneAndUpdate;
    (RefreshSession.findOneAndUpdate as unknown) = async () => {
      throw new Error("Write timeout");
    };
    await assert.rejects(() =>
      rotateRefreshSession(rt1, { transactionRunner: async (fn) => fn(null) })
    );
    assert.equal(sessionStore.sessions.length, 1);
    assert.equal(sessionStore.sessions[0].revokedAt, null);

    // B) If deleteOne fails during cleanup, error is logged safely (no secrets) & fallback revoke marks expired
    const loggedCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      loggedCalls.push(args);
    };
    (RefreshSession.deleteOne as unknown) = async () => {
      throw new Error("Transient delete timeout");
    };
    await assert.rejects(() =>
      rotateRefreshSession(rt1, { transactionRunner: async (fn) => fn(null) })
    );
    assert.equal(loggedCalls.length, 1);
    const logText = JSON.stringify(loggedCalls[0]);
    assert.ok(logText.includes(familyId));
    assert.equal(logText.includes(rt1), false);
    const failedSpec = sessionStore.sessions[sessionStore.sessions.length - 1];
    assert.equal(failedSpec.isActivated, false);
    assert.equal(failedSpec.revokedReason, "expired");

    // Restore deleteOne & findOneAndUpdate
    RefreshSession.deleteOne = origDeleteOne;
    (RefreshSession.deleteOne as unknown) = async (filter: {
      _id?: mongoose.Types.ObjectId;
    }) => {
      const idx = sessionStore.sessions.findIndex(
        (s) => s._id.toString() === filter._id?.toString()
      );
      if (idx >= 0) {
        sessionStore.sessions.splice(idx, 1);
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    };
    RefreshSession.findOneAndUpdate = realFindOneAndUpdate;

    // C) Process interruption leaving an unactivated speculative orphan cannot authenticate
    const orphanRaw = "speculative-orphan-raw-token";
    sessionStore.sessions.push({
      _id: new mongoose.Types.ObjectId(),
      userId,
      familyId,
      tokenHash: hashRefreshToken(orphanRaw),
      tokenVersionSnapshot: 0,
      expiresAt: new Date(Date.now() + 60_000),
      isActivated: false,
      revokedAt: null,
      rotatedAt: null,
      revokedReason: null,
      replacedByHash: null,
      lastUsedAt: null,
    });
    await assert.rejects(
      () => rotateRefreshSession(orphanRaw),
      (err: { statusCode?: number }) => err.statusCode === 401
    );
    assert.equal(
      sessionStore.sessions.some((s) => s.tokenHash === hashRefreshToken(orphanRaw)),
      false
    );

    // D) Simultaneous standalone rotations leave strictly ONE usable active child
    const [rA, rB] = await Promise.allSettled([
      rotateRefreshSession(rt1, { transactionRunner: async (fn) => fn(null) }),
      rotateRefreshSession(rt1, { transactionRunner: async (fn) => fn(null) }),
    ]);
    assert.equal(rA.status, "fulfilled");
    assert.equal(rB.status, "rejected");
    const activeChildren = sessionStore.sessions.filter(
      (s) =>
        s.familyId === familyId && s.revokedAt === null && s.isActivated === true
    );
    assert.equal(activeChildren.length, 1);
  } finally {
    console.error = origConsoleError;
    RefreshSession.deleteOne = origDeleteOne;
    RefreshSession.findOneAndUpdate = origFindOneAndUpdate;
    sessionStore.restore();
    User.findById = origFindById;
  }
});

test("12. Logout using rotated RT1 revokes attacker's RT2 idempotently and enforces user ownership even with expired Bearer", async () => {
  const sessionStore = createInMemorySessionMocks();
  const origFindById = User.findById;
  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();

  try {
    (User.findById as unknown) = (id: string) => ({
      select: async () => ({
        _id: id === userA.toString() ? userA : userB,
        name: "User",
        email: "u@example.com",
        role: "citizen" as const,
        assignedWard: null,
        isActive: true,
        tokenVersion: 0,
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      }),
    });

    const { rawRefreshToken: rtA1 } = await createRefreshSession({
      userId: userA,
      tokenVersion: 0,
    });
    const { rawRefreshToken: rtB1, familyId: famB } = await createRefreshSession({
      userId: userB,
      tokenVersion: 0,
    });

    // Attacker steals rtA1 and rotates -> rtA2
    const attackerRes = await rotateRefreshSession(rtA1);
    const rtA2Row = sessionStore.sessions.find(
      (s) => s.tokenHash === hashRefreshToken(attackerRes.refreshToken)
    )!;
    assert.equal(rtA2Row.revokedAt, null);

    // User A holding expired access token tries to pass User B's refreshToken -> 403 Forbidden!
    const expiredBearerA = jwt.sign(
      { userId: userA.toString(), role: "citizen", tokenVersion: 0 },
      env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: -60 }
    );
    let crossUserErr: { statusCode?: number } | undefined;
    await logout(
      {
        headers: { authorization: `Bearer ${expiredBearerA}` },
        body: { refreshToken: rtB1 },
      } as never,
      {} as never,
      (e) => {
        crossUserErr = e as { statusCode?: number };
      }
    );
    assert.equal(crossUserErr?.statusCode, 403);
    assert.equal(
      sessionStore.sessions.find((s) => s.familyId === famB)?.revokedAt,
      null
    );

    // Victim A escalates logout using predecessor rtA1 (even with expired Bearer) -> revokes attacker's rtA2!
    let status1 = 0;
    await logout(
      {
        headers: { authorization: `Bearer ${expiredBearerA}` },
        body: { refreshToken: rtA1 },
      } as never,
      {
        status(code: number) {
          status1 = code;
          return { json() {} };
        },
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(status1, 200);
    assert.equal(rtA2Row.revokedReason, "logout");

    // Repeated logout call with rtA1 is idempotent (200) and User B stays untouched
    let status2 = 0;
    await logout(
      {
        headers: {},
        body: { refreshToken: rtA1 },
      } as never,
      {
        status(code: number) {
          status2 = code;
          return { json() {} };
        },
      } as never,
      (e) => {
        throw e;
      }
    );
    assert.equal(status2, 200);
    assert.equal(
      sessionStore.sessions.find((s) => s.familyId === famB)?.revokedAt,
      null
    );
  } finally {
    sessionStore.restore();
    User.findById = origFindById;
  }
});
