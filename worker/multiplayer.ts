import {
  MULTIPLAYER,
  isSessionToken,
  parseJoinRequest,
  parseSyncRequest,
  type CombatAction,
  type CombatEventV2,
  type CombatEventV3,
  type JoinResponseV2,
  type JoinResponseV3,
  type PlayerPose,
  type RemotePlayerV2,
  type RemotePlayerV3,
  type RejectedAction,
  type RejectedCombatActionV3,
  type RejectedSelfDamageAction,
  type RespawnResult,
  type SyncRequestV3,
  type SyncResponseV2,
  type SyncResponseV3,
  type WorldAction,
  type WorldEdit,
} from "../app/game/multiplayer/contracts";
import { PHYSICS, PLAYER_SAFETY, WORLD } from "../app/game/config";
import { PLAYER_EYE_HEIGHT } from "../app/game/math/collision";
import { BLOCK, type BlockId } from "../app/game/types";
import { canonicalSpawn, createTerrain, type Terrain } from "../app/game/world/terrain";

const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
} as const;
const JOIN_BODY_BYTES = 512;
const SYNC_BODY_BYTES = 2_048;
const TOKEN_BYTES = 32;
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
  health: number;
  life_seq: number;
  death_cause: "fall" | "void" | "exhaustion" | "danger" | "pvp" | null;
  self_damage_seq: number;
  last_self_damage_action_id: string | null;
  last_self_damage_life_seq: number | null;
  last_self_damage_amount: number | null;
  last_self_damage_cause: "fall" | "void" | "exhaustion" | "danger" | null;
  last_respawn_action_id: string | null;
  ack_revision: number;
  pvp_enabled: number;
  combat_ack_revision: number;
  combat_delivered_revision: number;
  combat_pose_trusted: number;
  combat_vertical_velocity: number;
  combat_pose_updated_at_ms: number;
  last_attack_at_ms: number;
  last_attack_action_id: string | null;
  last_attack_attacker_life_seq: number | null;
  last_attack_target_player_id: string | null;
  last_attack_target_life_seq: number | null;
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
  life_seq: number | null;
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
  attack_seq: number;
  attacker_life_seq: number;
  target_life_seq: number;
  health_before: number;
  health_after: number;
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
  x = CASE WHEN token_hash = ?1 THEN x ELSE ?7 END,
  y = CASE WHEN token_hash = ?1 THEN y ELSE ?8 END,
  z = CASE WHEN token_hash = ?1 THEN z ELSE ?9 END,
  yaw = CASE WHEN token_hash = ?1 THEN yaw ELSE 0 END,
  pitch = CASE WHEN token_hash = ?1 THEN pitch ELSE 0 END,
  state_seq = CASE WHEN token_hash = ?1 THEN state_seq ELSE 0 END,
  health = CASE WHEN token_hash = ?1 THEN health ELSE 10 END,
  life_seq = CASE WHEN token_hash = ?1 THEN life_seq ELSE 0 END,
  death_cause = CASE WHEN token_hash = ?1 THEN death_cause ELSE NULL END,
  self_damage_seq = CASE WHEN token_hash = ?1 THEN self_damage_seq ELSE 0 END,
  last_self_damage_action_id = CASE
    WHEN token_hash = ?1 THEN last_self_damage_action_id ELSE NULL END,
  last_self_damage_life_seq = CASE
    WHEN token_hash = ?1 THEN last_self_damage_life_seq ELSE NULL END,
  last_self_damage_amount = CASE
    WHEN token_hash = ?1 THEN last_self_damage_amount ELSE NULL END,
  last_self_damage_cause = CASE
    WHEN token_hash = ?1 THEN last_self_damage_cause ELSE NULL END,
  last_respawn_action_id = CASE WHEN token_hash = ?1 THEN last_respawn_action_id ELSE NULL END,
  ack_revision = CASE WHEN token_hash = ?1 THEN ack_revision ELSE 0 END,
  pvp_enabled = 0,
  combat_ack_revision = CASE WHEN token_hash = ?1 THEN combat_ack_revision ELSE 0 END,
  combat_delivered_revision = CASE WHEN token_hash = ?1 THEN combat_delivered_revision ELSE 0 END,
  combat_pose_trusted = CASE WHEN token_hash = ?1 THEN combat_pose_trusted ELSE 0 END,
  combat_vertical_velocity = CASE WHEN token_hash = ?1 THEN combat_vertical_velocity ELSE 0 END,
  combat_pose_updated_at_ms = CASE WHEN token_hash = ?1 THEN combat_pose_updated_at_ms ELSE 0 END,
  last_attack_at_ms = CASE WHEN token_hash = ?1 THEN last_attack_at_ms ELSE 0 END,
  last_attack_action_id = CASE WHEN token_hash = ?1 THEN last_attack_action_id ELSE NULL END,
  last_attack_attacker_life_seq = CASE
    WHEN token_hash = ?1 THEN last_attack_attacker_life_seq ELSE NULL END,
  last_attack_target_player_id = CASE
    WHEN token_hash = ?1 THEN last_attack_target_player_id ELSE NULL END,
  last_attack_target_life_seq = CASE
    WHEN token_hash = ?1 THEN last_attack_target_life_seq ELSE NULL END,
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
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq,
  health, life_seq, death_cause, self_damage_seq,
  last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
  last_self_damage_cause, last_respawn_action_id, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
  last_attack_target_player_id,
  last_attack_target_life_seq, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const RENEW_SLOT_SQL = `
UPDATE room_slots
SET
  x = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?3 ELSE x END,
  y = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?4 ELSE y END,
  z = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?5 ELSE z END,
  yaw = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?6 ELSE yaw END,
  pitch = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?7 ELSE pitch END,
  state_seq = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?2 ELSE state_seq END,
  ack_revision = MAX(ack_revision, MIN(?13, COALESCE((
    SELECT MAX(revision) FROM world_blocks WHERE room_id = ?10
  ), 0))),
  pvp_enabled = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 THEN ?14 ELSE pvp_enabled END,
  combat_ack_revision = MAX(combat_ack_revision, MIN(?15, combat_delivered_revision)),
  combat_pose_trusted = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND ?16 = 1 THEN 1 ELSE combat_pose_trusted END,
  combat_vertical_velocity = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND (?18 = 1 OR ?16 = 1)
    THEN ?21 ELSE combat_vertical_velocity END,
  combat_pose_updated_at_ms = CASE WHEN ?23 = 1 AND life_seq = ?24 AND health > 0
    AND ?1 = 1 AND state_seq < ?2 AND state_seq = ?17
    AND combat_pose_trusted = ?18 AND combat_vertical_velocity = ?19
    AND combat_pose_updated_at_ms = ?20 AND (?18 = 1 OR ?16 = 1)
    THEN ?22 ELSE combat_pose_updated_at_ms END,
  lease_until_ms = MAX(lease_until_ms, ?8),
  updated_at_ms = MAX(updated_at_ms, ?9)
WHERE room_id = ?10
  AND token_hash = ?11
  AND lease_until_ms > ?12
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq,
  health, life_seq, death_cause, self_damage_seq,
  last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
  last_self_damage_cause, last_respawn_action_id, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
  last_attack_target_player_id,
  last_attack_target_life_seq, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const INSERT_COMBAT_EVENT_SQL = `
INSERT INTO combat_events (
  action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
  attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
)
SELECT ?2, ?3, attacker.player_id, target.player_id, ?7, ?1,
  ?8, ?9, ?10, target.health, MAX(0, target.health - ?7)
FROM room_slots AS attacker
JOIN room_slots AS target
  ON target.room_id = attacker.room_id AND target.player_id = ?6
WHERE attacker.room_id = ?3
  AND attacker.token_hash = ?4
  AND attacker.player_id = ?5
  AND attacker.lease_until_ms > ?1
  AND attacker.health > 0
  AND attacker.life_seq = ?9
  AND attacker.pvp_enabled = 1
  AND attacker.combat_pose_trusted = 1
  AND attacker.attack_seq = ?8 - 1
  AND (attacker.last_attack_action_id IS NULL OR attacker.last_attack_action_id <> ?2)
  AND attacker.last_attack_at_ms <= ?1 - ?11
  AND attacker.x = ?12 AND attacker.y = ?13 AND attacker.z = ?14
  AND attacker.yaw = ?15 AND attacker.pitch = ?16 AND attacker.state_seq = ?17
  AND target.lease_until_ms > ?1
  AND target.health > 0
  AND target.life_seq = ?10
  AND target.pvp_enabled = 1
  AND target.combat_pose_trusted = 1
  AND target.x = ?18 AND target.y = ?19 AND target.z = ?20
  AND target.state_seq = ?21
  AND COALESCE((SELECT MAX(revision) FROM world_blocks WHERE room_id = ?3), 0) = ?22
  AND NOT EXISTS (SELECT 1 FROM combat_events WHERE action_id = ?2)
ON CONFLICT(action_id) DO NOTHING
RETURNING revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms,
  attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
`;

const SELF_DAMAGE_RECEIPT_MATCH_SQL = `
  last_self_damage_action_id = ?9
  AND self_damage_seq = ?11
  AND last_self_damage_life_seq = ?10
  AND last_self_damage_amount = ?12
  AND last_self_damage_cause = ?13
`;

const APPLY_SELF_DAMAGE_SQL = `
UPDATE room_slots
SET
  health = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN health
    ELSE MAX(0, health - ?12)
  END,
  life_seq = life_seq + CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN 0
    WHEN health <= ?12 THEN 1
    ELSE 0
  END,
  death_cause = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN death_cause
    WHEN health <= ?12 THEN ?13
    ELSE NULL
  END,
  self_damage_seq = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN self_damage_seq
    ELSE ?11
  END,
  last_self_damage_action_id = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN last_self_damage_action_id
    ELSE ?9
  END,
  last_self_damage_life_seq = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN last_self_damage_life_seq
    ELSE ?10
  END,
  last_self_damage_amount = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN last_self_damage_amount
    ELSE ?12
  END,
  last_self_damage_cause = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN last_self_damage_cause
    ELSE ?13
  END,
  state_seq = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN state_seq
    ELSE MAX(state_seq, ?6)
  END,
  ack_revision = MAX(ack_revision, MIN(?7, COALESCE((
    SELECT MAX(revision) FROM world_blocks WHERE room_id = ?1
  ), 0))),
  combat_ack_revision = MAX(combat_ack_revision, MIN(?8, combat_delivered_revision)),
  pvp_enabled = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN pvp_enabled
    WHEN health <= ?12 THEN 0
    ELSE pvp_enabled
  END,
  combat_pose_trusted = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN combat_pose_trusted
    WHEN health <= ?12 THEN 0
    ELSE combat_pose_trusted
  END,
  combat_vertical_velocity = CASE
    WHEN (${SELF_DAMAGE_RECEIPT_MATCH_SQL}) THEN combat_vertical_velocity
    WHEN health <= ?12 THEN 0
    ELSE combat_vertical_velocity
  END,
  lease_until_ms = MAX(lease_until_ms, ?4),
  updated_at_ms = MAX(updated_at_ms, ?5)
WHERE room_id = ?1
  AND token_hash = ?2
  AND lease_until_ms > ?3
  AND (
    (
      (${SELF_DAMAGE_RECEIPT_MATCH_SQL})
      AND (
        (life_seq = ?10 AND health > 0)
        OR (life_seq = ?10 + 1 AND health = 0)
      )
    )
    OR (
      life_seq = ?10
      AND health > 0
      AND self_damage_seq = ?11 - 1
      AND (last_self_damage_action_id IS NULL OR last_self_damage_action_id <> ?9)
    )
  )
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq,
  health, life_seq, death_cause, self_damage_seq,
  last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
  last_self_damage_cause, last_respawn_action_id, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
  last_attack_target_player_id,
  last_attack_target_life_seq, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const APPLY_RESPAWN_SQL = `
UPDATE room_slots
SET
  health = CASE WHEN health = 0 THEN 10 ELSE health END,
  death_cause = CASE WHEN health = 0 THEN NULL ELSE death_cause END,
  x = CASE WHEN health = 0 THEN ?11 ELSE x END,
  y = CASE WHEN health = 0 THEN ?12 ELSE y END,
  z = CASE WHEN health = 0 THEN ?13 ELSE z END,
  yaw = CASE WHEN health = 0 THEN 0 ELSE yaw END,
  pitch = CASE WHEN health = 0 THEN 0 ELSE pitch END,
  state_seq = CASE WHEN health = 0 THEN MAX(state_seq, ?6) ELSE state_seq END,
  last_respawn_action_id = CASE WHEN health = 0 THEN ?9 ELSE last_respawn_action_id END,
  ack_revision = MAX(ack_revision, MIN(?7, COALESCE((
    SELECT MAX(revision) FROM world_blocks WHERE room_id = ?1
  ), 0))),
  combat_ack_revision = MAX(combat_ack_revision, MIN(?8, combat_delivered_revision)),
  pvp_enabled = CASE WHEN health = 0 THEN 0 ELSE pvp_enabled END,
  combat_pose_trusted = CASE WHEN health = 0 THEN 0 ELSE combat_pose_trusted END,
  combat_vertical_velocity = CASE WHEN health = 0 THEN 0 ELSE combat_vertical_velocity END,
  combat_pose_updated_at_ms = CASE WHEN health = 0 THEN ?5 ELSE combat_pose_updated_at_ms END,
  lease_until_ms = MAX(lease_until_ms, ?4),
  updated_at_ms = MAX(updated_at_ms, ?5)
WHERE room_id = ?1
  AND token_hash = ?2
  AND lease_until_ms > ?3
  AND life_seq = ?10
  AND (
    health = 0
    OR (health > 0 AND last_respawn_action_id = ?9)
  )
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq,
  health, life_seq, death_cause, self_damage_seq,
  last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
  last_self_damage_cause, last_respawn_action_id, ack_revision,
  pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
  combat_vertical_velocity, combat_pose_updated_at_ms,
  last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
  last_attack_target_player_id,
  last_attack_target_life_seq, attack_seq, hurt_seq,
  lease_until_ms, updated_at_ms
`;

const INSERT_EVENT_SQL = `
INSERT INTO world_events (
  action_id, room_id, player_id, token_hash, life_seq,
  x, y, z, previous_block, block, created_at_ms
)
SELECT ?1, ?2, slot.player_id, ?9, ?13, ?3, ?4, ?5, ?6, ?7, ?8
FROM room_slots AS slot
WHERE slot.room_id = ?2
  AND slot.token_hash = ?9
  AND slot.lease_until_ms >= ?10
  AND slot.health > 0
  AND slot.life_seq = ?13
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
  AND event.life_seq = ?4
  AND EXISTS (
    SELECT 1
    FROM room_slots AS slot
    WHERE slot.room_id = event.room_id
      AND slot.token_hash = ?2
      AND slot.player_id = event.player_id
      AND slot.lease_until_ms >= ?3
      AND slot.health > 0
      AND slot.life_seq = ?4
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
      health, life_seq, death_cause, self_damage_seq,
      last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
      last_self_damage_cause, last_respawn_action_id,
      pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
      combat_vertical_velocity, combat_pose_updated_at_ms,
      last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
      last_attack_target_player_id,
      last_attack_target_life_seq, attack_seq, hurt_seq,
      lease_until_ms, updated_at_ms
    FROM room_slots
    WHERE room_id = ? AND lease_until_ms > ? AND player_id IS NOT NULL AND color IS NOT NULL
    ORDER BY slot
  `).bind(MULTIPLAYER.roomId, now);
}

function mapPlayerV2(row: SlotRow): RemotePlayerV2 {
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

function mapPlayerV3(row: SlotRow): RemotePlayerV3 {
  return {
    ...mapPlayerV2(row),
    health: row.health,
    lifeSeq: row.life_seq,
    deathCause: row.death_cause,
    selfDamageSeq: row.self_damage_seq,
  };
}

function mapCombatEventV2(row: CombatEventRow): CombatEventV2 {
  return {
    revision: row.revision,
    actionId: row.action_id,
    attackerPlayerId: row.attacker_player_id,
    damage: MULTIPLAYER.combatDamage,
    createdAtMs: row.created_at_ms,
  };
}

function mapCombatEventV3(row: CombatEventRow): CombatEventV3 {
  return {
    ...mapCombatEventV2(row),
    targetLifeSeq: row.target_life_seq,
    healthAfter: row.health_after,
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
): Promise<{ clear: boolean; worldRevision: number }> {
  const direction = combatDirection(attacker);
  const origin = { x: attacker.x, y: attacker.y + PLAYER_EYE_HEIGHT, z: attacker.z };
  const cells = traceCombatOcclusionCells(origin, direction, targetDistance);
  if (cells === null) return { clear: false, worldRevision: 0 };

  const predicates = cells.map(() => "(x = ? AND y = ? AND z = ?)").join(" OR ");
  const snapshot = await db.batch([
    db.prepare(`
      SELECT x, y, z, block
      FROM world_blocks
      WHERE room_id = ? AND (${predicates})
    `).bind(MULTIPLAYER.roomId, ...cells.flatMap((cell) => [cell.x, cell.y, cell.z])),
    db.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM world_blocks WHERE room_id = ?")
      .bind(MULTIPLAYER.roomId),
  ]);
  const edits = new Map(resultRows<CurrentBlockRow>(snapshot[0])
    .map((row) => [positionKey(row), row.block as BlockId]));
  return {
    clear: cells.every((cell) =>
      (edits.get(positionKey(cell)) ?? terrain.blockAt(cell.x, cell.y, cell.z)) === BLOCK.AIR
    ),
    worldRevision: Number(resultRows<{ revision: number }>(snapshot[1])[0]?.revision ?? 0),
  };
}

function terrainForSeed(seed: number): Terrain {
  if (cachedTerrain?.seed !== seed) {
    cachedTerrain = { seed, terrain: createTerrain(seed, WORLD.size, WORLD.height, WORLD.size) };
  }
  return cachedTerrain.terrain;
}

function isCanonicalRespawn(pose: PlayerPose, terrain: Terrain): boolean {
  const spawn = canonicalSpawn(terrain, WORLD.size, WORLD.size);
  return pose.x === spawn.x && pose.y === spawn.y && pose.z === spawn.z;
}

function eventMatchesAction(
  event: EventRow | undefined,
  playerId: string,
  tokenHash: string,
  action: WorldAction,
): boolean {
  return event !== undefined &&
    event.player_id === playerId &&
    event.token_hash === tokenHash &&
    event.life_seq === action.lifeSeq &&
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
    event.target_player_id === action.targetPlayerId &&
    event.damage === MULTIPLAYER.combatDamage &&
    event.attack_seq === action.attackSeq &&
    event.attacker_life_seq === action.lifeSeq &&
    event.target_life_seq === action.targetLifeSeq;
}

function combatReceiptMatchesAction(attacker: SlotRow | undefined, action: CombatAction): boolean {
  return attacker !== undefined &&
    attacker.last_attack_attacker_life_seq === action.lifeSeq &&
    attacker.attack_seq === action.attackSeq &&
    attacker.last_attack_action_id === action.actionId &&
    attacker.last_attack_target_player_id === action.targetPlayerId &&
    attacker.last_attack_target_life_seq === action.targetLifeSeq;
}

function combatReadinessReason(
  attacker: SlotRow,
  target: SlotRow | undefined,
  action: CombatAction,
  now: number,
): RejectedCombatActionV3["reason"] | null {
  if (attacker.life_seq !== action.lifeSeq || attacker.health <= 0) return "STALE_LIFE";
  if (
    attacker.player_id === action.targetPlayerId ||
    attacker.pvp_enabled !== 1 ||
    attacker.combat_pose_trusted !== 1
  ) return "NOT_READY";
  if (!target || target.lease_until_ms <= now) return "TARGET_GONE";
  if (target.health <= 0) return "TARGET_DEAD";
  if (target.life_seq !== action.targetLifeSeq) return "STALE_LIFE";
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
      player.health <= 0 ||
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
  attackerPlayerId: string,
  tokenHash: string,
  requestCombatReady: boolean,
  action: CombatAction,
  now: number,
  terrain: Terrain,
): Promise<{ accepted: boolean; reason?: RejectedCombatActionV3["reason"] }> {
  const lookup = await db.batch([
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
      FROM combat_events WHERE action_id = ? LIMIT 1
    `).bind(action.actionId),
    db.prepare(`
      SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
        health, life_seq, death_cause, self_damage_seq,
        last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
        last_self_damage_cause, last_respawn_action_id,
        pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
        combat_vertical_velocity, combat_pose_updated_at_ms,
        last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
        last_attack_target_player_id,
        last_attack_target_life_seq, attack_seq, hurt_seq,
        lease_until_ms, updated_at_ms
      FROM room_slots
      WHERE room_id = ? AND player_id IS NOT NULL
      ORDER BY player_id
    `).bind(MULTIPLAYER.roomId),
  ]);
  const existing = resultRows<CombatEventRow>(lookup[0])[0];
  const players = resultRows<SlotRow>(lookup[1]);
  const attacker = players.find((player) => player.player_id === attackerPlayerId);
  if (existing) {
    return combatEventMatchesAction(existing, attackerPlayerId, action)
      ? { accepted: true }
      : { accepted: false, reason: "NOT_READY" };
  }
  if (combatReceiptMatchesAction(attacker, action)) return { accepted: true };
  if (!attacker || action.lifeSeq !== attacker.life_seq || attacker.health <= 0) {
    return { accepted: false, reason: "STALE_LIFE" };
  }
  if (action.attackSeq <= attacker.attack_seq) {
    return { accepted: false, reason: "NOT_READY" };
  }
  if (action.attackSeq !== attacker.attack_seq + 1 || action.actionId === attacker.last_attack_action_id) {
    return { accepted: false, reason: "NOT_READY" };
  }
  if (!requestCombatReady) return { accepted: false, reason: "NOT_READY" };
  const target = players.find((player) => player.player_id === action.targetPlayerId);
  const rejection = combatReadinessReason(attacker, target, action, now);
  if (rejection) return { accepted: false, reason: rejection };
  const nearest = nearestCombatTarget(attacker, players, now);
  if (nearest?.player.player_id !== action.targetPlayerId) {
    return { accepted: false, reason: "NOT_AIMED" };
  }
  const lineOfSight = await hasCombatLineOfSight(db, terrain, attacker, nearest.distance);
  if (!lineOfSight.clear) {
    return { accepted: false, reason: "NOT_AIMED" };
  }

  const insert = await db.batch([
    db.prepare(INSERT_COMBAT_EVENT_SQL).bind(
      now,
      action.actionId,
      MULTIPLAYER.roomId,
      tokenHash,
      attacker.player_id,
      target!.player_id,
      MULTIPLAYER.combatDamage,
      action.attackSeq,
      action.lifeSeq,
      action.targetLifeSeq,
      MULTIPLAYER.combatCooldownMs,
      attacker.x,
      attacker.y,
      attacker.z,
      attacker.yaw,
      attacker.pitch,
      attacker.state_seq,
      target!.x,
      target!.y,
      target!.z,
      target!.state_seq,
      lineOfSight.worldRevision,
    ),
  ]);
  const inserted = resultRows<CombatEventRow>(insert[0])[0];
  if (inserted) return { accepted: true };

  const postInsert = await db.batch([
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
      FROM combat_events WHERE action_id = ? LIMIT 1
    `).bind(action.actionId),
    db.prepare(`
      SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
        health, life_seq, death_cause, self_damage_seq,
        last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
        last_self_damage_cause, last_respawn_action_id,
        pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
        combat_vertical_velocity, combat_pose_updated_at_ms,
        last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
        last_attack_target_player_id,
        last_attack_target_life_seq, attack_seq, hurt_seq,
        lease_until_ms, updated_at_ms
      FROM room_slots
      WHERE room_id = ? AND token_hash = ? AND player_id = ? LIMIT 1
    `).bind(MULTIPLAYER.roomId, tokenHash, attacker.player_id),
    db.prepare(`
      SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
        health, life_seq, death_cause, self_damage_seq,
        last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
        last_self_damage_cause, last_respawn_action_id,
        pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
        combat_vertical_velocity, combat_pose_updated_at_ms,
        last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
        last_attack_target_player_id,
        last_attack_target_life_seq, attack_seq, hurt_seq,
        lease_until_ms, updated_at_ms
      FROM room_slots
      WHERE room_id = ? AND player_id = ? LIMIT 1
    `).bind(MULTIPLAYER.roomId, action.targetPlayerId),
  ]);
  const raced = resultRows<CombatEventRow>(postInsert[0])[0];
  const latest = resultRows<SlotRow>(postInsert[1])[0];
  const latestTarget = resultRows<SlotRow>(postInsert[2])[0];
  if (raced) {
    return combatEventMatchesAction(raced, attackerPlayerId, action)
      ? { accepted: true }
      : { accepted: false, reason: "NOT_READY" };
  }
  if (combatReceiptMatchesAction(latest, action)) return { accepted: true };
  if (!latest || latest.life_seq !== action.lifeSeq || latest.health <= 0) {
    return { accepted: false, reason: "STALE_LIFE" };
  }
  if (!latestTarget || latestTarget.lease_until_ms <= now) {
    return { accepted: false, reason: "TARGET_GONE" };
  }
  if (latestTarget.health <= 0) return { accepted: false, reason: "TARGET_DEAD" };
  if (latestTarget.life_seq !== action.targetLifeSeq) return { accepted: false, reason: "STALE_LIFE" };
  if (latest.attack_seq === action.attackSeq - 1 &&
    now - latest.last_attack_at_ms < MULTIPLAYER.combatCooldownMs) {
    return { accepted: false, reason: "COOLDOWN" };
  }
  return { accepted: false, reason: "NOT_READY" };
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
  const roomSeed = await db.prepare("SELECT seed FROM rooms WHERE id = ? LIMIT 1")
    .bind(MULTIPLAYER.roomId)
    .first<{ seed: number }>();
  if (!roomSeed || !Number.isSafeInteger(roomSeed.seed)) {
    throw new Error("Canonical multiplayer room is missing");
  }
  const spawn = canonicalSpawn(terrainForSeed(roomSeed.seed), WORLD.size, WORLD.size);
  const allocationResults = await db.batch([
    db.prepare("UPDATE rooms SET epoch_ms = ? WHERE id = ? AND epoch_ms = 0")
      .bind(now, MULTIPLAYER.roomId),
    db.prepare(ALLOCATE_SLOT_SQL)
      .bind(
        tokenHash,
        candidatePlayerId,
        MULTIPLAYER.roomId,
        now,
        leaseUntilMs,
        now,
        spawn.x,
        spawn.y,
        spawn.z,
      ),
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

  const responseBase = {
    room: {
      id: MULTIPLAYER.roomId,
      seed: room.seed,
      epochMs: room.epoch_ms,
      maxPlayers: MULTIPLAYER.maxPlayers,
    },
    self: { id: allocated.player_id, slot: allocated.slot, token },
    edits: resultRows<BlockRow>(snapshot[2]).map(mapEdit),
    revision,
    serverTimeMs: now,
    leaseUntilMs: allocated.lease_until_ms,
    leaseMs: MULTIPLAYER.leaseMs,
    syncMs: MULTIPLAYER.syncMs,
  };
  const playerRows = resultRows<SlotRow>(snapshot[1]);
  if (parsed.value.protocol === MULTIPLAYER.legacyProtocol) {
    const response: JoinResponseV2 = {
      protocol: MULTIPLAYER.legacyProtocol,
      ...responseBase,
      players: playerRows.map(mapPlayerV2),
    };
    return json(response);
  }
  const response: JoinResponseV3 = {
    protocol: MULTIPLAYER.protocol,
    ...responseBase,
    players: playerRows.map(mapPlayerV3),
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

  const isV3 = parsed.value.protocol === MULTIPLAYER.protocol;
  if (
    !isV3 &&
    (
      parsed.value.pose !== undefined ||
      parsed.value.actions !== undefined ||
      parsed.value.combatActions !== undefined ||
      parsed.value.pvpEnabled
    )
  ) {
    return json({ code: "LEGACY_MUTATION_DISABLED" }, 400);
  }

  const tokenHash = await hashToken(token);
  const now = Date.now();
  const leaseUntilMs = now + MULTIPLAYER.leaseMs;
  const v3Request = isV3 ? parsed.value as SyncRequestV3 : undefined;
  const pose: PlayerPose = v3Request?.pose ?? { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  const actions = v3Request?.actions ?? [];
  const combatActions = v3Request?.combatActions ?? [];
  const selfDamageActions = v3Request?.selfDamageActions ?? [];
  const respawn = v3Request?.respawn;
  const proceduralBlocks = new Map<string, BlockId>();
  let combatAttacker: SlotRow | null = null;
  let terrain: Terrain | undefined;
  const previous = await db.prepare(`
    SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision,
      health, life_seq, death_cause, self_damage_seq,
      last_self_damage_action_id, last_self_damage_life_seq, last_self_damage_amount,
      last_self_damage_cause, last_respawn_action_id,
      pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
      combat_vertical_velocity, combat_pose_updated_at_ms,
      last_attack_at_ms, last_attack_action_id, last_attack_attacker_life_seq,
      last_attack_target_player_id,
      last_attack_target_life_seq, attack_seq, hurt_seq,
      lease_until_ms, updated_at_ms
    FROM room_slots
    WHERE room_id = ? AND token_hash = ? AND lease_until_ms > ?
    LIMIT 1
  `).bind(MULTIPLAYER.roomId, tokenHash, now).first<SlotRow>();
  if (!previous) return json({ code: "UNAUTHORIZED" }, 401);
  const expectedLifeSeq = v3Request?.lifeSeq ?? previous.life_seq;
  const ordinaryMutationAllowed = v3Request !== undefined &&
    respawn === undefined &&
    selfDamageActions.length === 0 &&
    expectedLifeSeq === previous.life_seq &&
    previous.health > 0;
  const requestIsFresh = ordinaryMutationAllowed && parsed.value.seq > previous.state_seq;
  const poseNeedsContinuity =
    requestIsFresh &&
    v3Request?.pose !== undefined &&
    previous.combat_pose_trusted === 1;
  const plausibleContinuity = !poseNeedsContinuity ||
    poseContinuityIsPlausible(previous, v3Request!.pose!, now);
  const poseCouldEstablishTrust = requestIsFresh &&
    v3Request?.pose !== undefined &&
    (previous.combat_pose_trusted !== 1 || !plausibleContinuity);
  if (
    actions.length > 0 ||
    combatActions.length > 0 ||
    poseCouldEstablishTrust ||
    respawn !== undefined
  ) {
    const room = await db.prepare("SELECT seed FROM rooms WHERE id = ? LIMIT 1")
      .bind(MULTIPLAYER.roomId)
      .first<{ seed: number }>();
    if (!room || !Number.isSafeInteger(room.seed)) throw new Error("Canonical multiplayer room is missing");
    terrain = terrainForSeed(room.seed);
  }
  const canonicalRespawn = poseCouldEstablishTrust &&
    terrain !== undefined &&
    isCanonicalRespawn(v3Request!.pose!, terrain);
  const invalidContinuity = poseNeedsContinuity && !plausibleContinuity && !canonicalRespawn;
  const renderPoseUpdate = ordinaryMutationAllowed && v3Request?.pose !== undefined && !invalidContinuity;
  const nextCombatPoseTrusted = previous.combat_pose_trusted === 1 || canonicalRespawn;
  const committedTrustedPose = renderPoseUpdate && nextCombatPoseTrusted;
  const nextVerticalVelocity = canonicalRespawn
    ? 0
    : committedTrustedPose
      ? nextCombatVerticalVelocity(previous, v3Request!.pose!, now)
      : previous.combat_vertical_velocity;
  const nextPoseUpdatedAtMs = committedTrustedPose
    ? now
    : previous.combat_pose_updated_at_ms;
  const uncleanOptIn = requestIsFresh &&
    previous.pvp_enabled === 0 &&
    v3Request?.pvpEnabled === true &&
    combatActions.length > 0;
  const serverPvpEnabled = ordinaryMutationAllowed && v3Request?.pvpEnabled === true &&
    nextCombatPoseTrusted &&
    !invalidContinuity &&
    !canonicalRespawn &&
    !uncleanOptIn;
  if (combatActions.length > 0) {
    combatAttacker = combatPoseForRequest(
      previous,
      v3Request!,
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
      ordinaryMutationAllowed ? 1 : 0,
      expectedLifeSeq,
    ),
  ];

  let selfDamageMutationIndex = -1;
  if (selfDamageActions.length > 0) {
    const action = selfDamageActions[0]!;
    selfDamageMutationIndex = statements.length;
    statements.push(db.prepare(APPLY_SELF_DAMAGE_SQL).bind(
      MULTIPLAYER.roomId,
      tokenHash,
      now,
      leaseUntilMs,
      now,
      parsed.value.seq,
      parsed.value.ackRevision,
      parsed.value.combatAckRevision,
      action.actionId,
      action.lifeSeq,
      action.damageSeq,
      action.damage,
      action.cause,
    ));
  }

  let respawnMutationIndex = -1;
  if (respawn !== undefined) {
    if (!terrain) throw new Error("Canonical multiplayer terrain is missing");
    const spawn = canonicalSpawn(terrain, WORLD.size, WORLD.size);
    respawnMutationIndex = statements.length;
    statements.push(db.prepare(APPLY_RESPAWN_SQL).bind(
      MULTIPLAYER.roomId,
      tokenHash,
      now,
      leaseUntilMs,
      now,
      parsed.value.seq,
      parsed.value.ackRevision,
      parsed.value.combatAckRevision,
      respawn.actionId,
      respawn.lifeSeq,
      spawn.x,
      spawn.y,
      spawn.z,
    ));
  }

  statements.push(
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
  );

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
      action.lifeSeq,
    ));
    statements.push(db.prepare(MATERIALIZE_EVENT_SQL).bind(
      action.actionId,
      tokenHash,
      leaseUntilMs,
      action.lifeSeq,
    ));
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
      SELECT action_id, player_id, token_hash, life_seq, x, y, z, previous_block, block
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
    if (
      authenticated.health > 0 &&
      authenticated.life_seq === action.lifeSeq &&
        eventMatchesAction(event, authenticated.player_id, tokenHash, action)
    ) {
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
  const rejectedCombatActions: RejectedCombatActionV3[] = [];
  for (const action of combatActions) {
    const outcome = terrain
      ? await processCombatAction(
        db,
        authenticated.player_id,
        tokenHash,
        combatAttacker !== null,
        action,
        now,
        terrain,
      )
      : {
        accepted: false,
        reason: "NOT_READY" as const,
      };
    if (outcome.accepted) {
      acceptedCombatActionIds.push(action.actionId);
    } else {
      rejectedCombatActions.push({ actionId: action.actionId, reason: outcome.reason ?? "NOT_READY" });
    }
  }

  const combatSnapshot = await db.batch([
    activePlayersStatement(db, now),
    db.prepare(`
      SELECT revision, action_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
      FROM combat_events
      WHERE room_id = ? AND target_player_id = ? AND revision > ?
      ORDER BY revision
    `).bind(MULTIPLAYER.roomId, authenticated.player_id, authenticated.combat_ack_revision),
  ]);
  const finalPlayers = resultRows<SlotRow>(combatSnapshot[0]);
  const finalSelf = finalPlayers.find((player) => player.player_id === authenticated.player_id);
  if (!finalSelf) return json({ code: "UNAUTHORIZED" }, 401);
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

  const responseBase = {
    serverTimeMs: now,
    leaseUntilMs: finalSelf.lease_until_ms,
    edits: resultRows<BlockRow>(results[editsIndex]).map(mapEdit),
    revision: resultRows<{ revision: number }>(results[revisionIndex])[0]?.revision ?? 0,
    acceptedActionIds,
    rejectedActions,
    acceptedCombatActionIds,
    rejectedCombatActions,
  };

  if (!isV3) {
    const response: SyncResponseV2 = {
      protocol: MULTIPLAYER.legacyProtocol,
      serverTimeMs: now,
      leaseUntilMs: finalSelf.lease_until_ms,
      players: finalPlayers.map(mapPlayerV2),
      edits: responseBase.edits,
      revision: responseBase.revision,
      acceptedActionIds: [],
      rejectedActions: [],
      combatEvents: deliveredCombatRows.map(mapCombatEventV2),
      acceptedCombatActionIds: [],
      rejectedCombatActions: [],
    };
    return json(response);
  }

  const acceptedSelfDamageActionIds: string[] = [];
  const rejectedSelfDamageActions: RejectedSelfDamageAction[] = [];
  if (selfDamageActions.length > 0) {
    const action = selfDamageActions[0]!;
    const applied = selfDamageMutationIndex >= 0
      ? resultRows<SlotRow>(results[selfDamageMutationIndex])[0]
      : undefined;
    if (applied) {
      acceptedSelfDamageActionIds.push(action.actionId);
    } else {
      rejectedSelfDamageActions.push({
        actionId: action.actionId,
        reason: finalSelf.life_seq !== action.lifeSeq
          ? "STALE_LIFE"
          : finalSelf.health <= 0
            ? "DEAD"
            : "SEQUENCE",
      });
    }
  }

  let respawnResult: RespawnResult | null = null;
  if (respawn !== undefined) {
    const applied = respawnMutationIndex >= 0
      ? resultRows<SlotRow>(results[respawnMutationIndex])[0]
      : undefined;
    respawnResult = applied
      ? { actionId: respawn.actionId, status: "accepted" }
      : {
        actionId: respawn.actionId,
        status: "rejected",
        reason: finalSelf.life_seq !== respawn.lifeSeq ? "STALE_LIFE" : "ALIVE",
      };
  }

  const response: SyncResponseV3 = {
    protocol: MULTIPLAYER.protocol,
    ...responseBase,
    players: finalPlayers.map(mapPlayerV3),
    combatEvents: deliveredCombatRows.map(mapCombatEventV3),
    acceptedSelfDamageActionIds,
    rejectedSelfDamageActions,
    respawnResult,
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
