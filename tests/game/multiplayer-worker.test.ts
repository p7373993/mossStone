import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { MULTIPLAYER, type JoinResponse, type SyncResponse, type WorldAction } from "../../app/game/multiplayer/contracts";
import { PHYSICS, WORLD } from "../../app/game/config";
import { BLOCK } from "../../app/game/types";
import { createTerrain } from "../../app/game/world/terrain";
import { handleMultiplayerRequest, traceCombatOcclusionCells } from "../../worker/multiplayer";

const CANONICAL_SEED = 1836020595;
const canonicalTerrain = createTerrain(CANONICAL_SEED, WORLD.size, WORLD.height, WORLD.size);

function canonicalSpawnPose(): { x: number; y: number; z: number; yaw: number; pitch: number } {
  const x = WORLD.size / 2;
  const z = WORLD.size / 2;
  return {
    x: x + 0.5,
    y: canonicalTerrain.surfaceY(x, z) + 1,
    z: z + 0.5,
    yaw: 0,
    pitch: 0,
  };
}

async function createD1(t: test.TestContext): Promise<D1Database> {
  const miniflare = new Miniflare({
    compatibilityDate: "2026-05-22",
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: crypto.randomUUID() },
  });
  t.after(() => miniflare.dispose());
  const db = await miniflare.getD1Database("DB");
  const drizzleDirectory = fileURLToPath(new URL("../../drizzle/", import.meta.url));
  const migrationFiles = readdirSync(drizzleDirectory).filter((file) => file.endsWith(".sql")).sort();
  assert.ok(migrationFiles.length > 0);
  for (const migrationFile of migrationFiles) {
    const migration = readFileSync(`${drizzleDirectory}/${migrationFile}`, "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
  return db as unknown as D1Database;
}

function jsonRequest(path: string, body: unknown, token?: string): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return new Request(`https://game.example${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function join(db: D1Database, sessionToken?: string): Promise<{ response: Response; body: JoinResponse }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", {
    protocol: MULTIPLAYER.protocol,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  }), db);
  return { response, body: await response.json() as JoinResponse };
}

async function sync(db: D1Database, token: string, body: Record<string, unknown>): Promise<{ response: Response; body: SyncResponse }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    ...body,
    protocol: MULTIPLAYER.protocol,
    combatAckRevision: body.combatAckRevision ?? 0,
    pvpEnabled: body.pvpEnabled ?? false,
  }, token), db);
  return { response, body: await response.json() as SyncResponse };
}

function assertJsonHeaders(response: Response): void {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
}

async function atTime<T>(now: number, operation: () => Promise<T>): Promise<T> {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return await operation();
  } finally {
    Date.now = originalNow;
  }
}

async function trustCombatPose(db: D1Database, ...playerIds: string[]): Promise<void> {
  assert.ok(playerIds.length > 0);
  const placeholders = playerIds.map(() => "?").join(", ");
  await db.prepare(`
    UPDATE room_slots
    SET combat_pose_trusted = 1, pvp_enabled = 1
    WHERE player_id IN (${placeholders})
  `).bind(...playerIds).run();
}

function makeAsyncBarrier(participants: number): () => Promise<void> {
  let arrivals = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrivals += 1;
    if (arrivals === participants) release();
    await released;
  };
}

function interleavedSyncDatabase(
  db: D1Database,
  waitForPreRead: () => Promise<void>,
  batchDelayMs: number,
): D1Database {
  const wrapStatement = (
    statement: D1PreparedStatement,
    interceptPreRead: boolean,
  ): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === "bind") {
        return (...values: unknown[]) => wrapStatement(target.bind(...values), interceptPreRead);
      }
      if (property === "first" && interceptPreRead) {
        return async () => {
          const row = await target.first();
          await waitForPreRead();
          return row;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrapStatement(
          target.prepare(query),
          query.includes("WHERE room_id = ? AND token_hash = ? AND lease_until_ms > ?"),
        );
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (batchDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, batchDelayMs));
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("join initializes the canonical room, resumes a token and caps active slots", { concurrency: false }, async (t) => {
  const db = await createD1(t);

  const first = await join(db);
  assert.equal(first.response.status, 200);
  assertJsonHeaders(first.response);
  assert.equal(first.body.room.id, "main");
  assert.equal(first.body.room.seed, 1836020595);
  assert.equal(first.body.room.maxPlayers, 10);
  assert.ok(first.body.room.epochMs > 0);
  assert.match(first.body.self.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.body.self.slot, 1);
  assert.equal(first.body.players.length, 1);
  assert.equal(first.body.players[0]?.combatReady, false);
  assert.deepEqual(first.body.edits, []);
  assert.equal(first.body.revision, 0);

  const protectedLease = Date.now() + 60_000;
  await db.prepare("UPDATE room_slots SET lease_until_ms = ?, updated_at_ms = ? WHERE player_id = ?")
    .bind(protectedLease, protectedLease, first.body.self.id)
    .run();
  const resumed = await join(db, first.body.self.token);
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.body.self.id, first.body.self.id);
  assert.equal(resumed.body.self.slot, first.body.self.slot);
  assert.equal(resumed.body.self.token, first.body.self.token);
  assert.ok(resumed.body.leaseUntilMs >= protectedLease);
  const resumedSlot = await db.prepare("SELECT lease_until_ms, updated_at_ms FROM room_slots WHERE player_id = ?")
    .bind(first.body.self.id)
    .first<{ lease_until_ms: number; updated_at_ms: number }>();
  assert.ok((resumedSlot?.lease_until_ms ?? 0) >= protectedLease);
  assert.ok((resumedSlot?.updated_at_ms ?? 0) >= protectedLease);

  const joins = [resumed.body];
  for (let index = 1; index < 10; index += 1) joins.push((await join(db)).body);
  assert.deepEqual(joins.map((entry) => entry.self.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const full = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", { protocol: MULTIPLAYER.protocol }), db);
  assert.equal(full.status, 409);
  assertJsonHeaders(full);
  assert.deepEqual(await full.json(), { code: "ROOM_FULL", active: 10, maxPlayers: 10 });
});

test("join maps combat defaults and both players must opt in before damage is delivered", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const initialAttacker = attacker.players.find((player) => player.id === attacker.self.id);
  assert.deepEqual(
    initialAttacker && {
      pvpEnabled: initialAttacker.pvpEnabled,
      attackSeq: initialAttacker.attackSeq,
      hurtSeq: initialAttacker.hurtSeq,
    },
    { pvpEnabled: false, attackSeq: 0, hurtSeq: 0 },
  );

  await sync(db, attacker.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: 0, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id);
  const actionId = "10101010-1010-4010-8010-101010101010";
  const rejected = await sync(db, attacker.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(rejected.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);

  await sync(db, target.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 10, y: 35, z: 8, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, target.self.id);
  const attackerOffId = "11101010-1010-4010-8010-101010101010";
  const attackerOff = await sync(db, attacker.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: 0,
    pvpEnabled: false,
    combatActions: [{ actionId: attackerOffId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(attackerOff.body.rejectedCombatActions, [{ actionId: attackerOffId, reason: "NOT_READY" }]);
  await sync(db, attacker.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 4,
    ackRevision: 0,
    pvpEnabled: true,
  });
  const accepted = await sync(db, attacker.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 5,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(accepted.body.acceptedCombatActionIds, [actionId]);
  const attackerView = accepted.body.players.find((player) => player.id === attacker.self.id);
  const targetView = accepted.body.players.find((player) => player.id === target.self.id);
  assert.equal(attackerView?.attackSeq, 1);
  assert.equal(targetView?.hurtSeq, 1);

  const damage = await sync(db, target.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: true,
  });
  assert.equal(damage.body.combatEvents[0]?.actionId, actionId);
  assert.equal(damage.body.combatEvents[0]?.damage, MULTIPLAYER.combatDamage);
});

test("stale stance-only sync cannot roll back newer PvP consent", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  await trustCombatPose(db, player.self.id);
  await sync(db, player.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
  });
  const stale = await sync(db, player.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: false,
  });
  const remote = stale.body.players.find((candidate) => candidate.id === player.self.id);
  const row = await db.prepare("SELECT state_seq, pvp_enabled FROM room_slots WHERE player_id = ?")
    .bind(player.self.id)
    .first<{ state_seq: number; pvp_enabled: number }>();
  assert.equal(remote?.stateSeq, 2);
  assert.equal(remote?.pvpEnabled, true);
  assert.deepEqual(row, { state_seq: 2, pvp_enabled: 1 });
});

test("an untrusted first saved pose cannot become a combat origin by waiting or toggling PvP", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const now = Date.now();
  const attackerPose = { x: 20.5, y: 35, z: 22.5, yaw: 0, pitch: 0 };
  await db.prepare(`
    UPDATE room_slots
    SET x = 20.5, y = 35, z = 20.5, yaw = 3.141592653589793, pitch = 0,
      state_seq = 1, pvp_enabled = 1, combat_pose_trusted = 1
    WHERE player_id = ?
  `).bind(target.self.id).run();

  await atTime(now, () => sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true, pose: attackerPose,
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: false,
  }));
  await atTime(now + MULTIPLAYER.syncMs * 2, () => sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
  }));
  const actionId = "10101010-1010-4010-8010-101010101010";
  const attempted = await atTime(now + MULTIPLAYER.combatCooldownMs * 2, () => sync(
    db,
    attacker.self.token,
    {
      seq: 4,
      ackRevision: 0,
      pvpEnabled: true,
      combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
    },
  ));

  assert.deepEqual(attempted.body.acceptedCombatActionIds, []);
  assert.deepEqual(attempted.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);
  const row = await db.prepare(`
    SELECT x, y, z, pvp_enabled, combat_pose_trusted
    FROM room_slots WHERE player_id = ?
  `).bind(attacker.self.id).first<{
    x: number;
    y: number;
    z: number;
    pvp_enabled: number;
    combat_pose_trusted: number;
  }>();
  assert.deepEqual(row, {
    x: attackerPose.x,
    y: attackerPose.y,
    z: attackerPose.z,
    pvp_enabled: 0,
    combat_pose_trusted: 0,
  });
  assert.equal(
    attempted.body.players.find((player) => player.id === attacker.self.id)?.combatReady,
    false,
  );
});

test("combat cannot use a same-request teleport and turn to manufacture a hit", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: Math.PI, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 30, y: 35, z: 30, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);

  const actionId = "12121212-1212-4212-8212-121212121212";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 30, y: 35, z: 32, yaw: 0, pitch: 0 },
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });

  assert.deepEqual(result.body.acceptedCombatActionIds, []);
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 0);
});

test("an invalid teleport cannot become trusted through a clean opt-in request", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const now = Date.now();
  await atTime(now, () => sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now, () => sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 30, y: 35, z: 30, yaw: Math.PI, pitch: 0 },
  }));
  await trustCombatPose(db, attacker.self.id, target.self.id);
  await atTime(now, () => sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 30, y: 35, z: 32, yaw: 0, pitch: 0 },
  }));

  const actionId = "15151515-1515-4515-8515-151515151515";
  const result = await atTime(now, () => sync(db, attacker.self.token, {
    seq: 3,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }));

  assert.deepEqual(result.body.acceptedCombatActionIds, []);
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);
  const trusted = await db.prepare("SELECT x, y, z, pvp_enabled FROM room_slots WHERE player_id = ?")
    .bind(attacker.self.id)
    .first<{ x: number; y: number; z: number; pvp_enabled: number }>();
  assert.deepEqual(trusted, { x: 10, y: 35, z: 10, pvp_enabled: 0 });

  await atTime(now, () => sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
  }));
  const recoveryId = "18181818-1818-4818-8818-181818181818";
  const recovered = await atTime(now + MULTIPLAYER.combatCooldownMs, () => sync(db, attacker.self.token, {
    seq: 5,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: recoveryId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }));
  assert.deepEqual(recovered.body.acceptedCombatActionIds, []);
  assert.deepEqual(recovered.body.rejectedCombatActions, [{ actionId: recoveryId, reason: "OUT_OF_RANGE" }]);
});

test("pose continuity uses sprint and gravity envelopes at the sync boundary", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const horizontalBoundary = (await join(db)).body;
  const horizontalOver = (await join(db)).body;
  const riseBoundary = (await join(db)).body;
  const riseOver = (await join(db)).body;
  const fallBoundary = (await join(db)).body;
  const fallOver = (await join(db)).body;
  const now = Date.now();
  const elapsedSeconds = MULTIPLAYER.syncMs / 1_000;
  const grace = 0.75;
  const maximumHorizontal = grace + PHYSICS.sprintSpeed * elapsedSeconds;
  const risingSeconds = Math.min(elapsedSeconds, PHYSICS.jumpSpeed / PHYSICS.gravity);
  const maximumRise = grace +
    PHYSICS.jumpSpeed * risingSeconds -
    PHYSICS.gravity * risingSeconds ** 2 / 2;
  const maximumFall = grace +
    PHYSICS.gravity * elapsedSeconds ** 2 / 2;

  for (const player of [horizontalBoundary, horizontalOver, riseBoundary, riseOver, fallBoundary, fallOver]) {
    await atTime(now, () => sync(db, player.self.token, {
      seq: 1, ackRevision: 0, pvpEnabled: true,
      pose: { x: 10, y: 40, z: 10, yaw: 0, pitch: 0 },
    }));
  }
  await trustCombatPose(
    db,
    horizontalBoundary.self.id,
    horizontalOver.self.id,
    riseBoundary.self.id,
    riseOver.self.id,
    fallBoundary.self.id,
    fallOver.self.id,
  );
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, horizontalBoundary.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10 + maximumHorizontal, y: 40, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, horizontalOver.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10 + maximumHorizontal + 0.01, y: 40, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, riseBoundary.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40 + maximumRise, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, riseOver.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40 + maximumRise + 0.01, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, fallBoundary.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40 - maximumFall, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, fallOver.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40 - maximumFall - 0.01, z: 10, yaw: 0, pitch: 0 },
  }));

  const rows = await db.prepare(`
    SELECT player_id, pvp_enabled FROM room_slots WHERE player_id IN (?, ?, ?, ?, ?, ?)
  `).bind(
    horizontalBoundary.self.id,
    horizontalOver.self.id,
    riseBoundary.self.id,
    riseOver.self.id,
    fallBoundary.self.id,
    fallOver.self.id,
  ).all<{ player_id: string; pvp_enabled: number }>();
  const pvpByPlayer = new Map(rows.results.map((row) => [row.player_id, row.pvp_enabled]));
  assert.equal(pvpByPlayer.get(horizontalBoundary.self.id), 1);
  assert.equal(pvpByPlayer.get(horizontalOver.self.id), 0);
  assert.equal(pvpByPlayer.get(riseBoundary.self.id), 1);
  assert.equal(pvpByPlayer.get(riseOver.self.id), 0);
  assert.equal(pvpByPlayer.get(fallBoundary.self.id), 1);
  assert.equal(pvpByPlayer.get(fallOver.self.id), 0);
});

test("pose continuity rejects a ten-block upward teleport across one sync interval", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const now = Date.now();
  await atTime(now, () => sync(db, player.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 5, z: 10, yaw: 0, pitch: 0 },
  }));
  await trustCombatPose(db, player.self.id);

  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, player.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 15, z: 10, yaw: 0, pitch: 0 },
  }));
  const row = await db.prepare("SELECT y, pvp_enabled FROM room_slots WHERE player_id = ?")
    .bind(player.self.id)
    .first<{ y: number; pvp_enabled: number }>();
  assert.deepEqual(row, { y: 5, pvp_enabled: 0 });
});

test("pose continuity carries authoritative falling velocity without allowing a downward teleport", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const falling = (await join(db)).body;
  const teleporter = (await join(db)).body;
  const now = Date.now();
  for (const player of [falling, teleporter]) {
    await db.prepare(`
      UPDATE room_slots
      SET x = 10, y = 47, z = 10, state_seq = 1, pvp_enabled = 1,
        combat_pose_trusted = 1, combat_vertical_velocity = 0,
        combat_pose_updated_at_ms = ?, updated_at_ms = ?
      WHERE player_id = ?
    `).bind(now, now, player.self.id).run();
  }

  await atTime(now + 500, () => sync(db, falling.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 44, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + 1_000, () => sync(db, falling.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + 500, () => sync(db, teleporter.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 30, z: 10, yaw: 0, pitch: 0 },
  }));

  const rows = await db.prepare(`
    SELECT player_id, y, pvp_enabled, combat_vertical_velocity
    FROM room_slots WHERE player_id IN (?, ?)
  `).bind(falling.self.id, teleporter.self.id).all<{
    player_id: string;
    y: number;
    pvp_enabled: number;
    combat_vertical_velocity: number;
  }>();
  const byId = new Map(rows.results.map((row) => [row.player_id, row]));
  assert.deepEqual(byId.get(falling.self.id), {
    player_id: falling.self.id,
    y: 35,
    pvp_enabled: 1,
    combat_vertical_velocity: -22.5,
  });
  assert.deepEqual(byId.get(teleporter.self.id), {
    player_id: teleporter.self.id,
    y: 47,
    pvp_enabled: 0,
    combat_vertical_velocity: 0,
  });
});

test("stationary trusted poses do not accumulate fall allowance and no-pose renewals preserve motion", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const stationary = (await join(db)).body;
  const renewing = (await join(db)).body;
  const now = Date.now();
  await db.prepare(`
    UPDATE room_slots
    SET x = 10, y = 40, z = 10, state_seq = 1, pvp_enabled = 1,
      combat_pose_trusted = 1, combat_vertical_velocity = 0,
      combat_pose_updated_at_ms = ?, updated_at_ms = ?
    WHERE player_id = ?
  `).bind(now, now, stationary.self.id).run();
  await db.prepare(`
    UPDATE room_slots
    SET x = 20, y = 40, z = 20, state_seq = 1, pvp_enabled = 1,
      combat_pose_trusted = 1, combat_vertical_velocity = -10,
      combat_pose_updated_at_ms = ?, updated_at_ms = ?
    WHERE player_id = ?
  `).bind(now, now, renewing.self.id).run();

  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, stationary.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40, z: 10, yaw: 0, pitch: 0 },
  }));
  await atTime(now + MULTIPLAYER.syncMs, () => sync(db, renewing.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
  }));
  const maximumFreshFall = 0.75 + PHYSICS.gravity * (MULTIPLAYER.syncMs / 1_000) ** 2 / 2;
  await atTime(now + MULTIPLAYER.syncMs * 2, () => sync(db, stationary.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 40 - maximumFreshFall - 0.01, z: 10, yaw: 0, pitch: 0 },
  }));

  const stationaryRow = await db.prepare(`
    SELECT y, pvp_enabled, combat_vertical_velocity, combat_pose_updated_at_ms
    FROM room_slots WHERE player_id = ?
  `).bind(stationary.self.id).first<{
    y: number;
    pvp_enabled: number;
    combat_vertical_velocity: number;
    combat_pose_updated_at_ms: number;
  }>();
  assert.deepEqual(stationaryRow, {
    y: 40,
    pvp_enabled: 0,
    combat_vertical_velocity: 0,
    combat_pose_updated_at_ms: now + MULTIPLAYER.syncMs,
  });
  const renewingRow = await db.prepare(`
    SELECT combat_vertical_velocity, combat_pose_updated_at_ms
    FROM room_slots WHERE player_id = ?
  `).bind(renewing.self.id).first<{
    combat_vertical_velocity: number;
    combat_pose_updated_at_ms: number;
  }>();
  assert.deepEqual(renewingRow, {
    combat_vertical_velocity: -10,
    combat_pose_updated_at_ms: now,
  });
});

test("the canonical runtime respawn is a trusted discontinuity that requires re-opt-in", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const now = Date.now();
  await atTime(now, () => sync(db, player.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: 0, pitch: 0 },
  }));
  const spawn = canonicalSpawnPose();
  await atTime(now, () => sync(db, player.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true, pose: spawn,
  }));
  const reset = await db.prepare(`
    SELECT x, y, z, pvp_enabled, combat_pose_trusted
    FROM room_slots WHERE player_id = ?
  `)
    .bind(player.self.id)
    .first<{ x: number; y: number; z: number; pvp_enabled: number; combat_pose_trusted: number }>();
  assert.deepEqual(reset, {
    x: spawn.x,
    y: spawn.y,
    z: spawn.z,
    pvp_enabled: 0,
    combat_pose_trusted: 1,
  });
  assert.equal(
    (await db.prepare("SELECT combat_vertical_velocity, combat_pose_updated_at_ms FROM room_slots WHERE player_id = ?")
      .bind(player.self.id)
      .first<{ combat_vertical_velocity: number; combat_pose_updated_at_ms: number }>())?.combat_vertical_velocity,
    0,
  );
  assert.equal(
    (await sync(db, player.self.token, {
      seq: 2, ackRevision: 0, pvpEnabled: false,
    })).body.players.find((candidate) => candidate.id === player.self.id)?.combatReady,
    true,
  );

  await atTime(now, () => sync(db, player.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
  }));
  const rearmed = await db.prepare("SELECT pvp_enabled FROM room_slots WHERE player_id = ?")
    .bind(player.self.id)
    .first<{ pvp_enabled: number }>();
  assert.equal(rearmed?.pvp_enabled, 1);
  const rearmedRemote = (await sync(db, player.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
  })).body.players.find((candidate) => candidate.id === player.self.id);
  assert.equal(rearmedRemote?.combatReady, true);
  assert.equal(rearmedRemote?.pvpEnabled, true);
});

test("concurrent untrusted poses cannot combine a canonical trust transition with arbitrary coordinates", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const spawn = canonicalSpawnPose();
  const arbitrary = { x: 20.5, y: 35, z: 20.5, yaw: 0, pitch: 0 };
  const preReadBarrier = makeAsyncBarrier(2);

  await Promise.all([
    sync(interleavedSyncDatabase(db, preReadBarrier, 0), player.self.token, {
      seq: 1, ackRevision: 0, pvpEnabled: true, pose: spawn,
    }),
    sync(interleavedSyncDatabase(db, preReadBarrier, 50), player.self.token, {
      seq: 2, ackRevision: 0, pvpEnabled: true, pose: arbitrary,
    }),
  ]);

  const row = await db.prepare(`
    SELECT x, y, z, state_seq, pvp_enabled, combat_pose_trusted
    FROM room_slots WHERE player_id = ?
  `).bind(player.self.id).first<{
    x: number;
    y: number;
    z: number;
    state_seq: number;
    pvp_enabled: number;
    combat_pose_trusted: number;
  }>();
  assert.ok(row);
  assert.equal(row.pvp_enabled, 0);
  if (row.combat_pose_trusted === 1) {
    assert.deepEqual(
      { x: row.x, y: row.y, z: row.z },
      { x: spawn.x, y: spawn.y, z: spawn.z },
    );
  }
});

test("combat aim includes pitch instead of accepting a horizontal yaw match", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 40, y: 30, z: 40, yaw: 0, pitch: -Math.PI / 2 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 40, y: 32, z: 39, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);

  const actionId = "13131313-1313-4313-8313-131313131313";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });

  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat cannot target a farther player through the nearest opted-in capsule", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const front = (await join(db)).body;
  const back = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 10, yaw: 0, pitch: 0 },
  });
  await sync(db, front.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 8.5, yaw: Math.PI, pitch: 0 },
  });
  await sync(db, back.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 10, y: 35, z: 7, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, front.self.id, back.self.id);

  const actionId = "13232323-1323-4323-8323-132323231323";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: back.self.id, attackSeq: 1 }],
  });

  assert.deepEqual(result.body.acceptedCombatActionIds, []);
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
  const state = await db.prepare(`
    SELECT player_id, hurt_seq FROM room_slots WHERE player_id IN (?, ?) ORDER BY player_id
  `).bind(front.self.id, back.self.id).all<{ player_id: string; hurt_seq: number }>();
  assert.deepEqual(state.results.map((row) => row.hurt_seq), [0, 0]);
});

test("combat breaks equal-distance capsule ties by player id", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const first = (await join(db)).body;
  const second = (await join(db)).body;
  const [lowerId, higherId] = [first.self.id, second.self.id].sort();
  const higher = first.self.id === higherId ? first : second;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 12, y: 35, z: 12, yaw: 0, pitch: 0 },
  });
  for (const player of [first, second]) {
    await sync(db, player.self.token, {
      seq: 1, ackRevision: 0, pvpEnabled: true,
      pose: { x: 12, y: 35, z: 10, yaw: Math.PI, pitch: 0 },
    });
  }
  await trustCombatPose(db, attacker.self.id, first.self.id, second.self.id);

  const actionId = "13434343-1343-4343-8343-134343431343";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: higher.self.id, attackSeq: 1 }],
  });

  assert.ok(lowerId < higherId);
  assert.deepEqual(result.body.acceptedCombatActionIds, []);
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat line of sight uses canonical D1 block edits", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 50.5, y: 30, z: 50.5, yaw: 0, pitch: -0.35 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 50.5, y: 30, z: 48.5, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  await db.prepare(`
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    VALUES ('main', 50, 31, 49, ?, 1, ?, ?)
  `).bind(BLOCK.STONE, attacker.self.id, Date.now()).run();

  const actionId = "14141414-1414-4414-8414-141414141414";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });

  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat line of sight checks a solid attacker-eye origin voxel", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 52.5, y: 35, z: 52.5, yaw: 0, pitch: -0.35 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 52.5, y: 35, z: 50.5, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  await db.prepare(`
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    VALUES ('main', 52, 36, 52, ?, 1, ?, ?)
  `).bind(BLOCK.STONE, attacker.self.id, Date.now()).run();

  const actionId = "19292929-1929-4929-8929-192929292929";
  const result = await sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat line of sight checks a voxel entered exactly at capsule impact", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 20.5, y: 35, z: 11.5, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 20.5, y: 35.72, z: 9.58, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  await db.prepare(`
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    VALUES ('main', 20, 36, 9, ?, 1, ?, ?)
  `).bind(BLOCK.STONE, attacker.self.id, Date.now()).run();

  const actionId = "19393939-1939-4939-8939-193939393939";
  const result = await sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat line of sight checks the client raycast's first corner cell", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 60.5, y: 35, z: 60.5, yaw: Math.PI / 4, pitch: -0.25 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 58.5, y: 35, z: 58.5, yaw: -3 * Math.PI / 4, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  await db.prepare(`
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    VALUES ('main', 60, 36, 59, ?, 1, ?, ?)
  `).bind(BLOCK.STONE, attacker.self.id, Date.now()).run();

  const actionId = "19191910-1919-4919-8919-191919191910";
  const result = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });

  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
});

test("combat voxel tracing fails closed when its bounded cell budget is exceeded", () => {
  assert.equal(
    traceCombatOcclusionCells(
      { x: 0.5, y: 0.5, z: 0.5 },
      { x: 1, y: 0, z: 0 },
      100,
    ),
    null,
  );
});

test("combat line of sight uses procedural blocks and D1 air overrides", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 2.5, y: 20, z: 31.5, yaw: 0, pitch: -0.35 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 2.5, y: 20, z: 29.5, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);

  assert.notEqual(canonicalTerrain.blockAt(2, 21, 30), BLOCK.AIR);
  const blockedId = "16161616-1616-4616-8616-161616161616";
  const blocked = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: blockedId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(blocked.body.rejectedCombatActions, [{ actionId: blockedId, reason: "NOT_AIMED" }]);

  await db.prepare(`
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    VALUES ('main', 2, 21, 30, ?, 1, ?, ?)
  `).bind(BLOCK.AIR, attacker.self.id, Date.now()).run();
  const clearedId = "17171717-1717-4717-8717-171717171717";
  const cleared = await sync(db, attacker.self.token, {
    seq: 3,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: clearedId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(cleared.body.acceptedCombatActionIds, [clearedId]);
});

test("combat uses full 3D range and rejects targets beyond 3.2 blocks", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 20, y: 20, z: 20, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 20, y: 20, z: 16.8, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const exactId = "19191919-1919-4919-8919-191919191919";
  const exact = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: exactId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(exact.body.acceptedCombatActionIds, [exactId]);

  await sync(db, target.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 20, y: 20, z: 16.79, yaw: Math.PI, pitch: 0 },
  });
  const horizontalId = "20202020-2020-4020-8020-202020202020";
  const horizontal = await sync(db, attacker.self.token, {
    seq: 3,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: horizontalId, targetPlayerId: target.self.id, attackSeq: 2 }],
  });
  assert.deepEqual(horizontal.body.rejectedCombatActions, [{ actionId: horizontalId, reason: "OUT_OF_RANGE" }]);

  await sync(db, target.self.token, {
    seq: 3,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 20, y: 21, z: 16.9, yaw: Math.PI, pitch: 0 },
  });
  const verticalId = "21212121-2121-4121-8121-212121212121";
  const vertical = await sync(db, attacker.self.token, {
    seq: 4,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: verticalId, targetPlayerId: target.self.id, attackSeq: 2 }],
  });
  assert.deepEqual(vertical.body.rejectedCombatActions, [{ actionId: verticalId, reason: "OUT_OF_RANGE" }]);
});

test("combat rejects targets behind the attacker and with zero horizontal separation", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const verticalTarget = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 30, y: 20, z: 30, yaw: Math.PI, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 30, y: 20, z: 28, yaw: 0, pitch: 0 },
  });
  await sync(db, verticalTarget.self.token, {
    seq: 1,
    ackRevision: 0,
    pvpEnabled: true,
    pose: { x: 30, y: 21, z: 30, yaw: 0, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id, verticalTarget.self.id);
  const behindId = "30303030-3030-4030-8030-303030303030";
  const behind = await sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: behindId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(behind.body.rejectedCombatActions, [{ actionId: behindId, reason: "NOT_AIMED" }]);

  const verticalId = "31313131-3131-4131-8131-313131313131";
  const vertical = await sync(db, attacker.self.token, {
    seq: 3,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId: verticalId, targetPlayerId: verticalTarget.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(vertical.body.rejectedCombatActions, [{ actionId: verticalId, reason: "NOT_AIMED" }]);
});

test("combat rejects 749ms cooldown and accepts the 750ms boundary", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 40, y: 20, z: 40, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 40, y: 20, z: 38, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const startedAt = Date.now();
  const firstId = "40404040-4040-4040-8040-404040404040";
  const first = await atTime(startedAt, () => sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: firstId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }));
  assert.deepEqual(first.body.acceptedCombatActionIds, [firstId]);

  const earlyId = "41414141-4141-4141-8141-414141414141";
  const early = await atTime(startedAt + 749, () => sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: earlyId, targetPlayerId: target.self.id, attackSeq: 2 }],
  }));
  assert.deepEqual(early.body.rejectedCombatActions, [{ actionId: earlyId, reason: "COOLDOWN" }]);

  const boundaryId = "42424242-4242-4242-8242-424242424242";
  const boundary = await atTime(startedAt + 750, () => sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: boundaryId, targetPlayerId: target.self.id, attackSeq: 2 }],
  }));
  assert.deepEqual(boundary.body.acceptedCombatActionIds, [boundaryId]);
});

test("combat rejects an inactive target", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 50, y: 20, z: 50, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 50, y: 20, z: 48, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const selfId = "51515151-5151-4151-8151-515151515151";
  const selfTarget = await sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: selfId, targetPlayerId: attacker.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(selfTarget.body.rejectedCombatActions, [{ actionId: selfId, reason: "NOT_READY" }]);

  const missingId = "52525252-5252-4252-8252-525252525252";
  const missingTarget = await sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
    combatActions: [{
      actionId: missingId,
      targetPlayerId: "53535353-5353-4353-8353-535353535353",
      attackSeq: 1,
    }],
  });
  assert.deepEqual(missingTarget.body.rejectedCombatActions, [{ actionId: missingId, reason: "TARGET_GONE" }]);

  await db.prepare("UPDATE room_slots SET lease_until_ms = 0 WHERE player_id = ?")
    .bind(target.self.id)
    .run();
  const actionId = "50505050-5050-4050-8050-505050505050";
  const result = await sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(result.body.rejectedCombatActions, [{ actionId, reason: "TARGET_GONE" }]);
});

test("combat retries exact ownership idempotently and rejects action-id ownership collisions", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const other = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 60, y: 20, z: 60, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 60, y: 20, z: 58, yaw: Math.PI, pitch: 0 },
  });
  await sync(db, other.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 61, y: 20, z: 58, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id, other.self.id);
  const actionId = "60606060-6060-4060-8060-606060606060";
  const action = { actionId, targetPlayerId: target.self.id, attackSeq: 1 };
  const accepted = await sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true, combatActions: [action],
  });
  assert.deepEqual(accepted.body.acceptedCombatActionIds, [actionId]);
  const retried = await sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true, combatActions: [action],
  });
  assert.deepEqual(retried.body.acceptedCombatActionIds, [actionId]);

  const otherAttacker = await sync(db, other.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true, combatActions: [action],
  });
  assert.deepEqual(otherAttacker.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);
  const otherTarget = await sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: other.self.id, attackSeq: 1 }],
  });
  assert.deepEqual(otherTarget.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);

  const eventCount = await db.prepare("SELECT COUNT(*) AS count FROM combat_events")
    .first<{ count: number }>();
  const sequences = await db.prepare(`
    SELECT player_id, attack_seq, hurt_seq FROM room_slots WHERE player_id IN (?, ?) ORDER BY player_id
  `).bind(attacker.self.id, target.self.id).all<{ player_id: string; attack_seq: number; hurt_seq: number }>();
  assert.equal(eventCount?.count, 1);
  assert.equal(sequences.results.find((row) => row.player_id === attacker.self.id)?.attack_seq, 1);
  assert.equal(sequences.results.find((row) => row.player_id === target.self.id)?.hurt_seq, 1);
});

test("same-millisecond concurrent attacks insert only the exact claimed action", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 70, y: 20, z: 70, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 70, y: 20, z: 68, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const now = Date.now();
  const actionIds = [
    "70707070-7070-4070-8070-707070707070",
    "71717171-7171-4171-8171-717171717171",
  ];
  const results = await atTime(now, () => Promise.all(actionIds.map((actionId) => sync(db, attacker.self.token, {
    seq: 2,
    ackRevision: 0,
    pvpEnabled: true,
    combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }))));
  const accepted = results.flatMap((result) => result.body.acceptedCombatActionIds);
  const rejected = results.flatMap((result) => result.body.rejectedCombatActions);
  assert.equal(accepted.length, 1);
  assert.deepEqual(rejected, [{ actionId: actionIds.find((id) => id !== accepted[0])!, reason: "NOT_READY" }]);
  const event = await db.prepare("SELECT action_id FROM combat_events").first<{ action_id: string }>();
  const slot = await db.prepare(`
    SELECT last_attack_action_id, attack_seq FROM room_slots WHERE player_id = ?
  `).bind(attacker.self.id).first<{ last_attack_action_id: string; attack_seq: number }>();
  const targetSlot = await db.prepare("SELECT hurt_seq FROM room_slots WHERE player_id = ?")
    .bind(target.self.id)
    .first<{ hurt_seq: number }>();
  assert.equal(event?.action_id, accepted[0]);
  assert.equal(slot?.last_attack_action_id, accepted[0]);
  assert.equal(slot?.attack_seq, 1);
  assert.equal(targetSlot?.hurt_seq, 1);
});

test("combat attack sequences advance once and reject old or future-gap values", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 72, y: 35, z: 72, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 72, y: 35, z: 70, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const now = Date.now();
  const firstId = "73737373-7373-4373-8373-737373737373";
  const first = await atTime(now, () => sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: firstId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }));
  assert.deepEqual(first.body.acceptedCombatActionIds, [firstId]);

  const gapId = "74747474-7474-4474-8474-747474747474";
  const gap = await atTime(now + 750, () => sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: gapId, targetPlayerId: target.self.id, attackSeq: 3 }],
  }));
  assert.deepEqual(gap.body.rejectedCombatActions, [{ actionId: gapId, reason: "NOT_READY" }]);

  const secondId = "75757575-7575-4575-8575-757575757575";
  const second = await atTime(now + 750, () => sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: secondId, targetPlayerId: target.self.id, attackSeq: 2 }],
  }));
  assert.deepEqual(second.body.acceptedCombatActionIds, [secondId]);

  const old = await atTime(now + 1_500, () => sync(db, attacker.self.token, {
    seq: 5, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: firstId, targetPlayerId: target.self.id, attackSeq: 1 }],
  }));
  assert.deepEqual(old.body.rejectedCombatActions, [{ actionId: firstId, reason: "NOT_READY" }]);
  const currentRetry = await atTime(now + 1_500, () => sync(db, attacker.self.token, {
    seq: 6, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ actionId: secondId, targetPlayerId: target.self.id, attackSeq: 2 }],
  }));
  assert.deepEqual(currentRetry.body.acceptedCombatActionIds, [secondId]);
  const state = await db.prepare("SELECT attack_seq, last_attack_action_id FROM room_slots WHERE player_id = ?")
    .bind(attacker.self.id)
    .first<{ attack_seq: number; last_attack_action_id: string }>();
  assert.deepEqual(state, { attack_seq: 2, last_attack_action_id: secondId });
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 2);
});

test("combat high-water mark makes an exact retry harmless after event TTL cleanup", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 74, y: 20, z: 74, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 74, y: 20, z: 72, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const now = Date.now();
  const actionId = "76767676-7676-4676-8676-767676767676";
  const action = { actionId, targetPlayerId: target.self.id, attackSeq: 1 };
  const accepted = await atTime(now, () => sync(db, attacker.self.token, {
    seq: 2, ackRevision: 0, pvpEnabled: true, combatActions: [action],
  }));
  assert.deepEqual(accepted.body.acceptedCombatActionIds, [actionId]);
  await db.prepare("UPDATE combat_events SET created_at_ms = ? WHERE action_id = ?")
    .bind(now - MULTIPLAYER.combatEventTtlMs - 1, actionId)
    .run();
  await atTime(now, () => sync(db, attacker.self.token, {
    seq: 3, ackRevision: 0, pvpEnabled: true,
  }));
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 0);

  const retried = await atTime(now + 750, () => sync(db, attacker.self.token, {
    seq: 4, ackRevision: 0, pvpEnabled: true, combatActions: [action],
  }));
  assert.deepEqual(retried.body.acceptedCombatActionIds, [actionId]);
  const bumpedReplay = await atTime(now + 1_500, () => sync(db, attacker.self.token, {
    seq: 5, ackRevision: 0, pvpEnabled: true,
    combatActions: [{ ...action, attackSeq: 2 }],
  }));
  assert.deepEqual(bumpedReplay.body.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);
  const targetState = await db.prepare("SELECT hurt_seq FROM room_slots WHERE player_id = ?")
    .bind(target.self.id)
    .first<{ hurt_seq: number }>();
  const attackerState = await db.prepare("SELECT attack_seq FROM room_slots WHERE player_id = ?")
    .bind(attacker.self.id)
    .first<{ attack_seq: number }>();
  assert.equal(targetState?.hurt_seq, 1);
  assert.equal(attackerState?.attack_seq, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 0);
});

test("combat event trigger increments active target hurt exactly once per fresh insert", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  const actionId = "77777770-7777-4777-8777-777777777770";
  const statement = db.prepare(`
    INSERT INTO combat_events (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
    VALUES (?, 'main', ?, ?, 2, ?)
    ON CONFLICT(action_id) DO NOTHING
  `);
  await statement.bind(actionId, attacker.self.id, target.self.id, Date.now()).run();
  await statement.bind(actionId, attacker.self.id, target.self.id, Date.now()).run();
  const targetState = await db.prepare("SELECT hurt_seq FROM room_slots WHERE player_id = ?")
    .bind(target.self.id)
    .first<{ hurt_seq: number }>();
  assert.equal(targetState?.hurt_seq, 1);
});

test("multiple combat events are delivered only to their target in revision order", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const target = (await join(db)).body;
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 76, y: 20, z: 76, yaw: 0, pitch: 0 },
  });
  await sync(db, target.self.token, {
    seq: 1, ackRevision: 0, pvpEnabled: true,
    pose: { x: 76, y: 20, z: 74, yaw: Math.PI, pitch: 0 },
  });
  await trustCombatPose(db, attacker.self.id, target.self.id);
  const now = Date.now();
  const actionIds = [
    "78787878-7878-4878-8878-787878787878",
    "79797979-7979-4979-8979-797979797979",
  ];
  for (const [index, actionId] of actionIds.entries()) {
    const result = await atTime(now + index * MULTIPLAYER.combatCooldownMs, () => sync(db, attacker.self.token, {
      seq: index + 2,
      ackRevision: 0,
      pvpEnabled: true,
      combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: index + 1 }],
    }));
    assert.deepEqual(result.body.acceptedCombatActionIds, [actionId]);
  }
  const delivered = await atTime(now + MULTIPLAYER.combatCooldownMs, () => sync(db, target.self.token, {
    seq: 2, ackRevision: 0, combatAckRevision: 0, pvpEnabled: true,
  }));
  assert.deepEqual(delivered.body.combatEvents.map((event) => event.actionId), actionIds);
  assert.deepEqual(delivered.body.combatEvents.map((event) => event.revision), [1, 2]);
  const targetState = await db.prepare("SELECT hurt_seq FROM room_slots WHERE player_id = ?")
    .bind(target.self.id)
    .first<{ hurt_seq: number }>();
  assert.equal(targetState?.hurt_seq, 2);
});

test("combat acknowledgements are target-only, monotonic and clamped", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const attacker = (await join(db)).body;
  const firstTarget = (await join(db)).body;
  const secondTarget = (await join(db)).body;
  await db.batch([
    db.prepare(`
      INSERT INTO combat_events (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
      VALUES (?, 'main', ?, ?, 2, ?)
    `).bind("80808080-8080-4080-8080-808080808080", attacker.self.id, firstTarget.self.id, Date.now()),
    db.prepare(`
      INSERT INTO combat_events (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
      VALUES (?, 'main', ?, ?, 2, ?)
    `).bind("81818181-8181-4181-8181-818181818181", attacker.self.id, secondTarget.self.id, Date.now()),
  ]);

  const clamped = await sync(db, firstTarget.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 999, pvpEnabled: false,
  });
  assert.deepEqual(clamped.body.combatEvents.map((event) => event.revision), [1]);
  const acknowledged = await sync(db, firstTarget.self.token, {
    seq: 2, ackRevision: 0, combatAckRevision: 1, pvpEnabled: false,
  });
  assert.deepEqual(acknowledged.body.combatEvents, []);
  const secondDelivery = await sync(db, secondTarget.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 0, pvpEnabled: false,
  });
  await sync(db, attacker.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 999, pvpEnabled: false,
  });
  const ackRows = await db.prepare(`
    SELECT player_id, combat_ack_revision, combat_delivered_revision
    FROM room_slots WHERE player_id IN (?, ?, ?)
  `).bind(attacker.self.id, firstTarget.self.id, secondTarget.self.id)
    .all<{ player_id: string; combat_ack_revision: number; combat_delivered_revision: number }>();
  const ackByPlayer = new Map(ackRows.results.map((row) => [row.player_id, row]));
  assert.deepEqual(ackByPlayer.get(firstTarget.self.id), {
    player_id: firstTarget.self.id,
    combat_ack_revision: 1,
    combat_delivered_revision: 1,
  });
  assert.deepEqual(ackByPlayer.get(secondTarget.self.id), {
    player_id: secondTarget.self.id,
    combat_ack_revision: 0,
    combat_delivered_revision: 2,
  });
  assert.deepEqual(ackByPlayer.get(attacker.self.id), {
    player_id: attacker.self.id,
    combat_ack_revision: 0,
    combat_delivered_revision: 0,
  });
  assert.deepEqual(secondDelivery.body.combatEvents.map((event) => event.revision), [2]);
});

test("combat event TTL cleanup requires an authenticated active lease", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const cleaner = (await join(db)).body;
  const target = (await join(db)).body;
  const now = Date.now();
  const actionId = "90909090-9090-4090-8090-909090909090";
  await db.prepare(`
    INSERT INTO combat_events (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
    VALUES (?, 'main', ?, ?, 2, ?)
  `).bind(actionId, cleaner.self.id, target.self.id, now - MULTIPLAYER.combatEventTtlMs).run();
  const boundary = await atTime(now, () => sync(db, target.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 0, pvpEnabled: false,
  }));
  assert.deepEqual(boundary.body.combatEvents.map((event) => event.actionId), [actionId]);

  await db.prepare("UPDATE combat_events SET created_at_ms = ? WHERE action_id = ?")
    .bind(now - MULTIPLAYER.combatEventTtlMs - 1, actionId)
    .run();
  await db.prepare("UPDATE room_slots SET lease_until_ms = 0 WHERE player_id = ?")
    .bind(target.self.id)
    .run();
  const unauthorized = await atTime(now, () => sync(db, target.self.token, {
    seq: 2, ackRevision: 0, combatAckRevision: 0, pvpEnabled: false,
  }));
  assert.equal(unauthorized.response.status, 401);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 1);

  await atTime(now, () => sync(db, cleaner.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 0, pvpEnabled: false,
  }));
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM combat_events").first<{ count: number }>())?.count, 0);
});

test("join disables PvP and slot reuse resets all combat ownership state", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const original = (await join(db)).body;
  const oldActionId = "91919191-9191-4191-8191-919191919191";
  await db.prepare(`
    UPDATE room_slots SET pvp_enabled = 1, combat_ack_revision = 9, combat_delivered_revision = 9,
      combat_pose_trusted = 1,
      combat_vertical_velocity = -7, combat_pose_updated_at_ms = 456,
      last_attack_at_ms = 123,
      last_attack_action_id = ?, attack_seq = 4, hurt_seq = 5
    WHERE player_id = ?
  `).bind(oldActionId, original.self.id).run();
  const resumed = (await join(db, original.self.token)).body;
  const resumedPlayer = resumed.players.find((player) => player.id === original.self.id);
  assert.equal(resumedPlayer?.pvpEnabled, false);
  assert.equal(resumedPlayer?.attackSeq, 4);
  assert.equal(resumedPlayer?.hurtSeq, 5);
  assert.equal(resumedPlayer?.combatReady, true);
  const resumedTrust = await db.prepare(`
    SELECT combat_pose_trusted, combat_vertical_velocity, combat_pose_updated_at_ms
    FROM room_slots WHERE player_id = ?
  `)
    .bind(original.self.id)
    .first<{
      combat_pose_trusted: number;
      combat_vertical_velocity: number;
      combat_pose_updated_at_ms: number;
    }>();
  assert.deepEqual(resumedTrust, {
    combat_pose_trusted: 1,
    combat_vertical_velocity: -7,
    combat_pose_updated_at_ms: 456,
  });

  await db.prepare(`
    INSERT INTO combat_events (action_id, room_id, attacker_player_id, target_player_id, damage, created_at_ms)
    VALUES (?, 'main', 'old-attacker', ?, 2, ?)
  `).bind("92929292-9292-4292-8292-929292929292", original.self.id, Date.now()).run();
  await db.prepare("UPDATE room_slots SET lease_until_ms = 0 WHERE player_id = ?")
    .bind(original.self.id)
    .run();
  const replacement = (await join(db)).body;
  assert.equal(replacement.self.slot, original.self.slot);
  assert.notEqual(replacement.self.id, original.self.id);
  assert.equal(replacement.players.find((player) => player.id === replacement.self.id)?.combatReady, false);
  const row = await db.prepare(`
    SELECT pvp_enabled, combat_ack_revision, combat_delivered_revision, combat_pose_trusted,
      combat_vertical_velocity, combat_pose_updated_at_ms,
      last_attack_at_ms, last_attack_action_id, attack_seq, hurt_seq
    FROM room_slots WHERE player_id = ?
  `).bind(replacement.self.id).first<{
    pvp_enabled: number;
    combat_ack_revision: number;
    combat_delivered_revision: number;
    combat_pose_trusted: number;
    combat_vertical_velocity: number;
    combat_pose_updated_at_ms: number;
    last_attack_at_ms: number;
    last_attack_action_id: string | null;
    attack_seq: number;
    hurt_seq: number;
  }>();
  assert.deepEqual(row, {
    pvp_enabled: 0,
    combat_ack_revision: 0,
    combat_delivered_revision: 0,
    combat_pose_trusted: 0,
    combat_vertical_velocity: 0,
    combat_pose_updated_at_ms: 0,
    last_attack_at_ms: 0,
    last_attack_action_id: null,
    attack_seq: 0,
    hurt_seq: 0,
  });
  const replacementSync = await sync(db, replacement.self.token, {
    seq: 1, ackRevision: 0, combatAckRevision: 999, pvpEnabled: false,
  });
  assert.deepEqual(replacementSync.body.combatEvents, []);
});

test("sync authenticates leases, orders poses and applies idempotent expected-block actions", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const first = (await join(db)).body;
  const second = (await join(db)).body;

  const unauthorized = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
  }), db);
  assert.equal(unauthorized.status, 401);
  assertJsonHeaders(unauthorized);

  const protectedLease = Date.now() + 60_000;
  await db.prepare("UPDATE room_slots SET lease_until_ms = ?, updated_at_ms = ? WHERE player_id = ?")
    .bind(protectedLease, protectedLease, first.self.id)
    .run();
  const posed = await sync(db, first.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
    pose: { x: 10.5, y: 20, z: 30.5, yaw: 1, pitch: 0.25 },
  });
  assert.equal(posed.response.status, 200);
  assert.ok(posed.body.leaseUntilMs >= protectedLease);
  assert.equal(posed.body.players.find((player) => player.id === first.self.id)?.pose.x, 10.5);
  const renewedSlot = await db.prepare("SELECT lease_until_ms, updated_at_ms FROM room_slots WHERE player_id = ?")
    .bind(first.self.id)
    .first<{ lease_until_ms: number; updated_at_ms: number }>();
  assert.ok((renewedSlot?.lease_until_ms ?? 0) >= protectedLease);
  assert.ok((renewedSlot?.updated_at_ms ?? 0) >= protectedLease);

  const stale = await sync(db, first.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    pose: { x: 40, y: 20, z: 40, yaw: 0, pitch: 0 },
  });
  assert.equal(stale.body.players.find((player) => player.id === first.self.id)?.pose.x, 10.5);

  const breakAction: WorldAction = {
    actionId: "11111111-1111-4111-8111-111111111111",
    kind: "break",
    x: 4,
    y: 5,
    z: 6,
    expectedBlock: canonicalTerrain.blockAt(4, 5, 6),
    block: BLOCK.AIR,
  };
  const accepted = await sync(db, first.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: 0,
    actions: [breakAction],
  });
  assert.deepEqual(accepted.body.acceptedActionIds, [breakAction.actionId]);
  assert.deepEqual(accepted.body.rejectedActions, []);
  assert.equal(accepted.body.edits[0]?.block, 0);
  assert.equal(accepted.body.edits[0]?.revision, 1);

  const replayed = await sync(db, first.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 4,
    ackRevision: 0,
    actions: [breakAction],
  });
  assert.deepEqual(replayed.body.acceptedActionIds, [breakAction.actionId]);
  assert.equal(replayed.body.revision, 1);

  const conflictAction: WorldAction = {
    ...breakAction,
    actionId: "22222222-2222-4222-8222-222222222222",
  };
  const rejected = await sync(db, second.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    actions: [conflictAction],
  });
  assert.deepEqual(rejected.body.acceptedActionIds, []);
  assert.deepEqual(rejected.body.rejectedActions, [{
    actionId: conflictAction.actionId,
    x: 4,
    y: 5,
    z: 6,
    block: 0,
    reason: "BLOCK_MISMATCH",
  }]);

  const count = await db.prepare("SELECT COUNT(*) AS count FROM world_events").first<{ count: number }>();
  assert.equal(count?.count, 1);

  await db.prepare("UPDATE room_slots SET lease_until_ms = 0 WHERE player_id = ?").bind(first.self.id).run();
  const expired = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    protocol: MULTIPLAYER.protocol,
    seq: 5,
    ackRevision: 1,
    combatAckRevision: 0,
    pvpEnabled: false,
  }, first.self.token), db);
  assert.equal(expired.status, 401);
});

test("an action retry stays idempotent when the same token resumes in a new slot", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const original = (await join(db)).body;
  const position = { x: 5, y: 0, z: 0 };
  const action: WorldAction = {
    actionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    kind: "break",
    ...position,
    expectedBlock: canonicalTerrain.blockAt(position.x, position.y, position.z),
    block: BLOCK.AIR,
  };
  const accepted = await sync(db, original.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    actions: [action],
  });
  assert.deepEqual(accepted.body.acceptedActionIds, [action.actionId]);

  await db.prepare("UPDATE room_slots SET lease_until_ms = 0 WHERE player_id = ?")
    .bind(original.self.id)
    .run();
  const replacement = (await join(db)).body;
  assert.equal(replacement.self.slot, original.self.slot);
  const resumed = (await join(db, original.self.token)).body;
  assert.notEqual(resumed.self.id, original.self.id);
  assert.notEqual(resumed.self.slot, original.self.slot);

  const replayed = await sync(db, resumed.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
    actions: [action],
  });
  assert.deepEqual(replayed.body.acceptedActionIds, [action.actionId]);
  assert.deepEqual(replayed.body.rejectedActions, []);
  assert.equal(replayed.body.revision, 1);
  const eventCount = await db.prepare("SELECT COUNT(*) AS count FROM world_events")
    .first<{ count: number }>();
  assert.equal(eventCount?.count, 1);
});

test("sync validates action shape and the canonical procedural baseline", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const solid = { x: 0, y: 0, z: 0 };
  const baseline = canonicalTerrain.blockAt(solid.x, solid.y, solid.z);
  assert.notEqual(baseline, BLOCK.AIR);

  const forged = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    combatAckRevision: 0,
    pvpEnabled: false,
    actions: [{
      actionId: "33333333-3333-4333-8333-333333333333",
      kind: "place",
      ...solid,
      expectedBlock: BLOCK.AMBER_ORE,
      block: BLOCK.AMBER_LAMP,
    }],
  }, player.self.token), db);
  assert.equal(forged.status, 400);
  assert.deepEqual(await forged.json(), { code: "INVALID_ACTION_SHAPE" });

  const solidCellPlace: WorldAction = {
    actionId: "44444444-4444-4444-8444-444444444444",
    kind: "place",
    ...solid,
    expectedBlock: BLOCK.AIR,
    block: BLOCK.DIRT,
  };
  const rejected = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
    actions: [solidCellPlace],
  });
  assert.deepEqual(rejected.body.acceptedActionIds, []);
  assert.deepEqual(rejected.body.rejectedActions, [{
    actionId: solidCellPlace.actionId,
    ...solid,
    block: baseline,
    reason: "BLOCK_MISMATCH",
  }]);

  const validBreak: WorldAction = {
    actionId: "55555555-5555-4555-8555-555555555555",
    kind: "break",
    ...solid,
    expectedBlock: baseline,
    block: BLOCK.AIR,
  };
  const broken = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: 0,
    actions: [validBreak],
  });
  assert.deepEqual(broken.body.acceptedActionIds, [validBreak.actionId]);

  const validPlace: WorldAction = {
    actionId: "66666666-6666-4666-8666-666666666666",
    kind: "place",
    ...solid,
    expectedBlock: BLOCK.AIR,
    block: BLOCK.AMBER_LAMP,
  };
  const placed = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 4,
    ackRevision: broken.body.revision,
    actions: [validPlace],
  });
  assert.deepEqual(placed.body.acceptedActionIds, [validPlace.actionId]);
  assert.equal(placed.body.edits.at(-1)?.block, BLOCK.AMBER_LAMP);
});

test("sync clamps a session's acknowledged revision monotonically", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const position = { x: 1, y: 0, z: 0 };
  const baseline = canonicalTerrain.blockAt(position.x, position.y, position.z);
  assert.notEqual(baseline, BLOCK.AIR);
  const action: WorldAction = {
    actionId: "77777777-7777-4777-8777-777777777777",
    kind: "break",
    ...position,
    expectedBlock: baseline,
    block: BLOCK.AIR,
  };
  const changed = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    actions: [action],
  });
  assert.equal(changed.body.revision, 1);

  const acknowledged = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 1,
  });
  assert.deepEqual(acknowledged.body.edits, []);

  const rewound = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: 0,
  });
  assert.deepEqual(rewound.body.edits, []);
  const slot = await db.prepare("SELECT ack_revision FROM room_slots WHERE player_id = ?")
    .bind(player.self.id)
    .first<{ ack_revision: number }>();
  assert.equal(slot?.ack_revision, 1);
});

test("sync garbage-collects expired dedupe events without rewinding canonical revisions", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  const firstPosition = { x: 2, y: 0, z: 0 };
  const firstAction: WorldAction = {
    actionId: "88888888-8888-4888-8888-888888888888",
    kind: "break",
    ...firstPosition,
    expectedBlock: canonicalTerrain.blockAt(firstPosition.x, firstPosition.y, firstPosition.z),
    block: BLOCK.AIR,
  };
  const first = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: 0,
    actions: [firstAction],
  });
  assert.equal(first.body.revision, 1);

  await db.prepare("UPDATE world_events SET created_at_ms = ? WHERE action_id = ?")
    .bind(Date.now() - 300_001, firstAction.actionId)
    .run();
  const cleaned = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: 0,
  });
  const eventCount = await db.prepare("SELECT COUNT(*) AS count FROM world_events")
    .first<{ count: number }>();
  assert.equal(eventCount?.count, 0);
  assert.equal(cleaned.body.revision, 1);

  const secondPosition = { x: 3, y: 0, z: 0 };
  const secondAction: WorldAction = {
    actionId: "99999999-9999-4999-8999-999999999999",
    kind: "break",
    ...secondPosition,
    expectedBlock: canonicalTerrain.blockAt(secondPosition.x, secondPosition.y, secondPosition.z),
    block: BLOCK.AIR,
  };
  const second = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: 1,
    actions: [secondAction],
  });
  assert.deepEqual(second.body.acceptedActionIds, [secondAction.actionId]);
  assert.equal(second.body.revision, 2);
  assert.equal(second.body.edits[0]?.revision, 2);
});

test("sync caps distinct edited positions while allowing an existing position to change", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const player = (await join(db)).body;
  await db.prepare(`
    WITH digits(d) AS (
      VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)
    ), positions(n) AS (
      SELECT a.d + b.d * 10 + c.d * 100 + d.d * 1000
      FROM digits AS a CROSS JOIN digits AS b CROSS JOIN digits AS c CROSS JOIN digits AS d
    )
    INSERT INTO world_blocks (room_id, x, y, z, block, revision, updated_by, updated_at_ms)
    SELECT 'main', n % 96, CAST(n / 96 AS INTEGER) % 48, CAST(n / (96 * 48) AS INTEGER),
      ?, n + 1, 'cap-fixture', 0
    FROM positions WHERE n < ?
  `).bind(BLOCK.STONE, MULTIPLAYER.maxWorldEdits).run();
  await db.prepare(`
    INSERT INTO world_events (
      revision, action_id, room_id, player_id, x, y, z, previous_block, block, created_at_ms
    ) VALUES (?, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'main', 'cap-fixture', 0, 0, 0, 3, 0, 0)
  `).bind(MULTIPLAYER.maxWorldEdits).run();
  await db.prepare("DELETE FROM world_events").run();

  const newPosition = { x: WORLD.size - 1, y: WORLD.height - 1, z: WORLD.size - 1 };
  assert.equal(canonicalTerrain.blockAt(newPosition.x, newPosition.y, newPosition.z), BLOCK.AIR);
  const overCap: WorldAction = {
    actionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    kind: "place",
    ...newPosition,
    expectedBlock: BLOCK.AIR,
    block: BLOCK.DIRT,
  };
  const rejected = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 1,
    ackRevision: MULTIPLAYER.maxWorldEdits,
    actions: [overCap],
  });
  assert.deepEqual(rejected.body.acceptedActionIds, []);
  assert.deepEqual(rejected.body.rejectedActions, [{
    actionId: overCap.actionId,
    ...newPosition,
    block: BLOCK.AIR,
    reason: "WORLD_EDIT_LIMIT",
  }]);
  const cappedCount = await db.prepare("SELECT COUNT(*) AS count FROM world_blocks")
    .first<{ count: number }>();
  assert.equal(cappedCount?.count, MULTIPLAYER.maxWorldEdits);

  const mismatchedPosition = { x: 0, y: 0, z: 1 };
  const proceduralBlock = canonicalTerrain.blockAt(
    mismatchedPosition.x,
    mismatchedPosition.y,
    mismatchedPosition.z,
  );
  assert.notEqual(proceduralBlock, BLOCK.AIR);
  const mismatchAtCap: WorldAction = {
    actionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    kind: "place",
    ...mismatchedPosition,
    expectedBlock: BLOCK.AIR,
    block: BLOCK.DIRT,
  };
  const mismatched = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 2,
    ackRevision: MULTIPLAYER.maxWorldEdits,
    actions: [mismatchAtCap],
  });
  assert.deepEqual(mismatched.body.rejectedActions, [{
    actionId: mismatchAtCap.actionId,
    ...mismatchedPosition,
    block: proceduralBlock,
    reason: "BLOCK_MISMATCH",
  }]);

  const existingPosition = { x: 0, y: 0, z: 0 };
  const existing: WorldAction = {
    actionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    kind: "break",
    ...existingPosition,
    expectedBlock: BLOCK.STONE,
    block: BLOCK.AIR,
  };
  const accepted = await sync(db, player.self.token, {
    protocol: MULTIPLAYER.protocol,
    seq: 3,
    ackRevision: MULTIPLAYER.maxWorldEdits,
    actions: [existing],
  });
  assert.deepEqual(accepted.body.acceptedActionIds, [existing.actionId]);
  assert.equal(accepted.body.revision, MULTIPLAYER.maxWorldEdits + 1);
  assert.equal(accepted.body.edits[0]?.block, BLOCK.AIR);
  const finalCount = await db.prepare("SELECT COUNT(*) AS count FROM world_blocks")
    .first<{ count: number }>();
  assert.equal(finalCount?.count, MULTIPLAYER.maxWorldEdits);
});

test("multiplayer endpoints reject wrong methods, content types and oversized JSON", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const wrongMethod = await handleMultiplayerRequest(new Request("https://game.example/api/multiplayer/join"), db);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");

  const wrongType = await handleMultiplayerRequest(new Request("https://game.example/api/multiplayer/join", {
    method: "POST",
    body: JSON.stringify({ protocol: MULTIPLAYER.protocol }),
  }), db);
  assert.equal(wrongType.status, 400);

  const jsonpType = await handleMultiplayerRequest(new Request("https://game.example/api/multiplayer/join", {
    method: "POST",
    headers: { "content-type": "application/jsonp" },
    body: JSON.stringify({ protocol: MULTIPLAYER.protocol }),
  }), db);
  assert.equal(jsonpType.status, 400);

  const oversized = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", {
    protocol: MULTIPLAYER.protocol,
    padding: "x".repeat(2_000),
  }), db);
  assert.equal(oversized.status, 400);
});

test("the Worker routes multiplayer before image optimization and vinext", () => {
  const source = readFileSync(new URL("../../worker/index.ts", import.meta.url), "utf8");
  assert.match(source, /import \{ handleMultiplayerRequest \} from "\.\/multiplayer"/);
  const multiplayerRoute = source.indexOf("handleMultiplayerRequest(request, env.DB)");
  const imageRoute = source.indexOf('url.pathname === "/_vinext/image"');
  const vinextRoute = source.indexOf("handler.fetch(request, env, ctx)");
  assert.ok(multiplayerRoute >= 0);
  assert.ok(multiplayerRoute < imageRoute);
  assert.ok(imageRoute < vinextRoute);
});
