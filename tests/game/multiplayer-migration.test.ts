import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const drizzleDirectory = fileURLToPath(new URL("../../drizzle/", import.meta.url));

function migrationFiles(): string[] {
  return readdirSync(drizzleDirectory).filter((file) => file.endsWith(".sql")).sort();
}

async function applyMigration(db: D1Database, migrationFile: string): Promise<void> {
  const migration = readFileSync(`${drizzleDirectory}/${migrationFile}`, "utf8");
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) await db.prepare(statement).run();
  }
}

async function applyThrough(db: D1Database, finalPrefix: string): Promise<void> {
  const selected = migrationFiles().filter((file) => file.slice(0, 4) <= finalPrefix);
  assert.ok(selected.some((file) => file.startsWith(finalPrefix)), `missing ${finalPrefix} migration`);
  for (const migrationFile of selected) await applyMigration(db, migrationFile);
}

async function createD1(t: test.TestContext): Promise<D1Database> {
  const miniflare = new Miniflare({
    compatibilityDate: "2026-05-22",
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: crypto.randomUUID() },
  });
  t.after(() => miniflare.dispose());
  return await miniflare.getD1Database("DB") as unknown as D1Database;
}

test("0007 upgrades legacy slots and events without losing ownership or high-water state", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  await applyThrough(db, "0006");

  await db.batch([
    db.prepare(`
      UPDATE room_slots
      SET player_id = 'active-player', token_hash = 'active-token', color = '#123456',
        x = 12.5, y = 33, z = 44.5, yaw = 1.25, pitch = -0.5,
        state_seq = 21, ack_revision = 17, pvp_enabled = 1,
        combat_ack_revision = 12, combat_delivered_revision = 13,
        combat_pose_trusted = 1, combat_vertical_velocity = -3.5,
        combat_pose_updated_at_ms = 111, last_attack_at_ms = 222,
        last_attack_action_id = 'previous-attack', attack_seq = 7, hurt_seq = 4,
        lease_until_ms = 5000, updated_at_ms = 444
      WHERE room_id = 'main' AND slot = 1
    `),
    db.prepare(`
      UPDATE room_slots
      SET player_id = 'expired-player', token_hash = 'expired-token', color = '#654321',
        state_seq = 31, ack_revision = 27, pvp_enabled = 1,
        combat_ack_revision = 22, combat_delivered_revision = 23,
        combat_pose_trusted = 1, last_attack_at_ms = 322,
        last_attack_action_id = 'expired-attack', attack_seq = 9, hurt_seq = 6,
        lease_until_ms = 0, updated_at_ms = 544
      WHERE room_id = 'main' AND slot = 2
    `),
    db.prepare(`
      UPDATE room_slots
      SET pvp_enabled = 1, combat_pose_trusted = 1,
        state_seq = 41, ack_revision = 37, combat_ack_revision = 32,
        combat_delivered_revision = 33, attack_seq = 11, hurt_seq = 8
      WHERE room_id = 'main' AND slot = 3
    `),
    db.prepare(`
      UPDATE room_slots
      SET player_id = 'negative-seq-player', token_hash = 'negative-seq-token',
        last_attack_at_ms = 123, last_attack_action_id = 'negative-seq-receipt',
        attack_seq = -1, lease_until_ms = 5000
      WHERE room_id = 'main' AND slot = 4
    `),
    db.prepare(`
      INSERT INTO world_events
        (action_id, room_id, player_id, token_hash, x, y, z, previous_block, block, created_at_ms)
      VALUES ('legacy-world-action', 'main', 'active-player', 'active-token', 4, 5, 6, 1, 2, 333)
    `),
    db.prepare(`
      INSERT INTO world_blocks
        (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
      VALUES ('main', 4, 5, 6, 2, 44, 'active-player', 333)
    `),
    db.prepare(`
      INSERT INTO combat_events
        (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
      VALUES ('legacy-combat-action', 'main', 'expired-player', 'active-player', 2, 777)
    `),
    db.prepare(`
      INSERT INTO combat_events
        (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
      VALUES ('deleted-legacy-combat-action', 'main', 'expired-player', 'active-player', 2, 778)
    `),
    db.prepare("DELETE FROM combat_events WHERE action_id = 'deleted-legacy-combat-action'"),
  ]);

  assert.deepEqual(await db.prepare(`
    SELECT seq FROM sqlite_sequence WHERE name = 'combat_events'
  `).first(), { seq: 2 });

  const migration0007 = migrationFiles().find((file) => file.startsWith("0007_"));
  assert.ok(migration0007, "missing 0007 migration");
  await applyMigration(db, migration0007);

  assert.deepEqual(await db.prepare(`
    SELECT seq FROM sqlite_sequence WHERE name = 'combat_events'
  `).first(), { seq: 2 });
  await db.prepare(`
    INSERT INTO combat_events
      (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
    VALUES ('post-migration-legacy-shape', 'main', 'negative-seq-player', 'active-player', 2, 779)
  `).run();
  assert.deepEqual(await db.prepare(`
    SELECT revision, attack_seq, health_before, health_after
    FROM combat_events WHERE action_id = 'post-migration-legacy-shape'
  `).first(), { revision: 3, attack_seq: 0, health_before: 0, health_after: 0 });
  assert.deepEqual(await db.prepare(`
    SELECT attack_seq, last_attack_at_ms, last_attack_action_id,
      last_attack_attacker_life_seq, last_attack_target_player_id, last_attack_target_life_seq
    FROM room_slots WHERE player_id = 'negative-seq-player'
  `).first(), {
    attack_seq: -1,
    last_attack_at_ms: 123,
    last_attack_action_id: "negative-seq-receipt",
    last_attack_attacker_life_seq: null,
    last_attack_target_player_id: null,
    last_attack_target_life_seq: null,
  });

  const active = await db.prepare(`
    SELECT player_id, token_hash, color, x, y, z, yaw, pitch,
      state_seq, ack_revision, combat_ack_revision, combat_delivered_revision,
      last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq,
      lease_until_ms, updated_at_ms, pvp_enabled, combat_pose_trusted,
      health, life_seq, death_cause, self_damage_seq,
      last_self_damage_action_id, last_self_damage_life_seq,
      last_self_damage_amount, last_self_damage_cause, last_respawn_action_id,
      last_attack_attacker_life_seq, last_attack_target_player_id, last_attack_target_life_seq
    FROM room_slots WHERE room_id = 'main' AND slot = 1
  `).first<Record<string, unknown>>();
  assert.deepEqual(active, {
    player_id: "active-player",
    token_hash: "active-token",
    color: "#123456",
    x: 12.5,
    y: 33,
    z: 44.5,
    yaw: 1.25,
    pitch: -0.5,
    state_seq: 21,
    ack_revision: 17,
    combat_ack_revision: 12,
    combat_delivered_revision: 13,
    last_attack_at_ms: 222,
    last_attack_action_id: "previous-attack",
    attack_seq: 7,
    hurt_seq: 6,
    lease_until_ms: 5000,
    updated_at_ms: 444,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
    health: 10,
    life_seq: 0,
    death_cause: null,
    self_damage_seq: 0,
    last_self_damage_action_id: null,
    last_self_damage_life_seq: null,
    last_self_damage_amount: null,
    last_self_damage_cause: null,
    last_respawn_action_id: null,
    last_attack_attacker_life_seq: null,
    last_attack_target_player_id: null,
    last_attack_target_life_seq: null,
  });

  const expired = await db.prepare(`
    SELECT player_id, token_hash, state_seq, ack_revision,
      combat_ack_revision, combat_delivered_revision, attack_seq, hurt_seq,
      lease_until_ms, pvp_enabled, combat_pose_trusted, health, life_seq
    FROM room_slots WHERE room_id = 'main' AND slot = 2
  `).first<Record<string, unknown>>();
  assert.deepEqual(expired, {
    player_id: "expired-player",
    token_hash: "expired-token",
    state_seq: 31,
    ack_revision: 27,
    combat_ack_revision: 22,
    combat_delivered_revision: 23,
    attack_seq: 9,
    hurt_seq: 6,
    lease_until_ms: 0,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
    health: 10,
    life_seq: 0,
  });

  const empty = await db.prepare(`
    SELECT player_id, token_hash, state_seq, ack_revision,
      combat_ack_revision, combat_delivered_revision, attack_seq, hurt_seq,
      pvp_enabled, combat_pose_trusted, health, life_seq
    FROM room_slots WHERE room_id = 'main' AND slot = 3
  `).first<Record<string, unknown>>();
  assert.deepEqual(empty, {
    player_id: null,
    token_hash: null,
    state_seq: 41,
    ack_revision: 37,
    combat_ack_revision: 32,
    combat_delivered_revision: 33,
    attack_seq: 11,
    hurt_seq: 8,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
    health: 10,
    life_seq: 0,
  });

  assert.deepEqual(await db.prepare(`
    SELECT action_id, token_hash, life_seq FROM world_events WHERE action_id = 'legacy-world-action'
  `).first(), { action_id: "legacy-world-action", token_hash: "active-token", life_seq: null });
  assert.deepEqual(await db.prepare(`
    SELECT revision, block, updated_by FROM world_blocks
    WHERE room_id = 'main' AND x = 4 AND y = 5 AND z = 6
  `).first(), { revision: 44, block: 2, updated_by: "active-player" });
  assert.deepEqual(await db.prepare(`
    SELECT action_id, attack_seq, attacker_life_seq, target_life_seq,
      health_before, health_after
    FROM combat_events WHERE action_id = 'legacy-combat-action'
  `).first(), {
    action_id: "legacy-combat-action",
    attack_seq: 0,
    attacker_life_seq: 0,
    target_life_seq: 0,
    health_before: 0,
    health_after: 0,
  });

  await assert.rejects(
    db.prepare("UPDATE room_slots SET health = 11 WHERE room_id = 'main' AND slot = 1").run(),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    db.prepare("UPDATE room_slots SET health = 0 WHERE room_id = 'main' AND slot = 1").run(),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    db.prepare("UPDATE room_slots SET death_cause = 'lava' WHERE room_id = 'main' AND slot = 1").run(),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    db.prepare("UPDATE room_slots SET life_seq = -1 WHERE room_id = 'main' AND slot = 1").run(),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    db.prepare(`
      UPDATE room_slots SET last_attack_attacker_life_seq = -1
      WHERE room_id = 'main' AND slot = 1
    `).run(),
    /CHECK constraint failed/,
  );

  const triggers = await db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND tbl_name = 'combat_events'
    ORDER BY name
  `).all<{ name: string; sql: string }>();
  assert.deepEqual(triggers.results.map((row) => row.name), ["combat_events_apply_authoritative_life"]);
  assert.match(triggers.results[0]?.sql ?? "", /UPDATE `room_slots`[\s\S]+NEW\.`target_player_id`/);
  assert.match(triggers.results[0]?.sql ?? "", /UPDATE `room_slots`[\s\S]+NEW\.`attacker_player_id`/);
});

test("0007 fresh schema applies nonlethal and lethal combat state exactly once", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  await applyThrough(db, "0007");

  assert.deepEqual(await db.prepare(`
    SELECT health, life_seq, death_cause, self_damage_seq,
      last_self_damage_action_id, last_self_damage_life_seq,
      last_self_damage_amount, last_self_damage_cause, last_respawn_action_id,
      last_attack_attacker_life_seq, last_attack_target_player_id, last_attack_target_life_seq,
      pvp_enabled, combat_pose_trusted
    FROM room_slots WHERE room_id = 'main' AND slot = 10
  `).first(), {
    health: 10,
    life_seq: 0,
    death_cause: null,
    self_damage_seq: 0,
    last_self_damage_action_id: null,
    last_self_damage_life_seq: null,
    last_self_damage_amount: null,
    last_self_damage_cause: null,
    last_respawn_action_id: null,
    last_attack_attacker_life_seq: null,
    last_attack_target_player_id: null,
    last_attack_target_life_seq: null,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
  });

  await db.batch([
    db.prepare(`
      UPDATE room_slots
      SET player_id = 'attacker', token_hash = 'attacker-token', health = 10,
        life_seq = 2, attack_seq = 5, hurt_seq = 3,
        pvp_enabled = 1, combat_pose_trusted = 1,
        combat_vertical_velocity = -4, lease_until_ms = 9000
      WHERE room_id = 'main' AND slot = 1
    `),
    db.prepare(`
      UPDATE room_slots
      SET player_id = 'target', token_hash = 'target-token', health = 10,
        life_seq = 4, attack_seq = 1, hurt_seq = 8,
        pvp_enabled = 1, combat_pose_trusted = 1,
        combat_vertical_velocity = -6, lease_until_ms = 9000
      WHERE room_id = 'main' AND slot = 2
    `),
  ]);

  await db.prepare(`
    INSERT INTO combat_events
      (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after)
    VALUES ('nonlethal', 'main', 'attacker', 'target', 2, 1000, 6, 2, 4, 10, 8)
  `).run();

  assert.deepEqual(await db.prepare(`
    SELECT health, life_seq, death_cause, hurt_seq, pvp_enabled,
      combat_pose_trusted, combat_vertical_velocity
    FROM room_slots WHERE player_id = 'target'
  `).first(), {
    health: 8,
    life_seq: 4,
    death_cause: null,
    hurt_seq: 9,
    pvp_enabled: 1,
    combat_pose_trusted: 1,
    combat_vertical_velocity: -6,
  });
  assert.deepEqual(await db.prepare(`
    SELECT attack_seq, last_attack_at_ms, last_attack_action_id,
      last_attack_attacker_life_seq, last_attack_target_player_id, last_attack_target_life_seq
    FROM room_slots WHERE player_id = 'attacker'
  `).first(), {
    attack_seq: 6,
    last_attack_at_ms: 1000,
    last_attack_action_id: "nonlethal",
    last_attack_attacker_life_seq: 2,
    last_attack_target_player_id: "target",
    last_attack_target_life_seq: 4,
  });

  await db.prepare(`
    UPDATE room_slots
    SET health = 2, pvp_enabled = 1, combat_pose_trusted = 1,
      combat_vertical_velocity = -9
    WHERE player_id = 'target'
  `).run();
  await db.prepare(`
    INSERT INTO combat_events
      (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after)
    VALUES ('lethal', 'main', 'attacker', 'target', 2, 2000, 7, 2, 4, 2, 0)
  `).run();

  assert.deepEqual(await db.prepare(`
    SELECT health, life_seq, death_cause, hurt_seq, pvp_enabled,
      combat_pose_trusted, combat_vertical_velocity
    FROM room_slots WHERE player_id = 'target'
  `).first(), {
    health: 0,
    life_seq: 5,
    death_cause: "pvp",
    hurt_seq: 10,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
    combat_vertical_velocity: 0,
  });
  assert.deepEqual(await db.prepare(`
    SELECT attack_seq, last_attack_at_ms, last_attack_action_id,
      last_attack_attacker_life_seq, last_attack_target_player_id, last_attack_target_life_seq
    FROM room_slots WHERE player_id = 'attacker'
  `).first(), {
    attack_seq: 7,
    last_attack_at_ms: 2000,
    last_attack_action_id: "lethal",
    last_attack_attacker_life_seq: 2,
    last_attack_target_player_id: "target",
    last_attack_target_life_seq: 4,
  });

  await db.prepare(`
    INSERT INTO combat_events
      (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after)
    VALUES ('stale', 'main', 'attacker', 'target', 2, 3000, 8, 99, 99, 10, 8)
  `).run();
  assert.deepEqual(await db.prepare(`
    SELECT attack_seq, last_attack_action_id FROM room_slots WHERE player_id = 'attacker'
  `).first(), { attack_seq: 7, last_attack_action_id: "lethal" });
  assert.deepEqual(await db.prepare(`
    SELECT health, life_seq, hurt_seq FROM room_slots WHERE player_id = 'target'
  `).first(), { health: 0, life_seq: 5, hurt_seq: 10 });

  await assert.rejects(db.prepare(`
    INSERT INTO combat_events
      (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after)
    VALUES ('invalid-health', 'main', 'attacker', 'target', 2, 4000, 8, 2, 5, 8, 9)
  `).run(), /CHECK constraint failed/);
});
