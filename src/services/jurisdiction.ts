export type ManualReviewCode =
  | "no_wards_configured"
  | "all_wards_inactive"
  | "outside_jurisdiction"
  | "ward_lookup_error"
  | "demo_fallback"
  | "no_assigned_officer"
  | "awaiting_manual_review";

/**
 * Conservative geographic envelope around Udaipur municipal & peri-urban lake
 * zones used solely to flag clearly out-of-jurisdiction reports (e.g. Jaipur).
 * NOT an official municipal ward boundary and NEVER used to auto-assign wards.
 */
export const UDAIPUR_JURISDICTION_BOUNDS = {
  minLat: 24.45,
  maxLat: 24.72,
  minLng: 73.55,
  maxLng: 73.88,
} as const;

export function isWithinUdaipurJurisdiction(
  latitude: number,
  longitude: number
): boolean {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return false;
  }
  return (
    latitude >= UDAIPUR_JURISDICTION_BOUNDS.minLat &&
    latitude <= UDAIPUR_JURISDICTION_BOUNDS.maxLat &&
    longitude >= UDAIPUR_JURISDICTION_BOUNDS.minLng &&
    longitude <= UDAIPUR_JURISDICTION_BOUNDS.maxLng
  );
}

/**
 * Distinguishes why a complaint entered Manual Review so admins never confuse
 * missing ward data, inactive wards, geometry lookup errors, and out-of-area
 * coordinates.
 */
export function resolveManualReviewClassification(params: {
  lookupFailed?: boolean;
  hasConfiguredWards: boolean;
  hasActiveWards: boolean;
  matchedWard: boolean;
  isDemoFallback: boolean;
  isOutsideJurisdiction: boolean;
  hasValidOfficer: boolean;
}): { code: ManualReviewCode; reason: string } {
  if (params.lookupFailed) {
    return {
      code: "ward_lookup_error",
      reason: "Ward geometry lookup failed; awaiting administrative review",
    };
  }

  if (params.isOutsideJurisdiction && !params.matchedWard) {
    const suffix = !params.hasConfiguredWards
      ? " (and no official wards are configured in database)"
      : "";
    return {
      code: "outside_jurisdiction",
      reason: `Coordinates lie outside Udaipur municipal jurisdiction${suffix}; awaiting administrative review`,
    };
  }

  if (!params.matchedWard && !params.hasConfiguredWards) {
    return {
      code: "no_wards_configured",
      reason:
        "No official municipal wards are configured in the database; awaiting administrative review",
    };
  }

  if (!params.matchedWard && params.hasConfiguredWards && !params.hasActiveWards) {
    return {
      code: "all_wards_inactive",
      reason:
        "All configured database wards are currently inactive; awaiting administrative review",
    };
  }

  if (params.isDemoFallback) {
    return {
      code: "demo_fallback",
      reason:
        "Matched illustrative demonstration zone fallback; no official municipal ward or assigned officer configured",
    };
  }

  if (!params.matchedWard) {
    return {
      code: "outside_jurisdiction",
      reason: "Coordinates fall outside all configured ward polygons",
    };
  }

  if (!params.hasValidOfficer) {
    return {
      code: "no_assigned_officer",
      reason: "Matched ward has no eligible active officer assigned",
    };
  }

  return {
    code: "awaiting_manual_review",
    reason: "Awaiting administrative manual review",
  };
}
