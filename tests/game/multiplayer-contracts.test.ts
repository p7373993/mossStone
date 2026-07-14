import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import {
  MULTIPLAYER,
  parseJoinRequest,
  parsePose,
  parseSyncRequest,
  type WorldAction,
} from "../../app/game/multiplayer/contracts";
import * as databaseSchema from "../../db/schema";

const { roomSlots, rooms, worldBlocks, worldEvents } = databaseSchema;

const VALID_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TARGET_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const action: WorldAction = {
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

test("locks the shared-room multiplayer constants", () => {
  assert.equal(MULTIPLAYER.protocol, 2);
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
    ["room_id", "slot", "player_id", "token_hash", "color", "x", "y", "z", "yaw", "pitch", "state_seq", "ack_revision", "pvp_enabled", "combat_ack_revision", "combat_delivered_revision", "combat_pose_trusted", "combat_vertical_velocity", "combat_pose_updated_at_ms", "last_attack_at_ms", "last_attack_action_id", "attack_seq", "hurt_seq", "lease_until_ms", "updated_at_ms"],
    ["revision", "action_id", "room_id", "player_id", "token_hash", "x", "y", "z", "previous_block", "block", "created_at_ms"],
    ["room_id", "x", "y", "z", "block", "revision", "updated_by", "updated_at_ms"],
    ["revision", "action_id", "room_id", "attacker_player_id", "target_player_id", "damage", "created_at_ms"],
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
  assert.equal(getTableConfig(roomSlots).checks.length, 1);
  assert.equal(getTableConfig(roomSlots).primaryKeys.length, 1);
  assert.equal(getTableConfig(worldBlocks).primaryKeys.length, 1);
  assert.equal(getTableConfig(combatEvents).checks.length, 1);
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
  for (let slot = 1; slot <= 10; slot += 1) {
    assert.match(migrationSql, new RegExp(`\\('main', ${slot}\\)`));
  }
});
