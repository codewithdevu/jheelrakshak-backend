interface ParsedMongoUri {
  scheme: string;
  hostSection: string;
  dbName: string;
}

/**
 * Strips whitespace and at most one matching pair of outer single or double quotes.
 */
export function stripMatchingOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function isValidMongoQuery(queryPart: string): boolean {
  if (!queryPart) {
    return true;
  }
  if (queryPart.includes("?")) {
    return false;

  }
  const params = queryPart.split("&").filter((p) => p.length > 0);
  if (params.length === 0) {
    return true;
  }
  return params.every((param) => {
    const eqIdx = param.indexOf("=");
    if (eqIdx <= 0) {
      return false;
    }
    const key = param.slice(0, eqIdx);
    return /^[A-Za-z0-9._-]+$/.test(key);
  });
}

function parseHostAndPath(rest: string): Omit<ParsedMongoUri, "scheme"> | null {
  const firstSlash = rest.indexOf("/");
  if (firstSlash <= 0) {
    return null;
  }

  const firstQuery = rest.indexOf("?");
  if (firstQuery !== -1 && firstQuery < firstSlash) {
    return null;
  }

  const firstHash = rest.indexOf("#");
  if (firstHash !== -1 && firstHash < firstSlash) {
    return null;
  }

  const hostSection = rest.slice(0, firstSlash).trim();
  if (!hostSection || /[\s=@]/.test(hostSection)) {
    return null;
  }

  const afterSlash = rest.slice(firstSlash + 1);
  const hashIdx = afterSlash.indexOf("#");
  const beforeHash = hashIdx !== -1 ? afterSlash.slice(0, hashIdx) : afterSlash;
  const queryIdx = beforeHash.indexOf("?");

  let rawPath = (
    queryIdx !== -1 ? beforeHash.slice(0, queryIdx) : beforeHash
  ).trim();
  if (rawPath.includes("@")) {
    return null;
  }

  if (queryIdx !== -1) {
    const queryPart = beforeHash.slice(queryIdx + 1);
    if (!isValidMongoQuery(queryPart)) {
      return null;
    }
  }

  if (rawPath.endsWith("/")) {
    rawPath = rawPath.slice(0, -1);
  }

  if (!rawPath || rawPath.includes("/")) {
    return null;
  }

  return {
    hostSection,
    dbName: rawPath,
  };
}

function splitMongoUri(uri: string): ParsedMongoUri | null {
  const normalized = stripMatchingOuterQuotes(uri);
  const schemeMatch = normalized.match(/^mongodb(\+srv)?:\/\//i);
  if (!schemeMatch) {
    return null;
  }

  const scheme = schemeMatch[0];
  const withoutScheme = normalized.slice(scheme.length);
  if (!withoutScheme) {
    return null;
  }

  const firstAt = withoutScheme.indexOf("@");
  const firstSlash = withoutScheme.indexOf("/");
  const firstQuery = withoutScheme.indexOf("?");

  if (
    firstAt === -1 ||
    (firstSlash > 0 &&
      firstSlash < firstAt &&
      (firstQuery === -1 || firstSlash < firstQuery))
  ) {
    const parsed = parseHostAndPath(withoutScheme);
    return parsed ? { scheme, ...parsed } : null;
  }

  for (let idx = firstAt; idx !== -1; idx = withoutScheme.indexOf("@", idx + 1)) {
    const userinfo = withoutScheme.slice(0, idx);
    if (!userinfo) {
      continue;
    }
    const candidate = withoutScheme.slice(idx + 1);
    const parsed = parseHostAndPath(candidate);
    if (parsed) {
      return { scheme, ...parsed };
    }
  }

  return null;
}

export function extractMongoDatabaseName(uri: string): string | null {
  return splitMongoUri(uri)?.dbName ?? null;
}

/**
 * Returns a redacted MongoDB target summary (host pattern + database name)
 * with all credentials and query parameters stripped.
 */
export function maskMongoUri(uri: string): string {
  const parsed = splitMongoUri(uri);
  if (!parsed) {
    return "[invalid-mongodb-uri]";
  }

  const firstHost = parsed.hostSection.split(",")[0]?.trim() || "unknown-host";
  const hostOnly = firstHost.split(":")[0] || "unknown-host";
  const maskedHost =
    hostOnly.length > 6
      ? `${hostOnly.slice(0, 3)}***${hostOnly.slice(-3)}`
      : "***";

  return `${parsed.scheme}${maskedHost}/${parsed.dbName}`;
}
