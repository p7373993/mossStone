import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import {
  MULTIPLAYER,
  parseJoinRequest,
  parseJoinResponse,
  parsePose,
  parseSyncRequest,
  parseSyncResponse,
  type WorldAction,
  type WorldActionV2,
} from "../../app/game/multiplayer/contracts";
import * as databaseSchema from "../../db/schema";

const { roomSlots, rooms, worldBlocks, worldEvents } = databaseSchema;

const VALID_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TARGET_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const THIRD_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const FOURTH_UUID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const VALID_TOKEN = "A".repeat(43);

const action: WorldActionV2 = {
  actionId: VALID_UUID,
  kind: "break",
  x: 1,
  y: 2,
  z: 3,
  expectedBlock: 1,
  block: 0,
};

const combatAction = {
  actionId: VALID_UUID,
  targetPlayerId: TARGET_UUID,
  attackSeq: 1,
};

const playerV2 = {
  id: VALID_UUID,
  slot: 1,
  name: "Moss",
  color: "#7ea66b",
  pose: { x: 1.5, y: 2, z: 3.5, yaw: 0, pitch: 0 },
  stateSeq: 4,
  pvpEnabled: false,
  combatReady: true,
  attackSeq: 2,
  hurtSeq: 1,
  updatedAtMs: 1_000,
};

const playerV3 = {
  ...playerV2,
  health: 10,
  lifeSeq: 0,
  deathCause: null,
  selfDamageSeq: 0,
};

const joinResponseV2 = {
  protocol: 2,
  room: { id: "main", seed: 1, epochMs: 0, maxPlayers: 10 },
  self: { id: VALID_UUID, slot: 1, token: VALID_TOKEN },
  players: [playerV2],
  edits: [],
  revision: 0,
  serverTimeMs: 1_000,
  leaseUntilMs: 21_000,
  leaseMs: 20_000,
  syncMs: 1_250,
};

const joinResponseV3 = {
  ...joinResponseV2,
  protocol: 3,
  players: [playerV3],
};

const syncResponseV2 = {
  protocol: 2,
  serverTimeMs: 1_000,
  leaseUntilMs: 21_000,
  players: [playerV2],
  edits: [],
  revision: 0,
  acceptedActionIds: [],
  rejectedActions: [],
  combatEvents: [],
  acceptedCombatActionIds: [],
  rejectedCombatActions: [],
};

const syncResponseV3 = {
  ...syncResponseV2,
  protocol: 3,
  players: [playerV3],
  combatEvents: [{
    revision: 1,
    actionId: THIRD_UUID,
    attackerPlayerId: TARGET_UUID,
    damage: 2,
    createdAtMs: 1_000,
    targetLifeSeq: 0,
    healthAfter: 8,
  }],
  acceptedSelfDamageActionIds: [],
  rejectedSelfDamageActions: [],
  respawnResult: null,
};

function parseResponseContract(
  name: "parseJoinResponse" | "parseSyncResponse",
  value: unknown,
): ReturnType<typeof parseJoinResponse> | ReturnType<typeof parseSyncResponse> {
  return name === "parseJoinResponse" ? parseJoinResponse(value) : parseSyncResponse(value);
}

function syncRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: 2,
    seq: 0,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: false,
    ...overrides,
  };
}

function syncRequestV3(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: 3,
    seq: 0,
    lifeSeq: 0,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: false,
    ...overrides,
  };
}

test("locks the shared-room multiplayer constants", () => {
  assert.equal(MULTIPLAYER.protocol, 3);
  assert.equal(MULTIPLAYER.legacyProtocol, 2);
  assert.equal(MULTIPLAYER.roomId, "main");
  assert.equal(MULTIPLAYER.maxPlayers, 10);
  assert.equal(MULTIPLAYER.leaseMs, 20_000);
  assert.equal(MULTIPLAYER.syncMs, 1_250);
  assert.equal(MULTIPLAYER.retryMs, 5_000);
  assert.equal(MULTIPLAYER.maxActions, 1);
  assert.equal(MULTIPLAYER.actionDedupeMs, 300_000);
  assert.equal(MULTIPLAYER.maxWorldEdits, 4_096);
  assert.equal(MULTIPLAYER.combatRange, 3.2);
  assert.equal(MULTIPLAYER.combatDamage, 2);
  assert.equal(MULTIPLAYER.combatCooldownMs, 750);
  assert.equal(MULTIPLAYER.combatEventTtlMs, 300_000);
  assert.equal(MULTIPLAYER.maxCombatActions, 1);
  assert.equal(Object.isFrozen(MULTIPLAYER), true);
});

test("accepts the versioned join and sync request contracts", () => {
  assert.equal(parseJoinRequest({ protocol: 2 }).ok, true);
  assert.deepEqual(parseJoinRequest({ protocol: 3 }), {
    ok: true,
    value: { protocol: 3 },
  });
  assert.equal(parseSyncRequest(syncRequest({ seq: 2, actions: [], combatActions: [] })).ok, true);
  assert.equal(parseSyncRequest(syncRequest({
    seq: 2,
    ackRevision: 0,
    pose: { x: 1.5, y: 2, z: 3.5, yaw: 0, pitch: 0 },
    actions: [action],
  })).ok, true);
  assert.equal(parseSyncRequest(syncRequest({
    seq: 3,
    ackRevision: 0,
    actions: [{ ...action, expectedBlock: 9, block: 0 }],
  })).ok, true);
  assert.equal(parseSyncRequest(syncRequest({
    seq: 4,
    ackRevision: 0,
    actions: [{ ...action, kind: "place", expectedBlock: 0, block: 9 }],
  })).ok, true);
  assert.deepEqual(parseSyncRequest(syncRequestV3({ seq: 5 })), {
    ok: true,
    value: syncRequestV3({ seq: 5 }),
  });
});

test("makes the unversioned world action alias canonical to protocol 3", () => {
  const canonicalAction: WorldAction = { ...action, lifeSeq: 3 };
  assert.equal(parseSyncRequest(syncRequestV3({ lifeSeq: 3, actions: [canonicalAction] })).ok, true);

  const contractsSource = readFileSync(
    new URL("../../app/game/multiplayer/contracts.ts", import.meta.url),
    "utf8",
  );
  assert.match(contractsSource, /export type WorldActionBase = \{/);
  assert.match(contractsSource, /export type WorldActionV2 = WorldActionBase;/);
  assert.match(contractsSource, /export type WorldActionV3 = WorldActionBase & \{/);
  assert.match(contractsSource, /export type WorldAction = WorldActionV3;/);
  assert.match(contractsSource, /actions\?: WorldActionV2\[\];/);
});

test("binds every protocol 3 mutation to its immutable creation life", () => {
  const worldAction = { ...action, lifeSeq: 4 };
  const combatActionV3 = {
    actionId: TARGET_UUID,
    lifeSeq: 4,
    targetPlayerId: THIRD_UUID,
    targetLifeSeq: 7,
    attackSeq: 0,
  };
  const selfDamageAction = {
    actionId: FOURTH_UUID,
    lifeSeq: 4,
    damageSeq: 0,
    damage: 1,
    cause: "fall",
  };

  assert.equal(parseSyncRequest(syncRequestV3({ lifeSeq: 4, actions: [worldAction] })).ok, true);
  assert.equal(parseSyncRequest(syncRequestV3({ lifeSeq: 4, combatActions: [combatActionV3] })).ok, true);
  assert.equal(parseSyncRequest(syncRequestV3({
    lifeSeq: 4,
    selfDamageActions: [selfDamageAction],
  })).ok, true);

  for (const mutation of [
    { actions: [{ ...worldAction, lifeSeq: 3 }] },
    { combatActions: [{ ...combatActionV3, lifeSeq: 3 }] },
    { selfDamageActions: [{ ...selfDamageAction, lifeSeq: 3 }] },
  ]) {
    assert.deepEqual(parseSyncRequest(syncRequestV3({ lifeSeq: 4, ...mutation })), {
      ok: false,
      error: "STALE_ACTION_LIFE",
    });
  }
});

test("makes self damage an exclusive single-action protocol 3 transaction", () => {
  const selfDamageAction = {
    actionId: VALID_UUID,
    lifeSeq: 2,
    damageSeq: 3,
    damage: 10,
    cause: "danger",
  };
  const valid = syncRequestV3({ lifeSeq: 2, selfDamageActions: [selfDamageAction] });
  assert.equal(parseSyncRequest(valid).ok, true);

  const conflicts = [
    { pose: playerV2.pose },
    { pvpEnabled: true },
    { actions: [{ ...action, lifeSeq: 2 }] },
    {
      combatActions: [{
        ...combatAction,
        lifeSeq: 2,
        targetLifeSeq: 0,
      }],
    },
    { respawn: { actionId: TARGET_UUID, lifeSeq: 2 } },
  ];
  for (const conflict of conflicts) {
    assert.equal(parseSyncRequest({ ...valid, ...conflict }).ok, false);
  }
  assert.equal(parseSyncRequest(syncRequestV3({
    lifeSeq: 2,
    selfDamageActions: [selfDamageAction, { ...selfDamageAction, actionId: TARGET_UUID }],
  })).ok, false);
});

test("makes respawn exclusive and requires PvP off", () => {
  const respawn = { actionId: VALID_UUID, lifeSeq: 5 };
  const valid = syncRequestV3({ lifeSeq: 5, respawn });
  assert.equal(parseSyncRequest(valid).ok, true);

  const conflicts = [
    { pvpEnabled: true },
    { pose: playerV2.pose },
    { actions: [{ ...action, lifeSeq: 5 }] },
    {
      combatActions: [{
        ...combatAction,
        lifeSeq: 5,
        targetLifeSeq: 0,
      }],
    },
    {
      selfDamageActions: [{
        actionId: TARGET_UUID,
        lifeSeq: 5,
        damageSeq: 1,
        damage: 1,
        cause: "void",
      }],
    },
  ];
  for (const conflict of conflicts) {
    assert.equal(parseSyncRequest({ ...valid, ...conflict }).ok, false);
  }
  assert.deepEqual(parseSyncRequest(syncRequestV3({
    lifeSeq: 5,
    respawn: { ...respawn, lifeSeq: 4 },
  })), {
    ok: false,
    error: "STALE_ACTION_LIFE",
  });
});

test("rejects forged health fields and out-of-bounds protocol 3 life data", () => {
  const validCombat = {
    ...combatAction,
    lifeSeq: 0,
    targetLifeSeq: 0,
  };
  const validSelfDamage = {
    actionId: TARGET_UUID,
    lifeSeq: 0,
    damageSeq: 0,
    damage: 1,
    cause: "exhaustion",
  };
  const forged = [
    syncRequestV3({ health: 10 }),
    syncRequestV3({ deathCause: null }),
    syncRequestV3({ actions: [{ ...action, lifeSeq: 0, health: 10 }] }),
    syncRequestV3({ combatActions: [{ ...validCombat, damage: 2 }] }),
    syncRequestV3({ combatActions: [{ ...validCombat, healthAfter: 8 }] }),
    syncRequestV3({ selfDamageActions: [{ ...validSelfDamage, healthAfter: 9 }] }),
    syncRequestV3({ respawn: { actionId: VALID_UUID, lifeSeq: 0, health: 10 } }),
  ];
  for (const request of forged) assert.equal(parseSyncRequest(request).ok, false);

  for (const lifeSeq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseSyncRequest(syncRequestV3({ lifeSeq })).ok, false);
  }
  for (const attackSeq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseSyncRequest(syncRequestV3({
      combatActions: [{ ...validCombat, attackSeq }],
    })).ok, false);
  }
  for (const damageSeq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseSyncRequest(syncRequestV3({
      selfDamageActions: [{ ...validSelfDamage, damageSeq }],
    })).ok, false);
  }
  for (const damage of [0, 11, 1.5]) {
    assert.equal(parseSyncRequest(syncRequestV3({
      selfDamageActions: [{ ...validSelfDamage, damage }],
    })).ok, false);
  }
  assert.equal(parseSyncRequest(syncRequestV3({
    combatActions: [{ ...validCombat, targetLifeSeq: -1 }],
  })).ok, false);
  assert.equal(parseSyncRequest(syncRequestV3({
    selfDamageActions: [{ ...validSelfDamage, cause: "pvp" }],
  })).ok, false);
});

test("accepts the strict protocol 2 combat request contract", () => {
  assert.deepEqual(parseSyncRequest({
    protocol: 2,
    seq: 4,
    ackRevision: 3,
    combatAckRevision: 7,
    pvpEnabled: true,
    combatActions: [combatAction],
  }), {
    ok: true,
    value: {
      protocol: 2,
      seq: 4,
      ackRevision: 3,
      combatAckRevision: 7,
      pvpEnabled: true,
      combatActions: [combatAction],
    },
  });
});

test("parses protocol 2 responses without changing their exact wire shape", () => {
  assert.deepEqual(parseResponseContract("parseJoinResponse", joinResponseV2), {
    ok: true,
    value: joinResponseV2,
  });
  assert.deepEqual(parseResponseContract("parseSyncResponse", syncResponseV2), {
    ok: true,
    value: syncResponseV2,
  });

  assert.equal(parseResponseContract("parseJoinResponse", {
    ...joinResponseV2,
    players: [{ ...playerV2, health: 10 }],
  }).ok, false);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV2,
    acceptedSelfDamageActionIds: [],
  }).ok, false);
});

test("strictly parses protocol 3 join life snapshots", () => {
  assert.deepEqual(parseResponseContract("parseJoinResponse", joinResponseV3), {
    ok: true,
    value: joinResponseV3,
  });

  const invalidPlayers = [
    { ...playerV3, health: -1 },
    { ...playerV3, health: 11 },
    { ...playerV3, health: 1.5 },
    { ...playerV3, lifeSeq: -1 },
    { ...playerV3, selfDamageSeq: Number.MAX_SAFE_INTEGER + 1 },
    { ...playerV3, deathCause: "lava" },
    { ...playerV3, health: 10, deathCause: "fall" },
    { ...playerV3, health: 0, deathCause: null },
    Object.fromEntries(Object.entries(playerV3).filter(([key]) => key !== "health")),
    { ...playerV3, unknown: true },
  ];
  for (const player of invalidPlayers) {
    assert.equal(parseResponseContract("parseJoinResponse", {
      ...joinResponseV3,
      players: [player],
    }).ok, false);
  }

  assert.equal(parseResponseContract("parseJoinResponse", {
    ...joinResponseV3,
    players: [playerV3, { ...playerV3, slot: 2 }],
  }).ok, false);
  assert.equal(parseResponseContract("parseJoinResponse", {
    ...joinResponseV3,
    players: [playerV3, { ...playerV3, id: TARGET_UUID }],
  }).ok, false);
});

test("strictly parses protocol 3 sync health results and exact unions", () => {
  assert.deepEqual(parseResponseContract("parseSyncResponse", syncResponseV3), {
    ok: true,
    value: syncResponseV3,
  });
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    rejectedCombatActions: [{ actionId: VALID_UUID, reason: "STALE_LIFE" }],
  }).ok, true);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    rejectedCombatActions: [{ actionId: VALID_UUID, reason: "TARGET_DEAD" }],
  }).ok, true);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    acceptedSelfDamageActionIds: [VALID_UUID],
  }).ok, true);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    rejectedSelfDamageActions: [{ actionId: VALID_UUID, reason: "SEQUENCE" }],
  }).ok, true);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    respawnResult: { actionId: VALID_UUID, status: "accepted" },
  }).ok, true);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    respawnResult: { actionId: VALID_UUID, status: "rejected", reason: "STALE_LIFE" },
  }).ok, true);

  const invalid = [
    { ...syncResponseV3, unknown: true },
    {
      ...syncResponseV3,
      combatEvents: [{ ...syncResponseV3.combatEvents[0], targetLifeSeq: -1 }],
    },
    {
      ...syncResponseV3,
      combatEvents: [{ ...syncResponseV3.combatEvents[0], healthAfter: 11 }],
    },
    {
      ...syncResponseV3,
      combatEvents: [{
        ...syncResponseV3.combatEvents[0],
        healthAfter: 8,
        healthBefore: 10,
      }],
    },
    {
      ...syncResponseV3,
      acceptedSelfDamageActionIds: [VALID_UUID, VALID_UUID],
    },
    {
      ...syncResponseV3,
      acceptedSelfDamageActionIds: [VALID_UUID],
      rejectedSelfDamageActions: [{ actionId: VALID_UUID, reason: "DEAD" }],
    },
    {
      ...syncResponseV3,
      rejectedSelfDamageActions: [{ actionId: VALID_UUID, reason: "INVALID" }],
    },
    {
      ...syncResponseV3,
      rejectedSelfDamageActions: [{ actionId: VALID_UUID, reason: "DEAD", health: 0 }],
    },
    {
      ...syncResponseV3,
      respawnResult: { actionId: VALID_UUID, status: "accepted", reason: "ALIVE" },
    },
    {
      ...syncResponseV3,
      respawnResult: { actionId: VALID_UUID, status: "rejected" },
    },
    {
      ...syncResponseV3,
      respawnResult: { actionId: VALID_UUID, status: "rejected", reason: "DEAD" },
    },
  ];
  for (const response of invalid) {
    assert.equal(parseResponseContract("parseSyncResponse", response).ok, false);
  }
});

test("rejects duplicate and conflicting protocol 3 response IDs", () => {
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    acceptedCombatActionIds: [VALID_UUID, VALID_UUID],
  }).ok, false);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    acceptedCombatActionIds: [VALID_UUID],
    rejectedCombatActions: [{ actionId: VALID_UUID, reason: "TARGET_DEAD" }],
  }).ok, false);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    acceptedSelfDamageActionIds: [VALID_UUID],
    respawnResult: { actionId: VALID_UUID, status: "accepted" },
  }).ok, false);
  assert.equal(parseResponseContract("parseSyncResponse", {
    ...syncResponseV3,
    combatEvents: [
      syncResponseV3.combatEvents[0],
      { ...syncResponseV3.combatEvents[0], revision: 2 },
    ],
  }).ok, false);
});

test("rejects malformed and mismatched request envelopes", () => {
  for (const body of [null, undefined, [], "body", 1]) {
    assert.equal(parseJoinRequest(body).ok, false);
    assert.equal(parseSyncRequest(body).ok, false);
  }

  assert.equal(parseJoinRequest({ protocol: 1 }).ok, false);
  assert.equal(parseJoinRequest({ protocol: 2, sessionToken: "not-a-token" }).ok, false);
  assert.equal(parseSyncRequest({ protocol: 1 }).ok, false);
  assert.equal(parseSyncRequest({ protocol: 2, seq: 2, ackRevision: 0 }).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ seq: -1 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ seq: 1.5 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ ackRevision: -1 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ ackRevision: 0.5 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ combatAckRevision: -1 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ combatAckRevision: 0.5 })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ pvpEnabled: "true" })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({ unknown: true })).ok, false);
});

test("rejects malformed, duplicate and excessive combat actions", () => {
  const invalidCombatActions = [
    { actionId: VALID_UUID, targetPlayerId: TARGET_UUID },
    { ...combatAction, attackSeq: 0 },
    { ...combatAction, attackSeq: -1 },
    { ...combatAction, attackSeq: 1.5 },
    { ...combatAction, attackSeq: Number.MAX_SAFE_INTEGER + 1 },
    { ...combatAction, actionId: "not-a-uuid" },
    { ...combatAction, targetPlayerId: "not-a-player-id" },
    { ...combatAction, unknown: true },
  ];

  for (const invalidCombatAction of invalidCombatActions) {
    assert.equal(parseSyncRequest(syncRequest({ combatActions: [invalidCombatAction] })).ok, false);
  }

  assert.equal(parseSyncRequest(syncRequest({
    combatActions: [combatAction, combatAction],
  })).ok, false);
  assert.equal(parseSyncRequest(syncRequest({
    combatActions: [
      combatAction,
      { actionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", targetPlayerId: TARGET_UUID, attackSeq: 2 },
    ],
  })).ok, false);
});

test("rejects non-finite, out-of-world and out-of-angle poses", () => {
  const invalidPoses = [
    { x: Number.NaN, y: 2, z: 3, yaw: 0, pitch: 0 },
    { x: 96, y: 2, z: 3, yaw: 0, pitch: 0 },
    { x: 1, y: -0.01, z: 3, yaw: 0, pitch: 0 },
    { x: 1, y: 2, z: -1, yaw: 0, pitch: 0 },
    { x: 1, y: 2, z: 3, yaw: Math.PI + 0.01, pitch: 0 },
    { x: 1, y: 2, z: 3, yaw: 0, pitch: Math.PI / 2 + 0.01 },
  ];

  for (const pose of invalidPoses) assert.equal(parsePose(pose).ok, false);
});

test("rejects invalid or excessive world actions", () => {
  assert.equal(parseSyncRequest(syncRequest({
    seq: 0,
    ackRevision: 0,
    actions: [action, { ...action, actionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }],
  })).ok, false);

  const invalidActions = [
    { ...action, actionId: "not-a-uuid" },
    { ...action, x: 1.5 },
    { ...action, y: 48 },
    { ...action, expectedBlock: 99 },
    { ...action, block: -1 },
    { ...action, kind: "paint" },
  ];

  for (const invalidAction of invalidActions) {
    assert.equal(parseSyncRequest(syncRequest({
      seq: 0,
      ackRevision: 0,
      actions: [invalidAction],
    })).ok, false);
  }
});

test("enforces authoritative break and place action shapes", () => {
  const validPlace = {
    ...action,
    actionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    kind: "place" as const,
    expectedBlock: 0 as const,
    block: 9 as const,
  };
  assert.equal(parseSyncRequest(syncRequest({ seq: 1, actions: [action] })).ok, true);
  assert.equal(parseSyncRequest(syncRequest({ seq: 2, actions: [validPlace] })).ok, true);

  const forgedActions = [
    { ...action, block: 2 },
    { ...action, expectedBlock: 0 },
    { ...validPlace, expectedBlock: 6 },
    { ...validPlace, block: 6 },
    { ...validPlace, block: 0 },
  ];
  for (const forged of forgedActions) {
    const parsed = parseSyncRequest(syncRequest({ seq: 3, actions: [forged] }));
    assert.deepEqual(parsed, { ok: false, error: "INVALID_ACTION_SHAPE" });
  }
});

test("defines the five D1 shared-room tables and required indexes", () => {
  assert.equal("combatEvents" in databaseSchema, true);
  const combatEvents = databaseSchema.combatEvents;
  const configs = [rooms, roomSlots, worldEvents, worldBlocks, combatEvents].map(getTableConfig);
  assert.deepEqual(configs.map((config) => config.name), ["rooms", "room_slots", "world_events", "world_blocks", "combat_events"]);
  assert.deepEqual(configs.map((config) => config.columns.map((column) => column.name)), [
    ["id", "seed", "epoch_ms", "max_players"],
    ["room_id", "slot", "player_id", "token_hash", "color", "x", "y", "z", "yaw", "pitch", "state_seq", "health", "life_seq", "death_cause", "self_damage_seq", "last_self_damage_action_id", "last_self_damage_life_seq", "last_self_damage_amount", "last_self_damage_cause", "last_respawn_action_id", "ack_revision", "pvp_enabled", "combat_ack_revision", "combat_delivered_revision", "combat_pose_trusted", "combat_vertical_velocity", "combat_pose_updated_at_ms", "last_attack_at_ms", "last_attack_action_id", "last_attack_attacker_life_seq", "last_attack_target_player_id", "last_attack_target_life_seq", "attack_seq", "hurt_seq", "lease_until_ms", "updated_at_ms"],
    ["revision", "action_id", "room_id", "player_id", "token_hash", "life_seq", "x", "y", "z", "previous_block", "block", "created_at_ms"],
    ["room_id", "x", "y", "z", "block", "revision", "updated_by", "updated_at_ms"],
    ["revision", "action_id", "room_id", "attacker_player_id", "target_player_id", "damage", "attack_seq", "attacker_life_seq", "target_life_seq", "health_before", "health_after", "created_at_ms"],
  ]);

  const indexNames = configs.flatMap((config) => config.indexes.map((index) => index.config.name));
  assert.deepEqual(indexNames.sort(), [
    "combat_events_room_created_at_idx",
    "combat_events_target_revision_idx",
    "room_slots_token_hash_unique",
    "world_blocks_room_revision_idx",
    "world_events_action_id_unique",
    "world_events_room_created_at_idx",
  ]);
  assert.equal(getTableConfig(rooms).checks.length, 1);
  assert.deepEqual(getTableConfig(roomSlots).checks.map((item) => item.name).sort(), [
    "room_slots_death_state_check",
    "room_slots_health_check",
    "room_slots_last_attack_attacker_life_seq_check",
    "room_slots_last_attack_target_life_seq_check",
    "room_slots_life_seq_check",
    "room_slots_self_damage_seq_check",
    "room_slots_slot_check",
  ]);
  assert.equal(getTableConfig(roomSlots).primaryKeys.length, 1);
  assert.equal(getTableConfig(worldBlocks).primaryKeys.length, 1);
  assert.deepEqual(getTableConfig(combatEvents).checks.map((item) => item.name).sort(), [
    "combat_events_attack_seq_check",
    "combat_events_attacker_life_seq_check",
    "combat_events_damage_check",
    "combat_events_health_after_check",
    "combat_events_health_before_check",
    "combat_events_health_transition_check",
    "combat_events_target_life_seq_check",
  ]);
  assert.equal(getTableConfig(combatEvents).foreignKeys.length, 1);
  assert.equal(getTableConfig(combatEvents).columns.find((column) => column.name === "action_id")?.isUnique, true);
});

test("binds D1 hosting and seeds the canonical room migration", () => {
  const hosting = JSON.parse(readFileSync(new URL("../../.openai/hosting.json", import.meta.url), "utf8"));
  assert.deepEqual(hosting, {
    project_id: "appgprj_6a509b68f7448191bd3704895031d9b2",
    d1: "DB",
    r2: null,
  });

  const drizzleDirectory = fileURLToPath(new URL("../../drizzle/", import.meta.url));
  const migrationSql = readdirSync(drizzleDirectory)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => readFileSync(`${drizzleDirectory}/${file}`, "utf8"))
    .join("\n");
  assert.match(migrationSql, /INSERT INTO `rooms` \(`id`, `seed`, `epoch_ms`, `max_players`\)/);
  assert.match(migrationSql, /'main', 1836020595, 0, 10/);
  assert.match(migrationSql, /`ack_revision` integer DEFAULT 0 NOT NULL/);
  assert.match(migrationSql, /ALTER TABLE `world_events` ADD `token_hash` text/);
  assert.match(migrationSql, /UPDATE `world_events` SET `token_hash` =\s*\(\s*SELECT `token_hash` FROM `room_slots`/);
  assert.match(migrationSql, /CREATE INDEX `world_events_room_created_at_idx` ON `world_events` \(`room_id`,`created_at_ms`\)/);
  const combatMigrationSql = readFileSync(`${drizzleDirectory}/0003_combat_stance.sql`, "utf8");
  const deliveryMigrationSql = readFileSync(
    `${drizzleDirectory}/0004_combat_delivery_high_water.sql`,
    "utf8",
  ).trim();
  const trustMigrationSql = readFileSync(
    `${drizzleDirectory}/0005_combat_pose_trust.sql`,
    "utf8",
  ).trim();
  const motionMigrationSql = readFileSync(
    `${drizzleDirectory}/0006_combat_pose_motion.sql`,
    "utf8",
  ).trim();
  const lifeMigrationSql = readFileSync(
    `${drizzleDirectory}/0007_canonical_multiplayer_life.sql`,
    "utf8",
  );
  const lifeSnapshot = JSON.parse(readFileSync(
    `${drizzleDirectory}/meta/0007_snapshot.json`,
    "utf8",
  )) as { tables: Record<string, { columns: Record<string, unknown> }> };
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `pvp_enabled` integer DEFAULT false NOT NULL/);
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `combat_ack_revision` integer DEFAULT 0 NOT NULL/);
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `last_attack_at_ms` integer DEFAULT 0 NOT NULL/);
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `last_attack_action_id` text/);
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `attack_seq` integer DEFAULT 0 NOT NULL/);
  assert.match(combatMigrationSql, /ALTER TABLE `room_slots` ADD `hurt_seq` integer DEFAULT 0 NOT NULL/);
  assert.match(combatMigrationSql, /CREATE TABLE `combat_events`/);
  assert.match(combatMigrationSql, /CONSTRAINT "combat_events_damage_check" CHECK\("combat_events"\."damage" = 2\)/);
  assert.match(combatMigrationSql, /CREATE UNIQUE INDEX `combat_events_action_id_unique` ON `combat_events` \(`action_id`\)/);
  assert.match(combatMigrationSql, /CREATE INDEX `combat_events_target_revision_idx` ON `combat_events` \(`target_player_id`,`revision`\)/);
  assert.match(combatMigrationSql, /CREATE INDEX `combat_events_room_created_at_idx` ON `combat_events` \(`room_id`,`created_at_ms`\)/);
  assert.match(combatMigrationSql, /CREATE TRIGGER `combat_events_increment_target_hurt_seq`/);
  assert.match(combatMigrationSql, /AFTER INSERT ON `combat_events`/);
  assert.match(combatMigrationSql, /SET `hurt_seq` = `hurt_seq` \+ 1/);
  assert.match(combatMigrationSql, /`player_id` = NEW\.`target_player_id`/);
  assert.match(combatMigrationSql, /`lease_until_ms` > NEW\.`created_at_ms`/);
  assert.equal(
    deliveryMigrationSql,
    "ALTER TABLE `room_slots` ADD `combat_delivered_revision` integer DEFAULT 0 NOT NULL;",
  );
  assert.equal(
    trustMigrationSql,
    "ALTER TABLE `room_slots` ADD `combat_pose_trusted` integer DEFAULT false NOT NULL;",
  );
  assert.match(motionMigrationSql, /ALTER TABLE `room_slots` ADD `combat_vertical_velocity` real DEFAULT 0 NOT NULL/);
  assert.match(motionMigrationSql, /ALTER TABLE `room_slots` ADD `combat_pose_updated_at_ms` integer DEFAULT 0 NOT NULL/);
  assert.match(lifeMigrationSql, /DROP TRIGGER IF EXISTS `combat_events_increment_target_hurt_seq`/);
  assert.match(lifeMigrationSql, /CREATE TABLE `__new_room_slots`/);
  assert.match(lifeMigrationSql, /`health` integer DEFAULT 10 NOT NULL/);
  assert.match(lifeMigrationSql, /`last_self_damage_life_seq` integer/);
  assert.match(lifeMigrationSql, /`last_self_damage_amount` integer/);
  assert.match(lifeMigrationSql, /`last_self_damage_cause` text/);
  assert.match(lifeMigrationSql, /`last_attack_attacker_life_seq` integer/);
  assert.match(
    lifeMigrationSql,
    /`state_seq`, 10, 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, `ack_revision`, false/,
  );
  assert.match(lifeMigrationSql, /ALTER TABLE `world_events` ADD `life_seq` integer/);
  assert.match(lifeMigrationSql, /ALTER TABLE `combat_events` ADD `target_life_seq` integer DEFAULT 0 NOT NULL/);
  assert.match(lifeMigrationSql, /`combat_ack_revision`, `combat_delivered_revision`, false/);
  assert.match(lifeMigrationSql, /CREATE TRIGGER `combat_events_apply_authoritative_life`/);
  assert.match(lifeMigrationSql, /`health` = NEW\.`health_after`/);
  assert.match(lifeMigrationSql, /`attack_seq` = NEW\.`attack_seq`/);
  assert.match(lifeMigrationSql, /`last_attack_attacker_life_seq` = NEW\.`attacker_life_seq`/);
  assert.match(
    lifeMigrationSql,
    /SET `attack_seq` = NEW\.`attack_seq`[\s\S]+AND NEW\.`attack_seq` > 0[\s\S]+AND `attack_seq` = NEW\.`attack_seq` - 1/,
  );
  assert.deepEqual(
    [
      "last_self_damage_life_seq",
      "last_self_damage_amount",
      "last_self_damage_cause",
    ].map((column) => column in lifeSnapshot.tables.room_slots!.columns),
    [true, true, true],
  );
  assert.equal("life_seq" in lifeSnapshot.tables.world_events!.columns, true);
  assert.equal("last_attack_attacker_life_seq" in lifeSnapshot.tables.room_slots!.columns, true);
  for (let slot = 1; slot <= 10; slot += 1) {
    assert.match(migrationSql, new RegExp(`\\('main', ${slot}\\)`));
  }
});
