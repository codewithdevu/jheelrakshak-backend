import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import app from "../app.js";
import { env, validateEnvObject } from "../config/env.js";
import {
  closeRedisConnections,
  getQueueRedisConnection,
} from "../config/redis.js";
import {
  clearAccountLoginAttempts,
  forgotPassword,
  googleLogin,
  login,
  recordFailedAccountLogin,
  refresh,
  resetAccountLoginThrottleForTests,
  resetPassword,
} from "../controllers/authController.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  PasswordResetToken,
  hashPasswordResetToken,
} from "../models/PasswordResetToken.js";
import { RefreshSession } from "../models/RefreshSession.js";
import { User, type UserRole } from "../models/User.js";
import {
  setEmailConfigOverrideForTests,
  setEmailSenderForTests,
  type OutgoingEmailMessage,
} from "../services/emailService.js";
import {
  setGoogleTokenVerifierForTests,
  verifyGoogleIdToken,
} from "../services/googleAuthService.js";
import { verifyAccessToken } from "../services/tokenService.js";
import { setDisconnectUserSocketsForTests } from "../sockets/socketServer.js";

test.after(async () => {
  setGoogleTokenVerifierForTests(null);
  setEmailSenderForTests(null);
  setEmailConfigOverrideForTests(null);
  await closeRedisConnections().catch(() => {});
});

interface MockUserDoc {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string;
  password?: string;
  googleId?: string;
  authProvider: "local" | "google";
  emailVerified: boolean;
  role: UserRole;
  assignedWard: mongoose.Types.ObjectId | null;
  isActive: boolean;
  tokenVersion: number;
  createdAt: Date;
  updatedAt: Date;
  comparePassword: (candidate: string) => Promise<boolean>;
  save: () => Promise<MockUserDoc>;
}

interface MockRefreshSessionDoc {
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

interface MockResetTokenDoc {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
}

function makeMockHarness() {
  const users: MockUserDoc[] = [];
  const sessions: MockRefreshSessionDoc[] = [];
  const resetTokens: MockResetTokenDoc[] = [];

  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origUserCreate = User.create;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;

  const origSessionCreate = RefreshSession.create;
  const origSessionFindOne = RefreshSession.findOne;
  const origSessionFindOneAndUpdate = RefreshSession.findOneAndUpdate;
  const origSessionUpdateOne = RefreshSession.updateOne;
  const origSessionUpdateMany = RefreshSession.updateMany;
  const origSessionDeleteOne = RefreshSession.deleteOne;

  const origResetCreate = PasswordResetToken.create;
  const origResetFindOne = PasswordResetToken.findOne;
  const origResetFindOneAndUpdate = PasswordResetToken.findOneAndUpdate;
  const origResetUpdateOne = PasswordResetToken.updateOne;
  const origResetUpdateMany = PasswordResetToken.updateMany;

  function hydrateUser(doc: {
    _id?: mongoose.Types.ObjectId;
    name: string;
    email: string;
    password?: string;
    googleId?: string;
    authProvider?: "local" | "google";
    emailVerified?: boolean;
    role?: UserRole;
    assignedWard?: mongoose.Types.ObjectId | null;
    isActive?: boolean;
    tokenVersion?: number;
  }): MockUserDoc {
    const row: MockUserDoc = {
      _id: doc._id ?? new mongoose.Types.ObjectId(),
      name: doc.name,
      email: doc.email.trim().toLowerCase(),
      password: doc.password,
      googleId: doc.googleId,
      authProvider: doc.authProvider ?? "local",
      emailVerified: doc.emailVerified ?? false,
      role: doc.role ?? "citizen",
      assignedWard: doc.assignedWard ?? null,
      isActive: doc.isActive ?? true,
      tokenVersion: doc.tokenVersion ?? 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      async comparePassword(candidate: string) {
        if (!row.password || !candidate) return false;
        return bcrypt.compare(candidate, row.password);
      },
      async save() {
        if (row.password && !row.password.startsWith("$2")) {
          if (row.password.length < 8) {
            throw new Error("Password must be at least 8 characters");
          }
          const salt = await bcrypt.genSalt(12);
          row.password = await bcrypt.hash(row.password, salt);
          row.tokenVersion += 1;
          for (const s of sessions) {
            if (s.userId.toString() === row._id.toString() && !s.revokedAt) {
              s.revokedAt = new Date();
              s.revokedReason = "password_changed";
            }
          }
        }
        row.updatedAt = new Date();
        return row;
      },
    };
    return row;
  }

  function addUser(input: {
    name: string;
    email: string;
    plainPassword?: string;
    googleId?: string;
    authProvider?: "local" | "google";
    emailVerified?: boolean;
    role?: UserRole;
    isActive?: boolean;
  }): MockUserDoc {
    const row = hydrateUser({
      name: input.name,
      email: input.email,
      password: input.plainPassword
        ? bcrypt.hashSync(input.plainPassword, 10)
        : undefined,
      googleId: input.googleId,
      authProvider: input.authProvider ?? (input.googleId ? "google" : "local"),
      emailVerified: input.emailVerified ?? Boolean(input.googleId),
      role: input.role ?? "citizen",
      isActive: input.isActive ?? true,
    });
    users.push(row);
    return row;
  }

  const wrapUserQuery = (row: MockUserDoc | null) => ({
    select: async () => row,
    then: (
      onFulfilled: (v: MockUserDoc | null) => unknown,
      onRejected?: (e: unknown) => unknown
    ) => Promise.resolve(row).then(onFulfilled, onRejected),
  });

  (User.findOne as unknown) = (query: {
    email?: string;
    googleId?: string;
  }) => {
    const found =
      users.find((u) => {
        if (query.email !== undefined && u.email !== query.email) return false;
        if (query.googleId !== undefined && u.googleId !== query.googleId) {
          return false;
        }
        return true;
      }) ?? null;
    return wrapUserQuery(found);
  };

  (User.findById as unknown) = (id: string | mongoose.Types.ObjectId) => {
    const idStr = id.toString();
    const found = users.find((u) => u._id.toString() === idStr) ?? null;
    return wrapUserQuery(found);
  };

  (User.create as unknown) = async (doc: {
    name: string;
    email: string;
    password?: string;
    googleId?: string;
    authProvider?: "local" | "google";
    emailVerified?: boolean;
    role?: UserRole;
    isActive?: boolean;
  }) => {
    const normalizedEmail = doc.email.trim().toLowerCase();
    if (users.some((u) => u.email === normalizedEmail)) {
      const err = new Error("duplicate email") as Error & { code: number };
      err.code = 11000;
      throw err;
    }
    if (doc.googleId && users.some((u) => u.googleId === doc.googleId)) {
      const err = new Error("duplicate googleId") as Error & { code: number };
      err.code = 11000;
      throw err;
    }
    const created = hydrateUser({
      ...doc,
      password: doc.password ? bcrypt.hashSync(doc.password, 10) : undefined,
    });
    users.push(created);
    return created;
  };

  (User.findOneAndUpdate as unknown) = async (
    filter: {
      _id?: mongoose.Types.ObjectId;
      role?: UserRole;
      isActive?: { $ne?: boolean };
      $or?: Array<{ googleId?: { $exists?: boolean } | null }>;
    },
    update: {
      $set?: {
        googleId?: string;
        authProvider?: "local" | "google";
        emailVerified?: boolean;
      };
      $unset?: { password?: 1 };
      $inc?: { tokenVersion?: number };
    }
  ) => {
    const found =
      users.find((u) => {
        if (filter._id && u._id.toString() !== filter._id.toString()) {
          return false;
        }
        if (filter.role && u.role !== filter.role) return false;
        if (filter.isActive?.$ne === false && u.isActive === false) return false;
        if (filter.$or && u.googleId) return false;
        return true;
      }) ?? null;
    if (!found) return null;
    const nextGoogleId = update.$set?.googleId;
    if (
      nextGoogleId &&
      users.some(
        (u) =>
          u._id.toString() !== found._id.toString() &&
          u.googleId === nextGoogleId
      )
    ) {
      const err = new Error("duplicate googleId") as Error & { code: number };
      err.code = 11000;
      throw err;
    }
    if (update.$set?.googleId !== undefined) {
      found.googleId = update.$set.googleId;
    }
    if (update.$set?.authProvider !== undefined) {
      found.authProvider = update.$set.authProvider;
    }
    if (update.$set?.emailVerified !== undefined) {
      found.emailVerified = update.$set.emailVerified;
    }
    if (update.$unset?.password) {
      found.password = undefined;
    }
    if (update.$inc?.tokenVersion) {
      found.tokenVersion += update.$inc.tokenVersion;
    }
    return found;
  };

  const matchSession = (
    s: MockRefreshSessionDoc,
    filter: Record<string, unknown>
  ) => {
    if (filter._id && s._id.toString() !== filter._id.toString()) return false;
    if (filter.userId && s.userId.toString() !== filter.userId.toString()) {
      return false;
    }
    if (filter.familyId && s.familyId !== filter.familyId) return false;
    if (filter.tokenHash && s.tokenHash !== filter.tokenHash) return false;
    if (filter.revokedAt === null && s.revokedAt !== null) return false;
    if (filter.isActivated !== undefined && s.isActivated !== filter.isActivated) {
      return false;
    }
    const expiresFilter = filter.expiresAt as { $gt?: Date } | undefined;
    if (expiresFilter?.$gt && !(s.expiresAt.getTime() > expiresFilter.$gt.getTime())) {
      return false;
    }
    return true;
  };

  (RefreshSession.create as unknown) = async (
    input:
      | Omit<
          MockRefreshSessionDoc,
          "_id" | "isActivated" | "revokedAt" | "rotatedAt" | "revokedReason" | "replacedByHash" | "lastUsedAt"
        > & { isActivated?: boolean }
      | Array<
          Omit<
            MockRefreshSessionDoc,
            "_id" | "isActivated" | "revokedAt" | "rotatedAt" | "revokedReason" | "replacedByHash" | "lastUsedAt"
          > & { isActivated?: boolean }
        >
  ) => {
    const build = (doc: Omit<
      MockRefreshSessionDoc,
      "_id" | "isActivated" | "revokedAt" | "rotatedAt" | "revokedReason" | "replacedByHash" | "lastUsedAt"
    > & { isActivated?: boolean }): MockRefreshSessionDoc => {
      const row: MockRefreshSessionDoc = {
        _id: new mongoose.Types.ObjectId(),
        userId: doc.userId,
        familyId: doc.familyId,
        tokenHash: doc.tokenHash,
        tokenVersionSnapshot: doc.tokenVersionSnapshot,
        expiresAt: doc.expiresAt,
        isActivated: doc.isActivated ?? true,
        revokedAt: null,
        rotatedAt: null,
        revokedReason: null,
        replacedByHash: null,
        lastUsedAt: null,
      };
      sessions.push(row);
      return row;
    };
    return Array.isArray(input) ? input.map(build) : build(input);
  };

  (RefreshSession.findOne as unknown) = async (
    filter: Record<string, unknown>
  ) => sessions.find((s) => matchSession(s, filter)) ?? null;

  (RefreshSession.findOneAndUpdate as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockRefreshSessionDoc> }
  ) => {
    const found = sessions.find((s) => matchSession(s, filter)) ?? null;
    if (!found) return null;
    if (update.$set) Object.assign(found, update.$set);
    return found;
  };

  (RefreshSession.updateOne as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockRefreshSessionDoc> }
  ) => {
    const found = sessions.find((s) => matchSession(s, filter)) ?? null;
    if (found && update.$set) {
      Object.assign(found, update.$set);
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };

  (RefreshSession.updateMany as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockRefreshSessionDoc> }
  ) => {
    let count = 0;
    for (const s of sessions) {
      if (matchSession(s, filter)) {
        if (update.$set) Object.assign(s, update.$set);
        count++;
      }
    }
    return { modifiedCount: count };
  };

  (RefreshSession.deleteOne as unknown) = async (
    filter: Record<string, unknown>
  ) => {
    const idx = sessions.findIndex((s) => matchSession(s, filter));
    if (idx >= 0) {
      sessions.splice(idx, 1);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  };

  const matchResetToken = (
    t: MockResetTokenDoc,
    filter: Record<string, unknown>
  ) => {
    if (filter._id && t._id.toString() !== filter._id.toString()) return false;
    if (filter.userId && t.userId.toString() !== filter.userId.toString()) {
      return false;
    }
    if (filter.tokenHash && t.tokenHash !== filter.tokenHash) return false;
    if (filter.usedAt === null && t.usedAt !== null) return false;
    const expiresFilter = filter.expiresAt as { $gt?: Date } | undefined;
    if (expiresFilter?.$gt && !(t.expiresAt.getTime() > expiresFilter.$gt.getTime())) {
      return false;
    }
    return true;
  };

  (PasswordResetToken.create as unknown) = async (doc: {
    userId: mongoose.Types.ObjectId;
    tokenHash: string;
    expiresAt: Date;
    usedAt?: Date | null;
  }) => {
    const row: MockResetTokenDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: doc.userId,
      tokenHash: doc.tokenHash,
      expiresAt: doc.expiresAt,
      usedAt: doc.usedAt ?? null,
    };
    resetTokens.push(row);
    return row;
  };

  (PasswordResetToken.findOne as unknown) = async (
    filter: Record<string, unknown>
  ) => resetTokens.find((t) => matchResetToken(t, filter)) ?? null;

  (PasswordResetToken.findOneAndUpdate as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockResetTokenDoc> }
  ) => {
    const found = resetTokens.find((t) => matchResetToken(t, filter)) ?? null;
    if (!found) return null;
    if (update.$set) Object.assign(found, update.$set);
    return found;
  };

  (PasswordResetToken.updateOne as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockResetTokenDoc> }
  ) => {
    const found = resetTokens.find((t) => matchResetToken(t, filter)) ?? null;
    if (found && update.$set) {
      Object.assign(found, update.$set);
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };

  (PasswordResetToken.updateMany as unknown) = async (
    filter: Record<string, unknown>,
    update: { $set?: Partial<MockResetTokenDoc> }
  ) => {
    let count = 0;
    for (const t of resetTokens) {
      if (matchResetToken(t, filter)) {
        if (update.$set) Object.assign(t, update.$set);
        count++;
      }
    }
    return { modifiedCount: count };
  };

  return {
    users,
    sessions,
    resetTokens,
    addUser,
    restore() {
      User.findOne = origUserFindOne;
      User.findById = origUserFindById;
      User.create = origUserCreate;
      User.findOneAndUpdate = origUserFindOneAndUpdate;

      RefreshSession.create = origSessionCreate;
      RefreshSession.findOne = origSessionFindOne;
      RefreshSession.findOneAndUpdate = origSessionFindOneAndUpdate;
      RefreshSession.updateOne = origSessionUpdateOne;
      RefreshSession.updateMany = origSessionUpdateMany;
      RefreshSession.deleteOne = origSessionDeleteOne;

      PasswordResetToken.create = origResetCreate;
      PasswordResetToken.findOne = origResetFindOne;
      PasswordResetToken.findOneAndUpdate = origResetFindOneAndUpdate;
      PasswordResetToken.updateOne = origResetUpdateOne;
      PasswordResetToken.updateMany = origResetUpdateMany;
    },
  };
}

async function invokeController(
  handler: (req: never, res: never, next: (err?: unknown) => void) => Promise<void>,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown>; error?: AppError }> {
  let status = 200;
  let responseBody: Record<string, unknown> = {};
  let capturedError: unknown;

  await handler(
    { body } as never,
    {
      status(code: number) {
        status = code;
        return {
          json(payload: Record<string, unknown>) {
            responseBody = payload;
          },
        };
      },
    } as never,
    (err?: unknown) => {
      capturedError = err;
    }
  );

  if (capturedError) {
    if (capturedError instanceof AppError) {
      return { status: capturedError.statusCode, body: {}, error: capturedError };
    }
    throw capturedError;
  }
  return { status, body: responseBody };
}

function futureEpochSec(seconds = 3600): number {
  return Math.floor(Date.now() / 1000) + seconds;
}

function extractTokenFromEmail(message: OutgoingEmailMessage): string {
  const match = /\/reset-password#token=([^\s"<>]+)/.exec(message.text);
  assert.ok(match && match[1], "Reset email must include URL fragment token");
  assert.equal(
    message.text.includes("/reset-password?token="),
    false,
    "Reset link must use fragment (#token=), not query parameter"
  );
  return decodeURIComponent(match[1]);
}

const TEST_GOOGLE_CLIENT_ID = "test-google-client-id-12345.apps.googleusercontent.com";

test("1. Google ID token verification accepts valid token and rejects invalid token, wrong audience, wrong issuer, expired token, and unverified email", async () => {
  setGoogleTokenVerifierForTests(async (_token, clientId) => ({
    iss: "https://accounts.google.com",
    aud: clientId,
    sub: "google-sub-valid-1",
    email: "Citizen.Valid@Example.com",
    email_verified: true,
    name: "Valid Citizen",
    iat: Math.floor(Date.now() / 1000),
    exp: futureEpochSec(),
  }));

  const verified = await verifyGoogleIdToken("valid-id-token", {
    clientId: TEST_GOOGLE_CLIENT_ID,
  });
  assert.equal(verified.googleId, "google-sub-valid-1");
  assert.equal(verified.email, "citizen.valid@example.com");
  assert.equal(verified.name, "Valid Citizen");
  assert.equal(verified.emailVerified, true);

  // Invalid / malformed token
  setGoogleTokenVerifierForTests(async () => {
    throw new Error("Invalid token signature");
  });
  await assert.rejects(
    () => verifyGoogleIdToken("bad-token", { clientId: TEST_GOOGLE_CLIENT_ID }),
    (err: unknown) => err instanceof AppError && err.statusCode === 401
  );

  // Wrong audience
  setGoogleTokenVerifierForTests(async () => ({
    iss: "https://accounts.google.com",
    aud: "other-client-id.apps.googleusercontent.com",
    sub: "google-sub-wrong-aud",
    email: "aud@example.com",
    email_verified: true,
    iat: Math.floor(Date.now() / 1000),
    exp: futureEpochSec(),
  }));
  await assert.rejects(
    () => verifyGoogleIdToken("wrong-aud", { clientId: TEST_GOOGLE_CLIENT_ID }),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 401 &&
      err.code === "INVALID_GOOGLE_AUDIENCE"
  );

  // Wrong issuer
  setGoogleTokenVerifierForTests(async () => ({
    iss: "https://evil.example.com",
    aud: TEST_GOOGLE_CLIENT_ID,
    sub: "google-sub-wrong-iss",
    email: "iss@example.com",
    email_verified: true,
    iat: Math.floor(Date.now() / 1000),
    exp: futureEpochSec(),
  }));
  await assert.rejects(
    () => verifyGoogleIdToken("wrong-iss", { clientId: TEST_GOOGLE_CLIENT_ID }),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 401 &&
      err.code === "INVALID_GOOGLE_ISSUER"
  );

  // Expired token
  setGoogleTokenVerifierForTests(async () => ({
    iss: "https://accounts.google.com",
    aud: TEST_GOOGLE_CLIENT_ID,
    sub: "google-sub-exp",
    email: "exp@example.com",
    email_verified: true,
    iat: Math.floor(Date.now() / 1000) - 7200,
    exp: Math.floor(Date.now() / 1000) - 60,
  }));
  await assert.rejects(
    () => verifyGoogleIdToken("expired", { clientId: TEST_GOOGLE_CLIENT_ID }),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 401 &&
      err.code === "GOOGLE_TOKEN_EXPIRED"
  );

  // Unverified Google email
  setGoogleTokenVerifierForTests(async () => ({
    iss: "https://accounts.google.com",
    aud: TEST_GOOGLE_CLIENT_ID,
    sub: "google-sub-unverified",
    email: "unverified@example.com",
    email_verified: false,
    iat: Math.floor(Date.now() / 1000),
    exp: futureEpochSec(),
  }));
  await assert.rejects(
    () => verifyGoogleIdToken("unverified", { clientId: TEST_GOOGLE_CLIENT_ID }),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 401 &&
      err.code === "GOOGLE_EMAIL_UNVERIFIED"
  );

  // Missing client ID fails closed with 503
  await assert.rejects(
    () => verifyGoogleIdToken("any", { clientId: "" }),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 503 &&
      err.code === "GOOGLE_AUTH_NOT_CONFIGURED"
  );

  setGoogleTokenVerifierForTests(null);
});

test("2. Google login creates citizen account, preserves JWT session format, allows repeat sign-in, and blocks password login on passwordless Google user", async () => {
  const prevClientId = env.GOOGLE_CLIENT_ID;
  env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
  const harness = makeMockHarness();

  try {
    setGoogleTokenVerifierForTests(async () => ({
      iss: "https://accounts.google.com",
      aud: TEST_GOOGLE_CLIENT_ID,
      sub: "google-sub-new-citizen",
      email: "new.google@example.com",
      email_verified: true,
      name: "Meera Patel",
      iat: Math.floor(Date.now() / 1000),
      exp: futureEpochSec(),
    }));

    const regRes = await invokeController(googleLogin, {
      credential: "valid-google-credential",
    });
    assert.equal(regRes.error, undefined);
    assert.equal(regRes.status, 201);
    const regData = regRes.body.data as {
      user: { id: string; email: string; role: string; assignedWard: null };
      accessToken: string;
      refreshToken: string;
    };
    assert.equal(regData.user.role, "citizen");
    assert.equal(regData.user.email, "new.google@example.com");
    assert.equal(regData.user.assignedWard, null);
    assert.ok(regData.accessToken);
    assert.ok(regData.refreshToken);

    const payload = verifyAccessToken(regData.accessToken);
    assert.equal(payload.userId, regData.user.id);
    assert.equal(payload.role, "citizen");
    assert.equal(harness.users[0].authProvider, "google");
    assert.equal(harness.users[0].emailVerified, true);
    assert.equal(harness.users[0].password, undefined);
    assert.equal(harness.sessions.length, 1);

    // Repeat Google login succeeds with 200, issues fresh tokens without password, and does not duplicate user
    const loginRes = await invokeController(googleLogin, {
      idToken: "valid-google-credential",
    });
    assert.equal(loginRes.error, undefined);
    assert.equal(loginRes.status, 200);
    const loginData = loginRes.body.data as {
      user: { id: string; role: string };
      accessToken: string;
      refreshToken: string;
    };
    assert.equal(loginData.user.id, regData.user.id);
    assert.equal(loginData.user.role, "citizen");
    assert.ok(loginData.accessToken);
    assert.ok(loginData.refreshToken);
    assert.equal(harness.users.length, 1);
    assert.equal(harness.sessions.length, 2);

    // Local password login for passwordless Google account returns 401 cleanly (no bcrypt crash)
    await resetAccountLoginThrottleForTests();
    const localLoginRes = await invokeController(login, {
      email: "new.google@example.com",
      password: "SomePassword123!",
    });
    assert.equal(localLoginRes.error?.statusCode, 401);
  } finally {
    env.GOOGLE_CLIENT_ID = prevClientId;
    setGoogleTokenVerifierForTests(null);
    await resetAccountLoginThrottleForTests().catch(() => {});
    harness.restore();
  }
});

test("3. Google login is strictly blocked for Officer and Admin accounts and inactive Citizens", async () => {
  const prevClientId = env.GOOGLE_CLIENT_ID;
  env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
  const harness = makeMockHarness();

  try {
    harness.addUser({
      name: "Officer One",
      email: "officer@example.com",
      plainPassword: "StrongPassword123!",
      role: "officer",
    });
    harness.addUser({
      name: "Admin One",
      email: "admin@example.com",
      plainPassword: "StrongPassword123!",
      role: "admin",
    });
    harness.addUser({
      name: "Inactive Citizen",
      email: "inactive.citizen@example.com",
      googleId: "google-sub-inactive",
      role: "citizen",
      isActive: false,
    });

    for (const [sub, email] of [
      ["google-sub-officer", "officer@example.com"],
      ["google-sub-admin", "admin@example.com"],
    ] as const) {
      setGoogleTokenVerifierForTests(async () => ({
        iss: "https://accounts.google.com",
        aud: TEST_GOOGLE_CLIENT_ID,
        sub,
        email,
        email_verified: true,
        iat: Math.floor(Date.now() / 1000),
        exp: futureEpochSec(),
      }));
      const res = await invokeController(googleLogin, { idToken: "tok" });
      assert.equal(res.error?.statusCode, 403);
      assert.equal(res.error?.code, "GOOGLE_ROLE_NOT_ALLOWED");
    }

    setGoogleTokenVerifierForTests(async () => ({
      iss: "https://accounts.google.com",
      aud: TEST_GOOGLE_CLIENT_ID,
      sub: "google-sub-inactive",
      email: "inactive.citizen@example.com",
      email_verified: true,
      iat: Math.floor(Date.now() / 1000),
      exp: futureEpochSec(),
    }));
    const inactiveRes = await invokeController(googleLogin, { idToken: "tok" });
    assert.equal(inactiveRes.error?.statusCode, 403);
  } finally {
    env.GOOGLE_CLIENT_ID = prevClientId;
    setGoogleTokenVerifierForTests(null);
    harness.restore();
  }
});

test("4. Unverified local citizen auto-links directly via Google, clears pre-registered password, revokes prior sessions, and prevents duplicate googleId linking", async () => {
  const prevClientId = env.GOOGLE_CLIENT_ID;
  env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
  const harness = makeMockHarness();
  const disconnectedIds: string[] = [];
  setDisconnectUserSocketsForTests((userId) => {
    disconnectedIds.push(userId);
  });

  try {
    const localUser = harness.addUser({
      name: "Local Citizen",
      email: "local.link@example.com",
      plainPassword: "CorrectPassword123!",
      role: "citizen",
      emailVerified: false,
    });
    harness.addUser({
      name: "Other Google Citizen",
      email: "other.google@example.com",
      googleId: "google-sub-already-taken",
      role: "citizen",
    });

    // Establish an active session under the unverified local password
    const priorLoginRes = await invokeController(login, {
      email: "local.link@example.com",
      password: "CorrectPassword123!",
    });
    assert.equal(priorLoginRes.status, 200);
    const oldRefresh = (priorLoginRes.body.data as { refreshToken: string })
      .refreshToken;
    assert.equal(harness.sessions.length, 1);

    setGoogleTokenVerifierForTests(async () => ({
      iss: "https://accounts.google.com",
      aud: TEST_GOOGLE_CLIENT_ID,
      sub: "google-sub-link-1",
      email: "local.link@example.com",
      email_verified: true,
      iat: Math.floor(Date.now() / 1000),
      exp: futureEpochSec(),
    }));

    // Direct Google Sign-In succeeds immediately with NO password prompt
    const okRes = await invokeController(googleLogin, { idToken: "tok" });
    assert.equal(okRes.error, undefined);
    assert.equal(okRes.status, 200);
    const okData = okRes.body.data as {
      user: { id: string; role: string };
      accessToken: string;
      refreshToken: string;
    };
    assert.equal(okData.user.id, localUser._id.toString());
    assert.equal(okData.user.role, "citizen");
    assert.ok(okData.accessToken);
    assert.ok(okData.refreshToken);

    // Pre-account takeover neutralized: unverified password cleared, tokenVersion incremented,
    // old session revoked, sockets disconnected, and new token uses incremented tokenVersion
    assert.equal(localUser.googleId, "google-sub-link-1");
    assert.equal(localUser.authProvider, "google");
    assert.equal(localUser.emailVerified, true);
    assert.equal(localUser.password, undefined);
    assert.equal(localUser.tokenVersion, 1);
    assert.equal(verifyAccessToken(okData.accessToken).tokenVersion, 1);
    assert.ok(harness.sessions[0].revokedAt !== null);
    assert.equal(harness.sessions[0].revokedReason, "password_changed");
    assert.ok(disconnectedIds.includes(localUser._id.toString()));

    // Old pre-registered password login is now rejected with 401
    const oldPwdRes = await invokeController(login, {
      email: "local.link@example.com",
      password: "CorrectPassword123!",
    });
    assert.equal(oldPwdRes.error?.statusCode, 401);

    // Old refresh token issued before Google takeover protection is rejected
    const oldRefreshRes = await invokeController(refresh, {
      refreshToken: oldRefresh,
    });
    assert.equal(oldRefreshRes.error?.statusCode, 401);

    // Subsequent Google Sign-In succeeds directly with NO password
    const postLinkRes = await invokeController(googleLogin, { idToken: "tok" });
    assert.equal(postLinkRes.error, undefined);
    assert.equal(postLinkRes.status, 200);
    const postLinkData = postLinkRes.body.data as {
      user: { id: string; role: string };
      accessToken: string;
      refreshToken: string;
    };
    assert.equal(postLinkData.user.id, localUser._id.toString());
    assert.equal(postLinkData.user.role, "citizen");
    assert.ok(postLinkData.accessToken);
    assert.ok(postLinkData.refreshToken);

    // Different Google ID attempting same already-linked email -> blocked
    setGoogleTokenVerifierForTests(async () => ({
      iss: "https://accounts.google.com",
      aud: TEST_GOOGLE_CLIENT_ID,
      sub: "google-sub-impostor",
      email: "local.link@example.com",
      email_verified: true,
      iat: Math.floor(Date.now() / 1000),
      exp: futureEpochSec(),
    }));
    const dupEmailLinkRes = await invokeController(googleLogin, { idToken: "tok" });
    assert.equal(dupEmailLinkRes.error?.statusCode, 409);
    assert.equal(dupEmailLinkRes.error?.code, "GOOGLE_ALREADY_LINKED");

    // Same googleId already connected to another account cannot create or link duplicate
    const unlinkedUser = harness.addUser({
      name: "Unlinked Citizen",
      email: "unlinked@example.com",
      plainPassword: "CorrectPassword123!",
      role: "citizen",
    });
    setGoogleTokenVerifierForTests(async () => ({
      iss: "https://accounts.google.com",
      aud: TEST_GOOGLE_CLIENT_ID,
      sub: "google-sub-already-taken",
      email: "unlinked@example.com",
      email_verified: true,
      iat: Math.floor(Date.now() / 1000),
      exp: futureEpochSec(),
    }));
    const dupIdentityRes = await invokeController(googleLogin, { idToken: "tok" });
    assert.equal(dupIdentityRes.error?.statusCode, 409);
    assert.equal(dupIdentityRes.error?.code, "GOOGLE_IDENTITY_IN_USE");
    assert.equal(unlinkedUser.googleId, undefined);
  } finally {
    env.GOOGLE_CLIENT_ID = prevClientId;
    setGoogleTokenVerifierForTests(null);
    setDisconnectUserSocketsForTests(null);
    await resetAccountLoginThrottleForTests().catch(() => {});
    harness.restore();
  }
});

test("5. Forgot password returns generic response, supports citizen/officer/admin, stores only HMAC hash, and fails safely when Resend is unconfigured or errors", async () => {
  const harness = makeMockHarness();
  const sentEmails: OutgoingEmailMessage[] = [];

  try {
    // Missing Resend config fails safely with 503 and sends no token
    setEmailConfigOverrideForTests({ apiKey: "", from: "", frontendUrl: env.FRONTEND_URL });
    const unconfiguredRes = await invokeController(forgotPassword, {
      email: "anyone@example.com",
    });
    assert.equal(unconfiguredRes.error?.statusCode, 503);
    assert.equal(unconfiguredRes.error?.code, "EMAIL_SERVICE_UNAVAILABLE");
    assert.equal(sentEmails.length, 0);

    // Configure mock Resend sender
    setEmailConfigOverrideForTests({
      apiKey: "re_test_valid_api_key_value_123456",
      from: "JheelRakshak <noreply@example.org>",
      frontendUrl: "http://localhost:3000",
    });
    setEmailSenderForTests(async (msg) => {
      sentEmails.push(msg);
      return { error: null };
    });

    const citizen = harness.addUser({
      name: "Citizen Reset",
      email: "citizen.reset@example.com",
      plainPassword: "OldPassword123!",
      role: "citizen",
    });
    harness.addUser({
      name: "Officer Reset",
      email: "officer.reset@example.com",
      plainPassword: "OldPassword123!",
      role: "officer",
    });
    harness.addUser({
      name: "Admin Reset",
      email: "admin.reset@example.com",
      plainPassword: "OldPassword123!",
      role: "admin",
    });
    harness.addUser({
      name: "Inactive User",
      email: "inactive.reset@example.com",
      plainPassword: "OldPassword123!",
      role: "citizen",
      isActive: false,
    });

    const unknownRes = await invokeController(forgotPassword, {
      email: "missing@example.com",
    });
    const citizenRes = await invokeController(forgotPassword, {
      email: "citizen.reset@example.com",
    });
    const officerRes = await invokeController(forgotPassword, {
      email: "officer.reset@example.com",
    });
    const adminRes = await invokeController(forgotPassword, {
      email: "admin.reset@example.com",
    });
    const inactiveRes = await invokeController(forgotPassword, {
      email: "inactive.reset@example.com",
    });

    // Identical generic response for existing, non-existing, and inactive accounts
    assert.equal(unknownRes.status, 200);
    assert.equal(citizenRes.status, 200);
    assert.equal(officerRes.status, 200);
    assert.equal(adminRes.status, 200);
    assert.equal(inactiveRes.status, 200);
    assert.deepEqual(citizenRes.body, unknownRes.body);
    assert.deepEqual(officerRes.body, unknownRes.body);
    assert.deepEqual(adminRes.body, unknownRes.body);
    assert.deepEqual(inactiveRes.body, unknownRes.body);

    // Emails sent only for the 3 active users
    assert.equal(sentEmails.length, 3);
    const citizenRawToken = extractTokenFromEmail(sentEmails[0]);
    const storedToken = harness.resetTokens.find(
      (t) => t.userId.toString() === citizen._id.toString()
    );
    assert.ok(storedToken);
    assert.notEqual(storedToken.tokenHash, citizenRawToken);
    assert.equal(storedToken.tokenHash, hashPasswordResetToken(citizenRawToken));
    const ttlMinutes =
      (storedToken.expiresAt.getTime() - Date.now()) / (60 * 1000);
    assert.ok(ttlMinutes > 14 && ttlMinutes <= 15.1);

    // Resend error invalidates created token and returns 502
    setEmailSenderForTests(async () => ({
      error: { message: "provider down" },
    }));
    const failRes = await invokeController(forgotPassword, {
      email: "citizen.reset@example.com",
    });
    assert.equal(failRes.error?.statusCode, 502);
    assert.equal(failRes.error?.code, "EMAIL_SEND_FAILED");
    const citizenTokens = harness.resetTokens.filter(
      (t) => t.userId.toString() === citizen._id.toString()
    );
    assert.ok(citizenTokens.every((t) => t.usedAt !== null));
  } finally {
    setEmailSenderForTests(null);
    setEmailConfigOverrideForTests(null);
    harness.restore();
  }
});

test("6. Reset password enforces expiry, single-use, concurrent atomicity, inactive rejection, tokenVersion bump, refresh revocation, socket disconnect, and login throttle clearing", async () => {
  const harness = makeMockHarness();
  const sentEmails: OutgoingEmailMessage[] = [];
  const disconnectedIds: string[] = [];

  setEmailConfigOverrideForTests({
    apiKey: "re_test_valid_api_key_value_123456",
    from: "JheelRakshak <noreply@example.org>",
    frontendUrl: "http://localhost:3000",
  });
  setEmailSenderForTests(async (msg) => {
    sentEmails.push(msg);
    return { error: null };
  });
  setDisconnectUserSocketsForTests((userId) => {
    disconnectedIds.push(userId);
  });

  try {
    const user = harness.addUser({
      name: "Reset Target",
      email: "target@example.com",
      plainPassword: "OldPassword123!",
      role: "citizen",
    });
    await clearAccountLoginAttempts(user.email);

    // Login to create an active refresh session
    const loginRes = await invokeController(login, {
      email: "target@example.com",
      password: "OldPassword123!",
    });
    assert.equal(loginRes.status, 200);
    const oldRefresh = (loginRes.body.data as { refreshToken: string })
      .refreshToken;
    assert.equal(harness.sessions.length, 1);

    // Simulate prior failed login attempts to verify throttle clearing after reset
    await recordFailedAccountLogin(user.email);
    await recordFailedAccountLogin(user.email);
    await recordFailedAccountLogin(user.email);
    await recordFailedAccountLogin(user.email);
    await recordFailedAccountLogin(user.email);

    // Request reset token
    const forgotRes = await invokeController(forgotPassword, {
      email: "target@example.com",
    });
    assert.equal(forgotRes.status, 200);
    const rawToken = extractTokenFromEmail(sentEmails[0]);

    // Concurrent reset attempts: exactly ONE succeeds
    const [attemptA, attemptB] = await Promise.all([
      invokeController(resetPassword, {
        token: rawToken,
        password: "NewPassword123!",
      }),
      invokeController(resetPassword, {
        token: rawToken,
        password: "CompetingPassword123!",
      }),
    ]);
    const successes = [attemptA, attemptB].filter((r) => !r.error);
    const failures = [attemptA, attemptB].filter((r) => r.error);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].error?.statusCode, 400);
    assert.equal(failures[0].error?.code, "INVALID_RESET_TOKEN");

    // tokenVersion incremented, refresh sessions revoked, sockets disconnected
    assert.equal(user.tokenVersion, 1);
    assert.ok(harness.sessions[0].revokedAt !== null);
    assert.equal(harness.sessions[0].revokedReason, "password_changed");
    assert.ok(disconnectedIds.includes(user._id.toString()));

    // Single-use replay rejected
    const replayRes = await invokeController(resetPassword, {
      token: rawToken,
      password: "AnotherPassword123!",
    });
    assert.equal(replayRes.error?.statusCode, 400);

    // Expired token rejected
    const expiredRaw = "expired-reset-token-example";
    await PasswordResetToken.create({
      userId: user._id,
      tokenHash: hashPasswordResetToken(expiredRaw),
      expiresAt: new Date(Date.now() - 1_000),
      usedAt: null,
    });
    const expiredRes = await invokeController(resetPassword, {
      token: expiredRaw,
      password: "AnotherPassword123!",
    });
    assert.equal(expiredRes.error?.statusCode, 400);
    assert.equal(expiredRes.error?.code, "INVALID_RESET_TOKEN");

    // Old refresh token is rejected
    const staleRefreshRes = await invokeController(refresh, {
      refreshToken: oldRefresh,
    });
    assert.equal(staleRefreshRes.error?.statusCode, 401);

    // Inactive account with unused reset token is rejected generically
    const inactiveRaw = "inactive-user-token-example";
    const inactiveUser = harness.addUser({
      name: "Deactivated User",
      email: "deactivated@example.com",
      plainPassword: "OldPassword123!",
      role: "citizen",
      isActive: false,
    });
    await PasswordResetToken.create({
      userId: inactiveUser._id,
      tokenHash: hashPasswordResetToken(inactiveRaw),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      usedAt: null,
    });
    const inactiveRes = await invokeController(resetPassword, {
      token: inactiveRaw,
      password: "NewPassword123!",
    });
    assert.equal(inactiveRes.error?.statusCode, 400);
    assert.equal(inactiveRes.error?.code, "INVALID_RESET_TOKEN");

    // Throttle was cleared so user can immediately sign in with winning new password
    const winningPwd = !attemptA.error
      ? "NewPassword123!"
      : "CompetingPassword123!";
    const newLoginRes = await invokeController(login, {
      email: "target@example.com",
      password: winningPwd,
    });
    assert.equal(newLoginRes.error, undefined);
    assert.equal(newLoginRes.status, 200);
    const newAccessToken = (newLoginRes.body.data as { accessToken: string })
      .accessToken;
    assert.equal(verifyAccessToken(newAccessToken).tokenVersion, 1);
  } finally {
    setEmailSenderForTests(null);
    setEmailConfigOverrideForTests(null);
    setDisconnectUserSocketsForTests(null);
    await resetAccountLoginThrottleForTests().catch(() => {});
    harness.restore();
  }
});

test("7. HTTP forgot-password enforces Redis-backed email rate limiting (429 after 5 requests)", async () => {
  assert.equal(env.BULLMQ_QUEUE_PREFIX, "jheelrakshak_test");
  const redis = getQueueRedisConnection();
  const clearForgotRateLimitKeys = async () => {
    for (const scope of ["auth_forgot_ip", "auth_forgot_email"]) {
      const pattern = `rl:${env.BULLMQ_QUEUE_PREFIX}:${scope}:*`;
      let cursor = "0";
      do {
        const [nextCursor, keys] = await redis.scan(
          cursor,
          "MATCH",
          pattern,
          "COUNT",
          100
        );
        cursor = nextCursor;
        if (keys.length > 0) {
          await redis.del(...keys);
        }
      } while (cursor !== "0");
    }
  };

  await clearForgotRateLimitKeys();

  const harness = makeMockHarness();
  setEmailConfigOverrideForTests({
    apiKey: "re_test_valid_api_key_value_123456",
    from: "JheelRakshak <noreply@example.org>",
    frontendUrl: "http://localhost:3000",
  });
  setEmailSenderForTests(async () => ({ error: null }));

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  const uniqueEmail = `ratelimit-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;

  try {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: uniqueEmail }),
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
    assert.equal(statuses[5], 429);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await clearForgotRateLimitKeys().catch(() => {});
    setEmailSenderForTests(null);
    setEmailConfigOverrideForTests(null);
    harness.restore();
  }
});

test("8. Production env validation rejects placeholder GOOGLE_CLIENT_ID, RESEND_API_KEY, and EMAIL_FROM", () => {
  const baseProdEnv = {
    NODE_ENV: "production",
    MONGODB_URI:
      "mongodb+srv://user:pass@cluster0.example.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority",
    JWT_SECRET: "A9!mK2#xP7$qL4&vR8@zW3^cN6*bT5+y",
    REDIS_URL: "rediss://default:real-token@prod.upstash.io:6379",
    FRONTEND_URL: "https://jheelrakshak-frontend.vercel.app",
    CLOUDINARY_CLOUD_NAME: "real-cloud-name",
    CLOUDINARY_API_KEY: "987654321098765",
    CLOUDINARY_API_SECRET: "real-cloudinary-api-secret-xyz",
  };

  const withoutOptional = validateEnvObject(baseProdEnv);
  assert.equal(withoutOptional.success, true);

  const withPlaceholders = validateEnvObject({
    ...baseProdEnv,
    GOOGLE_CLIENT_ID: "your_google_client_id",
    RESEND_API_KEY: "replace_with_resend_key",
    EMAIL_FROM: "placeholder@example.com",
  });
  assert.equal(withPlaceholders.success, false);
  const errors = withPlaceholders.error.flatten().fieldErrors;
  assert.ok(errors.GOOGLE_CLIENT_ID);
  assert.ok(errors.RESEND_API_KEY);
  assert.ok(errors.EMAIL_FROM);
});
