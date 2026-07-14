import {
  MULTIPLAYER,
  isSessionToken,
  parseJoinRequest,
  parseSyncRequest,
  type CombatAction,
  type CombatEvent,
  type JoinResponse,
  type PlayerPose,
  type RemotePlayer,
  type RejectedAction,
  type RejectedCombatAction,
  type SyncResponse,
  type WorldAction,
  type WorldEdit,
} from "../app/game/multiplayer/contracts";
import { PHYSICS, PLAYER_SAFETY, WORLD } from "../app/game/config";
import { PLAYER_EYE_HEIGHT } from "../app/game/math/collision";
import { BLOCK, type BlockId } from "../app/game/types";
import { createTerrain, type Terrain } from "../app/game/world/terrain";

const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
} as const;
const JOIN_BODY_BYTES = 512;
const SYNC_BODY_BYTES = 2_048;
const TOKEN_BYTES = 32;
const SPAWN_X = 48;
const SPAWN_Y = 24;
const SPAWN_Z = 48;
const COMBAT_CAPSULE_RADIUS = 0.42;
const COMBAT_TARGET_CENTER_Y = 0.9;
const COMBAT_CAPSULE_HALF_HEIGHT = 0.48;
const COMBAT_INTERSECTION_EPSILON = 1e-9;
const COMBAT_POSITION_GRACE = 0.75;
const COMBAT_ANGLE_GRACE = Math.PI / 2;
const COMBAT_MAX_ANGULAR_SPEED = Math.PI * 4;
const COMBAT_MAX_CONTINUITY_MS = MULTIPLAYER.syncMs * 2;
const COMBAT_MAX_OCCLUSION_CELLS = 16;

type JsonReadResult = { ok: true; value: unknown } | { ok: false; error: string };
type RoomRow = { id: string; seed: number; epoch_ms: number; max_players: number };
type SlotRow = {
  player_id: string;
  slot: number;
  color: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  state_seq: number;
  ack_revision: number;
  pvp_enabled: number;
  combat_ack_revision: number;
  combat_delivered_revision: number;
  combat_pose_trusted: number;
  combat_vertical_velocity: number;
  combat_pose_updated_at_ms: number;
  last_attack_at_ms: number;
  last_attack_action_id: string | null;
  attack_seq: number;
  hurt_seq: number;
  lease_until_ms: number;
  updated_at_ms: number;
};
type BlockRow = {
  x: number;
  y: number;
  z: number;
  block: number;
  revision: number;
  updated_by: string;
  updated_at_ms: number;
};
type EventRow = {
  action_id: string;
  player_id: string;
  token_hash: string | null;
  x: number;
  y: number;
  z: number;
  previous_block: number;
  block: number;
};
type CurrentBlockRow = { x: number; y: number; z: number; block: number };
type CombatEventRow = {
  revision: number;
  action_id: string;
  attacker_player_id: string;
  target_player_id: string;
  damage: number;
  created_at_ms: number;
};

let cachedTerrain: { seed: number; terrain: Terrain } | undefined;

const ALLOCATE_SLOT_SQL = `
UPDATE room_slots
SET
  player_id = CASE WHEN token_hash = ?1 AND player_id IS NOT NULL THEN player_id ELSE ?2 END,
  token_hash = ?1,
  color = CASE slot
    WHEN 1 THEN '#d8a657' WHEN 2 THEN '#7fb069' WHEN 3 THEN '#6daedb'
    WHEN 4 THEN '#c77dff' WHEN 5 THEN '#e76f51' WHEN 6 THEN '#2a9d8f'
    WHEN 7 THEN '#f4a261' WHEN 8 THEN '#8ecae6' WHEN 9 THEN '#b8c0ff'
    ELSE '#e9c46a'
  END,
  x = CASE WHEN token_hash = ?1 THEN x ELSE ${SPAWN_X} END,
  y = CASE WHEN token_hash = ?1 THEN y ELSE ${SPAWN_Y} END,
  z = CASE WHEN token_hash = ?1 THEN z ELSE ${SPAWN_Z} END,
  yaw = CASE WHEN token_hash = ?1 THEN yaw ELSE 0 END,
  pitch = CASE WHEN token_hash = ?1 THEN pitch ELSE 0 END,
  state_seq = CASE WHEN token_hash = ?1 THEN state_seq ELSE 0 END,
  ack_revision = CASE WHEN token_hash = ?1 THEN ack_revision ELSE 0 END,
  pvp_enabled = 0,
  combat_ack_revision = CASE WHEN token_hash = ?1 THEN combat_ack_revision ELSE 0 END,
  combat_delivered_revision = CASE WHEN token_hash = ?1 THEN combat_delivered_revision ELSE 0 END,
  combat_pose_trusted = CASE WHEN token_hash = ?1 THEN combat_pose_trusted ELSE 0 END,
  combat_vertical_velocity = CASE WHEN token_hash = ?1 THEN combat_vertical_velocity ELSE 0 END,
  combat_pose_updated_at_ms = CASE WHEN token_hash = ?1 THEN combat_pose_updated_at_ms ELSE 0 END,
  last_attack_at_ms = CASE WHEN token_hash = ?1 THEN last_attack_at_ms ELSE 0 END,
  last_attack_action_id = CASE WHEN token_hash = ?1 THEN last_attack_action_id ELSE NULL END,
  attack_seq = CASE WHEN token_hash = ?1 THEN attack_seq ELSE 0 END,
  hurt_seq = CASE WHEN token_hash = ?1 THEN hurt_seq ELSE 0 END,
  lease_until_ms = CASE WHEN token_hash = ?1 THEN MAX(lease_until_ms, ?5) ELSE ?5 END,
  updated_at_ms = CASE WHEN token_hash = ?1 THEN MAX(updated_at_ms, ?6) ELSE ?6 END
WHERE room_id = ?3
  AND slot = (
    SELECT candidate.slot
    FROM room_slots AS candidate
    WHERE candidate.room_id = ?3
      AND (candidate.token_hash = ?1 OR candidate.lease_until_ms <= ?4)
    ORDER BY CASE WHEN candidate.token_hash = ?1 THEN 0 ELSE 1 END, candidate.slot
    LIMIT 1
  )
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const RENEW_SLOT_SQL = `
UPDATE room_slots
SET
  x = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?3 ELSE x END,
  y = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?4 ELSE y END,
  z = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?5 ELSE z END,
  yaw = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?6 ELSE yaw END,
  pitch = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?7 ELSE pitch END,
  state_seq = CASE WHEN state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?2 ELSE state_seq END,
  ack_revision = MAX(ack_revision, MIN(?13, COALESCE((
    SELECT MAX(revision) FROM world_blocks WHERE room_id = ?10
  ), 0))),
  pvp_enabled = CASE WHEN state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?14 ELSE pvp_enabled END,
  combat_ack_revision = MAX(combat_ack_revision, MIN(?15, combat_delivered_revision)),
  combat_pose_trusted = CASE WHEN state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND ?16 = 1 THEN 1 ELSE combat_pose_trusted END,
  combat_vertical_velocity = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND (?18 = 1 OR ?16 = 1)
    THEN ?21 ELSE combat_vertical_velocity END,
  combat_pose_updated_at_ms = CASE WHEN ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND (?18 = 1 OR ?16 = 1)
    THEN ?22 ELSE combat_pose_updated_at_ms END,
  lease_until_ms = MAX(lease_until_ms, ?8),
  updated_at_ms = MAX(updated_at_ms, ?9)
WHERE room_id = ?10
  AND token_hash = ?11
  AND lease_until_ms > ?12
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const CLAIM_ATTACK_SQL = `
UPDATE room_slots AS attacker
SET
  last_attack_at_ms = ?1,
  last_attack_action_id = ?2,
  attack_seq = ?17
WHERE attacker.room_id = ?3
  AND attacker.token_hash = ?4
  AND attacker.player_id = ?5
  AND attacker.lease_until_ms > ?1
  AND attacker.pvp_enabled = 1
  AND attacker.combat_pose_trusted = 1
  AND attacker.attack_seq = ?17 - 1
  AND (attacker.last_attack_action_id IS NULL OR attacker.last_attack_action_id <> ?2)
  AND attacker.last_attack_at_ms <= ?1 - ?6
  AND attacker.x = ?7 AND attacker.y = ?8 AND attacker.z = ?9
  AND attacker.yaw = ?10 AND attacker.pitch = ?18 AND attacker.state_seq = ?11
  AND NOT EXISTS (SELECT 1 FROM combat_events WHERE action_id = ?2)
  AND EXISTS (
    SELECT 1 FROM room_slots AS target
    WHERE target.room_id = ?3
      AND target.player_id = ?12
      AND target.lease_until_ms > ?1
      AND target.pvp_enabled = 1
      AND target.combat_pose_trusted = 1
      AND target.x = ?13 AND target.y = ?14 AND target.z = ?15
      AND target.state_seq = ?16
  )
RETURNING player_id, attack_seq, last_attack_action_id
`;

const INSERT_COMBAT_EVENT_SQL = `
INSERT INTO combat_events (
  action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms
)
SELECT ?2, ?3, attacker.player_id, ?5, ?6, ?1
FROM room_slots AS attacker
WHERE attacker.room_id = ?3
  AND attacker.token_hash = ?4
  AND attacker.player_id = ?7
  AND attacker.lease_until_ms > ?1
  AND attacker.pvp_enabled = 1
  AND attacker.combat_pose_trusted = 1
  AND attacker.last_attack_at_ms = ?1
  AND attacker.last_attack_action_id = ?2
  AND attacker.attack_seq = ?8
  AND EXISTS (
    SELECT 1 FROM room_slots AS target
    WHERE target.room_id = ?3
      AND target.player_id = ?5
      AND target.lease_until_ms > ?1
      AND target.pvp_enabled = 1
      AND target.combat_pose_trusted = 1
  )
  AND NOT EXISTS (SELECT 1 FROM combat_events WHERE action_id = ?2)
ON CONFLICT(action_id) DO NOTHING
RETURNING revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms
`;

const INSERT_EVENT_SQL = `
INSERT INTO world_events (
  action_id, room_id, player_id, token_hash, x, y, z, previous_block, block, created_at_ms
)
SELECT ?1, ?2, slot.player_id, ?9, ?3, ?4, ?5, ?6, ?7, ?8
FROM room_slots AS slot
WHERE slot.room_id = ?2
  AND slot.token_hash = ?9
  AND slot.lease_until_ms >= ?10
  AND slot.player_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM world_events AS duplicate WHERE duplicate.action_id = ?1
  )
  AND COALESCE((
    SELECT current.block
    FROM world_blocks AS current
    WHERE current.room_id = ?2 AND current.x = ?3 AND current.y = ?4 AND current.z = ?5
  ), ?11) = ?6
  AND (
    EXISTS (
      SELECT 1 FROM world_blocks AS existing
      WHERE existing.room_id = ?2 AND existing.x = ?3 AND existing.y = ?4 AND existing.z = ?5
    )
    OR (SELECT COUNT(*) FROM world_blocks WHERE room_id = ?2) < ?12
  )
ON CONFLICT(action_id) DO NOTHING
RETURNING revision
`;

const MATERIALIZE_EVENT_SQL = `
INSERT INTO world_blocks (
  room_id, x, y, z, block, revision, updated_by, updated_at_ms
)
SELECT event.room_id, event.x, event.y, event.z, event.block, event.revision, event.player_id, event.created_at_ms
FROM world_events AS event
WHERE event.action_id = ?1
  AND event.token_hash = ?2
  AND EXISTS (
    SELECT 1
    FROM room_slots AS slot
    WHERE slot.room_id = event.room_id
      AND slot.token_hash = ?2
      AND slot.lease_until_ms >= ?3
  )
ON CONFLICT(room_id, x, y, z) DO UPDATE SET
  block = excluded.block,
  revision = excluded.revision,
  updated_by = excluded.updated_by,
  updated_at_ms = excluded.updated_at_ms
WHERE excluded.revision > world_blocks.revision
`;

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(JSON_HEADERS);
  if (headers) new Headers(headers).forEach((value, key) => responseHeaders.set(key, value));
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

async function readSmallJson(request: Request, maximumBytes: number): Promise<JsonReadResult> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const mediaType = contentType.split(";", 1)[0].trim();
  if (mediaType !== "application/json") return { ok: false, error: "INVALID_CONTENT_TYPE" };

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength) || Number(contentLength) > maximumBytes) {
      return { ok: false, error: "BODY_TOO_LARGE" };
    }
  }
  if (request.body === null) return { ok: false, error: "INVALID_JSON" };

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        return { ok: false, error: "BODY_TOO_LARGE" };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    if (text.length === 0) return { ok: false, error: "INVALID_JSON" };
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: "INVALID_JSON" };
  }
}

function makeSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function resultRows<T>(result: { results?: unknown[] }): T[] {
  return Array.isArray(result.results) ? result.results as T[] : [];
}

function activePlayersStatement(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`
    SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
      pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
      combat_vertical_velocity, combat_pose_updated_at_ms,
      last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
      lease_until_ms, updated_at_ms
    FROM room_slots
    WHERE room_id = ? AND lease_until_ms > ? AND player_id IS NOT NULL AND color IS NOT NULL
    ORDER BY slot
  `).bind(MULTIPLAYER.roomId, now);
}

function mapPlayer(row: SlotRow): RemotePlayer {
  return {
    id: row.player_id,
    slot: row.slot,
    name: `탐험가 ${String(row.slot).padStart(2, "0")}`,
    color: row.color,
    pose: { x: row.x, y: row.y, z: row.z, yaw: row.yaw, pitch: row.pitch },
    stateSeq: row.state_seq,
    pvpEnabled: row.pvp_enabled === 1,
    combatReady: row.combat_pose_trusted === 1,
    attackSeq: row.attack_seq,
    hurtSeq: row.hurt_seq,
    updatedAtMs: row.updated_at_ms,
  };
}

function mapCombatEvent(row: CombatEventRow): CombatEvent {
  return {
    revision: row.revision,
    actionId: row.action_id,
    attackerPlayerId: row.attacker_player_id,
    damage: MULTIPLAYER.combatDamage,
    createdAtMs: row.created_at_ms,
  };
}

function mapEdit(row: BlockRow): WorldEdit {
  return {
    x: row.x,
    y: row.y,
    z: row.z,
    block: row.block as BlockId,
    revision: row.revision,
    updatedBy: row.updated_by,
    updatedAtMs: row.updated_at_ms,
  };
}

function positionKey(position: { x: number; y: number; z: number }): string {
  return `${position.x}:${position.y}:${position.z}`;
}

function angleDistance(left: number, right: number): number {
  const difference = Math.abs(left - right) % (Math.PI * 2);
  return Math.min(difference, Math.PI * 2 - difference);
}

function poseContinuityIsPlausible(previous: SlotRow, pose: PlayerPose, now: number): boolean {
  const poseUpdatedAtMs = previous.combat_pose_updated_at_ms > 0
    ? previous.combat_pose_updated_at_ms
    : previous.updated_at_ms;
  const elapsedMs = Math.max(0, Math.min(COMBAT_MAX_CONTINUITY_MS, now - poseUpdatedAtMs));
  const elapsedSeconds = elapsedMs / 1_000;
  const maximumHorizontal = COMBAT_POSITION_GRACE + PHYSICS.sprintSpeed * elapsedSeconds;
  const risingSeconds = Math.min(elapsedSeconds, PHYSICS.jumpSpeed / PHYSICS.gravity);
  const maximumRise = COMBAT_POSITION_GRACE +
    PHYSICS.jumpSpeed * risingSeconds -
    PHYSICS.gravity * risingSeconds ** 2 / 2;
  const maximumFall = COMBAT_POSITION_GRACE +
    Math.max(0, -previous.combat_vertical_velocity) * elapsedSeconds +
    PHYSICS.gravity * elapsedSeconds ** 2 / 2;
  const horizontalMovement = Math.hypot(pose.x - previous.x, pose.z - previous.z);
  const verticalMovement = pose.y - previous.y;
  const maximumAngle = Math.min(
    Math.PI,
    COMBAT_ANGLE_GRACE + COMBAT_MAX_ANGULAR_SPEED * elapsedSeconds,
  );
  return !(
    horizontalMovement > maximumHorizontal ||
    verticalMovement > maximumRise ||
    -verticalMovement > maximumFall ||
    angleDistance(pose.yaw, previous.yaw) > maximumAngle ||
    Math.abs(pose.pitch - previous.pitch) > maximumAngle
  );
}

function nextCombatVerticalVelocity(previous: SlotRow, pose: PlayerPose, now: number): number {
  const poseUpdatedAtMs = previous.combat_pose_updated_at_ms > 0
    ? previous.combat_pose_updated_at_ms
    : previous.updated_at_ms;
  const elapsedMs = Math.max(0, Math.min(COMBAT_MAX_CONTINUITY_MS, now - poseUpdatedAtMs));
  if (elapsedMs === 0) return previous.combat_vertical_velocity;
  const verticalMovement = pose.y - previous.y;
  if (verticalMovement >= -COMBAT_POSITION_GRACE) return 0;
  const elapsedSeconds = elapsedMs / 1_000;
  const physicalFall = -verticalMovement - COMBAT_POSITION_GRACE;
  const finalVelocity = -physicalFall / elapsedSeconds -
    PHYSICS.gravity * elapsedSeconds / 2;
  return Math.max(
    -PLAYER_SAFETY.maximumSavedVerticalSpeed,
    Math.min(PHYSICS.jumpSpeed, finalVelocity),
  );
}

function combatPoseForRequest(
  previous: SlotRow,
  request: { seq: number; pose?: PlayerPose },
  now: number,
  serverPvpEnabled: boolean,
  invalidContinuity: boolean,
): SlotRow | null {
  if (previous.combat_pose_trusted !== 1) return null;
  if (request.seq <= previous.state_seq) return previous;
  if (previous.state_seq === 0 || previous.pvp_enabled !== 1 || !serverPvpEnabled || invalidContinuity) {
    return null;
  }

  return {
    ...previous,
    ...(request.pose ?? {}),
    state_seq: request.seq,
    pvp_enabled: 1,
    updated_at_ms: now,
  };
}

type VoxelCell = { x: number; y: number; z: number };
type CombatVector = { x: number; y: number; z: number };

function combatDirection(attacker: SlotRow): CombatVector {
  const horizontalScale = Math.cos(attacker.pitch);
  return {
    x: -Math.sin(attacker.yaw) * horizontalScale,
    y: Math.sin(attacker.pitch),
    z: -Math.cos(attacker.yaw) * horizontalScale,
  };
}

function combatSphereIntersection(origin: CombatVector, ray: CombatVector, center: CombatVector): number | null {
  const ox = origin.x - center.x;
  const oy = origin.y - center.y;
  const oz = origin.z - center.z;
  const halfB = ox * ray.x + oy * ray.y + oz * ray.z;
  const c = ox * ox + oy * oy + oz * oz - COMBAT_CAPSULE_RADIUS ** 2;
  const discriminant = halfB * halfB - c;
  if (discriminant < -COMBAT_INTERSECTION_EPSILON) return null;

  const root = Math.sqrt(Math.max(0, discriminant));
  const near = -halfB - root;
  if (near >= -COMBAT_INTERSECTION_EPSILON) return Math.max(0, near);
  const far = -halfB + root;
  return far >= -COMBAT_INTERSECTION_EPSILON ? Math.max(0, far) : null;
}

function combatCylinderIntersection(origin: CombatVector, ray: CombatVector, center: CombatVector): number | null {
  const ox = origin.x - center.x;
  const oz = origin.z - center.z;
  const horizontalRayLengthSquared = ray.x * ray.x + ray.z * ray.z;
  if (horizontalRayLengthSquared <= Number.EPSILON) return null;

  const halfB = ox * ray.x + oz * ray.z;
  const c = ox * ox + oz * oz - COMBAT_CAPSULE_RADIUS ** 2;
  const discriminant = halfB * halfB - horizontalRayLengthSquared * c;
  if (discriminant < -COMBAT_INTERSECTION_EPSILON) return null;

  const root = Math.sqrt(Math.max(0, discriminant));
  const minimumY = center.y - COMBAT_CAPSULE_HALF_HEIGHT;
  const maximumY = center.y + COMBAT_CAPSULE_HALF_HEIGHT;
  for (const distance of [
    (-halfB - root) / horizontalRayLengthSquared,
    (-halfB + root) / horizontalRayLengthSquared,
  ]) {
    if (distance < -COMBAT_INTERSECTION_EPSILON) continue;
    const y = origin.y + ray.y * distance;
    if (y >= minimumY - COMBAT_INTERSECTION_EPSILON && y <= maximumY + COMBAT_INTERSECTION_EPSILON) {
      return Math.max(0, distance);
    }
  }
  return null;
}

function combatCapsuleIntersection(attacker: SlotRow, target: SlotRow): number | null {
  const origin = { x: attacker.x, y: attacker.y + PLAYER_EYE_HEIGHT, z: attacker.z };
  const ray = combatDirection(attacker);
  const center = { x: target.x, y: target.y + COMBAT_TARGET_CENTER_Y, z: target.z };
  const minimumY = center.y - COMBAT_CAPSULE_HALF_HEIGHT;
  const maximumY = center.y + COMBAT_CAPSULE_HALF_HEIGHT;
  const closestY = Math.max(minimumY, Math.min(maximumY, origin.y));
  if (
    (origin.x - center.x) ** 2 +
    (origin.y - closestY) ** 2 +
    (origin.z - center.z) ** 2 <= COMBAT_CAPSULE_RADIUS ** 2 + COMBAT_INTERSECTION_EPSILON
  ) {
    return 0;
  }

  const intersections = [
    combatCylinderIntersection(origin, ray, center),
    combatSphereIntersection(origin, ray, { x: center.x, y: minimumY, z: center.z }),
    combatSphereIntersection(origin, ray, { x: center.x, y: maximumY, z: center.z }),
  ].filter((distance): distance is number => distance !== null);
  return intersections.length === 0 ? null : Math.min(...intersections);
}

function occlusionAxis(origin: number, direction: number): { step: number; maximum: number; delta: number } {
  if (direction > 0) {
    return { step: 1, maximum: (Math.floor(origin) + 1 - origin) / direction, delta: 1 / direction };
  }
  if (direction < 0) {
    return { step: -1, maximum: (origin - Math.floor(origin)) / -direction, delta: 1 / -direction };
  }
  return { step: 0, maximum: Number.POSITIVE_INFINITY, delta: Number.POSITIVE_INFINITY };
}

export function traceCombatOcclusionCells(
  origin: CombatVector,
  direction: CombatVector,
  maximumDistance: number,
): VoxelCell[] | null {
  const cell = { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) };
  const axes = {
    x: occlusionAxis(origin.x, direction.x),
    y: occlusionAxis(origin.y, direction.y),
    z: occlusionAxis(origin.z, direction.z),
  };
  const cells: VoxelCell[] = [{ ...cell }];

  while (true) {
    let axis: "x" | "y" | "z";
    if (axes.x.maximum <= axes.y.maximum && axes.x.maximum <= axes.z.maximum) {
      axis = "x";
    } else if (axes.y.maximum <= axes.z.maximum) {
      axis = "y";
    } else {
      axis = "z";
    }
    const distance = axes[axis].maximum;
    if (distance > maximumDistance + COMBAT_INTERSECTION_EPSILON) return cells;
    if (cells.length >= COMBAT_MAX_OCCLUSION_CELLS) return null;
    cell[axis] += axes[axis].step;
    axes[axis].maximum += axes[axis].delta;
    cells.push({ ...cell });
  }
}

async function hasCombatLineOfSight(
  db: D1Database,
  terrain: Terrain,
  attacker: SlotRow,
  targetDistance: number,
): Promise<boolean> {
  const direction = combatDirection(attacker);
  const origin = { x: attacker.x, y: attacker.y + PLAYER_EYE_HEIGHT, z: attacker.z };
  const cells = traceCombatOcclusionCells(origin, direction, targetDistance);
  if (cells === null) return false;

  const predicates = cells.map(() => "(x = ? AND y = ? AND z = ?)").join(" OR ");
  const result = await db.prepare(`
    SELECT x, y, z, block
    FROM world_blocks
    WHERE room_id = ? AND (${predicates})
  `).bind(MULTIPLAYER.roomId, ...cells.flatMap((cell) => [cell.x, cell.y, cell.z])).all<CurrentBlockRow>();
  const edits = new Map(result.results.map((row) => [positionKey(row), row.block as BlockId]));
  return cells.every((cell) => (edits.get(positionKey(cell)) ?? terrain.blockAt(cell.x, cell.y, cell.z)) === BLOCK.AIR);
}

function terrainForSeed(seed: number): Terrain {
  if (cachedTerrain?.seed !== seed) {
    cachedTerrain = { seed, terrain: createTerrain(seed, WORLD.size, WORLD.height, WORLD.size) };
  }
  return cachedTerrain.terrain;
}

function isCanonicalRespawn(pose: PlayerPose, terrain: Terrain): boolean {
  const x = Math.floor(WORLD.size / 2);
  const z = Math.floor(WORLD.size / 2);
  return pose.x === x + 0.5 &&
    pose.y === Math.max(1, terrain.surfaceY(x, z) + 1) &&
    pose.z === z + 0.5;
}

function eventMatchesAction(event: EventRow | undefined, tokenHash: string, action: WorldAction): boolean {
  return event !== undefined &&
    event.token_hash === tokenHash &&
    event.x === action.x &&
    event.y === action.y &&
    event.z === action.z &&
    event.previous_block === action.expectedBlock &&
    event.block === action.block;
}

function combatEventMatchesAction(
  event: CombatEventRow | undefined,
  attackerPlayerId: string,
  action: CombatAction,
): boolean {
  return event !== undefined &&
    event.attacker_player_id === attackerPlayerId &&
    event.target_player_id === action.targetPlayerId;
}

function combatReadinessReason(
  attacker: SlotRow,
  target: SlotRow | undefined,
  targetPlayerId: string,
  now: number,
): RejectedCombatAction["reason"] | null {
  if (
    attacker.player_id === targetPlayerId ||
    attacker.pvp_enabled !== 1 ||
    attacker.combat_pose_trusted !== 1
  ) return "NOT_READY";
  if (!target || target.lease_until_ms <= now) return "TARGET_GONE";
  if (target.pvp_enabled !== 1 || target.combat_pose_trusted !== 1) return "NOT_READY";

  const dx = target.x - attacker.x;
  const dy = target.y - attacker.y;
  const dz = target.z - attacker.z;
  if (Math.hypot(dx, dy, dz) > MULTIPLAYER.combatRange) return "OUT_OF_RANGE";
  if (Math.hypot(dx, dz) === 0) return "NOT_AIMED";
  if (combatCapsuleIntersection(attacker, target) === null) return "NOT_AIMED";
  if (now - attacker.last_attack_at_ms < MULTIPLAYER.combatCooldownMs) return "COOLDOWN";
  return null;
}

function nearestCombatTarget(
  attacker: SlotRow,
  players: readonly SlotRow[],
  now: number,
): { player: SlotRow; distance: number } | null {
  let nearest: { player: SlotRow; distance: number } | null = null;
  for (const player of players) {
    if (
      player.player_id === attacker.player_id ||
      player.lease_until_ms <= now ||
      player.pvp_enabled !== 1 ||
      player.combat_pose_trusted !== 1 ||
      Math.hypot(
        player.x - attacker.x,
        player.y - attacker.y,
        player.z - attacker.z,
      ) > MULTIPLAYER.combatRange
    ) {
      continue;
    }
    const distance = combatCapsuleIntersection(attacker, player);
    if (distance === null) continue;
    if (
      nearest === null ||
      distance < nearest.distance ||
      (distance === nearest.distance && player.player_id < nearest.player.player_id)
    ) {
      nearest = { player, distance };
    }
  }
  return nearest;
}

async function processCombatAction(
  db: D1Database,
  attacker: SlotRow,
  tokenHash: string,
  action: CombatAction,
  now: number,
  terrain: Terrain,
): Promise<{ accepted: boolean; reason?: RejectedCombatAction["reason"] }> {
  const lookup = await db.batch([
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms
      FROM combat_events WHERE action_id = ? LIMIT 1
    `).bind(action.actionId),
    db.prepare(`
      SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
        pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
        combat_vertical_velocity, combat_pose_updated_at_ms,
        last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
        lease_until_ms, updated_at_ms
      FROM room_slots
      WHERE room_id = ? AND player_id IS NOT NULL
      ORDER BY player_id
    `).bind(MULTIPLAYER.roomId),
  ]);
  const existing = resultRows<CombatEventRow>(lookup[0])[0];
  const isCurrentRetry = action.attackSeq === attacker.attack_seq &&
    action.actionId === attacker.last_attack_action_id;
  if (action.attackSeq <= attacker.attack_seq) {
    if (!isCurrentRetry) return { accepted: false, reason: "NOT_READY" };
    return !existing || combatEventMatchesAction(existing, attacker.player_id, action)
      ? { accepted: true }
      : { accepted: false, reason: "NOT_READY" };
  }
  if (action.attackSeq !== attacker.attack_seq + 1 || action.actionId === attacker.last_attack_action_id) {
    return { accepted: false, reason: "NOT_READY" };
  }
  if (existing) return { accepted: false, reason: "NOT_READY" };
  const players = resultRows<SlotRow>(lookup[1]);
  const target = players.find((player) => player.player_id === action.targetPlayerId);
  const rejection = combatReadinessReason(attacker, target, action.targetPlayerId, now);
  if (rejection) return { accepted: false, reason: rejection };
  const nearest = nearestCombatTarget(attacker, players, now);
  if (nearest?.player.player_id !== action.targetPlayerId) {
    return { accepted: false, reason: "NOT_AIMED" };
  }
  if (!await hasCombatLineOfSight(db, terrain, attacker, nearest.distance)) {
    return { accepted: false, reason: "NOT_AIMED" };
  }

  const claim = await db.batch([
    db.prepare(CLAIM_ATTACK_SQL).bind(
      now,
      action.actionId,
      MULTIPLAYER.roomId,
      tokenHash,
      attacker.player_id,
      MULTIPLAYER.combatCooldownMs,
      attacker.x,
      attacker.y,
      attacker.z,
      attacker.yaw,
      attacker.state_seq,
      target!.player_id,
      target!.x,
      target!.y,
      target!.z,
      target!.state_seq,
      action.attackSeq,
      attacker.pitch,
    ),
    db.prepare(INSERT_COMBAT_EVENT_SQL).bind(
      now,
      action.actionId,
      MULTIPLAYER.roomId,
      tokenHash,
      target!.player_id,
      MULTIPLAYER.combatDamage,
      attacker.player_id,
      action.attackSeq,
    ),
  ]);
  const inserted = resultRows<CombatEventRow>(claim[1])[0];
  if (inserted) return { accepted: true };

  const postClaim = await db.batch([
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms
      FROM combat_events WHERE action_id = ? LIMIT 1
    `).bind(action.actionId),
    db.prepare(`
      SELECT attack_seq, last_attack_action_id, last_attack_at_ms
      FROM room_slots
      WHERE room_id = ? AND token_hash = ? AND player_id = ? LIMIT 1
    `).bind(MULTIPLAYER.roomId, tokenHash, attacker.player_id),
  ]);
  const raced = resultRows<CombatEventRow>(postClaim[0])[0];
  const latest = resultRows<Pick<SlotRow, "attack_seq" | "last_attack_action_id" | "last_attack_at_ms">>(
    postClaim[1],
  )[0];
  if (latest?.attack_seq === action.attackSeq && latest.last_attack_action_id === action.actionId) {
    return !raced || combatEventMatchesAction(raced, attacker.player_id, action)
      ? { accepted: true }
      : { accepted: false, reason: "NOT_READY" };
  }
  return latest?.attack_seq === action.attackSeq - 1 &&
    now - latest.last_attack_at_ms < MULTIPLAYER.combatCooldownMs
    ? { accepted: false, reason: "COOLDOWN" }
    : { accepted: false, reason: "NOT_READY" };
}

function bearerToken(request: Request): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
  return match && isSessionToken(match[1]) ? match[1] : null;
}

async function handleJoin(request: Request, db: D1Database): Promise<Response> {
  const body = await readSmallJson(request, JOIN_BODY_BYTES);
  if (!body.ok) return json({ code: body.error }, 400);
  const parsed = parseJoinRequest(body.value);
  if (!parsed.ok) return json({ code: parsed.error }, 400);

  const now = Date.now();
  const leaseUntilMs = now + MULTIPLAYER.leaseMs;
  const token = parsed.value.sessionToken ?? makeSessionToken();
  const tokenHash = await hashToken(token);
  const candidatePlayerId = crypto.randomUUID();
  const allocationResults = await db.batch([
    db.prepare("UPDATE rooms SET epoch_ms = ? WHERE id = ? AND epoch_ms = 0")
      .bind(now, MULTIPLAYER.roomId),
    db.prepare(ALLOCATE_SLOT_SQL)
      .bind(tokenHash, candidatePlayerId, MULTIPLAYER.roomId, now, leaseUntilMs, now),
  ]);
  const allocated = resultRows<SlotRow>(allocationResults[1])[0];

  if (!allocated) {
    const active = await db.prepare(`
      SELECT COUNT(*) AS count FROM room_slots WHERE room_id = ? AND lease_until_ms > ?
    `).bind(MULTIPLAYER.roomId, now).first<{ count: number }>();
    return json({
      code: "ROOM_FULL",
      active: Math.min(Number(active?.count ?? MULTIPLAYER.maxPlayers), MULTIPLAYER.maxPlayers),
      maxPlayers: MULTIPLAYER.maxPlayers,
    }, 409);
  }

  const snapshot = await db.batch([
    db.prepare("SELECT id, seed, epoch_ms, max_players FROM rooms WHERE id = ? LIMIT 1")
      .bind(MULTIPLAYER.roomId),
    activePlayersStatement(db, now),
    db.prepare(`
      SELECT x, y, z, block, revision, updated_by, updated_at_ms
      FROM world_blocks WHERE room_id = ? ORDER BY revision
    `).bind(MULTIPLAYER.roomId),
    db.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM world_blocks WHERE room_id = ?")
      .bind(MULTIPLAYER.roomId),
  ]);
  const room = resultRows<RoomRow>(snapshot[0])[0];
  if (!room || room.id !== MULTIPLAYER.roomId) throw new Error("Canonical multiplayer room is missing");
  const revision = resultRows<{ revision: number }>(snapshot[3])[0]?.revision ?? 0;

  const response: JoinResponse = {
    protocol: MULTIPLAYER.protocol,
    room: {
      id: MULTIPLAYER.roomId,
      seed: room.seed,
      epochMs: room.epoch_ms,
      maxPlayers: MULTIPLAYER.maxPlayers,
    },
    self: { id: allocated.player_id, slot: allocated.slot, token },
    players: resultRows<SlotRow>(snapshot[1]).map(mapPlayer),
    edits: resultRows<BlockRow>(snapshot[2]).map(mapEdit),
    revision,
    serverTimeMs: now,
    leaseUntilMs: allocated.lease_until_ms,
    leaseMs: MULTIPLAYER.leaseMs,
    syncMs: MULTIPLAYER.syncMs,
  };
  return json(response);
}

async function handleSync(request: Request, db: D1Database): Promise<Response> {
  const token = bearerToken(request);
  if (!token) return json({ code: "UNAUTHORIZED" }, 401);
  const body = await readSmallJson(request, SYNC_BODY_BYTES);
  if (!body.ok) return json({ code: body.error }, 400);
  const parsed = parseSyncRequest(body.value);
  if (!parsed.ok) return json({ code: parsed.error }, 400);

  const tokenHash = await hashToken(token);
  const now = Date.now();
  const leaseUntilMs = now + MULTIPLAYER.leaseMs;
  const pose: PlayerPose = parsed.value.pose ?? { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  const actions = parsed.value.actions ?? [];
  const combatActions = parsed.value.combatActions ?? [];
  const proceduralBlocks = new Map<string, BlockId>();
  let combatAttacker: SlotRow | null = null;
  let terrain: Terrain | undefined;
  const previous = await db.prepare(`
    SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
      pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
      combat_vertical_velocity, combat_pose_updated_at_ms,
      last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
      lease_until_ms, updated_at_ms
    FROM room_slots
    WHERE room_id = ? AND token_hash = ? AND lease_until_ms > ?
    LIMIT 1
  `).bind(MULTIPLAYER.roomId, tokenHash, now).first<SlotRow>();
  if (!previous) return json({ code: "UNAUTHORIZED" }, 401);
  const requestIsFresh = parsed.value.seq > previous.state_seq;
  const poseNeedsContinuity =
    requestIsFresh &&
    parsed.value.pose !== undefined &&
    previous.combat_pose_trusted === 1;
  const plausibleContinuity = !poseNeedsContinuity ||
    poseContinuityIsPlausible(previous, parsed.value.pose!, now);
  const poseCouldEstablishTrust = requestIsFresh &&
    parsed.value.pose !== undefined &&
    (previous.combat_pose_trusted !== 1 || !plausibleContinuity);
  if (actions.length > 0 || combatActions.length > 0 || poseCouldEstablishTrust) {
    const room = await db.prepare("SELECT seed FROM rooms WHERE id = ? LIMIT 1")
      .bind(MULTIPLAYER.roomId)
      .first<{ seed: number }>();
    if (!room || !Number.isSafeInteger(room.seed)) throw new Error("Canonical multiplayer room is missing");
    terrain = terrainForSeed(room.seed);
  }
  const canonicalRespawn = poseCouldEstablishTrust &&
    terrain !== undefined &&
    isCanonicalRespawn(parsed.value.pose!, terrain);
  const invalidContinuity = poseNeedsContinuity && !plausibleContinuity && !canonicalRespawn;
  const renderPoseUpdate = parsed.value.pose !== undefined && !invalidContinuity;
  const nextCombatPoseTrusted = previous.combat_pose_trusted === 1 || canonicalRespawn;
  const committedTrustedPose = renderPoseUpdate && nextCombatPoseTrusted;
  const nextVerticalVelocity = canonicalRespawn
    ? 0
    : committedTrustedPose
      ? nextCombatVerticalVelocity(previous, parsed.value.pose!, now)
      : previous.combat_vertical_velocity;
  const nextPoseUpdatedAtMs = committedTrustedPose
    ? now
    : previous.combat_pose_updated_at_ms;
  const uncleanOptIn = requestIsFresh &&
    previous.pvp_enabled === 0 &&
    parsed.value.pvpEnabled &&
    combatActions.length > 0;
  const serverPvpEnabled = parsed.value.pvpEnabled &&
    nextCombatPoseTrusted &&
    !invalidContinuity &&
    !canonicalRespawn &&
    !uncleanOptIn;
  if (combatActions.length > 0) {
    combatAttacker = combatPoseForRequest(
      previous,
      parsed.value,
      now,
      serverPvpEnabled,
      invalidContinuity,
    );
  }
  if (terrain) {
    for (const action of actions) {
      proceduralBlocks.set(positionKey(action), terrain.blockAt(action.x, action.y, action.z));
    }
  }
  const statements: D1PreparedStatement[] = [
    db.prepare(RENEW_SLOT_SQL).bind(
      renderPoseUpdate ? 1 : 0,
      parsed.value.seq,
      pose.x,
      pose.y,
      pose.z,
      pose.yaw,
      pose.pitch,
      leaseUntilMs,
      now,
      MULTIPLAYER.roomId,
      tokenHash,
      now,
      parsed.value.ackRevision,
      serverPvpEnabled ? 1 : 0,
      parsed.value.combatAckRevision,
      canonicalRespawn ? 1 : 0,
      previous.state_seq,
      previous.combat_pose_trusted,
      previous.combat_vertical_velocity,
      previous.combat_pose_updated_at_ms,
      nextVerticalVelocity,
      nextPoseUpdatedAtMs,
    ),
    db.prepare(`
      DELETE FROM world_events
      WHERE room_id = ? AND created_at_ms < ?
        AND EXISTS (
          SELECT 1 FROM room_slots
          WHERE room_id = ? AND token_hash = ? AND lease_until_ms > ?
        )
    `).bind(
      MULTIPLAYER.roomId,
      now - MULTIPLAYER.actionDedupeMs,
      MULTIPLAYER.roomId,
      tokenHash,
      now,
    ),
    db.prepare(`
      DELETE FROM combat_events
      WHERE room_id = ? AND created_at_ms < ?
        AND EXISTS (
          SELECT 1 FROM room_slots
          WHERE room_id = ? AND token_hash = ? AND lease_until_ms > ?
        )
    `).bind(
      MULTIPLAYER.roomId,
      now - MULTIPLAYER.combatEventTtlMs,
      MULTIPLAYER.roomId,
      tokenHash,
      now,
    ),
  ];

  for (const action of actions) {
    statements.push(db.prepare(INSERT_EVENT_SQL).bind(
      action.actionId,
      MULTIPLAYER.roomId,
      action.x,
      action.y,
      action.z,
      action.expectedBlock,
      action.block,
      now,
      tokenHash,
      leaseUntilMs,
      proceduralBlocks.get(positionKey(action)) ?? BLOCK.AIR,
      MULTIPLAYER.maxWorldEdits,
    ));
    statements.push(db.prepare(MATERIALIZE_EVENT_SQL).bind(action.actionId, tokenHash, leaseUntilMs));
  }

  const editsIndex = statements.length;
  statements.push(db.prepare(`
    SELECT x, y, z, block, revision, updated_by, updated_at_ms
    FROM world_blocks
    WHERE room_id = ? AND revision > COALESCE((
      SELECT ack_revision FROM room_slots WHERE room_id = ? AND token_hash = ?
    ), 0)
    ORDER BY revision
  `).bind(MULTIPLAYER.roomId, MULTIPLAYER.roomId, tokenHash));
  const revisionIndex = statements.length;
  statements.push(db.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM world_blocks WHERE room_id = ?")
    .bind(MULTIPLAYER.roomId));

  let eventsIndex = -1;
  let currentBlocksIndex = -1;
  let worldEditCountIndex = -1;
  if (actions.length > 0) {
    eventsIndex = statements.length;
    const placeholders = actions.map(() => "?").join(", ");
    statements.push(db.prepare(`
      SELECT action_id, player_id, token_hash, x, y, z, previous_block, block
      FROM world_events WHERE action_id IN (${placeholders})
    `).bind(...actions.map((action) => action.actionId)));

    currentBlocksIndex = statements.length;
    const positionPredicates = actions.map(() => "(x = ? AND y = ? AND z = ?)").join(" OR ");
    statements.push(db.prepare(`
      SELECT x, y, z, block FROM world_blocks
      WHERE room_id = ? AND (${positionPredicates})
    `).bind(
      MULTIPLAYER.roomId,
      ...actions.flatMap((action) => [action.x, action.y, action.z]),
    ));

    worldEditCountIndex = statements.length;
    statements.push(db.prepare("SELECT COUNT(*) AS count FROM world_blocks WHERE room_id = ?")
      .bind(MULTIPLAYER.roomId));
  }

  const results = await db.batch(statements);
  const authenticated = resultRows<SlotRow>(results[0])[0];
  if (!authenticated) return json({ code: "UNAUTHORIZED" }, 401);

  const events = eventsIndex < 0 ? [] : resultRows<EventRow>(results[eventsIndex]);
  const eventsById = new Map(events.map((event) => [event.action_id, event]));
  const currentBlocks = currentBlocksIndex < 0 ? [] : resultRows<CurrentBlockRow>(results[currentBlocksIndex]);
  const currentBlocksByPosition = new Map(currentBlocks.map((block) => [positionKey(block), block.block as BlockId]));
  const worldEditCount = worldEditCountIndex < 0
    ? 0
    : Number(resultRows<{ count: number }>(results[worldEditCountIndex])[0]?.count ?? 0);
  const acceptedActionIds: string[] = [];
  const rejectedActions: RejectedAction[] = [];
  for (const action of actions) {
    const event = eventsById.get(action.actionId);
    if (eventMatchesAction(event, tokenHash, action)) {
      acceptedActionIds.push(action.actionId);
    } else {
      const key = positionKey(action);
      const canonicalBlock = currentBlocksByPosition.get(key) ?? proceduralBlocks.get(key) ?? BLOCK.AIR;
      rejectedActions.push({
        actionId: action.actionId,
        x: action.x,
        y: action.y,
        z: action.z,
        block: canonicalBlock,
        reason: event === undefined && canonicalBlock === action.expectedBlock &&
          !currentBlocksByPosition.has(key) && worldEditCount >= MULTIPLAYER.maxWorldEdits
          ? "WORLD_EDIT_LIMIT"
          : "BLOCK_MISMATCH",
      });
    }
  }

  const acceptedCombatActionIds: string[] = [];
  const rejectedCombatActions: RejectedCombatAction[] = [];
  for (const action of combatActions) {
    const outcome = combatAttacker && terrain
      ? await processCombatAction(db, combatAttacker, tokenHash, action, now, terrain)
      : { accepted: false, reason: "NOT_READY" as const };
    if (outcome.accepted) {
      acceptedCombatActionIds.push(action.actionId);
    } else {
      rejectedCombatActions.push({ actionId: action.actionId, reason: outcome.reason ?? "NOT_READY" });
    }
  }

  const combatSnapshot = await db.batch([
    activePlayersStatement(db, now),
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms
      FROM combat_events
      WHERE room_id = ? AND target_player_id = ? AND revision > ?
      ORDER BY revision
    `).bind(MULTIPLAYER.roomId, authenticated.player_id, authenticated.combat_ack_revision),
  ]);
  const deliveredCombatRows = resultRows<CombatEventRow>(combatSnapshot[1]);
  const deliveredRevision = deliveredCombatRows.at(-1)?.revision;
  if (deliveredRevision !== undefined) {
    await db.prepare(`
      UPDATE room_slots
      SET combat_delivered_revision = MAX(combat_delivered_revision, ?)
      WHERE room_id = ? AND token_hash = ? AND player_id = ? AND lease_until_ms > ?
    `).bind(
      deliveredRevision,
      MULTIPLAYER.roomId,
      tokenHash,
      authenticated.player_id,
      now,
    ).run();
  }

  const response: SyncResponse = {
    protocol: MULTIPLAYER.protocol,
    serverTimeMs: now,
    leaseUntilMs: authenticated.lease_until_ms,
    players: resultRows<SlotRow>(combatSnapshot[0]).map(mapPlayer),
    edits: resultRows<BlockRow>(results[editsIndex]).map(mapEdit),
    revision: resultRows<{ revision: number }>(results[revisionIndex])[0]?.revision ?? 0,
    acceptedActionIds,
    rejectedActions,
    combatEvents: deliveredCombatRows.map(mapCombatEvent),
    acceptedCombatActionIds,
    rejectedCombatActions,
  };
  return json(response);
}

export async function handleMultiplayerRequest(request: Request, db: D1Database): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname !== "/api/multiplayer/join" && pathname !== "/api/multiplayer/sync") {
    return json({ code: "NOT_FOUND" }, 404);
  }
  if (request.method !== "POST") return json({ code: "METHOD_NOT_ALLOWED" }, 405, { Allow: "POST" });

  try {
    return pathname === "/api/multiplayer/join"
      ? await handleJoin(request, db)
      : await handleSync(request, db);
  } catch {
    return json({ code: "SERVER_ERROR" }, 500);
  }
}
