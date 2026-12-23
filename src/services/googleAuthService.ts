import { OAuth2Client, type TokenPayload } from "google-auth-library";
import { env } from "../config/env.js";
import { containsSecretPlaceholder } from "../config/validation.js";
import { AppError } from "../middleware/errorHandler.js";

const VALID_GOOGLE_ISSUERS = new Set([
  "accounts.google.com",
  "https://accounts.google.com",
]);

export interface VerifiedGoogleIdentity {
  googleId: string;
  email: string;
  name: string;
  emailVerified: true;
}

export type GoogleTokenVerifierFn = (
  idToken: string,
  expectedClientId: string
) => Promise<TokenPayload | null | undefined>;

let customVerifierForTests: GoogleTokenVerifierFn | null = null;
let cachedOAuthClient: { clientId: string; client: OAuth2Client } | null = null;

export function setGoogleTokenVerifierForTests(
  verifier: GoogleTokenVerifierFn | null
): void {
  customVerifierForTests = verifier;
}

function getOAuthClient(clientId: string): OAuth2Client {
  if (!cachedOAuthClient || cachedOAuthClient.clientId !== clientId) {
    cachedOAuthClient = { clientId, client: new OAuth2Client(clientId) };
  }
  return cachedOAuthClient.client;
}

export function isGoogleAuthConfigured(
  clientId = env.GOOGLE_CLIENT_ID
): boolean {
  if (!clientId) return false;
  const trimmed = clientId.trim();
  return trimmed.length > 0 && !containsSecretPlaceholder(trimmed);
}

function resolveDisplayName(payload: TokenPayload, email: string): string {
  const rawName = typeof payload.name === "string" ? payload.name.trim() : "";
  const fallback = email.split("@")[0]?.trim() || "Citizen";
  const candidate = rawName.length >= 2 ? rawName : fallback;
  const normalized = candidate.length >= 2 ? candidate : "Citizen";
  return normalized.slice(0, 100);
}

export async function verifyGoogleIdToken(
  idToken: string,
  options: { clientId?: string } = {}
): Promise<VerifiedGoogleIdentity> {
  const trimmedToken = typeof idToken === "string" ? idToken.trim() : "";
  if (!trimmedToken) {
    throw new AppError("Google ID token is required", 400, "MISSING_GOOGLE_TOKEN");
  }

  const clientId = (options.clientId ?? env.GOOGLE_CLIENT_ID ?? "").trim();
  if (!isGoogleAuthConfigured(clientId)) {
    throw new AppError(
      "Google Sign-In is not configured on this server",
      503,
      "GOOGLE_AUTH_NOT_CONFIGURED"
    );
  }

  let payload: TokenPayload | null | undefined;
  try {
    if (customVerifierForTests) {
      payload = await customVerifierForTests(trimmedToken, clientId);
    } else {
      const client = getOAuthClient(clientId);
      const ticket = await client.verifyIdToken({
        idToken: trimmedToken,
        audience: clientId,
      });
      payload = ticket.getPayload();
    }
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(
      "Invalid or expired Google token",
      401,
      "INVALID_GOOGLE_TOKEN"
    );
  }

  if (!payload) {
    throw new AppError(
      "Invalid or expired Google token",
      401,
      "INVALID_GOOGLE_TOKEN"
    );
  }

  if (!payload.iss || !VALID_GOOGLE_ISSUERS.has(payload.iss)) {
    throw new AppError(
      "Invalid Google token issuer",
      401,
      "INVALID_GOOGLE_ISSUER"
    );
  }

  if (payload.aud !== clientId) {
    throw new AppError(
      "Invalid Google token audience",
      401,
      "INVALID_GOOGLE_AUDIENCE"
    );
  }

  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) {
    throw new AppError(
      "Google token has expired",
      401,
      "GOOGLE_TOKEN_EXPIRED"
    );
  }

  const googleId = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!googleId) {
    throw new AppError(
      "Invalid Google account identifier",
      401,
      "INVALID_GOOGLE_TOKEN"
    );
  }

  const email =
    typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email) {
    throw new AppError(
      "Google account email is required",
      401,
      "INVALID_GOOGLE_TOKEN"
    );
  }

  if (payload.email_verified !== true) {
    throw new AppError(
      "Google email address must be verified",
      401,
      "GOOGLE_EMAIL_UNVERIFIED"
    );
  }

  return {
    googleId,
    email,
    name: resolveDisplayName(payload, email),
    emailVerified: true,
  };
}
