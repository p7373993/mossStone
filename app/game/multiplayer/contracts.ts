import { WORLD } from "../config";
import { BLOCK, type BlockId } from "../types";

export const MULTIPLAYER = Object.freeze({
  protocol: 3,
  legacyProtocol: 2,
  roomId: "main",
  maxPlayers: 10,
  leaseMs: 20_000,
  syncMs: 1_250,
  retryMs: 5_000,
  maxActions: 1,
  actionDedupeMs: 300_000,
  maxWorldEdits: 4_096,
  combatRange: 3.2,
  combatDamage: 2,
  combatCooldownMs: 750,
  combatEventTtlMs: 300_000,
  maxCombatActions: 1,
  maxSelfDamageActions: 1,
  maxHealth: 10,
});

export type PlayerPose = {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
};

export type WorldActionBase = {
  actionId: string;
  kind: "break" | "place";
  x: number;
  y: number;
  z: number;
  expectedBlock: BlockId;
  block: BlockId;
};

export type WorldActionV2 = WorldActionBase;

export type WorldActionV3 = WorldActionBase & {
  lifeSeq: number;
};

export type WorldAction = WorldActionV3;

export type CombatActionV2 = {
  actionId: string;
  targetPlayerId: string;
  attackSeq: number;
};

export type CombatActionV3 = {
  actionId: string;
  lifeSeq: number;
  targetPlayerId: string;
  targetLifeSeq: number;
  attackSeq: number;
};

export type CombatAction = CombatActionV3;

export type DeathCause = "fall" | "void" | "exhaustion" | "danger" | "pvp";

export type SelfDamageAction = {
  actionId: string;
  lifeSeq: number;
  damageSeq: number;
  damage: number;
  cause: Exclude<DeathCause, "pvp">;
};

export type RespawnAction = {
  actionId: string;
  lifeSeq: number;
};

export type RemotePlayerV2 = {
  id: string;
  slot: number;
  name: string;
  color: string;
  pose: PlayerPose;
  stateSeq: number;
  pvpEnabled: boolean;
  combatReady: boolean;
  attackSeq: number;
  hurtSeq: number;
  updatedAtMs: number;
};

export type RemotePlayerV3 = RemotePlayerV2 & {
  health: number;
  lifeSeq: number;
  deathCause: DeathCause | null;
  selfDamageSeq: number;
};

export type RemotePlayer = RemotePlayerV3;

export type WorldEdit = {
  x: number;
  y: number;
  z: number;
  block: BlockId;
  revision: number;
  updatedBy: string;
  updatedAtMs: number;
};

export type CombatEventV2 = {
  revision: number;
  actionId: string;
  attackerPlayerId: string;
  damage: 2;
  createdAtMs: number;
};

export type CombatEventV3 = CombatEventV2 & {
  targetLifeSeq: number;
  healthAfter: number;
};

export type CombatEvent = CombatEventV3;

export type SharedRoom = {
  id: "main";
  seed: number;
  epochMs: number;
  maxPlayers: 10;
};

export type JoinRequestV2 = {
  protocol: 2;
  sessionToken?: string;
};

export type JoinRequestV3 = {
  protocol: 3;
  sessionToken?: string;
};

export type JoinRequest = JoinRequestV3;

export type JoinResponseV2 = {
  protocol: 2;
  room: SharedRoom;
  self: { id: string; slot: number; token: string };
  players: RemotePlayerV2[];
  edits: WorldEdit[];
  revision: number;
  serverTimeMs: number;
  leaseUntilMs: number;
  leaseMs: 20_000;
  syncMs: 1_250;
};

export type JoinResponseV3 = Omit<JoinResponseV2, "protocol" | "players"> & {
  protocol: 3;
  players: RemotePlayerV3[];
};

export type JoinResponse = JoinResponseV3;

export type SyncRequestV2 = {
  protocol: 2;
  seq: number;
  ackRevision: number;
  combatAckRevision: number;
  pvpEnabled: boolean;
  pose?: PlayerPose;
  actions?: WorldActionV2[];
  combatActions?: CombatActionV2[];
};

export type SyncRequestV3 = {
  protocol: 3;
  seq: number;
  lifeSeq: number;
  ackRevision: number;
  combatAckRevision: number;
  pvpEnabled: boolean;
  pose?: PlayerPose;
  actions?: WorldActionV3[];
  combatActions?: CombatActionV3[];
  selfDamageActions?: SelfDamageAction[];
  respawn?: RespawnAction;
};

export type SyncRequest = SyncRequestV3;

export type RejectedAction = {
  actionId: string;
  x: number;
  y: number;
  z: number;
  block: BlockId;
  reason?: "BLOCK_MISMATCH" | "WORLD_EDIT_LIMIT";
};

export type RejectedCombatAction = {
  actionId: string;
  reason: "NOT_READY" | "OUT_OF_RANGE" | "NOT_AIMED" | "COOLDOWN" | "TARGET_GONE";
};

export type RejectedCombatActionV3 = Omit<RejectedCombatAction, "reason"> & {
  reason: RejectedCombatAction["reason"] | "STALE_LIFE" | "TARGET_DEAD";
};

export type RejectedSelfDamageAction = {
  actionId: string;
  reason: "DEAD" | "STALE_LIFE" | "SEQUENCE";
};

export type RespawnResult =
  | { actionId: string; status: "accepted" }
  | { actionId: string; status: "rejected"; reason: "ALIVE" | "STALE_LIFE" };

export type SyncResponseV2 = {
  protocol: 2;
  serverTimeMs: number;
  leaseUntilMs: number;
  players: RemotePlayerV2[];
  edits: WorldEdit[];
  revision: number;
  acceptedActionIds: string[];
  rejectedActions: RejectedAction[];
  combatEvents: CombatEventV2[];
  acceptedCombatActionIds: string[];
  rejectedCombatActions: RejectedCombatAction[];
};

export type SyncResponseV3 = Omit<
  SyncResponseV2,
  "protocol" | "players" | "combatEvents" | "acceptedCombatActionIds" | "rejectedCombatActions"
> & {
  protocol: 3;
  players: RemotePlayerV3[];
  combatEvents: CombatEventV3[];
  acceptedCombatActionIds: string[];
  rejectedCombatActions: RejectedCombatActionV3[];
  acceptedSelfDamageActionIds: string[];
  rejectedSelfDamageActions: RejectedSelfDamageAction[];
  respawnResult: RespawnResult | null;
};

export type SyncResponse = SyncResponseV3;

export type MultiplayerStatus =
  | { state: "connecting"; active: 0; maxPlayers: 10 }
  | { state: "online"; active: number; maxPlayers: 10 }
  | { state: "reconnecting"; active: number; maxPlayers: 10 }
  | { state: "full"; active: 10; maxPlayers: 10 };

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const JOIN_REQUEST_KEYS = new Set(["protocol", "sessionToken"]);
const SYNC_REQUEST_KEYS_V2 = new Set([
  "protocol",
  "seq",
  "ackRevision",
  "combatAckRevision",
  "pvpEnabled",
  "pose",
  "actions",
  "combatActions",
]);
const SYNC_REQUEST_KEYS_V3 = new Set([
  ...SYNC_REQUEST_KEYS_V2,
  "lifeSeq",
  "selfDamageActions",
  "respawn",
]);
const POSE_KEYS = new Set(["x", "y", "z", "yaw", "pitch"]);
const WORLD_ACTION_KEYS_V2 = new Set(["actionId", "kind", "x", "y", "z", "expectedBlock", "block"]);
const WORLD_ACTION_KEYS_V3 = new Set([...WORLD_ACTION_KEYS_V2, "lifeSeq"]);
const COMBAT_ACTION_KEYS_V2 = new Set(["actionId", "targetPlayerId", "attackSeq"]);
const COMBAT_ACTION_KEYS_V3 = new Set([
  "actionId",
  "lifeSeq",
  "targetPlayerId",
  "targetLifeSeq",
  "attackSeq",
]);
const SELF_DAMAGE_ACTION_KEYS = new Set(["actionId", "lifeSeq", "damageSeq", "damage", "cause"]);
const RESPAWN_ACTION_KEYS = new Set(["actionId", "lifeSeq"]);
const JOIN_RESPONSE_KEYS = new Set([
  "protocol",
  "room",
  "self",
  "players",
  "edits",
  "revision",
  "serverTimeMs",
  "leaseUntilMs",
  "leaseMs",
  "syncMs",
]);
const ROOM_KEYS = new Set(["id", "seed", "epochMs", "maxPlayers"]);
const SELF_KEYS = new Set(["id", "slot", "token"]);
const REMOTE_PLAYER_KEYS_V2 = new Set([
  "id",
  "slot",
  "name",
  "color",
  "pose",
  "stateSeq",
  "pvpEnabled",
  "combatReady",
  "attackSeq",
  "hurtSeq",
  "updatedAtMs",
]);
const REMOTE_PLAYER_KEYS_V3 = new Set([
  ...REMOTE_PLAYER_KEYS_V2,
  "health",
  "lifeSeq",
  "deathCause",
  "selfDamageSeq",
]);
const WORLD_EDIT_KEYS = new Set(["x", "y", "z", "block", "revision", "updatedBy", "updatedAtMs"]);
const REJECTED_ACTION_KEYS = new Set(["actionId", "x", "y", "z", "block", "reason"]);
const SYNC_RESPONSE_KEYS_V2 = new Set([
  "protocol",
  "serverTimeMs",
  "leaseUntilMs",
  "players",
  "edits",
  "revision",
  "acceptedActionIds",
  "rejectedActions",
  "combatEvents",
  "acceptedCombatActionIds",
  "rejectedCombatActions",
]);
const SYNC_RESPONSE_KEYS_V3 = new Set([
  ...SYNC_RESPONSE_KEYS_V2,
  "acceptedSelfDamageActionIds",
  "rejectedSelfDamageActions",
  "respawnResult",
]);
const COMBAT_EVENT_KEYS_V2 = new Set(["revision", "actionId", "attackerPlayerId", "damage", "createdAtMs"]);
const COMBAT_EVENT_KEYS_V3 = new Set([...COMBAT_EVENT_KEYS_V2, "targetLifeSeq", "healthAfter"]);
const REJECTED_COMBAT_ACTION_KEYS = new Set(["actionId", "reason"]);
const REJECTED_SELF_DAMAGE_ACTION_KEYS = new Set(["actionId", "reason"]);
const RESPAWN_ACCEPTED_RESULT_KEYS = new Set(["actionId", "status"]);
const RESPAWN_REJECTED_RESULT_KEYS = new Set(["actionId", "status", "reason"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const DEATH_CAUSES = new Set<DeathCause>(["fall", "void", "exhaustion", "danger", "pvp"]);
const SELF_DAMAGE_CAUSES = new Set<SelfDamageAction["cause"]>(["fall", "void", "exhaustion", "danger"]);
const WORLD_REJECTION_REASONS = new Set<NonNullable<RejectedAction["reason"]>>([
  "BLOCK_MISMATCH",
  "WORLD_EDIT_LIMIT",
]);
const COMBAT_REJECTION_REASONS_V2 = new Set<RejectedCombatAction["reason"]>([
  "NOT_READY",
  "OUT_OF_RANGE",
  "NOT_AIMED",
  "COOLDOWN",
  "TARGET_GONE",
]);
const COMBAT_REJECTION_REASONS_V3 = new Set<RejectedCombatActionV3["reason"]>([
  ...COMBAT_REJECTION_REASONS_V2,
  "STALE_LIFE",
  "TARGET_DEAD",
]);
const SELF_DAMAGE_REJECTION_REASONS = new Set<RejectedSelfDamageAction["reason"]>([
  "DEAD",
  "STALE_LIFE",
  "SEQUENCE",
]);
const RESPAWN_REJECTION_REASONS = new Set<Extract<RespawnResult, { status: "rejected" }>["reason"]>([
  "ALIVE",
  "STALE_LIFE",
]);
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

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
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

export function parseJoinRequest(value: unknown): ValidationResult<JoinRequestV2 | JoinRequestV3> {
  if (!isRecord(value) || !hasOnlyKeys(value, JOIN_REQUEST_KEYS)) return invalid("INVALID_BODY");
  if (value.protocol !== MULTIPLAYER.legacyProtocol && value.protocol !== MULTIPLAYER.protocol) {
    return invalid("PROTOCOL_MISMATCH");
  }
  if (value.sessionToken !== undefined && !isSessionToken(value.sessionToken)) return invalid("INVALID_SESSION_TOKEN");
  return {
    ok: true,
    value: value.sessionToken === undefined
      ? { protocol: value.protocol }
      : { protocol: value.protocol, sessionToken: value.sessionToken },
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

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isHealth(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MULTIPLAYER.maxHealth;
}

function parseWorldActionFields(
  value: unknown,
  keys: ReadonlySet<string>,
): ValidationResult<WorldActionBase> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return invalid("INVALID_ACTION");
  if (!isUuid(value.actionId)) return invalid("INVALID_ACTION_ID");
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

function parseWorldActionV2(value: unknown): ValidationResult<WorldActionV2> {
  return parseWorldActionFields(value, WORLD_ACTION_KEYS_V2);
}

function parseWorldActionV3(value: unknown): ValidationResult<WorldActionV3> {
  const parsed = parseWorldActionFields(value, WORLD_ACTION_KEYS_V3);
  if (!parsed.ok) return parsed;
  if (!isRecord(value) || !isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  return { ok: true, value: { ...parsed.value, lifeSeq: value.lifeSeq } };
}

function parseCombatActionV2(value: unknown): ValidationResult<CombatActionV2> {
  if (!isRecord(value) || !hasOnlyKeys(value, COMBAT_ACTION_KEYS_V2)) return invalid("INVALID_COMBAT_ACTION");
  if (!isUuid(value.actionId)) return invalid("INVALID_COMBAT_ACTION_ID");
  if (!isUuid(value.targetPlayerId)) return invalid("INVALID_TARGET_PLAYER_ID");
  if (!isPositiveInteger(value.attackSeq)) return invalid("INVALID_ATTACK_SEQUENCE");
  return {
    ok: true,
    value: { actionId: value.actionId, targetPlayerId: value.targetPlayerId, attackSeq: value.attackSeq },
  };
}

function parseCombatActionV3(value: unknown): ValidationResult<CombatActionV3> {
  if (!isRecord(value) || !hasOnlyKeys(value, COMBAT_ACTION_KEYS_V3)) return invalid("INVALID_COMBAT_ACTION");
  if (!isUuid(value.actionId)) return invalid("INVALID_COMBAT_ACTION_ID");
  if (!isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  if (!isUuid(value.targetPlayerId)) return invalid("INVALID_TARGET_PLAYER_ID");
  if (!isNonNegativeInteger(value.targetLifeSeq)) return invalid("INVALID_TARGET_LIFE_SEQUENCE");
  if (!isNonNegativeInteger(value.attackSeq)) return invalid("INVALID_ATTACK_SEQUENCE");
  return {
    ok: true,
    value: {
      actionId: value.actionId,
      lifeSeq: value.lifeSeq,
      targetPlayerId: value.targetPlayerId,
      targetLifeSeq: value.targetLifeSeq,
      attackSeq: value.attackSeq,
    },
  };
}

function parseSelfDamageAction(value: unknown): ValidationResult<SelfDamageAction> {
  if (!isRecord(value) || !hasOnlyKeys(value, SELF_DAMAGE_ACTION_KEYS)) {
    return invalid("INVALID_SELF_DAMAGE_ACTION");
  }
  if (!isUuid(value.actionId)) return invalid("INVALID_SELF_DAMAGE_ACTION_ID");
  if (!isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  if (!isNonNegativeInteger(value.damageSeq)) return invalid("INVALID_DAMAGE_SEQUENCE");
  if (!Number.isSafeInteger(value.damage) || (value.damage as number) < 1 || (value.damage as number) > 10) {
    return invalid("INVALID_DAMAGE");
  }
  if (!SELF_DAMAGE_CAUSES.has(value.cause as SelfDamageAction["cause"])) return invalid("INVALID_DAMAGE_CAUSE");
  return {
    ok: true,
    value: {
      actionId: value.actionId,
      lifeSeq: value.lifeSeq,
      damageSeq: value.damageSeq,
      damage: value.damage as number,
      cause: value.cause as SelfDamageAction["cause"],
    },
  };
}

function parseRespawnAction(value: unknown): ValidationResult<RespawnAction> {
  if (!isRecord(value) || !hasOnlyKeys(value, RESPAWN_ACTION_KEYS)) return invalid("INVALID_RESPAWN");
  if (!isUuid(value.actionId)) return invalid("INVALID_RESPAWN_ACTION_ID");
  if (!isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  return { ok: true, value: { actionId: value.actionId, lifeSeq: value.lifeSeq } };
}

function parseSyncRequestV2(value: Record<string, unknown>): ValidationResult<SyncRequestV2> {
  if (!hasOnlyKeys(value, SYNC_REQUEST_KEYS_V2)) return invalid("INVALID_BODY");
  if (!isNonNegativeInteger(value.seq)) return invalid("INVALID_SEQUENCE");
  if (!isNonNegativeInteger(value.ackRevision)) return invalid("INVALID_REVISION");
  if (!isNonNegativeInteger(value.combatAckRevision)) return invalid("INVALID_COMBAT_REVISION");
  if (typeof value.pvpEnabled !== "boolean") return invalid("INVALID_PVP_STATE");

  let pose: PlayerPose | undefined;
  if (value.pose !== undefined) {
    const parsedPose = parsePose(value.pose);
    if (!parsedPose.ok) return parsedPose;
    pose = parsedPose.value;
  }

  let actions: WorldActionV2[] | undefined;
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions) || value.actions.length > MULTIPLAYER.maxActions) {
      return invalid("INVALID_ACTIONS");
    }
    actions = [];
    const actionIds = new Set<string>();
    for (const candidate of value.actions) {
      const parsedAction = parseWorldActionV2(candidate);
      if (!parsedAction.ok) return parsedAction;
      if (actionIds.has(parsedAction.value.actionId)) return invalid("DUPLICATE_ACTION_ID");
      actionIds.add(parsedAction.value.actionId);
      actions.push(parsedAction.value);
    }
  }

  let combatActions: CombatActionV2[] | undefined;
  if (value.combatActions !== undefined) {
    if (!Array.isArray(value.combatActions) || value.combatActions.length > MULTIPLAYER.maxCombatActions) {
      return invalid("INVALID_COMBAT_ACTIONS");
    }
    combatActions = [];
    const actionIds = new Set<string>();
    const targetPlayerIds = new Set<string>();
    for (const candidate of value.combatActions) {
      const parsedAction = parseCombatActionV2(candidate);
      if (!parsedAction.ok) return parsedAction;
      if (actionIds.has(parsedAction.value.actionId)) return invalid("DUPLICATE_COMBAT_ACTION_ID");
      if (targetPlayerIds.has(parsedAction.value.targetPlayerId)) return invalid("DUPLICATE_TARGET_PLAYER_ID");
      actionIds.add(parsedAction.value.actionId);
      targetPlayerIds.add(parsedAction.value.targetPlayerId);
      combatActions.push(parsedAction.value);
    }
  }

  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.legacyProtocol,
      seq: value.seq,
      ackRevision: value.ackRevision,
      combatAckRevision: value.combatAckRevision,
      pvpEnabled: value.pvpEnabled,
      ...(pose === undefined ? {} : { pose }),
      ...(actions === undefined ? {} : { actions }),
      ...(combatActions === undefined ? {} : { combatActions }),
    },
  };
}

function parseSyncRequestV3(value: Record<string, unknown>): ValidationResult<SyncRequestV3> {
  if (!hasOnlyKeys(value, SYNC_REQUEST_KEYS_V3)) return invalid("INVALID_BODY");
  if (!isNonNegativeInteger(value.seq)) return invalid("INVALID_SEQUENCE");
  if (!isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  if (!isNonNegativeInteger(value.ackRevision)) return invalid("INVALID_REVISION");
  if (!isNonNegativeInteger(value.combatAckRevision)) return invalid("INVALID_COMBAT_REVISION");
  if (typeof value.pvpEnabled !== "boolean") return invalid("INVALID_PVP_STATE");

  let pose: PlayerPose | undefined;
  if (value.pose !== undefined) {
    const parsedPose = parsePose(value.pose);
    if (!parsedPose.ok) return parsedPose;
    pose = parsedPose.value;
  }

  let actions: WorldActionV3[] | undefined;
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions) || value.actions.length > MULTIPLAYER.maxActions) {
      return invalid("INVALID_ACTIONS");
    }
    actions = [];
    for (const candidate of value.actions) {
      const parsedAction = parseWorldActionV3(candidate);
      if (!parsedAction.ok) return parsedAction;
      actions.push(parsedAction.value);
    }
  }

  let combatActions: CombatActionV3[] | undefined;
  if (value.combatActions !== undefined) {
    if (!Array.isArray(value.combatActions) || value.combatActions.length > MULTIPLAYER.maxCombatActions) {
      return invalid("INVALID_COMBAT_ACTIONS");
    }
    combatActions = [];
    for (const candidate of value.combatActions) {
      const parsedAction = parseCombatActionV3(candidate);
      if (!parsedAction.ok) return parsedAction;
      combatActions.push(parsedAction.value);
    }
  }

  let selfDamageActions: SelfDamageAction[] | undefined;
  if (value.selfDamageActions !== undefined) {
    if (!Array.isArray(value.selfDamageActions) || value.selfDamageActions.length > MULTIPLAYER.maxSelfDamageActions) {
      return invalid("INVALID_SELF_DAMAGE_ACTIONS");
    }
    selfDamageActions = [];
    for (const candidate of value.selfDamageActions) {
      const parsedAction = parseSelfDamageAction(candidate);
      if (!parsedAction.ok) return parsedAction;
      selfDamageActions.push(parsedAction.value);
    }
  }

  let respawn: RespawnAction | undefined;
  if (value.respawn !== undefined) {
    const parsedRespawn = parseRespawnAction(value.respawn);
    if (!parsedRespawn.ok) return parsedRespawn;
    respawn = parsedRespawn.value;
  }

  const lifeBoundActions = [
    ...(actions ?? []),
    ...(combatActions ?? []),
    ...(selfDamageActions ?? []),
    ...(respawn === undefined ? [] : [respawn]),
  ];
  if (lifeBoundActions.some((action) => action.lifeSeq !== value.lifeSeq)) {
    return invalid("STALE_ACTION_LIFE");
  }
  const actionIds = lifeBoundActions.map((action) => action.actionId);
  if (new Set(actionIds).size !== actionIds.length) return invalid("DUPLICATE_ACTION_ID");

  const hasWorldMutation = (actions?.length ?? 0) > 0;
  const hasCombatMutation = (combatActions?.length ?? 0) > 0;
  const hasSelfDamageMutation = (selfDamageActions?.length ?? 0) > 0;
  if (
    respawn !== undefined &&
    (pose !== undefined || value.pvpEnabled || hasWorldMutation || hasCombatMutation || hasSelfDamageMutation)
  ) {
    return invalid("RESPAWN_NOT_EXCLUSIVE");
  }
  if (
    hasSelfDamageMutation &&
    (pose !== undefined || value.pvpEnabled || hasWorldMutation || hasCombatMutation || respawn !== undefined)
  ) {
    return invalid("SELF_DAMAGE_NOT_EXCLUSIVE");
  }

  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.protocol,
      seq: value.seq,
      lifeSeq: value.lifeSeq,
      ackRevision: value.ackRevision,
      combatAckRevision: value.combatAckRevision,
      pvpEnabled: value.pvpEnabled,
      ...(pose === undefined ? {} : { pose }),
      ...(actions === undefined ? {} : { actions }),
      ...(combatActions === undefined ? {} : { combatActions }),
      ...(selfDamageActions === undefined ? {} : { selfDamageActions }),
      ...(respawn === undefined ? {} : { respawn }),
    },
  };
}

export function parseSyncRequest(value: unknown): ValidationResult<SyncRequestV2 | SyncRequestV3> {
  if (!isRecord(value)) return invalid("INVALID_BODY");
  if (value.protocol === MULTIPLAYER.legacyProtocol) return parseSyncRequestV2(value);
  if (value.protocol === MULTIPLAYER.protocol) return parseSyncRequestV3(value);
  return invalid("PROTOCOL_MISMATCH");
}

function parseSharedRoom(value: unknown): ValidationResult<SharedRoom> {
  if (!isRecord(value) || !hasOnlyKeys(value, ROOM_KEYS) || value.id !== MULTIPLAYER.roomId) {
    return invalid("INVALID_SHARED_ROOM");
  }
  if (
    !Number.isSafeInteger(value.seed) ||
    !isNonNegativeInteger(value.epochMs) ||
    value.maxPlayers !== MULTIPLAYER.maxPlayers
  ) {
    return invalid("INVALID_SHARED_ROOM");
  }
  return {
    ok: true,
    value: {
      id: MULTIPLAYER.roomId,
      seed: value.seed as number,
      epochMs: value.epochMs,
      maxPlayers: MULTIPLAYER.maxPlayers,
    },
  };
}

function parseSelf(value: unknown): ValidationResult<{ id: string; slot: number; token: string }> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, SELF_KEYS) ||
    !isUuid(value.id) ||
    !Number.isInteger(value.slot) ||
    (value.slot as number) < 1 ||
    (value.slot as number) > MULTIPLAYER.maxPlayers ||
    !isSessionToken(value.token)
  ) {
    return invalid("INVALID_MULTIPLAYER_IDENTITY");
  }
  return { ok: true, value: { id: value.id, slot: value.slot as number, token: value.token } };
}

function parseRemotePlayerBase(
  value: unknown,
  keys: ReadonlySet<string>,
): ValidationResult<RemotePlayerV2> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys) || !isUuid(value.id)) {
    return invalid("INVALID_REMOTE_PLAYER");
  }
  if (
    !Number.isInteger(value.slot) ||
    (value.slot as number) < 1 ||
    (value.slot as number) > MULTIPLAYER.maxPlayers ||
    typeof value.name !== "string" ||
    typeof value.color !== "string" ||
    !isNonNegativeInteger(value.stateSeq) ||
    typeof value.pvpEnabled !== "boolean" ||
    typeof value.combatReady !== "boolean" ||
    !isNonNegativeInteger(value.attackSeq) ||
    !isNonNegativeInteger(value.hurtSeq) ||
    !isFiniteNumber(value.updatedAtMs)
  ) {
    return invalid("INVALID_REMOTE_PLAYER");
  }
  const pose = parsePose(value.pose);
  if (!pose.ok) return invalid("INVALID_REMOTE_PLAYER_POSE");
  return {
    ok: true,
    value: {
      id: value.id,
      slot: value.slot as number,
      name: value.name,
      color: value.color,
      pose: pose.value,
      stateSeq: value.stateSeq,
      pvpEnabled: value.pvpEnabled,
      combatReady: value.combatReady,
      attackSeq: value.attackSeq,
      hurtSeq: value.hurtSeq,
      updatedAtMs: value.updatedAtMs,
    },
  };
}

function parseRemotePlayerV2(value: unknown): ValidationResult<RemotePlayerV2> {
  return parseRemotePlayerBase(value, REMOTE_PLAYER_KEYS_V2);
}

function parseRemotePlayerV3(value: unknown): ValidationResult<RemotePlayerV3> {
  const parsed = parseRemotePlayerBase(value, REMOTE_PLAYER_KEYS_V3);
  if (!parsed.ok) return parsed;
  if (!isRecord(value) || !isHealth(value.health)) return invalid("INVALID_PLAYER_HEALTH");
  if (!isNonNegativeInteger(value.lifeSeq)) return invalid("INVALID_LIFE_SEQUENCE");
  if (!isNonNegativeInteger(value.selfDamageSeq)) return invalid("INVALID_DAMAGE_SEQUENCE");
  if (value.deathCause !== null && !DEATH_CAUSES.has(value.deathCause as DeathCause)) {
    return invalid("INVALID_DEATH_CAUSE");
  }
  if ((value.health === 0) !== (value.deathCause !== null)) return invalid("INVALID_LIFE_STATE");
  return {
    ok: true,
    value: {
      ...parsed.value,
      health: value.health,
      lifeSeq: value.lifeSeq,
      deathCause: value.deathCause as DeathCause | null,
      selfDamageSeq: value.selfDamageSeq,
    },
  };
}

function parsePlayers<T extends RemotePlayerV2>(
  value: unknown,
  parser: (candidate: unknown) => ValidationResult<T>,
): ValidationResult<T[]> {
  if (!Array.isArray(value) || value.length > MULTIPLAYER.maxPlayers) return invalid("INVALID_REMOTE_PLAYERS");
  const players: T[] = [];
  const ids = new Set<string>();
  const slots = new Set<number>();
  for (const candidate of value) {
    const parsed = parser(candidate);
    if (!parsed.ok) return parsed;
    if (ids.has(parsed.value.id) || slots.has(parsed.value.slot)) return invalid("DUPLICATE_REMOTE_PLAYER");
    ids.add(parsed.value.id);
    slots.add(parsed.value.slot);
    players.push(parsed.value);
  }
  return { ok: true, value: players };
}

function parseWorldEdit(value: unknown): ValidationResult<WorldEdit> {
  if (!isRecord(value) || !hasOnlyKeys(value, WORLD_EDIT_KEYS)) return invalid("INVALID_WORLD_EDIT");
  if (
    !isWorldCoordinate(value.x, WORLD.size) ||
    !isWorldCoordinate(value.y, WORLD.height) ||
    !isWorldCoordinate(value.z, WORLD.size) ||
    !isBlockId(value.block) ||
    !isNonNegativeInteger(value.revision) ||
    typeof value.updatedBy !== "string" ||
    !isFiniteNumber(value.updatedAtMs)
  ) {
    return invalid("INVALID_WORLD_EDIT");
  }
  return {
    ok: true,
    value: {
      x: value.x,
      y: value.y,
      z: value.z,
      block: value.block,
      revision: value.revision,
      updatedBy: value.updatedBy,
      updatedAtMs: value.updatedAtMs,
    },
  };
}

function parseWorldEdits(value: unknown): ValidationResult<WorldEdit[]> {
  if (!Array.isArray(value)) return invalid("INVALID_WORLD_EDITS");
  const edits: WorldEdit[] = [];
  for (const candidate of value) {
    const parsed = parseWorldEdit(candidate);
    if (!parsed.ok) return parsed;
    edits.push(parsed.value);
  }
  return { ok: true, value: edits };
}

function parseRejectedAction(value: unknown): ValidationResult<RejectedAction> {
  if (!isRecord(value) || !hasOnlyKeys(value, REJECTED_ACTION_KEYS) || !isUuid(value.actionId)) {
    return invalid("INVALID_REJECTED_ACTION");
  }
  if (
    !isWorldCoordinate(value.x, WORLD.size) ||
    !isWorldCoordinate(value.y, WORLD.height) ||
    !isWorldCoordinate(value.z, WORLD.size) ||
    !isBlockId(value.block) ||
    (value.reason !== undefined && !WORLD_REJECTION_REASONS.has(value.reason as NonNullable<RejectedAction["reason"]>))
  ) {
    return invalid("INVALID_REJECTED_ACTION");
  }
  return {
    ok: true,
    value: {
      actionId: value.actionId,
      x: value.x,
      y: value.y,
      z: value.z,
      block: value.block,
      ...(value.reason === undefined ? {} : { reason: value.reason as RejectedAction["reason"] }),
    },
  };
}

function parseRejectedActions(value: unknown): ValidationResult<RejectedAction[]> {
  if (!Array.isArray(value)) return invalid("INVALID_REJECTED_ACTIONS");
  const rejected: RejectedAction[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    const parsed = parseRejectedAction(candidate);
    if (!parsed.ok) return parsed;
    if (ids.has(parsed.value.actionId)) return invalid("DUPLICATE_REJECTED_ACTION_ID");
    ids.add(parsed.value.actionId);
    rejected.push(parsed.value);
  }
  return { ok: true, value: rejected };
}

function parseCombatEventBase(
  value: unknown,
  keys: ReadonlySet<string>,
): ValidationResult<CombatEventV2> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return invalid("INVALID_COMBAT_EVENT");
  if (
    !isPositiveInteger(value.revision) ||
    !isUuid(value.actionId) ||
    !isUuid(value.attackerPlayerId) ||
    value.damage !== MULTIPLAYER.combatDamage ||
    !isFiniteNumber(value.createdAtMs)
  ) {
    return invalid("INVALID_COMBAT_EVENT");
  }
  return {
    ok: true,
    value: {
      revision: value.revision,
      actionId: value.actionId,
      attackerPlayerId: value.attackerPlayerId,
      damage: MULTIPLAYER.combatDamage,
      createdAtMs: value.createdAtMs,
    },
  };
}

function parseCombatEventV2(value: unknown): ValidationResult<CombatEventV2> {
  return parseCombatEventBase(value, COMBAT_EVENT_KEYS_V2);
}

function parseCombatEventV3(value: unknown): ValidationResult<CombatEventV3> {
  const parsed = parseCombatEventBase(value, COMBAT_EVENT_KEYS_V3);
  if (!parsed.ok) return parsed;
  if (!isRecord(value) || !isNonNegativeInteger(value.targetLifeSeq) || !isHealth(value.healthAfter)) {
    return invalid("INVALID_COMBAT_EVENT_LIFE");
  }
  return {
    ok: true,
    value: { ...parsed.value, targetLifeSeq: value.targetLifeSeq, healthAfter: value.healthAfter },
  };
}

function parseCombatEvents<T extends CombatEventV2>(
  value: unknown,
  parser: (candidate: unknown) => ValidationResult<T>,
): ValidationResult<T[]> {
  if (!Array.isArray(value)) return invalid("INVALID_COMBAT_EVENTS");
  const events: T[] = [];
  const actionIds = new Set<string>();
  let previousRevision = 0;
  for (const candidate of value) {
    const parsed = parser(candidate);
    if (!parsed.ok) return parsed;
    if (parsed.value.revision <= previousRevision || actionIds.has(parsed.value.actionId)) {
      return invalid("INVALID_COMBAT_EVENT_ORDER");
    }
    previousRevision = parsed.value.revision;
    actionIds.add(parsed.value.actionId);
    events.push(parsed.value);
  }
  return { ok: true, value: events };
}

function parseUniqueActionIds(value: unknown): ValidationResult<string[]> {
  if (!Array.isArray(value) || !value.every(isUuid)) return invalid("INVALID_ACTION_IDS");
  const ids = value as string[];
  if (new Set(ids).size !== ids.length) return invalid("DUPLICATE_ACTION_ID");
  return { ok: true, value: [...ids] };
}

function parseRejectedCombatActionV2(value: unknown): ValidationResult<RejectedCombatAction> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, REJECTED_COMBAT_ACTION_KEYS) ||
    !isUuid(value.actionId) ||
    !COMBAT_REJECTION_REASONS_V2.has(value.reason as RejectedCombatAction["reason"])
  ) {
    return invalid("INVALID_REJECTED_COMBAT_ACTION");
  }
  return {
    ok: true,
    value: { actionId: value.actionId, reason: value.reason as RejectedCombatAction["reason"] },
  };
}

function parseRejectedCombatActionV3(value: unknown): ValidationResult<RejectedCombatActionV3> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, REJECTED_COMBAT_ACTION_KEYS) ||
    !isUuid(value.actionId) ||
    !COMBAT_REJECTION_REASONS_V3.has(value.reason as RejectedCombatActionV3["reason"])
  ) {
    return invalid("INVALID_REJECTED_COMBAT_ACTION");
  }
  return {
    ok: true,
    value: { actionId: value.actionId, reason: value.reason as RejectedCombatActionV3["reason"] },
  };
}

function parseRejectedCombatActions<T extends { actionId: string }>(
  value: unknown,
  parser: (candidate: unknown) => ValidationResult<T>,
): ValidationResult<T[]> {
  if (!Array.isArray(value)) return invalid("INVALID_REJECTED_COMBAT_ACTIONS");
  const rejected: T[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    const parsed = parser(candidate);
    if (!parsed.ok) return parsed;
    if (ids.has(parsed.value.actionId)) return invalid("DUPLICATE_REJECTED_COMBAT_ACTION_ID");
    ids.add(parsed.value.actionId);
    rejected.push(parsed.value);
  }
  return { ok: true, value: rejected };
}

function parseRejectedSelfDamageAction(value: unknown): ValidationResult<RejectedSelfDamageAction> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, REJECTED_SELF_DAMAGE_ACTION_KEYS) ||
    !isUuid(value.actionId) ||
    !SELF_DAMAGE_REJECTION_REASONS.has(value.reason as RejectedSelfDamageAction["reason"])
  ) {
    return invalid("INVALID_REJECTED_SELF_DAMAGE_ACTION");
  }
  return {
    ok: true,
    value: { actionId: value.actionId, reason: value.reason as RejectedSelfDamageAction["reason"] },
  };
}

function parseRejectedSelfDamageActions(value: unknown): ValidationResult<RejectedSelfDamageAction[]> {
  if (!Array.isArray(value)) return invalid("INVALID_REJECTED_SELF_DAMAGE_ACTIONS");
  const rejected: RejectedSelfDamageAction[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    const parsed = parseRejectedSelfDamageAction(candidate);
    if (!parsed.ok) return parsed;
    if (ids.has(parsed.value.actionId)) return invalid("DUPLICATE_REJECTED_SELF_DAMAGE_ACTION_ID");
    ids.add(parsed.value.actionId);
    rejected.push(parsed.value);
  }
  return { ok: true, value: rejected };
}

function parseRespawnResult(value: unknown): ValidationResult<RespawnResult | null> {
  if (value === null) return { ok: true, value: null };
  if (!isRecord(value) || !isUuid(value.actionId)) return invalid("INVALID_RESPAWN_RESULT");
  if (value.status === "accepted") {
    if (!hasOnlyKeys(value, RESPAWN_ACCEPTED_RESULT_KEYS)) return invalid("INVALID_RESPAWN_RESULT");
    return { ok: true, value: { actionId: value.actionId, status: "accepted" } };
  }
  if (
    value.status !== "rejected" ||
    !hasOnlyKeys(value, RESPAWN_REJECTED_RESULT_KEYS) ||
    !RESPAWN_REJECTION_REASONS.has(
      value.reason as Extract<RespawnResult, { status: "rejected" }>["reason"],
    )
  ) {
    return invalid("INVALID_RESPAWN_RESULT");
  }
  return {
    ok: true,
    value: {
      actionId: value.actionId,
      status: "rejected",
      reason: value.reason as Extract<RespawnResult, { status: "rejected" }>["reason"],
    },
  };
}

function hasConflictingIds(accepted: readonly string[], rejected: readonly { actionId: string }[]): boolean {
  const rejectedIds = new Set(rejected.map(({ actionId }) => actionId));
  return accepted.some((actionId) => rejectedIds.has(actionId));
}

function parseJoinResponseV2(value: Record<string, unknown>): ValidationResult<JoinResponseV2> {
  if (!hasOnlyKeys(value, JOIN_RESPONSE_KEYS)) return invalid("INVALID_JOIN_RESPONSE");
  const room = parseSharedRoom(value.room);
  if (!room.ok) return room;
  const self = parseSelf(value.self);
  if (!self.ok) return self;
  const players = parsePlayers(value.players, parseRemotePlayerV2);
  if (!players.ok) return players;
  const edits = parseWorldEdits(value.edits);
  if (!edits.ok) return edits;
  if (
    !isNonNegativeInteger(value.revision) ||
    !isFiniteNumber(value.serverTimeMs) ||
    !isFiniteNumber(value.leaseUntilMs) ||
    value.leaseMs !== MULTIPLAYER.leaseMs ||
    value.syncMs !== MULTIPLAYER.syncMs
  ) {
    return invalid("INVALID_JOIN_TIMING");
  }
  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.legacyProtocol,
      room: room.value,
      self: self.value,
      players: players.value,
      edits: edits.value,
      revision: value.revision,
      serverTimeMs: value.serverTimeMs,
      leaseUntilMs: value.leaseUntilMs,
      leaseMs: MULTIPLAYER.leaseMs,
      syncMs: MULTIPLAYER.syncMs,
    },
  };
}

function parseJoinResponseV3(value: Record<string, unknown>): ValidationResult<JoinResponseV3> {
  if (!hasOnlyKeys(value, JOIN_RESPONSE_KEYS)) return invalid("INVALID_JOIN_RESPONSE");
  const room = parseSharedRoom(value.room);
  if (!room.ok) return room;
  const self = parseSelf(value.self);
  if (!self.ok) return self;
  const players = parsePlayers(value.players, parseRemotePlayerV3);
  if (!players.ok) return players;
  const edits = parseWorldEdits(value.edits);
  if (!edits.ok) return edits;
  if (
    !isNonNegativeInteger(value.revision) ||
    !isFiniteNumber(value.serverTimeMs) ||
    !isFiniteNumber(value.leaseUntilMs) ||
    value.leaseMs !== MULTIPLAYER.leaseMs ||
    value.syncMs !== MULTIPLAYER.syncMs
  ) {
    return invalid("INVALID_JOIN_TIMING");
  }
  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.protocol,
      room: room.value,
      self: self.value,
      players: players.value,
      edits: edits.value,
      revision: value.revision,
      serverTimeMs: value.serverTimeMs,
      leaseUntilMs: value.leaseUntilMs,
      leaseMs: MULTIPLAYER.leaseMs,
      syncMs: MULTIPLAYER.syncMs,
    },
  };
}

export function parseJoinResponse(value: unknown): ValidationResult<JoinResponseV2 | JoinResponseV3> {
  if (!isRecord(value)) return invalid("INVALID_JOIN_RESPONSE");
  if (value.protocol === MULTIPLAYER.legacyProtocol) return parseJoinResponseV2(value);
  if (value.protocol === MULTIPLAYER.protocol) return parseJoinResponseV3(value);
  return invalid("PROTOCOL_MISMATCH");
}

function parseSyncResponseV2(value: Record<string, unknown>): ValidationResult<SyncResponseV2> {
  if (!hasOnlyKeys(value, SYNC_RESPONSE_KEYS_V2)) return invalid("INVALID_SYNC_RESPONSE");
  if (
    !isFiniteNumber(value.serverTimeMs) ||
    !isFiniteNumber(value.leaseUntilMs) ||
    !isNonNegativeInteger(value.revision)
  ) {
    return invalid("INVALID_SYNC_SNAPSHOT");
  }
  const players = parsePlayers(value.players, parseRemotePlayerV2);
  if (!players.ok) return players;
  const edits = parseWorldEdits(value.edits);
  if (!edits.ok) return edits;
  const acceptedActionIds = parseUniqueActionIds(value.acceptedActionIds);
  if (!acceptedActionIds.ok) return acceptedActionIds;
  const rejectedActions = parseRejectedActions(value.rejectedActions);
  if (!rejectedActions.ok) return rejectedActions;
  if (hasConflictingIds(acceptedActionIds.value, rejectedActions.value)) {
    return invalid("CONFLICTING_WORLD_ACTION_RESOLUTION");
  }
  const combatEvents = parseCombatEvents(value.combatEvents, parseCombatEventV2);
  if (!combatEvents.ok) return combatEvents;
  const acceptedCombatActionIds = parseUniqueActionIds(value.acceptedCombatActionIds);
  if (!acceptedCombatActionIds.ok) return acceptedCombatActionIds;
  const rejectedCombatActions = parseRejectedCombatActions(
    value.rejectedCombatActions,
    parseRejectedCombatActionV2,
  );
  if (!rejectedCombatActions.ok) return rejectedCombatActions;
  if (hasConflictingIds(acceptedCombatActionIds.value, rejectedCombatActions.value)) {
    return invalid("CONFLICTING_COMBAT_ACTION_RESOLUTION");
  }
  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.legacyProtocol,
      serverTimeMs: value.serverTimeMs,
      leaseUntilMs: value.leaseUntilMs,
      players: players.value,
      edits: edits.value,
      revision: value.revision,
      acceptedActionIds: acceptedActionIds.value,
      rejectedActions: rejectedActions.value,
      combatEvents: combatEvents.value,
      acceptedCombatActionIds: acceptedCombatActionIds.value,
      rejectedCombatActions: rejectedCombatActions.value,
    },
  };
}

function parseSyncResponseV3(value: Record<string, unknown>): ValidationResult<SyncResponseV3> {
  if (!hasOnlyKeys(value, SYNC_RESPONSE_KEYS_V3)) return invalid("INVALID_SYNC_RESPONSE");
  if (
    !isFiniteNumber(value.serverTimeMs) ||
    !isFiniteNumber(value.leaseUntilMs) ||
    !isNonNegativeInteger(value.revision)
  ) {
    return invalid("INVALID_SYNC_SNAPSHOT");
  }
  const players = parsePlayers(value.players, parseRemotePlayerV3);
  if (!players.ok) return players;
  const edits = parseWorldEdits(value.edits);
  if (!edits.ok) return edits;
  const acceptedActionIds = parseUniqueActionIds(value.acceptedActionIds);
  if (!acceptedActionIds.ok) return acceptedActionIds;
  const rejectedActions = parseRejectedActions(value.rejectedActions);
  if (!rejectedActions.ok) return rejectedActions;
  if (hasConflictingIds(acceptedActionIds.value, rejectedActions.value)) {
    return invalid("CONFLICTING_WORLD_ACTION_RESOLUTION");
  }
  const combatEvents = parseCombatEvents(value.combatEvents, parseCombatEventV3);
  if (!combatEvents.ok) return combatEvents;
  const acceptedCombatActionIds = parseUniqueActionIds(value.acceptedCombatActionIds);
  if (!acceptedCombatActionIds.ok) return acceptedCombatActionIds;
  const rejectedCombatActions = parseRejectedCombatActions(
    value.rejectedCombatActions,
    parseRejectedCombatActionV3,
  );
  if (!rejectedCombatActions.ok) return rejectedCombatActions;
  if (hasConflictingIds(acceptedCombatActionIds.value, rejectedCombatActions.value)) {
    return invalid("CONFLICTING_COMBAT_ACTION_RESOLUTION");
  }
  const acceptedSelfDamageActionIds = parseUniqueActionIds(value.acceptedSelfDamageActionIds);
  if (!acceptedSelfDamageActionIds.ok) return acceptedSelfDamageActionIds;
  const rejectedSelfDamageActions = parseRejectedSelfDamageActions(value.rejectedSelfDamageActions);
  if (!rejectedSelfDamageActions.ok) return rejectedSelfDamageActions;
  if (hasConflictingIds(acceptedSelfDamageActionIds.value, rejectedSelfDamageActions.value)) {
    return invalid("CONFLICTING_SELF_DAMAGE_ACTION_RESOLUTION");
  }
  const respawnResult = parseRespawnResult(value.respawnResult);
  if (!respawnResult.ok) return respawnResult;

  const resolutionIds = [
    ...acceptedActionIds.value,
    ...rejectedActions.value.map(({ actionId }) => actionId),
    ...acceptedCombatActionIds.value,
    ...rejectedCombatActions.value.map(({ actionId }) => actionId),
    ...acceptedSelfDamageActionIds.value,
    ...rejectedSelfDamageActions.value.map(({ actionId }) => actionId),
    ...(respawnResult.value === null ? [] : [respawnResult.value.actionId]),
  ];
  if (new Set(resolutionIds).size !== resolutionIds.length) return invalid("DUPLICATE_ACTION_ID");

  return {
    ok: true,
    value: {
      protocol: MULTIPLAYER.protocol,
      serverTimeMs: value.serverTimeMs,
      leaseUntilMs: value.leaseUntilMs,
      players: players.value,
      edits: edits.value,
      revision: value.revision,
      acceptedActionIds: acceptedActionIds.value,
      rejectedActions: rejectedActions.value,
      combatEvents: combatEvents.value,
      acceptedCombatActionIds: acceptedCombatActionIds.value,
      rejectedCombatActions: rejectedCombatActions.value,
      acceptedSelfDamageActionIds: acceptedSelfDamageActionIds.value,
      rejectedSelfDamageActions: rejectedSelfDamageActions.value,
      respawnResult: respawnResult.value,
    },
  };
}

export function parseSyncResponse(value: unknown): ValidationResult<SyncResponseV2 | SyncResponseV3> {
  if (!isRecord(value)) return invalid("INVALID_SYNC_RESPONSE");
  if (value.protocol === MULTIPLAYER.legacyProtocol) return parseSyncResponseV2(value);
  if (value.protocol === MULTIPLAYER.protocol) return parseSyncResponseV3(value);
  return invalid("PROTOCOL_MISMATCH");
}
