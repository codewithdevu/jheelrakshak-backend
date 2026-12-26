import { booleanPointInPolygon, point, polygon, multiPolygon } from "@turf/turf";
import { DEMO_WARDS } from "../seeds/demoWards.js";
import { Ward } from "../models/Ward.js";
import { isWithinUdaipurJurisdiction } from "./jurisdiction.js";

export { isWithinUdaipurJurisdiction };

export interface WardCandidate {
  _id?: string;
  name: string;
  code: string;
  boundary: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  };
  assignedOfficer?: string | null;
  isActive?: boolean;
  isDemo?: boolean;
  isFallback?: boolean;
}

export interface WardRoutingResult {
  ward: WardCandidate | null;
  isDemoFallback: boolean;
  isDemoZone: boolean;
  hasConfiguredWards: boolean;
  hasActiveWards: boolean;
  isOutsideJurisdiction?: boolean;
}

export function isValidCoordinates(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function isValidPointPair(pointPair: unknown): pointPair is [number, number] {
  return (
    Array.isArray(pointPair) &&
    pointPair.length >= 2 &&
    typeof pointPair[0] === "number" &&
    typeof pointPair[1] === "number" &&
    isValidCoordinates(pointPair[1], pointPair[0])
  );
}

function isValidLinearRing(ring: unknown): boolean {
  if (!Array.isArray(ring) || ring.length < 4) return false;
  if (!ring.every(isValidPointPair)) return false;
  const first = ring[0];
  const last = ring[ring.length - 1];
  return first[0] === last[0] && first[1] === last[1];
}

function isValidPolygonCoords(coords: unknown): boolean {
  return (
    Array.isArray(coords) &&
    coords.length > 0 &&
    coords.every(isValidLinearRing)
  );
}

export function isValidWardGeometry(
  boundary: WardCandidate["boundary"]
): boolean {
  if (!boundary || !boundary.coordinates) return false;
  if (boundary.type === "Polygon") {
    return isValidPolygonCoords(boundary.coordinates);
  }
  if (boundary.type === "MultiPolygon") {
    const coords = boundary.coordinates as unknown;
    return (
      Array.isArray(coords) &&
      coords.length > 0 &&
      coords.every(isValidPolygonCoords)
    );
  }
  return false;
}

export function findWardInList(
  latitude: number,
  longitude: number,
  wards: WardCandidate[]
): WardCandidate | null {
  if (!isValidCoordinates(latitude, longitude)) {
    throw new Error(`Invalid coordinates: lat=${latitude}, lng=${longitude}`);
  }

  // GeoJSON uses [longitude, latitude]
  const pt = point([longitude, latitude]);

  for (const ward of wards) {
    if (ward.isActive === false) continue;
    if (!isValidWardGeometry(ward.boundary)) continue;

    const matched =
      ward.boundary.type === "Polygon"
        ? booleanPointInPolygon(
            pt,
            polygon(ward.boundary.coordinates as number[][][])
          )
        : booleanPointInPolygon(
            pt,
            multiPolygon(ward.boundary.coordinates as number[][][][])
          );

    if (matched) {
      return ward;
    }
  }

  return null;
}

/**
 * Resolves coordinates against active DB wards first, falling back to DEMO_WARDS
 * only when zero ward documents exist in the database. Never represents demo
 * zones as official municipal wards or infers demo status from names.
 */
export async function lookupWardRouting(
  latitude: number,
  longitude: number
): Promise<WardRoutingResult> {
  if (!isValidCoordinates(latitude, longitude)) {
    throw new Error(`Invalid coordinates: lat=${latitude}, lng=${longitude}`);
  }

  const isOutsideJurisdiction = !isWithinUdaipurJurisdiction(latitude, longitude);
  const dbWards = await Ward.find({}).lean();
  if (dbWards.length > 0) {
    const activeWards = dbWards.filter((w) => w.isActive !== false);
    if (activeWards.length === 0) {
      return {
        ward: null,
        isDemoFallback: false,
        isDemoZone: false,
        hasConfiguredWards: true,
        hasActiveWards: false,
        isOutsideJurisdiction,
      };
    }

    const candidates: WardCandidate[] = activeWards.map((w) => ({
      _id: w._id.toString(),
      name: w.name,
      code: w.code,
      boundary: w.boundary,
      assignedOfficer: w.assignedOfficer ? w.assignedOfficer.toString() : null,
      isActive: w.isActive,
      isDemo: w.isDemo === true,
      isFallback: false,
    }));
    const matched = findWardInList(latitude, longitude, candidates);
    return {
      ward: matched,
      isDemoFallback: false,
      isDemoZone: matched?.isDemo === true,
      hasConfiguredWards: true,
      hasActiveWards: true,
      isOutsideJurisdiction: matched ? false : isOutsideJurisdiction,
    };
  }

  // Fallback to illustrative demo polygons only when Ward collection is completely unseeded
  const demoMatch = findWardInList(latitude, longitude, DEMO_WARDS);
  if (!demoMatch) {
    return {
      ward: null,
      isDemoFallback: false,
      isDemoZone: false,
      hasConfiguredWards: false,
      hasActiveWards: false,
      isOutsideJurisdiction,
    };
  }

  return {
    ward: {
      ...demoMatch,
      isDemo: true,
      isFallback: true,
    },
    isDemoFallback: true,
    isDemoZone: true,
    hasConfiguredWards: false,
    hasActiveWards: false,
    isOutsideJurisdiction: false,
  };
}

export async function lookupWardByCoordinates(
  latitude: number,
  longitude: number
): Promise<WardCandidate | null> {
  const result = await lookupWardRouting(latitude, longitude);
  return result.ward;
}
