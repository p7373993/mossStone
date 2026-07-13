import {
  MULTIPLAYER,
  isSessionToken,
  parseJoinRequest,
  parseSyncRequest,
  type JoinResponse,
  type PlayerPose,
  type RemotePlayer,
  type RejectedAction,
  type SyncResponse,
  type WorldAction,
  type WorldEdit,
} from "../app/game/multiplayer/contracts";
import { WORLD } from "../app/game/config";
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
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq, lease_until_ms, updated_at_ms
`;

const RENEW_SLOT_SQL = `
UPDATE room_slots
SET
  x = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?3 ELSE x END,
  y = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?4 ELSE y END,
  z = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?5 ELSE z END,
  yaw = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?6 ELSE yaw END,
  pitch = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?7 ELSE pitch END,
  state_seq = CASE WHEN ?1 = 1 AND state_seq < ?2 THEN ?2 ELSE state_seq END,
  ack_revision = MAX(ack_revision, MIN(?13, COALESCE((
    SELECT MAX(revision) FROM world_blocks WHERE room_id = ?10
  ), 0))),
  lease_until_ms = MAX(lease_until_ms, ?8),
  updated_at_ms = MAX(updated_at_ms, ?9)
WHERE room_id = ?10
  AND token_hash = ?11
  AND lease_until_ms > ?12
RETURNING player_id, slot, color, x, y, z, yaw, pitch, state_seq, ack_revision, lease_until_ms, updated_at_ms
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
    SELECT player_id, slot, color, x, y, z, yaw, pitch, state_seq, lease_until_ms, updated_at_ms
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
    updatedAtMs: row.updated_at_ms,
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

function terrainForSeed(seed: number): Terrain {
  if (cachedTerrain?.seed !== seed) {
    cachedTerrain = { seed, terrain: createTerrain(seed, WORLD.size, WORLD.height, WORLD.size) };
  }
  return cachedTerrain.terrain;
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
  const proceduralBlocks = new Map<string, BlockId>();
  if (actions.length > 0) {
    const room = await db.prepare("SELECT seed FROM rooms WHERE id = ? LIMIT 1")
      .bind(MULTIPLAYER.roomId)
      .first<{ seed: number }>();
    if (!room || !Number.isSafeInteger(room.seed)) throw new Error("Canonical multiplayer room is missing");
    const terrain = terrainForSeed(room.seed);
    for (const action of actions) {
      proceduralBlocks.set(positionKey(action), terrain.blockAt(action.x, action.y, action.z));
    }
  }
  const statements: D1PreparedStatement[] = [
    db.prepare(RENEW_SLOT_SQL).bind(
      parsed.value.pose === undefined ? 0 : 1,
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

  const playersIndex = statements.length;
  statements.push(activePlayersStatement(db, now));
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

  const response: SyncResponse = {
    protocol: MULTIPLAYER.protocol,
    serverTimeMs: now,
    leaseUntilMs: authenticated.lease_until_ms,
    players: resultRows<SlotRow>(results[playersIndex]).map(mapPlayer),
    edits: resultRows<BlockRow>(results[editsIndex]).map(mapEdit),
    revision: resultRows<{ revision: number }>(results[revisionIndex])[0]?.revision ?? 0,
    acceptedActionIds,
    rejectedActions,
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
