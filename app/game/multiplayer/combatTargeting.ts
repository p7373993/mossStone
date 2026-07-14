import type { Vec3 } from "../types";
import { MULTIPLAYER, type RemotePlayer } from "./contracts";

const CAPSULE_RADIUS = 0.42;
const CAPSULE_CENTER_OFFSET_Y = 0.9;
const CAPSULE_SEGMENT_HALF_HEIGHT = 0.48;
const INTERSECTION_EPSILON = 1e-9;

export type PvpRayCandidate = {
  playerId: string;
  distance: number;
};

function finiteVector(value: unknown): value is Vec3 {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Vec3>;
  return Number.isFinite(candidate.x) && Number.isFinite(candidate.y) && Number.isFinite(candidate.z);
}

function normalized(value: Vec3): Vec3 | null {
  if (!finiteVector(value)) return null;
  const scale = Math.max(Math.abs(value.x), Math.abs(value.y), Math.abs(value.z));
  if (scale === 0) return null;
  const scaled = { x: value.x / scale, y: value.y / scale, z: value.z / scale };
  const length = Math.hypot(scaled.x, scaled.y, scaled.z);
  return { x: scaled.x / length, y: scaled.y / length, z: scaled.z / length };
}

function withinCombatRange(from: Vec3, to: Vec3): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return false;
  return Math.hypot(dx, dy, dz) <= MULTIPLAYER.combatRange;
}

function insideCapsule(origin: Vec3, center: Vec3): boolean {
  const minimumY = center.y - CAPSULE_SEGMENT_HALF_HEIGHT;
  const maximumY = center.y + CAPSULE_SEGMENT_HALF_HEIGHT;
  const closestY = Math.max(minimumY, Math.min(maximumY, origin.y));
  const dx = origin.x - center.x;
  const dy = origin.y - closestY;
  const dz = origin.z - center.z;
  return dx * dx + dy * dy + dz * dz <= CAPSULE_RADIUS ** 2 + INTERSECTION_EPSILON;
}

function sphereIntersection(origin: Vec3, ray: Vec3, center: Vec3): number | null {
  const ox = origin.x - center.x;
  const oy = origin.y - center.y;
  const oz = origin.z - center.z;
  const halfB = ox * ray.x + oy * ray.y + oz * ray.z;
  const c = ox * ox + oy * oy + oz * oz - CAPSULE_RADIUS ** 2;
  const discriminant = halfB * halfB - c;
  if (discriminant < -INTERSECTION_EPSILON) return null;

  const root = Math.sqrt(Math.max(0, discriminant));
  const near = -halfB - root;
  if (near >= -INTERSECTION_EPSILON) return Math.max(0, near);
  const far = -halfB + root;
  return far >= -INTERSECTION_EPSILON ? Math.max(0, far) : null;
}

function cylinderIntersection(origin: Vec3, ray: Vec3, center: Vec3): number | null {
  const ox = origin.x - center.x;
  const oz = origin.z - center.z;
  const horizontalRayLengthSquared = ray.x * ray.x + ray.z * ray.z;
  if (horizontalRayLengthSquared <= Number.EPSILON) return null;

  const halfB = ox * ray.x + oz * ray.z;
  const c = ox * ox + oz * oz - CAPSULE_RADIUS ** 2;
  const discriminant = halfB * halfB - horizontalRayLengthSquared * c;
  if (discriminant < -INTERSECTION_EPSILON) return null;

  const root = Math.sqrt(Math.max(0, discriminant));
  const roots = [
    (-halfB - root) / horizontalRayLengthSquared,
    (-halfB + root) / horizontalRayLengthSquared,
  ];
  const minimumY = center.y - CAPSULE_SEGMENT_HALF_HEIGHT;
  const maximumY = center.y + CAPSULE_SEGMENT_HALF_HEIGHT;

  for (const distance of roots) {
    if (distance < -INTERSECTION_EPSILON) continue;
    const y = origin.y + ray.y * distance;
    if (y >= minimumY - INTERSECTION_EPSILON && y <= maximumY + INTERSECTION_EPSILON) {
      return Math.max(0, distance);
    }
  }
  return null;
}

function capsuleIntersection(origin: Vec3, ray: Vec3, center: Vec3): number | null {
  if (insideCapsule(origin, center)) return 0;

  const minimumY = center.y - CAPSULE_SEGMENT_HALF_HEIGHT;
  const maximumY = center.y + CAPSULE_SEGMENT_HALF_HEIGHT;
  const distances = [
    cylinderIntersection(origin, ray, center),
    sphereIntersection(origin, ray, { x: center.x, y: minimumY, z: center.z }),
    sphereIntersection(origin, ray, { x: center.x, y: maximumY, z: center.z }),
  ].filter((distance): distance is number => distance !== null);

  return distances.length === 0 ? null : Math.min(...distances);
}

export function findPvpRayCandidate(
  players: readonly RemotePlayer[],
  selfId: string,
  origin: Vec3,
  direction: Vec3,
  occlusionDistance: number | null,
  selfFeet: Vec3,
): PvpRayCandidate | null {
  if (!finiteVector(origin) || !finiteVector(selfFeet)) return null;
  if (
    occlusionDistance !== null &&
    (typeof occlusionDistance !== "number" || Number.isNaN(occlusionDistance) || occlusionDistance < 0)
  ) {
    return null;
  }
  const ray = normalized(direction);
  if (!ray) return null;

  let nearest: PvpRayCandidate | null = null;
  for (const player of players) {
    if (
      typeof player?.id !== "string" ||
      player.id === selfId ||
      player.pvpEnabled !== true ||
      !player.pose ||
      !finiteVector(player.pose) ||
      !withinCombatRange(selfFeet, player.pose)
    ) {
      continue;
    }

    const center = {
      x: player.pose.x,
      y: player.pose.y + CAPSULE_CENTER_OFFSET_Y,
      z: player.pose.z,
    };
    const distance = capsuleIntersection(origin, ray, center);
    if (distance === null) continue;
    if (
      nearest === null ||
      distance < nearest.distance ||
      (distance === nearest.distance && player.id < nearest.playerId)
    ) {
      nearest = { playerId: player.id, distance };
    }
  }

  if (!nearest) return null;
  const blocker = occlusionDistance ?? Number.POSITIVE_INFINITY;
  if (nearest.distance >= blocker - INTERSECTION_EPSILON) return null;
  return { playerId: nearest.playerId, distance: nearest.distance };
}
