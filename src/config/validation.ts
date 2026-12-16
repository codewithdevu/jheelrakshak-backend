const SECRET_PLACEHOLDERS = [
  "replace_with",
  "changeme",
  "your_",
  "jwt_secret",
  "secret_key",
  "admin123",
  "12345678",
  "password",
  "qwerty",
  "letmein",
  "placeholder",
  "dev-secret",
  "test-secret",
];

const URI_PLACEHOLDERS = [
  "<username>",
  "<password>",
  "<cluster>",
  "replace_with",
  "your_",
  "placeholder",
];

export function containsSecretPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return SECRET_PLACEHOLDERS.some((token) => lower.includes(token));
}

export function containsUriPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return URI_PLACEHOLDERS.some((token) => lower.includes(token));
}

export function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.endsWith(".local")
  );
}

export function isStrongProductionJwtSecret(secret: string): boolean {
  if (secret.length < 32) return false;
  if (containsSecretPlaceholder(secret)) return false;
  if (/(.)\1{5,}/.test(secret)) return false;
  return new Set(secret).size >= 10;
}

export function validateRedisConnectionUrl(
  urlStr: string,
  requireNonLocal = false
): { valid: boolean; reason?: string } {
  if (!urlStr || !urlStr.trim()) {
    return { valid: false, reason: "REDIS_URL is required" };
  }
  if (containsUriPlaceholder(urlStr)) {
    return { valid: false, reason: "REDIS_URL contains placeholder values" };
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { valid: false, reason: "REDIS_URL must be a valid redis:// or rediss:// URL" };
  }

  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    return { valid: false, reason: "REDIS_URL protocol must be redis:// or rediss://" };
  }

  if (!parsed.hostname) {
    return { valid: false, reason: "REDIS_URL must include a hostname" };
  }

  if (requireNonLocal && isLocalHostname(parsed.hostname)) {
    return { valid: false, reason: "Production REDIS_URL cannot target localhost" };
  }

  if (requireNonLocal) {
    const normalizedHost = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/\.$/, "");
    const isUpstashHost =
      normalizedHost === "upstash.io" || normalizedHost.endsWith(".upstash.io");
    if (isUpstashHost && parsed.protocol !== "rediss:") {
      return {
        valid: false,
        reason: "Production Upstash REDIS_URL must use rediss:// (TLS)",
      };
    }
  }

  return { valid: true };
}
