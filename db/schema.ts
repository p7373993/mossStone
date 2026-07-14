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
  ackRevision: integer("ack_revision").notNull().default(0),
  pvpEnabled: integer("pvp_enabled", { mode: "boolean" }).notNull().default(false),
  combatAckRevision: integer("combat_ack_revision").notNull().default(0),
  combatDeliveredRevision: integer("combat_delivered_revision").notNull().default(0),
  combatPoseTrusted: integer("combat_pose_trusted", { mode: "boolean" }).notNull().default(false),
  combatVerticalVelocity: real("combat_vertical_velocity").notNull().default(0),
  combatPoseUpdatedAtMs: integer("combat_pose_updated_at_ms").notNull().default(0),
  lastAttackAtMs: integer("last_attack_at_ms").notNull().default(0),
  lastAttackActionId: text("last_attack_action_id"),
  attackSeq: integer("attack_seq").notNull().default(0),
  hurtSeq: integer("hurt_seq").notNull().default(0),
  leaseUntilMs: integer("lease_until_ms").notNull().default(0),
  updatedAtMs: integer("updated_at_ms").notNull().default(0),
}, (table) => [
  primaryKey({ name: "room_slots_room_id_slot_pk", columns: [table.roomId, table.slot] }),
  uniqueIndex("room_slots_token_hash_unique").on(table.tokenHash),
  check("room_slots_slot_check", sql`${table.slot} BETWEEN 1 AND 10`),
]);

export const worldEvents = sqliteTable("world_events", {
  revision: integer("revision").primaryKey({ autoIncrement: true }),
  actionId: text("action_id").notNull(),
  roomId: text("room_id").notNull().references(() => rooms.id, { onDelete: "cascade" }),
  playerId: text("player_id").notNull(),
  tokenHash: text("token_hash"),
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
  createdAtMs: integer("created_at_ms").notNull(),
}, (table) => [
  index("combat_events_target_revision_idx").on(table.targetPlayerId, table.revision),
  index("combat_events_room_created_at_idx").on(table.roomId, table.createdAtMs),
  check("combat_events_damage_check", sql`${table.damage} = 2`),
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
