import { booleanPointInPolygon, point, polygon, multiPolygon } from "@turf/turf";
import { DEMO_WARDS } from "../seeds/demoWards.js";
import { Ward } from "../models/Ward.js";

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

export async function lookupWardByCoordinates(
  latitude: number,
  longitude: number
): Promise<WardCandidate | null> {
  if (!isValidCoordinates(latitude, longitude)) {
    throw new Error(`Invalid coordinates: lat=${latitude}, lng=${longitude}`);
  }

  const dbWards = await Ward.find({ isActive: true }).lean();
  if (dbWards.length > 0) {
    const candidates: WardCandidate[] = dbWards.map((w) => ({
      _id: w._id.toString(),
      name: w.name,
      code: w.code,
      boundary: w.boundary,
      assignedOfficer: w.assignedOfficer ? w.assignedOfficer.toString() : null,
      isActive: w.isActive,
      isDemo: w.isDemo,
    }));
    return findWardInList(latitude, longitude, candidates);
  }

  // Fallback to illustrative demo wards if Ward collection is not yet seeded
  return findWardInList(latitude, longitude, DEMO_WARDS);
}
