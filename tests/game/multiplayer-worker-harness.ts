import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import {
  MULTIPLAYER,
  type JoinResponse,
  type JoinResponseV2,
  type SyncResponse,
  type SyncResponseV2,
} from "../../app/game/multiplayer/contracts";
import { WORLD } from "../../app/game/config";
import { canonicalSpawn, createTerrain } from "../../app/game/world/terrain";
import { handleMultiplayerRequest } from "../../worker/multiplayer";

export const CANONICAL_SEED = 1836020595;
export const canonicalTerrain = createTerrain(
  CANONICAL_SEED,
  WORLD.size,
  WORLD.height,
  WORLD.size,
);

export function canonicalSpawnPose(): { x: number; y: number; z: number; yaw: number; pitch: number } {
  const spawn = canonicalSpawn(canonicalTerrain, WORLD.size, WORLD.size);
  return {
    ...spawn,
    yaw: 0,
    pitch: 0,
  };
}

export async function createD1(t: TestContext): Promise<D1Database> {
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

export function jsonRequest(path: string, body: unknown, token?: string): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return new Request(`https://game.example${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export async function join(
  db: D1Database,
  sessionToken?: string,
): Promise<{ response: Response; body: JoinResponse }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", {
    protocol: MULTIPLAYER.protocol,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  }), db);
  return { response, body: await response.json() as JoinResponse };
}

export async function sync(
  db: D1Database,
  token: string,
  body: Record<string, unknown>,
): Promise<{ response: Response; body: SyncResponse }> {
  const lifeSeq = body.lifeSeq ?? 0;
  const actions = Array.isArray(body.actions)
    ? body.actions.map((action) => ({ lifeSeq, ...(action as Record<string, unknown>) }))
    : body.actions;
  const combatActions = Array.isArray(body.combatActions)
    ? body.combatActions.map((action) => ({
      lifeSeq,
      targetLifeSeq: 0,
      ...(action as Record<string, unknown>),
    }))
    : body.combatActions;
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    ...body,
    protocol: MULTIPLAYER.protocol,
    lifeSeq,
    combatAckRevision: body.combatAckRevision ?? 0,
    pvpEnabled: body.pvpEnabled ?? false,
    ...(actions === undefined ? {} : { actions }),
    ...(combatActions === undefined ? {} : { combatActions }),
  }, token), db);
  return { response, body: await response.json() as SyncResponse };
}

export async function joinV2(
  db: D1Database,
  sessionToken?: string,
): Promise<{ response: Response; body: JoinResponseV2 }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/join", {
    protocol: MULTIPLAYER.legacyProtocol,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  }), db);
  return { response, body: await response.json() as JoinResponseV2 };
}

export async function syncV2(
  db: D1Database,
  token: string,
  body: Record<string, unknown>,
): Promise<{ response: Response; body: SyncResponseV2 }> {
  const response = await handleMultiplayerRequest(jsonRequest("/api/multiplayer/sync", {
    ...body,
    protocol: MULTIPLAYER.legacyProtocol,
    combatAckRevision: body.combatAckRevision ?? 0,
    pvpEnabled: body.pvpEnabled ?? false,
  }, token), db);
  return { response, body: await response.json() as SyncResponseV2 };
}

export function assertJsonHeaders(response: Response): void {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
}

export async function atTime<T>(now: number, operation: () => Promise<T>): Promise<T> {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return await operation();
  } finally {
    Date.now = originalNow;
  }
}

export async function trustCombatPose(db: D1Database, ...playerIds: string[]): Promise<void> {
  assert.ok(playerIds.length > 0);
  const placeholders = playerIds.map(() => "?").join(", ");
  await db.prepare(`
    UPDATE room_slots
    SET combat_pose_trusted = 1, pvp_enabled = 1
    WHERE player_id IN (${placeholders})
  `).bind(...playerIds).run();
}

export function makeAsyncBarrier(participants: number): () => Promise<void> {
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

export function interleavedSyncDatabase(
  db: D1Database,
  waitForPreRead: () => Promise<void>,
  batchDelayMs: number,
  waitBeforeFirstBatch?: () => Promise<void>,
): D1Database {
  let firstBatch = true;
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
          if (firstBatch) {
            firstBatch = false;
            await waitBeforeFirstBatch?.();
          }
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

export function pauseBeforeMatchingBatch(
  db: D1Database,
  queryFragment: string,
  pause: () => Promise<void>,
): D1Database {
  const statementQueries = new WeakMap<object, string>();
  const statementTargets = new WeakMap<object, D1PreparedStatement>();
  let paused = false;
  const pauseOnce = async (): Promise<void> => {
    if (paused) return;
    paused = true;
    await pause();
  };
  const wrapStatement = (
    statement: D1PreparedStatement,
    query: string,
  ): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), query);
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    statementQueries.set(proxy, query);
    statementTargets.set(proxy, statement);
    return proxy;
  };

  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query), query);
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const shouldPause = statements.some((statement) =>
            statementQueries.get(statement)?.includes(queryFragment) === true
          );
          if (shouldPause) await pauseOnce();
          return target.batch(statements.map((statement) =>
            statementTargets.get(statement) ?? statement
          ));
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
