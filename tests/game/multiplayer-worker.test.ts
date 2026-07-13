import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { type JoinResponse, type SyncResponse, type WorldAction } from "../../app/game/multiplayer/contracts";
import { handleMultiplayerRequest } from "../../worker/multiplayer";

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
  const migrationFile = readdirSync(drizzleDirectory).find((file) => file.endsWith(".sql"));
  assert.ok(migrationFile);
  const migration = readFileSync(`${drizzleDirectory}/${migrationFile}`, "utf8");
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) await db.prepare(statement).run();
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
    expectedBlock: 1,
    block: 0,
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
