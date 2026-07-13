import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { MULTIPLAYER, type JoinResponse, type SyncResponse, type WorldAction } from "../../app/game/multiplayer/contracts";
import { WORLD } from "../../app/game/config";
import { BLOCK } from "../../app/game/types";
import { createTerrain } from "../../app/game/world/terrain";
import { handleMultiplayerRequest } from "../../worker/multiplayer";

const CANONICAL_SEED = 1836020595;
const canonicalTerrain = createTerrain(CANONICAL_SEED, WORLD.size, WORLD.height, WORLD.size);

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
    protocol: 1,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  }), db);
  return { response, body: await response.json() as JoinResponse };
}

async function sync(db: D1Database, token: string, body: Record<string, unknown>): Promise<{ response: Response; body: SyncResponse }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", body, token), db);
  return { response, body: await response.json() as SyncResponse };
}

function assertJsonHeaders(response: Response): void {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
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

  const full = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", { protocol: 1 }), db);
  assert.equal(full.status, 409);
  assertJsonHeaders(full);
  assert.deepEqual(await full.json(), { code: "ROOM_FULL", active: 10, maxPlayers: 10 });
});

test("sync authenticates leases, orders poses and applies idempotent expected-block actions", { concurrency: false }, async (t) => {
  const db = await createD1(t);
  const first = (await join(db)).body;
  const second = (await join(db)).body;

  const unauthorized = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
    seq: 3,
    ackRevision: 0,
    actions: [breakAction],
  });
  assert.deepEqual(accepted.body.acceptedActionIds, [breakAction.actionId]);
  assert.deepEqual(accepted.body.rejectedActions, []);
  assert.equal(accepted.body.edits[0]?.block, 0);
  assert.equal(accepted.body.edits[0]?.revision, 1);

  const replayed = await sync(db, first.self.token, {
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
    seq: 5,
    ackRevision: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
    seq: 1,
    ackRevision: 0,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
    seq: 1,
    ackRevision: 0,
    actions: [action],
  });
  assert.equal(changed.body.revision, 1);

  const acknowledged = await sync(db, player.self.token, {
    protocol: 1,
    seq: 2,
    ackRevision: 1,
  });
  assert.deepEqual(acknowledged.body.edits, []);

  const rewound = await sync(db, player.self.token, {
    protocol: 1,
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
    protocol: 1,
    seq: 1,
    ackRevision: 0,
    actions: [firstAction],
  });
  assert.equal(first.body.revision, 1);

  await db.prepare("UPDATE world_events SET created_at_ms = ? WHERE action_id = ?")
    .bind(Date.now() - 300_001, firstAction.actionId)
    .run();
  const cleaned = await sync(db, player.self.token, {
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    protocol: 1,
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
    body: JSON.stringify({ protocol: 1 }),
  }), db);
  assert.equal(wrongType.status, 400);

  const jsonpType = await handleMultiplayerRequest(new Request("https://game.example/api/multiplayer/join", {
    method: "POST",
    headers: { "content-type": "application/jsonp" },
    body: JSON.stringify({ protocol: 1 }),
  }), db);
  assert.equal(jsonpType.status, 400);

  const oversized = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", {
    protocol: 1,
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
