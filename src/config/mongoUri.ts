export function extractMongoDatabaseName(uri: string): string | null {
  const schemeMatch = uri.match(/^mongodb(\+srv)?:\/\//i);
  if (!schemeMatch) {
    return null;
  }

  const withoutScheme = uri.slice(schemeMatch[0].length);
  const [beforeQuery] = withoutScheme.split("?");
  const slashIdx = beforeQuery.indexOf("/");
  if (slashIdx <= 0) {
    return null;
  }

  const authority = beforeQuery.slice(0, slashIdx);
  if (!authority.trim()) {
    return null;
  }

  const dbName = beforeQuery.slice(slashIdx + 1).trim();
  if (!dbName || dbName.includes("/")) {
    return null;
  }

  return dbName;
}

/**
 * Returns a redacted MongoDB target summary (host pattern + database name)
 * with all credentials and query parameters stripped.
 */
export function maskMongoUri(uri: string): string {
  const schemeMatch = uri.match(/^mongodb(\+srv)?:\/\//i);
  const dbName = extractMongoDatabaseName(uri);
  if (!schemeMatch || !dbName) {
    return "[invalid-mongodb-uri]";
  }

  const withoutScheme = uri.slice(schemeMatch[0].length);
  const [beforeQuery] = withoutScheme.split("?");
  const slashIdx = beforeQuery.indexOf("/");
  const authority = beforeQuery.slice(0, slashIdx);
  const hostSection = authority.includes("@")
    ? authority.slice(authority.lastIndexOf("@") + 1)
    : authority;
  const firstHost = hostSection.split(",")[0]?.trim() || "unknown-host";
  const hostOnly = firstHost.split(":")[0] || "unknown-host";
  const maskedHost =
    hostOnly.length > 6
      ? `${hostOnly.slice(0, 3)}***${hostOnly.slice(-3)}`
      : "***";

  return `${schemeMatch[0]}${maskedHost}/${dbName}`;
}
