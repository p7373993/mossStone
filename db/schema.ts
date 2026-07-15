import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const rooms = sqliteTable("rooms", {
  id: text("id").primaryKey(),
  seed: integer("seed").notNull(),
  epochMs: integer("epoch_ms").notNull(),
  maxPlayers: integer("max_players").notNull(),
}, (table) => [
  check("rooms_max_players_check", sql`${table.maxPlayers} = 10`),
]);

export const roomSlots = sqliteTable("room_slots", {
  roomId: text("room_id").notNull().references(() => rooms.id, { onDelete: "cascade" }),
  slot: integer("slot").notNull(),
  playerId: text("player_id"),
  tokenHash: text("token_hash"),
  color: text("color"),
  x: real("x").notNull().default(0),
  y: real("y").notNull().default(0),
  z: real("z").notNull().default(0),
  yaw: real("yaw").notNull().default(0),
  pitch: real("pitch").notNull().default(0),
  stateSeq: integer("state_seq").notNull().default(0),
  health: integer("health").notNull().default(10),
  lifeSeq: integer("life_seq").notNull().default(0),
  deathCause: text("death_cause"),
  selfDamageSeq: integer("self_damage_seq").notNull().default(0),
  lastSelfDamageActionId: text("last_self_damage_action_id"),
  lastSelfDamageLifeSeq: integer("last_self_damage_life_seq"),
  lastSelfDamageAmount: integer("last_self_damage_amount"),
  lastSelfDamageCause: text("last_self_damage_cause"),
  lastRespawnActionId: text("last_respawn_action_id"),
  ackRevision: integer("ack_revision").notNull().default(0),
  pvpEnabled: integer("pvp_enabled", { mode: "boolean" }).notNull().default(false),
  combatAckRevision: integer("combat_ack_revision").notNull().default(0),
  combatDeliveredRevision: integer("combat_delivered_revision").notNull().default(0),
  combatPoseTrusted: integer("combat_pose_trusted", { mode: "boolean" }).notNull().default(false),
  combatVerticalVelocity: real("combat_vertical_velocity").notNull().default(0),
  combatPoseUpdatedAtMs: integer("combat_pose_updated_at_ms").notNull().default(0),
  lastAttackAtMs: integer("last_attack_at_ms").notNull().default(0),
  lastAttackActionId: text("last_attack_action_id"),
  lastAttackAttackerLifeSeq: integer("last_attack_attacker_life_seq"),
  lastAttackTargetPlayerId: text("last_attack_target_player_id"),
  lastAttackTargetLifeSeq: integer("last_attack_target_life_seq"),
  attackSeq: integer("attack_seq").notNull().default(0),
  hurtSeq: integer("hurt_seq").notNull().default(0),
  leaseUntilMs: integer("lease_until_ms").notNull().default(0),
  updatedAtMs: integer("updated_at_ms").notNull().default(0),
}, (table) => [
  primaryKey({ name: "room_slots_room_id_slot_pk", columns: [table.roomId, table.slot] }),
  uniqueIndex("room_slots_token_hash_unique").on(table.tokenHash),
  check("room_slots_slot_check", sql`${table.slot} BETWEEN 1 AND 10`),
  check("room_slots_health_check", sql`${table.health} BETWEEN 0 AND 10`),
  check("room_slots_life_seq_check", sql`${table.lifeSeq} >= 0`),
  check("room_slots_death_state_check", sql`(
    ${table.health} = 0
      AND ${table.deathCause} IS NOT NULL
      AND ${table.deathCause} IN ('fall', 'void', 'exhaustion', 'danger', 'pvp')
    ) OR (
      ${table.health} > 0 AND ${table.deathCause} IS NULL
    )`),
  check("room_slots_self_damage_seq_check", sql`${table.selfDamageSeq} >= 0`),
  check("room_slots_last_attack_attacker_life_seq_check", sql`
    ${table.lastAttackAttackerLifeSeq} IS NULL OR ${table.lastAttackAttackerLifeSeq} >= 0
  `),
  check("room_slots_last_attack_target_life_seq_check", sql`
    ${table.lastAttackTargetLifeSeq} IS NULL OR ${table.lastAttackTargetLifeSeq} >= 0
  `),
]);

export const worldEvents = sqliteTable("world_events", {
  revision: integer("revision").primaryKey({ autoIncrement: true }),
  actionId: text("action_id").notNull(),
  roomId: text("room_id").notNull().references(() => rooms.id, { onDelete: "cascade" }),
  playerId: text("player_id").notNull(),
  tokenHash: text("token_hash"),
  lifeSeq: integer("life_seq"),
  x: integer("x").notNull(),
  y: integer("y").notNull(),
  z: integer("z").notNull(),
  previousBlock: integer("previous_block").notNull(),
  block: integer("block").notNull(),
  createdAtMs: integer("created_at_ms").notNull(),
}, (table) => [
  uniqueIndex("world_events_action_id_unique").on(table.actionId),
  index("world_events_room_created_at_idx").on(table.roomId, table.createdAtMs),
]);

export const combatEvents = sqliteTable("combat_events", {
  revision: integer("revision").primaryKey({ autoIncrement: true }),
  actionId: text("action_id").notNull().unique(),
  roomId: text("room_id").notNull().references(() => rooms.id, { onDelete: "cascade" }),
  attackerPlayerId: text("attacker_player_id").notNull(),
  targetPlayerId: text("target_player_id").notNull(),
  damage: integer("damage").notNull(),
  attackSeq: integer("attack_seq").notNull().default(0),
  attackerLifeSeq: integer("attacker_life_seq").notNull().default(0),
  targetLifeSeq: integer("target_life_seq").notNull().default(0),
  healthBefore: integer("health_before").notNull().default(0),
  healthAfter: integer("health_after").notNull().default(0),
  createdAtMs: integer("created_at_ms").notNull(),
}, (table) => [
  index("combat_events_target_revision_idx").on(table.targetPlayerId, table.revision),
  index("combat_events_room_created_at_idx").on(table.roomId, table.createdAtMs),
  check("combat_events_damage_check", sql`${table.damage} = 2`),
  check("combat_events_attack_seq_check", sql`${table.attackSeq} >= 0`),
  check("combat_events_attacker_life_seq_check", sql`${table.attackerLifeSeq} >= 0`),
  check("combat_events_target_life_seq_check", sql`${table.targetLifeSeq} >= 0`),
  check("combat_events_health_before_check", sql`${table.healthBefore} BETWEEN 0 AND 10`),
  check("combat_events_health_after_check", sql`${table.healthAfter} BETWEEN 0 AND 10`),
  check("combat_events_health_transition_check", sql`${table.healthAfter} <= ${table.healthBefore}`),
]);

export const worldBlocks = sqliteTable("world_blocks", {
  roomId: text("room_id").notNull().references(() => rooms.id, { onDelete: "cascade" }),
  x: integer("x").notNull(),
  y: integer("y").notNull(),
  z: integer("z").notNull(),
  block: integer("block").notNull(),
  revision: integer("revision").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
}, (table) => [
  primaryKey({ name: "world_blocks_room_position_pk", columns: [table.roomId, table.x, table.y, table.z] }),
  index("world_blocks_room_revision_idx").on(table.roomId, table.revision),
]);
