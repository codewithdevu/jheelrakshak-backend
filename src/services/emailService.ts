import { Resend } from "resend";
import { env } from "../config/env.js";
import { containsSecretPlaceholder } from "../config/validation.js";
import { AppError } from "../middleware/errorHandler.js";

export interface EmailServiceConfig {
  apiKey?: string;
  from?: string;
  frontendUrl?: string;
}

export interface PasswordResetEmailPayload {
  to: string;
  name: string;
  rawToken: string;
  expiresInMinutes: number;
}

export interface OutgoingEmailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type EmailSenderFn = (
  message: OutgoingEmailMessage,
  apiKey: string
) => Promise<{ error?: { message?: string } | null }>;

let customEmailSenderForTests: EmailSenderFn | null = null;
let configOverrideForTests: EmailServiceConfig | null = null;

export function setEmailSenderForTests(sender: EmailSenderFn | null): void {
  customEmailSenderForTests = sender;
}

export function setEmailConfigOverrideForTests(
  config: EmailServiceConfig | null
): void {
  configOverrideForTests = config;
}

function getEffectiveEmailConfig(): {
  apiKey: string;
  from: string;
  frontendUrl: string;
} {
  const apiKey = (
    configOverrideForTests?.apiKey ?? env.RESEND_API_KEY ?? ""
  ).trim();
  const from = (
    configOverrideForTests?.from ?? env.EMAIL_FROM ?? ""
  ).trim();
  const frontendUrl = (
    configOverrideForTests?.frontendUrl ?? env.FRONTEND_URL ?? ""
  ).trim();
  return { apiKey, from, frontendUrl };
}

function isValidSenderAddress(from: string): boolean {
  const bareEmailRegex = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
  const namedEmailRegex = /^[^<>]+<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/;
  return bareEmailRegex.test(from) || namedEmailRegex.test(from);
}

export function isEmailServiceConfigured(): boolean {
  const { apiKey, from, frontendUrl } = getEffectiveEmailConfig();
  if (!apiKey || containsSecretPlaceholder(apiKey)) return false;
  if (!from || containsSecretPlaceholder(from) || !isValidSenderAddress(from)) {
    return false;
  }
  if (!frontendUrl) return false;
  try {
    const parsed = new URL(frontendUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function assertEmailServiceConfigured(): {
  apiKey: string;
  from: string;
  frontendOrigin: string;
} {
  if (!isEmailServiceConfigured()) {
    throw new AppError(
      "Password reset email service is not configured",
      503,
      "EMAIL_SERVICE_UNAVAILABLE"
    );
  }
  const { apiKey, from, frontendUrl } = getEffectiveEmailConfig();
  return {
    apiKey,
    from,
    frontendOrigin: new URL(frontendUrl).origin,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildResetPasswordUrl(frontendOrigin: string, rawToken: string): string {
  // Pass token in URL fragment so it is excluded from HTTP Referer headers and server logs.
  return `${frontendOrigin}/reset-password#token=${encodeURIComponent(rawToken)}`;
}

async function sendViaResend(
  message: OutgoingEmailMessage,
  apiKey: string
): Promise<{ error?: { message?: string } | null }> {
  const resend = new Resend(apiKey);
  const result = await resend.emails.send({
    from: message.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
  return { error: result.error };
}

export async function sendPasswordResetEmail(
  payload: PasswordResetEmailPayload
): Promise<void> {
  const { apiKey, from, frontendOrigin } = assertEmailServiceConfigured();
  const resetUrl = buildResetPasswordUrl(frontendOrigin, payload.rawToken);
  const safeName = escapeHtml(payload.name.trim() || "User");
  const minutes = payload.expiresInMinutes;

  const subject = "Reset your JheelRakshak password";
  const text = [
    `Hello ${payload.name.trim() || "User"},`,
    "",
    "We received a request to reset your JheelRakshak account password.",
    `Use the link below within ${minutes} minutes to set a new password:`,
    resetUrl,
    "",
    "If you did not request a password reset, you can safely ignore this email.",
    "",
    "— JheelRakshak Team",
  ].join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #0F382F; line-height: 1.5;">
      <h2 style="margin-bottom: 12px;">Reset your JheelRakshak password</h2>
      <p>Hello ${safeName},</p>
      <p>We received a request to reset your JheelRakshak account password. Use the button below within <strong>${minutes} minutes</strong> to choose a new password:</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(resetUrl)}" style="background-color: #1E6F64; color: #FFFFFF; padding: 12px 20px; text-decoration: none; border-radius: 6px; display: inline-block;">
          Reset Password
        </a>
      </p>
      <p style="font-size: 13px; color: #4B615A;">If you did not request a password reset, you can safely ignore this email.</p>
      <p style="font-size: 12px; color: #6B7B75; margin-top: 24px;">— JheelRakshak Team</p>
    </div>
  `.trim();

  const sender = customEmailSenderForTests ?? sendViaResend;

  let result: { error?: { message?: string } | null };
  try {
    result = await sender(
      {
        from,
        to: payload.to,
        subject,
        text,
        html,
      },
      apiKey
    );
  } catch {
    throw new AppError(
      "Unable to send password reset email. Please try again later.",
      502,
      "EMAIL_SEND_FAILED"
    );
  }

  if (result?.error) {
    throw new AppError(
      "Unable to send password reset email. Please try again later.",
      502,
      "EMAIL_SEND_FAILED"
    );
  }
}
