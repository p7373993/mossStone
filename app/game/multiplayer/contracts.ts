import { WORLD } from "../config";
import { BLOCK, type BlockId } from "../types";

export const MULTIPLAYER = Object.freeze({
  protocol: 1,
  roomId: "main",
  maxPlayers: 10,
  leaseMs: 20_000,
  syncMs: 1_250,
  retryMs: 5_000,
  maxActions: 1,
  actionDedupeMs: 300_000,
  maxWorldEdits: 4_096,
});

export type PlayerPose = {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
};

export type WorldAction = {
  actionId: string;
  kind: "break" | "place";
  x: number;
  y: number;
  z: number;
  expectedBlock: BlockId;
  block: BlockId;
};

export type RemotePlayer = {
  id: string;
  slot: number;
  name: string;
  color: string;
  pose: PlayerPose;
  stateSeq: number;
  updatedAtMs: number;
};

export type WorldEdit = {
  x: number;
  y: number;
  z: number;
  block: BlockId;
  revision: number;
  updatedBy: string;
  updatedAtMs: number;
};

export type SharedRoom = {
  id: "main";
  seed: number;
  epochMs: number;
  maxPlayers: 10;
};

export type JoinRequest = {
  protocol: 1;
  sessionToken?: string;
};

export type JoinResponse = {
  protocol: 1;
  room: SharedRoom;
  self: { id: string; slot: number; token: string };
  players: RemotePlayer[];
  edits: WorldEdit[];
  revision: number;
  serverTimeMs: number;
  leaseUntilMs: number;
  leaseMs: 20_000;
  syncMs: 1_250;
};

export type SyncRequest = {
  protocol: 1;
  seq: number;
  ackRevision: number;
  pose?: PlayerPose;
  actions?: WorldAction[];
};

export type RejectedAction = {
  actionId: string;
  x: number;
  y: number;
  z: number;
  block: BlockId;
  reason?: "BLOCK_MISMATCH" | "WORLD_EDIT_LIMIT";
};

export type SyncResponse = {
  protocol: 1;
  serverTimeMs: number;
  leaseUntilMs: number;
  players: RemotePlayer[];
  edits: WorldEdit[];
  revision: number;
  acceptedActionIds: string[];
  rejectedActions: RejectedAction[];
};

export type MultiplayerStatus =
  | { state: "connecting"; active: 0; maxPlayers: 10 }
  | { state: "online"; active: number; maxPlayers: 10 }
  | { state: "reconnecting"; active: number; maxPlayers: 10 }
  | { state: "full"; active: 10; maxPlayers: 10 };

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const JOIN_KEYS = new Set(["protocol", "sessionToken"]);
const SYNC_KEYS = new Set(["protocol", "seq", "ackRevision", "pose", "actions"]);
const POSE_KEYS = new Set(["x", "y", "z", "yaw", "pitch"]);
const ACTION_KEYS = new Set(["actionId", "kind", "x", "y", "z", "expectedBlock", "block"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const BLOCK_IDS = new Set<number>(Object.values(BLOCK));
const PLACEABLE_BLOCK_IDS = new Set<BlockId>([
  BLOCK.GRASS,
  BLOCK.DIRT,
  BLOCK.STONE,
  BLOCK.LOG,
  BLOCK.LEAVES,
  BLOCK.SAND,
  BLOCK.WORKBENCH,
  BLOCK.AMBER_LAMP,
]);

function invalid<T>(error: string): ValidationResult<T> {
  return { ok: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isFiniteInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

function isFiniteWorldPosition(value: unknown, maximumExclusive: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value < maximumExclusive;
}

function isWorldCoordinate(value: unknown, maximumExclusive: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < maximumExclusive;
}

function isBlockId(value: unknown): value is BlockId {
  return typeof value === "number" && Number.isInteger(value) && BLOCK_IDS.has(value);
}

export function isSessionToken(value: unknown): value is string {
  return typeof value === "string" && SESSION_TOKEN_PATTERN.test(value);
}

export function parseJoinRequest(value: unknown): ValidationResult<JoinRequest> {
  if (!isRecord(value) || !hasOnlyKeys(value, JOIN_KEYS)) return invalid("INVALID_BODY");
  if (value.protocol !== MULTIPLAYER.protocol) return invalid("PROTOCOL_MISMATCH");
  if (value.sessionToken !== undefined && !isSessionToken(value.sessionToken)) return invalid("INVALID_SESSION_TOKEN");
  return {
    ok: true,
    value: value.sessionToken === undefined
      ? { protocol: MULTIPLAYER.protocol }
      : { protocol: MULTIPLAYER.protocol, sessionToken: value.sessionToken },
  };
}

export function parsePose(value: unknown): ValidationResult<PlayerPose> {
  if (!isRecord(value) || !hasOnlyKeys(value, POSE_KEYS)) return invalid("INVALID_POSE");
  if (
    !isFiniteWorldPosition(value.x, WORLD.size) ||
    !isFiniteWorldPosition(value.y, WORLD.height) ||
    !isFiniteWorldPosition(value.z, WORLD.size) ||
    !isFiniteInRange(value.yaw, -Math.PI, Math.PI) ||
    !isFiniteInRange(value.pitch, -Math.PI / 2, Math.PI / 2)
  ) {
    return invalid("INVALID_POSE");
  }

  return {
    ok: true,
    value: { x: value.x, y: value.y, z: value.z, yaw: value.yaw, pitch: value.pitch },
  };
}

function parseWorldAction(value: unknown): ValidationResult<WorldAction> {
  if (!isRecord(value) || !hasOnlyKeys(value, ACTION_KEYS)) return invalid("INVALID_ACTION");
  if (typeof value.actionId !== "string" || !UUID_PATTERN.test(value.actionId)) return invalid("INVALID_ACTION_ID");
  if (value.kind !== "break" && value.kind !== "place") return invalid("INVALID_ACTION_KIND");
  if (
    !isWorldCoordinate(value.x, WORLD.size) ||
    !isWorldCoordinate(value.y, WORLD.height) ||
    !isWorldCoordinate(value.z, WORLD.size)
  ) {
    return invalid("INVALID_ACTION_COORDINATE");
  }
  if (!isBlockId(value.expectedBlock) || !isBlockId(value.block)) return invalid("INVALID_BLOCK_ID");
  if (
    (value.kind === "break" && (value.expectedBlock === BLOCK.AIR || value.block !== BLOCK.AIR)) ||
    (value.kind === "place" && (value.expectedBlock !== BLOCK.AIR || !PLACEABLE_BLOCK_IDS.has(value.block)))
  ) {
    return invalid("INVALID_ACTION_SHAPE");
  }

  return {
    ok: true,
    value: {
      actionId: value.actionId,
      kind: value.kind,
      x: value.x,
      y: value.y,
      z: value.z,
      expectedBlock: value.expectedBlock,
      block: value.block,
    },
  };
}

export function parseSyncRequest(value: unknown): ValidationResult<SyncRequest> {
  if (!isRecord(value) || !hasOnlyKeys(value, SYNC_KEYS)) return invalid("INVALID_BODY");
  if (value.protocol !== MULTIPLAYER.protocol) return invalid("PROTOCOL_MISMATCH");
  if (!isNonNegativeInteger(value.seq)) return invalid("INVALID_SEQUENCE");
  if (!isNonNegativeInteger(value.ackRevision)) return invalid("INVALID_REVISION");

  let pose: PlayerPose | undefined;
  if (value.pose !== undefined) {
    const parsedPose = parsePose(value.pose);
    if (!parsedPose.ok) return parsedPose;
    pose = parsedPose.value;
  }

  let actions: WorldAction[] | undefined;
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions) || value.actions.length > MULTIPLAYER.maxActions) {
      return invalid("INVALID_ACTIONS");
    }
    actions = [];
    const actionIds = new Set<string>();
    for (const candidate of value.actions) {
      const parsedAction = parseWorldAction(candidate);
      if (!parsedAction.ok) return parsedAction;
      if (actionIds.has(parsedAction.value.actionId)) return invalid("DUPLICATE_ACTION_ID");
      actionIds.add(parsedAction.value.actionId);
      actions.push(parsedAction.value);
    }
  }

  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.protocol,
      seq: value.seq,
      ackRevision: value.ackRevision,
      ...(pose === undefined ? {} : { pose }),
      ...(actions === undefined ? {} : { actions }),
    },
  };
}
