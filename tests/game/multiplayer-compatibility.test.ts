import assert from "node:assert/strict";
import test from "node:test";
import { MULTIPLAYER } from "../../app/game/multiplayer/contracts";
import { BLOCK } from "../../app/game/types";
import { handleMultiplayerRequest } from "../../worker/multiplayer";
import {
  atTime,
  createD1,
  joinV2,
  jsonRequest,
  syncV2,
} from "./multiplayer-worker-harness";

const JOIN_KEYS = [
  "edits",
  "leaseMs",
  "leaseUntilMs",
  "players",
  "protocol",
  "revision",
  "room",
  "self",
  "serverTimeMs",
  "syncMs",
];
const SYNC_KEYS = [
  "acceptedActionIds",
  "acceptedCombatActionIds",
  "combatEvents",
  "edits",
  "leaseUntilMs",
  "players",
  "protocol",
  "rejectedActions",
  "rejectedCombatActions",
  "revision",
  "serverTimeMs",
];
const PLAYER_KEYS = [
  "attackSeq",
  "color",
  "combatReady",
  "hurtSeq",
  "id",
  "name",
  "pose",
  "pvpEnabled",
  "slot",
  "stateSeq",
  "updatedAtMs",
];
const COMBAT_EVENT_KEYS = ["actionId", "attackerPlayerId", "createdAtMs", "damage", "revision"];

test("protocol 2 renews, reads and ACKs with its exact historical response shape", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_100_000_000_000;
  const joined = await atTime(now, () => joinV2(db));
  assert.equal(joined.response.status, 200);
  assert.equal(joined.body.protocol, MULTIPLAYER.legacyProtocol);
  assert.deepEqual(Object.keys(joined.body).sort(), JOIN_KEYS);
  assert.deepEqual(Object.keys(joined.body.players[0]!).sort(), PLAYER_KEYS);

  await db.batch([
    db.prepare(`
      INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
      VALUES (?, 1, 2, 3, ?, 7, ?, ?)
    `).bind(MULTIPLAYER.roomId, BLOCK.DIRT, joined.body.self.id, now),
    db.prepare(`
      INSERT INTO combat_events (
        action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms,
        attack_seq, attacker_life_seq, target_life_seq, health_before, health_after
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0)
    `).bind(
      "20000000-0000-4000-8000-000000000001",
      MULTIPLAYER.roomId,
      crypto.randomUUID(),
      joined.body.self.id,
      MULTIPLAYER.combatDamage,
      now,
    ),
  ]);

  const delivered = await atTime(now + 1_000, () => syncV2(db, joined.body.self.token, {
    seq: 1,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: false,
  }));
  assert.equal(delivered.response.status, 200);
  assert.equal(delivered.body.protocol, MULTIPLAYER.legacyProtocol);
  assert.deepEqual(Object.keys(delivered.body).sort(), SYNC_KEYS);
  assert.deepEqual(Object.keys(delivered.body.players[0]!).sort(), PLAYER_KEYS);
  assert.deepEqual(delivered.body.edits.map(({ revision }) => revision), [7]);
  assert.equal(delivered.body.combatEvents.length, 1);
  assert.deepEqual(Object.keys(delivered.body.combatEvents[0]!).sort(), COMBAT_EVENT_KEYS);

  await atTime(now + 2_000, () => syncV2(db, joined.body.self.token, {
    seq: 2,
    ackRevision: 999,
    combatAckRevision: 999,
    pvpEnabled: false,
  }));
  const acknowledgements = await db.prepare(`
    SELECT ack_revision, combat_ack_revision, combat_delivered_revision, lease_until_ms
    FROM room_slots WHERE player_id = ?
  `).bind(joined.body.self.id).first<{
    ack_revision: number;
    combat_ack_revision: number;
    combat_delivered_revision: number;
    lease_until_ms: number;
  }>();
  assert.deepEqual({
    world: acknowledgements?.ack_revision,
    combat: acknowledgements?.combat_ack_revision,
    delivered: acknowledgements?.combat_delivered_revision,
  }, { world: 7, combat: 1, delivered: 1 });
  assert.ok((acknowledgements?.lease_until_ms ?? 0) > now + MULTIPLAYER.leaseMs);
});

test("protocol 2 fails closed for pose, PvP, world and combat mutations", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_100_100_000_000;
  const player = (await atTime(now, () => joinV2(db))).body;
  const before = await db.prepare(`
    SELECT x, y, z, state_seq, pvp_enabled FROM room_slots WHERE player_id = ?
  `).bind(player.self.id).first<Record<string, number>>();
  const mutationBodies = [
    {
      seq: 1,
      ackRevision: 0,
      combatAckRevision: 0,
      pvpEnabled: false,
      pose: { x: 2, y: 30, z: 2, yaw: 0, pitch: 0 },
    },
    { seq: 1, ackRevision: 0, combatAckRevision: 0, pvpEnabled: true },
    {
      seq: 1,
      ackRevision: 0,
      combatAckRevision: 0,
      pvpEnabled: false,
      actions: [{
        actionId: "20000000-0000-4000-8000-000000000002",
        kind: "place",
        x: 1,
        y: 30,
        z: 1,
        expectedBlock: BLOCK.AIR,
        block: BLOCK.DIRT,
      }],
    },
    {
      seq: 1,
      ackRevision: 0,
      combatAckRevision: 0,
      pvpEnabled: false,
      combatActions: [{
        actionId: "20000000-0000-4000-8000-000000000003",
        targetPlayerId: crypto.randomUUID(),
        attackSeq: 1,
      }],
    },
  ];

  for (const body of mutationBodies) {
    const response = await atTime(now + 1_000, () => handleMultiplayerRequest(jsonRequest(
      "/api/multiplayer/sync",
      { protocol: MULTIPLAYER.legacyProtocol, ...body },
      player.self.token,
    ), db));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: "LEGACY_MUTATION_DISABLED" });
  }
  const after = await db.prepare(`
    SELECT x, y, z, state_seq, pvp_enabled FROM room_slots WHERE player_id = ?
  `).bind(player.self.id).first<Record<string, number>>();
  assert.deepEqual(after, before);
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM world_events")
    .first<{ count: number }>().then((row) => row?.count), 0);
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events")
    .first<{ count: number }>().then((row) => row?.count), 0);
});

test("protocol 2 reconnect hides but preserves protocol 3 canonical life state", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_100_200_000_000;
  const joined = (await atTime(now, () => joinV2(db))).body;
  await db.prepare(`
    UPDATE room_slots
    SET health = 0, life_seq = 1, death_cause = 'danger', self_damage_seq = 3,
      last_self_damage_action_id = ?
    WHERE player_id = ?
  `).bind("20000000-0000-4000-8000-000000000004", joined.self.id).run();

  const resumed = (await atTime(now + 1_000, () => joinV2(db, joined.self.token))).body;
  assert.equal(resumed.self.id, joined.self.id);
  assert.deepEqual(Object.keys(resumed.players[0]!).sort(), PLAYER_KEYS);
  assert.equal("health" in resumed.players[0]!, false);
  const canonical = await db.prepare(`
    SELECT health, life_seq, death_cause, self_damage_seq, last_self_damage_action_id
    FROM room_slots WHERE player_id = ?
  `).bind(joined.self.id).first();
  assert.deepEqual(canonical, {
    health: 0,
    life_seq: 1,
    death_cause: "danger",
    self_damage_seq: 3,
    last_self_damage_action_id: "20000000-0000-4000-8000-000000000004",
  });
});
