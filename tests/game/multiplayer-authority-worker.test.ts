import assert from "node:assert/strict";
import test from "node:test";
import {
  MULTIPLAYER,
  type CombatAction,
  type JoinResponse,
  type RemotePlayer,
  type SelfDamageAction,
  type SyncResponse,
  type WorldAction,
} from "../../app/game/multiplayer/contracts";
import { BLOCK } from "../../app/game/types";
import {
  atTime,
  canonicalSpawnPose,
  canonicalTerrain,
  createD1,
  interleavedSyncDatabase,
  join,
  jsonRequest,
  makeAsyncBarrier,
  pauseBeforeMatchingBatch,
  sync,
} from "./multiplayer-worker-harness";
import { handleMultiplayerRequest } from "../../worker/multiplayer";

type CanonicalSlot = {
  player_id: string;
  token_hash: string;
  x: number;
  y: number;
  z: number;
  state_seq: number;
  health: number;
  life_seq: number;
  death_cause: string | null;
  self_damage_seq: number;
  last_self_damage_action_id: string | null;
  last_self_damage_life_seq: number | null;
  last_self_damage_amount: number | null;
  last_self_damage_cause: string | null;
  last_respawn_action_id: string | null;
  ack_revision: number;
  pvp_enabled: number;
  combat_ack_revision: number;
  combat_delivered_revision: number;
  combat_pose_trusted: number;
  last_attack_action_id: string | null;
  last_attack_attacker_life_seq: number | null;
  last_attack_target_player_id: string | null;
  last_attack_target_life_seq: number | null;
  attack_seq: number;
  hurt_seq: number;
  lease_until_ms: number;
};

const ACTION_IDS = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002",
  "10000000-0000-4000-8000-000000000003",
  "10000000-0000-4000-8000-000000000004",
  "10000000-0000-4000-8000-000000000005",
  "10000000-0000-4000-8000-000000000006",
  "10000000-0000-4000-8000-000000000007",
  "10000000-0000-4000-8000-000000000008",
  "10000000-0000-4000-8000-000000000009",
  "10000000-0000-4000-8000-00000000000a",
  "10000000-0000-4000-8000-00000000000b",
  "10000000-0000-4000-8000-00000000000c",
  "10000000-0000-4000-8000-00000000000d",
  "10000000-0000-4000-8000-00000000000e",
  "10000000-0000-4000-8000-00000000000f",
] as const;

function remotePlayer(snapshot: JoinResponse | SyncResponse, playerId: string): RemotePlayer {
  const player = snapshot.players.find(({ id }) => id === playerId);
  assert.ok(player, `missing player ${playerId}`);
  return player;
}

async function canonicalSlot(db: D1Database, playerId: string): Promise<CanonicalSlot> {
  const row = await db.prepare(`
    SELECT player_id, token_hash, x, y, z, state_seq,
      health, life_seq, death_cause, self_damage_seq,
      last_self_damage_action_id, last_self_damage_life_seq,
      last_self_damage_amount, last_self_damage_cause, last_respawn_action_id,
      ack_revision, pvp_enabled, combat_ack_revision, combat_delivered_revision,
      combat_pose_trusted, last_attack_action_id, last_attack_attacker_life_seq,
      last_attack_target_player_id,
      last_attack_target_life_seq, attack_seq, hurt_seq, lease_until_ms
    FROM room_slots
    WHERE room_id = ? AND player_id = ?
    LIMIT 1
  `).bind(MULTIPLAYER.roomId, playerId).first<CanonicalSlot>();
  assert.ok(row, `missing canonical slot ${playerId}`);
  return row;
}

function aimedYaw(fromX: number, fromZ: number, toX: number, toZ: number): number {
  return Math.atan2(-(toX - fromX), -(toZ - fromZ));
}

async function armPlayer(
  db: D1Database,
  playerId: string,
  position: { x: number; y: number; z: number },
  target: { x: number; z: number },
  health = 10,
): Promise<void> {
  await db.prepare(`
    UPDATE room_slots
    SET x = ?, y = ?, z = ?, yaw = ?, pitch = 0, state_seq = 1,
      health = ?, life_seq = 0, death_cause = NULL,
      pvp_enabled = 1, combat_pose_trusted = 1,
      combat_vertical_velocity = 0, combat_pose_updated_at_ms = updated_at_ms
    WHERE room_id = ? AND player_id = ?
  `).bind(
    position.x,
    position.y,
    position.z,
    aimedYaw(position.x, position.z, target.x, target.z),
    health,
    MULTIPLAYER.roomId,
    playerId,
  ).run();
}

async function armPair(
  db: D1Database,
  attackerId: string,
  targetId: string,
  targetHealth = 10,
): Promise<void> {
  const attackerPosition = { x: 10, y: 32, z: 10 };
  const targetPosition = { x: 10, y: 32, z: 8 };
  await armPlayer(db, attackerId, attackerPosition, targetPosition);
  await armPlayer(db, targetId, targetPosition, attackerPosition, targetHealth);
}

function combatAction(
  actionId: string,
  targetPlayerId: string,
  attackSeq: number,
  lifeSeq = 0,
  targetLifeSeq = 0,
): CombatAction {
  return { actionId, lifeSeq, targetPlayerId, targetLifeSeq, attackSeq };
}

async function attack(
  db: D1Database,
  token: string,
  action: CombatAction,
  now: number | null,
  seq = action.attackSeq + 1,
): Promise<Awaited<ReturnType<typeof sync>>> {
  const operation = () => sync(db, token, {
    seq,
    lifeSeq: action.lifeSeq,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [action],
  });
  return now === null ? operation() : atTime(now, operation);
}

async function selfDamage(
  db: D1Database,
  token: string,
  action: SelfDamageAction,
  now: number,
  seq = action.damageSeq,
): Promise<Awaited<ReturnType<typeof sync>>> {
  return atTime(now, () => sync(db, token, {
    seq,
    lifeSeq: action.lifeSeq,
    ackRevision: 0,
    pvpEnabled: false,
    selfDamageActions: [action],
  }));
}

function editableAction(actionId: string, lifeSeq: number): WorldAction {
  const position = { x: 4, y: 5, z: 6 };
  const baseline = canonicalTerrain.blockAt(position.x, position.y, position.z);
  return baseline === BLOCK.AIR
    ? { actionId, lifeSeq, kind: "place", ...position, expectedBlock: BLOCK.AIR, block: BLOCK.DIRT }
    : { actionId, lifeSeq, kind: "break", ...position, expectedBlock: baseline, block: BLOCK.AIR };
}

test("canonical combat applies damage before acknowledging an accepted hit and exact retry is harmless", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_000_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id);
  const action = combatAction(ACTION_IDS[0], target.self.id, 1);

  const accepted = await attack(db, attacker.self.token, action, now + 1_000);
  assert.equal(accepted.response.status, 200);
  assert.deepEqual(accepted.body.acceptedCombatActionIds, [action.actionId]);
  assert.equal(remotePlayer(accepted.body, target.self.id).health, 8);
  assert.deepEqual(await canonicalSlot(db, target.self.id).then(({ health, hurt_seq }) => ({ health, hurt_seq })), {
    health: 8,
    hurt_seq: 1,
  });

  const retried = await attack(db, attacker.self.token, action, now + 1_100);
  assert.deepEqual(retried.body.acceptedCombatActionIds, [action.actionId]);
  assert.deepEqual(await canonicalSlot(db, target.self.id).then(({ health, hurt_seq }) => ({ health, hurt_seq })), {
    health: 8,
    hurt_seq: 1,
  });
});

test("review regression: combat receipt resolves before reconnect stance after event TTL cleanup", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_100_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  const cleaner = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id);
  const action = combatAction(ACTION_IDS[1], target.self.id, 1);
  assert.deepEqual((await attack(db, attacker.self.token, action, now + 1_000)).body.acceptedCombatActionIds, [action.actionId]);

  const afterTtl = now + MULTIPLAYER.combatEventTtlMs + MULTIPLAYER.leaseMs + 2_000;
  const resumedCleaner = (await atTime(afterTtl, () => join(db, cleaner.self.token))).body;
  await atTime(afterTtl, () => sync(db, resumedCleaner.self.token, {
    seq: 1,
    lifeSeq: 0,
    ackRevision: 0,
    pvpEnabled: false,
  }));
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events WHERE action_id = ?")
    .bind(action.actionId).first<{ count: number }>().then((row) => row?.count), 0);

  const resumedAttacker = (await atTime(afterTtl, () => join(db, attacker.self.token))).body;
  assert.deepEqual(await canonicalSlot(db, resumedAttacker.self.id).then(({ pvp_enabled, combat_pose_trusted }) => ({
    pvp: pvp_enabled,
    trusted: combat_pose_trusted,
  })), { pvp: 0, trusted: 1 });
  const retried = await attack(db, resumedAttacker.self.token, action, afterTtl + 1, 999);
  assert.deepEqual(retried.body.acceptedCombatActionIds, [action.actionId]);
  assert.equal((await canonicalSlot(db, target.self.id)).health, 8);
});

test("review regression: combat receipt binds original attacker life after respawn and TTL", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_125_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  const cleaner = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id);
  const action = combatAction(ACTION_IDS[1], target.self.id, 1, 0, 0);
  assert.deepEqual((await attack(db, attacker.self.token, action, now + 1_000))
    .body.acceptedCombatActionIds, [action.actionId]);
  await selfDamage(db, attacker.self.token, {
    actionId: ACTION_IDS[2], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "danger",
  }, now + 1_001, 3);
  await atTime(now + 1_002, () => sync(db, attacker.self.token, {
    seq: 4,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    respawn: { actionId: ACTION_IDS[3], lifeSeq: 1 },
  }));

  const afterTtl = now + MULTIPLAYER.combatEventTtlMs + MULTIPLAYER.leaseMs + 2_000;
  const resumedCleaner = (await atTime(afterTtl, () => join(db, cleaner.self.token))).body;
  await atTime(afterTtl, () => sync(db, resumedCleaner.self.token, {
    seq: 1, lifeSeq: 0, ackRevision: 0, pvpEnabled: false,
  }));
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events WHERE action_id = ?")
    .bind(action.actionId).first<{ count: number }>().then((row) => row?.count), 0);

  const resumedAttacker = (await atTime(afterTtl, () => join(db, attacker.self.token))).body;
  const forged = { ...action, lifeSeq: 1 };
  const forgedResult = await attack(db, resumedAttacker.self.token, forged, afterTtl + 1, 999);
  assert.deepEqual(forgedResult.body.acceptedCombatActionIds, []);
  assert.deepEqual(forgedResult.body.rejectedCombatActions, [{
    actionId: action.actionId,
    reason: "NOT_READY",
  }]);

  const exact = await attack(db, resumedAttacker.self.token, action, afterTtl + 2, 1_000);
  assert.deepEqual(exact.body.acceptedCombatActionIds, [action.actionId]);
  assert.deepEqual(await canonicalSlot(db, target.self.id).then(({ health, hurt_seq }) => ({ health, hurtSeq: hurt_seq })), {
    health: 8,
    hurtSeq: 1,
  });
  assert.equal(await db.prepare(`
    SELECT last_attack_attacker_life_seq FROM room_slots WHERE player_id = ?
  `).bind(attacker.self.id).first<{ last_attack_attacker_life_seq: number }>()
    .then((row) => row?.last_attack_attacker_life_seq), 0);
});

test("review regression: combat rejects when world revision changes after LOS read", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_150_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id);

  let signalLosRead!: () => void;
  const losRead = new Promise<void>((resolve) => {
    signalLosRead = resolve;
  });
  let resumeAttack!: () => void;
  const blockerCommitted = new Promise<void>((resolve) => {
    resumeAttack = resolve;
  });
  const pausedDb = pauseBeforeMatchingBatch(db, "INSERT INTO combat_events", async () => {
    signalLosRead();
    await blockerCommitted;
  });
  const action = combatAction(ACTION_IDS[2], target.self.id, 1);
  const pendingAttack = attack(pausedDb, attacker.self.token, action, now + 1_000);
  await losRead;
  try {
    await db.prepare(`
      INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
      VALUES (?, 10, 33, 9, ?, 1, ?, ?)
    `).bind(MULTIPLAYER.roomId, BLOCK.DIRT, target.self.id, now + 1_000).run();
  } finally {
    resumeAttack();
  }

  const rejected = await pendingAttack;
  assert.deepEqual(rejected.body.acceptedCombatActionIds, []);
  assert.equal((await canonicalSlot(db, target.self.id)).health, 10);
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events WHERE action_id = ?")
    .bind(action.actionId).first<{ count: number }>().then((row) => row?.count), 0);
});

test("review regression: simultaneous identical combat retry acknowledges one durable hit twice", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_175_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id);
  const action = combatAction(ACTION_IDS[3], target.self.id, 1);
  const preReadBarrier = makeAsyncBarrier(2);
  const fast = interleavedSyncDatabase(db, preReadBarrier, 0);
  let releaseSlow!: () => void;
  const allowSlowBatch = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const slow = interleavedSyncDatabase(db, preReadBarrier, 0, () => allowSlowBatch);

  const outcomes = await atTime(now + 1_000, async () => {
    const fastRequest = attack(fast, attacker.self.token, action, null);
    const slowRequest = attack(slow, attacker.self.token, action, null);
    let fastOutcome: Awaited<ReturnType<typeof attack>>;
    try {
      fastOutcome = await fastRequest;
    } finally {
      releaseSlow();
    }
    return [fastOutcome, await slowRequest];
  });
  assert.deepEqual(outcomes.map(({ body }) => body.acceptedCombatActionIds), [
    [action.actionId],
    [action.actionId],
  ]);
  assert.deepEqual(await canonicalSlot(db, target.self.id).then(({ health, hurt_seq }) => ({ health, hurtSeq: hurt_seq })), {
    health: 8,
    hurtSeq: 1,
  });
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events WHERE action_id = ?")
    .bind(action.actionId).first<{ count: number }>().then((row) => row?.count), 1);
});

test("two serialized hits make exactly one lethal transition at health four", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_200_000_000;
  const attacker = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  await armPair(db, attacker.self.id, target.self.id, 4);

  assert.deepEqual((await attack(
    db,
    attacker.self.token,
    combatAction(ACTION_IDS[2], target.self.id, 1),
    now + 1_000,
  )).body.acceptedCombatActionIds, [ACTION_IDS[2]]);
  assert.deepEqual((await attack(
    db,
    attacker.self.token,
    combatAction(ACTION_IDS[3], target.self.id, 2),
    now + 1_000 + MULTIPLAYER.combatCooldownMs,
    3,
  )).body.acceptedCombatActionIds, [ACTION_IDS[3]]);

  const dead = await canonicalSlot(db, target.self.id);
  assert.deepEqual({
    health: dead.health,
    lifeSeq: dead.life_seq,
    cause: dead.death_cause,
    hurtSeq: dead.hurt_seq,
    pvp: dead.pvp_enabled,
    trusted: dead.combat_pose_trusted,
  }, { health: 0, lifeSeq: 1, cause: "pvp", hurtSeq: 2, pvp: 0, trusted: 0 });
});

test("overkill race commits one accepted event and one lethal transition", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_300_000_000;
  const first = (await atTime(now, () => join(db))).body;
  const second = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  const targetPosition = { x: 10, y: 32, z: 8 };
  await armPlayer(db, first.self.id, { x: 9, y: 32, z: 10 }, targetPosition);
  await armPlayer(db, second.self.id, { x: 11, y: 32, z: 10 }, targetPosition);
  await armPlayer(db, target.self.id, targetPosition, { x: 10, z: 10 }, 2);

  const outcomes = await atTime(now + 1_000, () => Promise.all([
    attack(db, first.self.token, combatAction(ACTION_IDS[4], target.self.id, 1), null),
    attack(db, second.self.token, combatAction(ACTION_IDS[5], target.self.id, 1), null),
  ]));
  assert.equal(outcomes.filter(({ body }) => body.acceptedCombatActionIds.length === 1).length, 1);
  assert.equal(outcomes.filter(({ body }) => body.rejectedCombatActions.length === 1).length, 1);
  assert.deepEqual(outcomes.flatMap(({ body }) => body.rejectedCombatActions.map(({ reason }) => reason)), [
    "TARGET_DEAD",
  ]);
  const dead = await canonicalSlot(db, target.self.id);
  assert.deepEqual({ health: dead.health, lifeSeq: dead.life_seq, hurtSeq: dead.hurt_seq }, {
    health: 0,
    lifeSeq: 1,
    hurtSeq: 1,
  });
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM combat_events WHERE target_player_id = ?")
    .bind(target.self.id).first<{ count: number }>().then((row) => row?.count), 1);
});

test("mutual lethal serialization prevents the killed actor from landing a hit", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_400_000_000;
  const first = (await atTime(now, () => join(db))).body;
  const second = (await atTime(now, () => join(db))).body;
  await armPair(db, first.self.id, second.self.id, 2);
  await db.prepare("UPDATE room_slots SET health = 2 WHERE player_id = ?").bind(first.self.id).run();

  const outcomes = await atTime(now + 1_000, () => Promise.all([
    attack(db, first.self.token, combatAction(ACTION_IDS[6], second.self.id, 1), null),
    attack(db, second.self.token, combatAction(ACTION_IDS[7], first.self.id, 1), null),
  ]));
  assert.equal(outcomes.filter(({ body }) => body.acceptedCombatActionIds.length === 1).length, 1);
  const slots = await Promise.all([canonicalSlot(db, first.self.id), canonicalSlot(db, second.self.id)]);
  assert.deepEqual(slots.map(({ health }) => health).sort((left, right) => left - right), [0, 2]);
  assert.equal(slots.reduce((sum, { hurt_seq }) => sum + hurt_seq, 0), 1);
});

test("self damage is sequence-bound, retry-stable, exclusive and lethal once", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_500_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const first: SelfDamageAction = {
    actionId: ACTION_IDS[8], lifeSeq: 0, damageSeq: 1, damage: 3, cause: "fall",
  };
  const accepted = await selfDamage(db, player.self.token, first, now + 1_000);
  assert.deepEqual(accepted.body.acceptedSelfDamageActionIds, [first.actionId]);
  assert.equal(remotePlayer(accepted.body, player.self.id).health, 7);
  assert.deepEqual((await selfDamage(db, player.self.token, first, now + 1_001)).body.acceptedSelfDamageActionIds, [first.actionId]);
  assert.equal((await canonicalSlot(db, player.self.id)).health, 7);

  const gap: SelfDamageAction = {
    actionId: ACTION_IDS[9], lifeSeq: 0, damageSeq: 3, damage: 1, cause: "danger",
  };
  assert.deepEqual((await selfDamage(db, player.self.token, gap, now + 1_002)).body.rejectedSelfDamageActions, [
    { actionId: gap.actionId, reason: "SEQUENCE" },
  ]);

  const lethal: SelfDamageAction = {
    actionId: ACTION_IDS[10], lifeSeq: 0, damageSeq: 2, damage: 10, cause: "void",
  };
  assert.deepEqual((await selfDamage(db, player.self.token, lethal, now + 1_003, 2)).body.acceptedSelfDamageActionIds, [
    lethal.actionId,
  ]);
  const dead = await canonicalSlot(db, player.self.id);
  assert.deepEqual({ health: dead.health, lifeSeq: dead.life_seq, cause: dead.death_cause, damageSeq: dead.self_damage_seq }, {
    health: 0,
    lifeSeq: 1,
    cause: "void",
    damageSeq: 2,
  });
  assert.deepEqual((await selfDamage(db, player.self.token, lethal, now + 1_004, 2)).body.acceptedSelfDamageActionIds, [
    lethal.actionId,
  ]);

  const conflicting = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    lifeSeq: 1,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: false,
    pose: canonicalSpawnPose(),
    selfDamageActions: [{
      actionId: ACTION_IDS[11], lifeSeq: 1, damageSeq: 3, damage: 1, cause: "danger",
    }],
  }, player.self.token), db);
  assert.equal(conflicting.status, 400);
  assert.deepEqual(await conflicting.json(), { code: "SELF_DAMAGE_NOT_EXCLUSIVE" });
});

test("review regression: lethal self-damage retry cannot poison post-respawn state sequence", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_550_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const lethal: SelfDamageAction = {
    actionId: ACTION_IDS[12], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "void",
  };
  assert.deepEqual((await selfDamage(db, player.self.token, lethal, now + 1_000, 2))
    .body.acceptedSelfDamageActionIds, [lethal.actionId]);
  const deadStateSeq = (await canonicalSlot(db, player.self.id)).state_seq;

  const retried = await selfDamage(db, player.self.token, lethal, now + 1_001, 999);
  assert.deepEqual(retried.body.acceptedSelfDamageActionIds, [lethal.actionId]);
  assert.equal((await canonicalSlot(db, player.self.id)).state_seq, deadStateSeq);

  const respawn = { actionId: ACTION_IDS[13], lifeSeq: 1 };
  assert.deepEqual((await atTime(now + 2_000, () => sync(db, player.self.token, {
    seq: 3,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    respawn,
  }))).body.respawnResult, { actionId: respawn.actionId, status: "accepted" });
  await atTime(now + 2_001, () => sync(db, player.self.token, {
    seq: 4,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    pose: canonicalSpawnPose(),
  }));
  assert.equal((await canonicalSlot(db, player.self.id)).state_seq, 4);
});

test("review regression: self-damage receipt binds payload sequentially and concurrently", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_575_000_000;
  const sequential = (await atTime(now, () => join(db))).body;
  const original: SelfDamageAction = {
    actionId: ACTION_IDS[14], lifeSeq: 0, damageSeq: 1, damage: 3, cause: "fall",
  };
  const conflict: SelfDamageAction = { ...original, damage: 4, cause: "danger" };
  assert.deepEqual((await selfDamage(db, sequential.self.token, original, now + 1_000))
    .body.acceptedSelfDamageActionIds, [original.actionId]);
  assert.deepEqual((await selfDamage(db, sequential.self.token, conflict, now + 1_001))
    .body.rejectedSelfDamageActions, [{ actionId: conflict.actionId, reason: "SEQUENCE" }]);
  assert.deepEqual((await selfDamage(db, sequential.self.token, original, now + 1_002))
    .body.acceptedSelfDamageActionIds, [original.actionId]);

  const concurrent = (await atTime(now, () => join(db))).body;
  const variants: readonly SelfDamageAction[] = [
    { actionId: ACTION_IDS[11], lifeSeq: 0, damageSeq: 1, damage: 2, cause: "fall" },
    { actionId: ACTION_IDS[11], lifeSeq: 0, damageSeq: 1, damage: 4, cause: "danger" },
  ];
  const preReadBarrier = makeAsyncBarrier(2);
  const databases = [
    interleavedSyncDatabase(db, preReadBarrier, 0),
    interleavedSyncDatabase(db, preReadBarrier, 40),
  ];
  const outcomes = await atTime(now + 2_000, () => Promise.all(variants.map((action, index) =>
    sync(databases[index]!, concurrent.self.token, {
      seq: 1,
      lifeSeq: 0,
      ackRevision: 0,
      pvpEnabled: false,
      selfDamageActions: [action],
    })
  )));
  const acceptedIndexes = outcomes.flatMap(({ body }, index) =>
    body.acceptedSelfDamageActionIds.length === 1 ? [index] : []
  );
  assert.equal(acceptedIndexes.length, 1);
  assert.equal(outcomes.filter(({ body }) => body.rejectedSelfDamageActions.length === 1).length, 1);
  const acceptedPayload = variants[acceptedIndexes[0]!]!;
  assert.deepEqual(await db.prepare(`
    SELECT health, last_self_damage_life_seq, last_self_damage_amount, last_self_damage_cause
    FROM room_slots WHERE player_id = ?
  `).bind(concurrent.self.id).first(), {
    health: 10 - acceptedPayload.damage,
    last_self_damage_life_seq: acceptedPayload.lifeSeq,
    last_self_damage_amount: acceptedPayload.damage,
    last_self_damage_cause: acceptedPayload.cause,
  });
});

test("dead players renew leases and ACKs but cannot mutate pose, PvP, world, combat or health", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_600_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  const lethal: SelfDamageAction = {
    actionId: ACTION_IDS[0], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "danger",
  };
  await selfDamage(db, player.self.token, lethal, now + 1_000);
  await db.batch([
    db.prepare(`
      INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
      VALUES (?, 1, 1, 1, ?, 5, ?, ?)
    `).bind(MULTIPLAYER.roomId, BLOCK.DIRT, player.self.id, now),
    db.prepare(`
      UPDATE room_slots SET combat_delivered_revision = 7 WHERE player_id = ?
    `).bind(player.self.id),
  ]);
  const deadBefore = await canonicalSlot(db, player.self.id);
  const action = editableAction(ACTION_IDS[1], 1);
  const attempted = await atTime(now + 2_000, () => sync(db, player.self.token, {
    seq: 999,
    lifeSeq: 1,
    ackRevision: 999,
    combatAckRevision: 999,
    pvpEnabled: true,
    pose: { x: 3, y: 30, z: 3, yaw: 0, pitch: 0 },
    actions: [action],
    combatActions: [combatAction(ACTION_IDS[2], target.self.id, 1, 1, 0)],
  }));
  assert.equal(attempted.response.status, 200);
  assert.deepEqual(attempted.body.acceptedActionIds, []);
  assert.deepEqual(attempted.body.acceptedCombatActionIds, []);
  const deadAfter = await canonicalSlot(db, player.self.id);
  assert.deepEqual({
    x: deadAfter.x,
    y: deadAfter.y,
    z: deadAfter.z,
    health: deadAfter.health,
    lifeSeq: deadAfter.life_seq,
    pvp: deadAfter.pvp_enabled,
  }, {
    x: deadBefore.x,
    y: deadBefore.y,
    z: deadBefore.z,
    health: 0,
    lifeSeq: 1,
    pvp: 0,
  });
  assert.deepEqual({ worldAck: deadAfter.ack_revision, combatAck: deadAfter.combat_ack_revision }, {
    worldAck: 5,
    combatAck: 7,
  });
  assert.ok(deadAfter.lease_until_ms > deadBefore.lease_until_ms);
  assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM world_events WHERE action_id = ?")
    .bind(action.actionId).first<{ count: number }>().then((row) => row?.count), 0);

  const furtherDamage: SelfDamageAction = {
    actionId: ACTION_IDS[3], lifeSeq: 1, damageSeq: 2, damage: 1, cause: "fall",
  };
  assert.deepEqual((await selfDamage(db, player.self.token, furtherDamage, now + 2_001, 1)).body.rejectedSelfDamageActions, [
    { actionId: furtherDamage.actionId, reason: "DEAD" },
  ]);
});

test("respawn is canonical and idempotent without resetting authority high-water marks", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_700_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const lethal: SelfDamageAction = {
    actionId: ACTION_IDS[4], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "exhaustion",
  };
  await selfDamage(db, player.self.token, lethal, now + 1_000);
  await db.prepare(`
    UPDATE room_slots
    SET attack_seq = 4, last_attack_action_id = ?, combat_ack_revision = 7,
      combat_delivered_revision = 9, ack_revision = 6
    WHERE player_id = ?
  `).bind(ACTION_IDS[5], player.self.id).run();
  const respawn = { actionId: ACTION_IDS[6], lifeSeq: 1 };

  const accepted = await atTime(now + 2_000, () => sync(db, player.self.token, {
    seq: 20,
    lifeSeq: 1,
    ackRevision: 999,
    combatAckRevision: 999,
    pvpEnabled: false,
    respawn,
  }));
  assert.deepEqual(accepted.body.respawnResult, { actionId: respawn.actionId, status: "accepted" });
  const spawn = canonicalSpawnPose();
  const alive = await canonicalSlot(db, player.self.id);
  assert.deepEqual({
    health: alive.health,
    lifeSeq: alive.life_seq,
    cause: alive.death_cause,
    x: alive.x,
    y: alive.y,
    z: alive.z,
    pvp: alive.pvp_enabled,
    trusted: alive.combat_pose_trusted,
    attackSeq: alive.attack_seq,
    damageSeq: alive.self_damage_seq,
  }, {
    health: 10,
    lifeSeq: 1,
    cause: null,
    x: spawn.x,
    y: spawn.y,
    z: spawn.z,
    pvp: 0,
    trusted: 0,
    attackSeq: 4,
    damageSeq: 1,
  });

  const retried = await atTime(now + 2_001, () => sync(db, player.self.token, {
    seq: 21,
    lifeSeq: 1,
    ackRevision: 999,
    combatAckRevision: 999,
    pvpEnabled: false,
    respawn,
  }));
  assert.deepEqual(retried.body.respawnResult, { actionId: respawn.actionId, status: "accepted" });
  assert.equal((await canonicalSlot(db, player.self.id)).life_seq, 1);

  await selfDamage(db, player.self.token, {
    actionId: ACTION_IDS[7], lifeSeq: 1, damageSeq: 2, damage: 3, cause: "danger",
  }, now + 2_002, 22);
  assert.equal((await canonicalSlot(db, player.self.id)).health, 7);
  const delayedRetry = await atTime(now + 2_003, () => sync(db, player.self.token, {
    seq: 23,
    lifeSeq: 1,
    ackRevision: 999,
    combatAckRevision: 999,
    pvpEnabled: false,
    respawn,
  }));
  assert.deepEqual(delayedRetry.body.respawnResult, { actionId: respawn.actionId, status: "accepted" });
  assert.equal((await canonicalSlot(db, player.self.id)).health, 7);
});

test("stale pre-death sync and old-life world, combat, self-damage and respawn cannot touch the new life", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_800_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const target = (await atTime(now, () => join(db))).body;
  await selfDamage(db, player.self.token, {
    actionId: ACTION_IDS[7], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "void",
  }, now + 1_000);
  await atTime(now + 2_000, () => sync(db, player.self.token, {
    seq: 2,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    respawn: { actionId: ACTION_IDS[8], lifeSeq: 1 },
  }));
  const before = await canonicalSlot(db, player.self.id);
  const world = editableAction(ACTION_IDS[9], 0);
  const stale = await atTime(now + 3_000, () => sync(db, player.self.token, {
    seq: 999,
    lifeSeq: 0,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 1, y: 30, z: 1, yaw: 0, pitch: 0 },
    actions: [world],
    combatActions: [combatAction(ACTION_IDS[10], target.self.id, 1, 0, 0)],
  }));
  assert.deepEqual(stale.body.acceptedActionIds, []);
  assert.deepEqual(stale.body.acceptedCombatActionIds, []);
  assert.deepEqual(stale.body.rejectedCombatActions, [{ actionId: ACTION_IDS[10], reason: "STALE_LIFE" }]);

  const staleDamage: SelfDamageAction = {
    actionId: ACTION_IDS[11], lifeSeq: 0, damageSeq: 2, damage: 1, cause: "fall",
  };
  assert.deepEqual((await selfDamage(db, player.self.token, staleDamage, now + 3_001, 999)).body.rejectedSelfDamageActions, [
    { actionId: staleDamage.actionId, reason: "STALE_LIFE" },
  ]);
  const staleRespawn = await atTime(now + 3_002, () => sync(db, player.self.token, {
    seq: 999,
    lifeSeq: 0,
    ackRevision: 0,
    pvpEnabled: false,
    respawn: { actionId: ACTION_IDS[12], lifeSeq: 0 },
  }));
  assert.deepEqual(staleRespawn.body.respawnResult, {
    actionId: ACTION_IDS[12], status: "rejected", reason: "STALE_LIFE",
  });
  const after = await canonicalSlot(db, player.self.id);
  assert.deepEqual({
    x: after.x, y: after.y, z: after.z, health: after.health, lifeSeq: after.life_seq, stateSeq: after.state_seq,
  }, {
    x: before.x, y: before.y, z: before.z, health: 10, lifeSeq: 1, stateSeq: before.state_seq,
  });
});

test("review regression: world-event dedupe cannot be rebound to a later life", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_850_000_000;
  const player = (await atTime(now, () => join(db))).body;
  const original = editableAction(ACTION_IDS[0], 0);
  const reverse: WorldAction = {
    ...original,
    actionId: ACTION_IDS[1],
    kind: original.kind === "place" ? "break" : "place",
    expectedBlock: original.block,
    block: original.expectedBlock,
  };
  assert.deepEqual((await atTime(now + 1_000, () => sync(db, player.self.token, {
    seq: 1, lifeSeq: 0, ackRevision: 0, pvpEnabled: false, actions: [original],
  }))).body.acceptedActionIds, [original.actionId]);
  assert.deepEqual((await atTime(now + 1_001, () => sync(db, player.self.token, {
    seq: 2, lifeSeq: 0, ackRevision: 0, pvpEnabled: false, actions: [reverse],
  }))).body.acceptedActionIds, [reverse.actionId]);

  await selfDamage(db, player.self.token, {
    actionId: ACTION_IDS[2], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "danger",
  }, now + 2_000, 3);
  await atTime(now + 2_001, () => sync(db, player.self.token, {
    seq: 4,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    respawn: { actionId: ACTION_IDS[3], lifeSeq: 1 },
  }));

  const rebound = { ...original, lifeSeq: 1 };
  const retried = await atTime(now + 3_000, () => sync(db, player.self.token, {
    seq: 5, lifeSeq: 1, ackRevision: 0, pvpEnabled: false, actions: [rebound],
  }));
  assert.deepEqual(retried.body.acceptedActionIds, []);
  assert.equal(await db.prepare(`
    SELECT block FROM world_blocks WHERE room_id = ? AND x = ? AND y = ? AND z = ?
  `).bind(MULTIPLAYER.roomId, original.x, original.y, original.z)
    .first<{ block: number }>().then((row) => row?.block), original.expectedBlock);
  assert.deepEqual(await db.prepare(`
    SELECT event.player_id, event.life_seq,
      event.token_hash = slot.token_hash AS token_matches
    FROM world_events AS event
    JOIN room_slots AS slot ON slot.room_id = event.room_id AND slot.player_id = event.player_id
    WHERE event.action_id = ?
  `).bind(original.actionId).first(), {
    player_id: player.self.id,
    life_seq: 0,
    token_matches: 1,
  });
});

test("same-token reconnect preserves death and receipts while expired slot reuse starts a clean life", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_000_900_000_000;
  const original = (await atTime(now, () => join(db))).body;
  const lethal: SelfDamageAction = {
    actionId: ACTION_IDS[13], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "fall",
  };
  await selfDamage(db, original.self.token, lethal, now + 1_000);
  await db.prepare(`
    UPDATE room_slots
    SET attack_seq = 3, last_attack_action_id = ?, last_attack_target_player_id = ?,
      last_attack_target_life_seq = 2
    WHERE player_id = ?
  `).bind(ACTION_IDS[14], crypto.randomUUID(), original.self.id).run();

  const resumedAt = now + MULTIPLAYER.leaseMs + 2_000;
  const resumed = (await atTime(resumedAt, () => join(db, original.self.token))).body;
  assert.equal(resumed.self.id, original.self.id);
  const resumedSelf = remotePlayer(resumed, original.self.id);
  assert.deepEqual({ health: resumedSelf.health, lifeSeq: resumedSelf.lifeSeq, damageSeq: resumedSelf.selfDamageSeq }, {
    health: 0,
    lifeSeq: 1,
    damageSeq: 1,
  });
  assert.equal((await canonicalSlot(db, original.self.id)).last_self_damage_action_id, lethal.actionId);
  assert.deepEqual(await canonicalSlot(db, original.self.id).then((slot) => ({
    lifeSeq: slot.last_self_damage_life_seq,
    amount: slot.last_self_damage_amount,
    cause: slot.last_self_damage_cause,
  })), { lifeSeq: 0, amount: 10, cause: "fall" });

  const replacementTime = resumedAt + MULTIPLAYER.leaseMs + 1;
  const replacement = (await atTime(replacementTime, () => join(db))).body;
  assert.equal(replacement.self.slot, original.self.slot);
  assert.notEqual(replacement.self.id, original.self.id);
  const fresh = await canonicalSlot(db, replacement.self.id);
  assert.deepEqual({
    health: fresh.health,
    lifeSeq: fresh.life_seq,
    cause: fresh.death_cause,
    damageSeq: fresh.self_damage_seq,
    damageAction: fresh.last_self_damage_action_id,
    damageLife: fresh.last_self_damage_life_seq,
    damageAmount: fresh.last_self_damage_amount,
    damageCause: fresh.last_self_damage_cause,
    respawnAction: fresh.last_respawn_action_id,
    attackSeq: fresh.attack_seq,
    attackAction: fresh.last_attack_action_id,
    attackLife: fresh.last_attack_attacker_life_seq,
    target: fresh.last_attack_target_player_id,
    targetLife: fresh.last_attack_target_life_seq,
  }, {
    health: 10,
    lifeSeq: 0,
    cause: null,
    damageSeq: 0,
    damageAction: null,
    damageLife: null,
    damageAmount: null,
    damageCause: null,
    respawnAction: null,
    attackSeq: 0,
    attackAction: null,
    attackLife: null,
    target: null,
    targetLife: null,
  });
});

test("join allocation and explicit respawn use the same terrain-derived canonical spawn", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const now = 2_001_000_000_000;
  const joined = (await atTime(now, () => join(db))).body;
  const spawn = canonicalSpawnPose();
  assert.deepEqual(remotePlayer(joined, joined.self.id).pose, spawn);
  await selfDamage(db, joined.self.token, {
    actionId: ACTION_IDS[0], lifeSeq: 0, damageSeq: 1, damage: 10, cause: "danger",
  }, now + 1_000);
  const respawned = await atTime(now + 2_000, () => sync(db, joined.self.token, {
    seq: 2,
    lifeSeq: 1,
    ackRevision: 0,
    pvpEnabled: false,
    respawn: { actionId: ACTION_IDS[1], lifeSeq: 1 },
  }));
  assert.deepEqual(remotePlayer(respawned.body, joined.self.id).pose, spawn);
});
