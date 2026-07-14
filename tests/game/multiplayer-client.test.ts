import assert from "node:assert/strict";
import test from "node:test";
import {
  MultiplayerClient,
  multiplayerStatusLabel,
  type MultiplayerAdapter,
  type MultiplayerClock,
  type MultiplayerTokenStore,
} from "../../app/game/multiplayer/MultiplayerClient";
import {
  MULTIPLAYER,
  type CombatEvent,
  type JoinResponse,
  type SyncResponse,
  type WorldAction,
} from "../../app/game/multiplayer/contracts";

const SESSION_TOKEN = "A".repeat(43);
const SELF_ID = "00000000-0000-4000-8000-000000000001";
const TARGET_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_TARGET_ID = "00000000-0000-4000-8000-000000000003";
const REPLACEMENT_SELF_ID = "00000000-0000-4000-8000-000000000004";

class FakeClock implements MultiplayerClock {
  nowValue = 121_000;
  nowCalls = 0;
  nextId = 1;
  readonly timers = new Map<number, { callback: () => void | Promise<void>; delay: number }>();
  readonly cleared: number[] = [];
  throwOnSet = false;
  throwOnClear = false;

  now = (): number => {
    this.nowCalls += 1;
    return this.nowValue;
  };

  setTimeout = (callback: () => void | Promise<void>, delay: number): number => {
    if (this.throwOnSet) throw new Error("setTimeout failed");
    const id = this.nextId++;
    this.timers.set(id, { callback, delay });
    return id;
  };

  clearTimeout = (id: unknown): void => {
    if (this.throwOnClear) throw new Error("clearTimeout failed");
    if (typeof id !== "number") return;
    this.cleared.push(id);
    this.timers.delete(id);
  };

  delays(): number[] {
    return [...this.timers.values()].map(({ delay }) => delay);
  }

  async runNext(): Promise<void> {
    const entry = this.timers.entries().next().value as
      | [number, { callback: () => void | Promise<void>; delay: number }]
      | undefined;
    assert.ok(entry, "expected a scheduled timer");
    this.timers.delete(entry[0]);
    await entry[1].callback();
  }
}

class FakeTokenStore implements MultiplayerTokenStore {
  value: string | null = null;

  get(): string | null {
    return this.value;
  }

  set(value: string): void {
    this.value = value;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function joinResponse(overrides: Partial<JoinResponse> = {}): JoinResponse {
  return {
    protocol: MULTIPLAYER.protocol,
    room: { id: "main", seed: 37, epochMs: 1_000, maxPlayers: 10 },
    self: { id: SELF_ID, slot: 1, token: SESSION_TOKEN },
    players: [{
      id: SELF_ID,
      slot: 1,
      name: "탐험가 01",
      color: "#d8a657",
      pose: { x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 },
      stateSeq: 4,
      pvpEnabled: false,
      combatReady: true,
      attackSeq: 0,
      hurtSeq: 0,
      updatedAtMs: 120_000,
    }],
    edits: [],
    revision: 0,
    serverTimeMs: 121_000,
    leaseUntilMs: 141_000,
    leaseMs: 20_000,
    syncMs: 1_250,
    ...overrides,
  };
}

function syncResponse(overrides: Partial<SyncResponse> = {}): SyncResponse {
  return {
    protocol: MULTIPLAYER.protocol,
    serverTimeMs: 122_250,
    leaseUntilMs: 142_250,
    players: joinResponse().players,
    edits: [],
    revision: 0,
    acceptedActionIds: [],
    rejectedActions: [],
    combatEvents: [],
    acceptedCombatActionIds: [],
    rejectedCombatActions: [],
    ...overrides,
  };
}

function applied(
  handledWorldActionIds: readonly string[] = [],
  combatRevision = 0,
): { handledWorldActionIds: readonly string[]; combatRevision: number } {
  return { handledWorldActionIds, combatRevision };
}

function targetPlayer(overrides: Partial<JoinResponse["players"][number]> = {}): JoinResponse["players"][number] {
  return {
    ...joinResponse().players[0]!,
    id: TARGET_ID,
    slot: 2,
    name: "탐험가 02",
    color: "#7fb069",
    pose: { x: 48.5, y: 24, z: 46.5, yaw: Math.PI, pitch: 0 },
    pvpEnabled: true,
    ...overrides,
  };
}

function combatEvent(overrides: Partial<CombatEvent> = {}): CombatEvent {
  return {
    revision: 1,
    actionId: "00000000-0000-4000-8000-000000000101",
    attackerPlayerId: TARGET_ID,
    damage: 2,
    createdAtMs: 122_000,
    ...overrides,
  };
}

test("join publishes the canonical shared room and persists only the server token", async () => {
  const clock = new FakeClock();
  const tokenStore = new FakeTokenStore();
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore,
    fetch: async (input, init) => {
      requests.push({ input, init });
      return jsonResponse(joinResponse());
    },
  });

  assert.equal(client.getSnapshot().status.state, "connecting");
  await client.join();

  const snapshot = client.getSnapshot();
  assert.equal(snapshot.status.state, "online");
  assert.equal(snapshot.room?.id, "main");
  assert.equal(snapshot.room?.seed, 37);
  assert.equal(snapshot.timeOfDay, 0.25);
  assert.ok(clock.nowCalls > 0);
  assert.equal(tokenStore.value, SESSION_TOKEN);
  assert.equal(requests[0]?.input, "/api/multiplayer/join");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), { protocol: MULTIPLAYER.protocol });
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("a full room publishes full and retries join after five seconds", async () => {
  const clock = new FakeClock();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse({ code: "ROOM_FULL", active: 10, maxPlayers: 10 }, 409),
  });

  await assert.doesNotReject(client.join());

  assert.deepEqual(client.getSnapshot().status, { state: "full", active: 10, maxPlayers: 10 });
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  assert.deepEqual(clock.delays(), [MULTIPLAYER.retryMs]);
});

test("network and JSON failures become reconnecting without escaping", async () => {
  const rejected = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore: new FakeTokenStore(),
    fetch: async () => {
      throw new Error("offline");
    },
  });
  await assert.doesNotReject(rejected.join());
  assert.equal(rejected.getSnapshot().status.state, "reconnecting");

  const invalidJson = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore: new FakeTokenStore(),
    fetch: async () => new Response("{", { status: 200 }),
  });
  await assert.doesNotReject(invalidJson.join());
  assert.equal(invalidJson.getSnapshot().status.state, "reconnecting");
});

test("an invalid persisted token is ignored so join can recover", async () => {
  const tokenStore = new FakeTokenStore();
  tokenStore.value = "legacy-token";
  let requestBody: unknown;
  const client = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore,
    fetch: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      return jsonResponse(joinResponse());
    },
  });

  await client.join();

  assert.deepEqual(requestBody, { protocol: MULTIPLAYER.protocol });
  assert.equal(client.getSnapshot().status.state, "online");
});

test("malformed nested response data is contained as reconnecting", async () => {
  const malformedPlayer = {
    ...joinResponse().players[0],
    stateSeq: "not-a-sequence",
  } as unknown as JoinResponse["players"][number];
  const client = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse({ players: [malformedPlayer] })),
  });

  await assert.doesNotReject(client.join());

  assert.equal(client.getSnapshot().status.state, "reconnecting");
});

test("join rejects a malformed server session token", async () => {
  const client = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse({
      self: { id: SELF_ID, slot: 1, token: "server-token" },
    })),
  });

  await assert.doesNotReject(client.join());

  assert.equal(client.getSnapshot().status.state, "reconnecting");
});

test("join rejects oversized and duplicate player collections", async () => {
  const base = joinResponse().players[0];
  assert.ok(base);
  const malformedCollections = [
    Array.from({ length: 11 }, (_, index) => ({
      ...base,
      id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
      slot: (index % 10) + 1,
    })),
    [base, { ...base, id: OTHER_TARGET_ID }],
    [base, { ...base, slot: 2 }],
  ];

  for (const players of malformedCollections) {
    const client = new MultiplayerClient({
      clock: new FakeClock(),
      tokenStore: new FakeTokenStore(),
      fetch: async () => jsonResponse(joinResponse({ players })),
    });
    await assert.doesNotReject(client.join());
    assert.equal(client.getSnapshot().status.state, "reconnecting");
  }
});

test("sync rejects oversized and duplicate player collections", async () => {
  const base = joinResponse().players[0];
  assert.ok(base);
  const malformedCollections = [
    Array.from({ length: 11 }, (_, index) => ({
      ...base,
      id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
      slot: (index % 10) + 1,
    })),
    [base, { ...base, id: OTHER_TARGET_ID }],
    [base, { ...base, slot: 2 }],
  ];

  for (const players of malformedCollections) {
    const clock = new FakeClock();
    let requests = 0;
    const client = new MultiplayerClient({
      clock,
      tokenStore: new FakeTokenStore(),
      fetch: async () => jsonResponse(requests++ === 0 ? joinResponse() : syncResponse({ players })),
    });
    await client.join();
    await assert.doesNotReject(clock.runNext());
    assert.equal(client.getSnapshot().status.state, "reconnecting");
  }
});

test("throwing setTimeout never rejects join and publishes reconnecting", async () => {
  const clock = new FakeClock();
  clock.throwOnSet = true;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse()),
  });

  await assert.doesNotReject(client.join());

  assert.equal(client.getSnapshot().status.state, "reconnecting");
});

test("throwing setTimeout never escapes a polling callback", async () => {
  const clock = new FakeClock();
  let requests = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(requests++ === 0 ? joinResponse() : syncResponse()),
  });
  await client.join();
  clock.throwOnSet = true;

  await assert.doesNotReject(clock.runNext());

  assert.equal(client.getSnapshot().status.state, "reconnecting");
});

test("throwing clearTimeout never escapes start or stop", async () => {
  const clock = new FakeClock();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse()),
  });
  await client.join();
  clock.throwOnClear = true;

  assert.doesNotThrow(() => client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  }));
  assert.equal(client.getSnapshot().status.state, "reconnecting");
  assert.doesNotThrow(() => client.stop());
});

test("a stale timer cannot erase a reactivated generation's reservation", async () => {
  const clock = new FakeClock();
  const requests: Array<RequestInfo | URL> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input) => {
      requests.push(input);
      return jsonResponse(input === "/api/multiplayer/join" ? joinResponse() : syncResponse());
    },
  });
  await client.join();
  clock.throwOnClear = true;

  client.stop();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });

  assert.equal(clock.timers.size, 2);
  await clock.runNext();
  assert.equal(requests.length, 1);
  assert.equal(clock.timers.size, 1);

  clock.throwOnClear = false;
  client.stop();
  assert.equal(clock.timers.size, 0);
});

test("a same-generation stale timer cannot start an obsolete request", async () => {
  const clock = new FakeClock();
  const requests: Array<RequestInfo | URL> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input) => {
      requests.push(input);
      return jsonResponse(input === "/api/multiplayer/join" ? joinResponse() : syncResponse());
    },
  });
  await client.join();
  clock.throwOnClear = true;

  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });

  assert.equal(clock.timers.size, 2);
  await clock.runNext();
  assert.equal(requests.length, 1);
  assert.equal(clock.timers.size, 1);

  clock.throwOnClear = false;
  client.stop();
  assert.equal(clock.timers.size, 0);
});

test("stop clears an already scheduled poll", async () => {
  const clock = new FakeClock();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse()),
  });

  await client.join();
  assert.equal(clock.timers.size, 1);
  client.stop();

  assert.equal(clock.timers.size, 0);
  assert.equal(clock.cleared.length, 1);
});

test("stop ignores an in-flight join completion", async () => {
  const clock = new FakeClock();
  let resolveFetch!: (response: Response) => void;
  const pendingResponse = new Promise<Response>((resolve) => {
    resolveFetch = resolve;
  });
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => pendingResponse,
  });
  let publications = 0;
  client.subscribe(() => publications += 1);

  const pendingJoin = client.join();
  client.stop();
  resolveFetch(jsonResponse(joinResponse()));
  await pendingJoin;

  assert.equal(client.getSnapshot().status.state, "connecting");
  assert.equal(publications, 0);
  assert.equal(clock.timers.size, 0);
});

test("start and repeated join share one pending join flight", async (context) => {
  const clock = new FakeClock();
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let joinRequests = 0;
  let resolveJoin!: (response: Response) => void;
  const pendingJoinResponse = new Promise<Response>((resolve) => {
    resolveJoin = resolve;
  });
  const joinedPlayer = {
    ...joinResponse().players[0]!,
    name: "joined-once",
    stateSeq: 20,
    updatedAtMs: 200_000,
  };
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") {
        joinRequests += 1;
        if (joinRequests === 1) return pendingJoinResponse;
        return jsonResponse(joinResponse({ revision: 99 }));
      }
      return jsonResponse(syncResponse({ revision: 11 }));
    },
  });

  const firstJoin = client.join();
  context.after(async () => {
    resolveJoin(jsonResponse(joinResponse()));
    await firstJoin;
  });
  const applications: SyncResponse[] = [];
  client.start({
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      applications.push(response);
      return applied();
    },
  });
  const repeatedJoin = client.join();
  await Promise.resolve();

  assert.equal(joinRequests, 1);
  assert.equal(clock.timers.size, 0);

  resolveJoin(jsonResponse(joinResponse({
    players: [joinedPlayer],
    revision: 10,
    serverTimeMs: 200_000,
    leaseUntilMs: 220_000,
  })));
  await Promise.all([firstJoin, repeatedJoin]);

  assert.equal(client.getSnapshot().revision, 10);
  assert.equal(client.getSnapshot().serverTimeMs, 200_000);
  assert.equal(client.getSnapshot().players[0]?.name, "joined-once");
  assert.equal(applications.at(-1)?.revision, 10);
  assert.equal(clock.timers.size, 1);

  await clock.runNext();
  const syncBody = JSON.parse(String(requests[1]?.init?.body)) as {
    seq: number;
    ackRevision: number;
  };
  assert.equal(syncBody.seq, 21);
  assert.equal(syncBody.ackRevision, 10);
  assert.equal(client.getSnapshot().revision, 11);
});

test("detach removes only the matching adapter while lease polling stays active", async () => {
  const clock = new FakeClock();
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      return requests.length === 1 ? jsonResponse(joinResponse()) : jsonResponse(syncResponse());
    },
  });
  const adapter = {
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  };
  await client.join();
  client.start(adapter);

  client.detach(adapter);

  assert.equal(client.getSnapshot().status.state, "online");
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
  await clock.runNext();
  const body = JSON.parse(String(requests[1]?.init?.body)) as Record<string, unknown>;
  assert.equal("pose" in body, false);
  assert.equal(client.getSnapshot().status.state, "online");
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("detaching active gameplay opts out of PvP through one follow-up sync", async (context) => {
  const clock = new FakeClock();
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let resolveFirstSync!: (response: Response) => void;
  const firstSyncResponse = new Promise<Response>((resolve) => {
    resolveFirstSync = resolve;
  });
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (requests.length === 1) return jsonResponse(joinResponse());
      if (requests.length === 2) return firstSyncResponse;
      return jsonResponse(syncResponse());
    },
  });
  const adapter = {
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  };
  await client.join();
  client.start(adapter);
  client.setPvpEnabled(true);

  const firstFlight = clock.runNext();
  context.after(async () => {
    resolveFirstSync(jsonResponse(syncResponse()));
    await firstFlight;
  });
  await Promise.resolve();
  assert.equal(requests.length, 2);

  client.detach(adapter);

  assert.equal(client.isPvpEnabled(), false);
  assert.equal(client.getSnapshot().pvpEnabled, false);
  assert.equal(requests.length, 2);
  assert.equal(clock.timers.size, 0);

  resolveFirstSync(jsonResponse(syncResponse()));
  await firstFlight;

  assert.deepEqual(clock.delays(), [0]);
  assert.equal(requests.length, 2);
  await clock.runNext();

  const firstBody = JSON.parse(String(requests[1]?.init?.body)) as Record<string, unknown>;
  const followUpBody = JSON.parse(String(requests[2]?.init?.body)) as Record<string, unknown>;
  assert.equal(firstBody.pvpEnabled, true);
  assert.equal(followUpBody.pvpEnabled, false);
  assert.equal("pose" in followUpBody, false);
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("detaching a stale adapter preserves its active replacement", async () => {
  const clock = new FakeClock();
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      return requests.length === 1 ? jsonResponse(joinResponse()) : jsonResponse(syncResponse());
    },
  });
  const first = {
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  };
  const replacement = {
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0.5, pitch: -0.25 }),
    applySync: () => applied(),
  };
  await client.join();
  client.start(first);
  client.start(replacement);

  client.detach(first);
  await clock.runNext();

  const body = JSON.parse(String(requests[1]?.init?.body)) as { pose?: unknown };
  assert.deepEqual(body.pose, replacement.getPose());
});

test("start replacement waits for the active sync flight before sending the next sequence", async (context) => {
  const clock = new FakeClock();
  const requests: Array<{ init?: RequestInit }> = [];
  let resolveFirstSync!: (response: Response) => void;
  const firstSyncResponse = new Promise<Response>((resolve) => {
    resolveFirstSync = resolve;
  });
  const firstRemote = {
    ...joinResponse().players[0]!,
    name: "first-sync",
    stateSeq: 5,
    updatedAtMs: 122_000,
  };
  const secondRemote = {
    ...firstRemote,
    name: "second-sync",
    stateSeq: 6,
    updatedAtMs: 123_000,
  };
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (_input, init) => {
      requests.push({ init });
      if (requests.length === 1) return jsonResponse(joinResponse({ revision: 1 }));
      if (requests.length === 2) return firstSyncResponse;
      return jsonResponse(syncResponse({
        revision: 3,
        serverTimeMs: 123_000,
        leaseUntilMs: 143_000,
        players: [secondRemote],
      }));
    },
  });
  await client.join();
  client.start({
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });

  const firstFlight = clock.runNext();
  context.after(async () => {
    resolveFirstSync(jsonResponse(syncResponse()));
    await firstFlight;
  });
  await Promise.resolve();
  const replacementApplications: SyncResponse[] = [];
  client.start({
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0.5, pitch: -0.25 }),
    applySync: (response) => {
      replacementApplications.push(response);
      return applied();
    },
  });

  assert.equal(requests.length, 2);
  assert.equal(clock.timers.size, 0);

  resolveFirstSync(jsonResponse(syncResponse({
    revision: 2,
    serverTimeMs: 122_000,
    leaseUntilMs: 142_000,
    players: [firstRemote],
  })));
  await firstFlight;

  assert.equal(client.getSnapshot().revision, 2);
  assert.equal(client.getSnapshot().serverTimeMs, 122_000);
  assert.equal(client.getSnapshot().players[0]?.name, "first-sync");
  assert.equal(replacementApplications.at(-1)?.revision, 2);
  assert.equal(clock.timers.size, 1);

  await clock.runNext();

  const firstBody = JSON.parse(String(requests[1]?.init?.body)) as {
    seq: number;
    ackRevision: number;
  };
  const secondBody = JSON.parse(String(requests[2]?.init?.body)) as {
    seq: number;
    ackRevision: number;
  };
  assert.equal(firstBody.seq, 5);
  assert.equal(firstBody.ackRevision, 1);
  assert.equal(secondBody.seq, 6);
  assert.equal(secondBody.ackRevision, 2);
  assert.equal(client.getSnapshot().revision, 3);
  assert.equal(client.getSnapshot().serverTimeMs, 123_000);
  assert.equal(client.getSnapshot().players[0]?.name, "second-sync");
});

test("an old stopped flight cannot clear a newer abandoned-action tombstone", async (context) => {
  const clock = new FakeClock();
  const action: WorldAction = {
    actionId: "00000000-0000-4000-8000-000000000014",
    kind: "break",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 1,
    block: 0,
  };
  const requests: Array<{ init?: RequestInit }> = [];
  let resolveOldSync!: (response: Response) => void;
  let resolveNewSync!: (response: Response) => void;
  const oldSyncResponse = new Promise<Response>((resolve) => {
    resolveOldSync = resolve;
  });
  const newSyncResponse = new Promise<Response>((resolve) => {
    resolveNewSync = resolve;
  });
  const newJoinPlayer = {
    ...joinResponse().players[0]!,
    name: "new-generation",
    stateSeq: 20,
    updatedAtMs: 200_000,
  };
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (_input, init) => {
      requests.push({ init });
      if (requests.length === 1) return jsonResponse(joinResponse({ revision: 1 }));
      if (requests.length === 2) return oldSyncResponse;
      if (requests.length === 3) return jsonResponse(joinResponse({
        players: [newJoinPlayer],
        revision: 10,
        serverTimeMs: 200_000,
        leaseUntilMs: 220_000,
      }));
      return newSyncResponse;
    },
  });
  await client.join();
  client.enqueueAction(action);
  const oldFlight = clock.runNext();
  await Promise.resolve();
  client.abandonAction(action.actionId);
  client.stop();

  await client.join();
  client.start({
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  client.enqueueAction(action);
  const newFlight = clock.runNext();
  context.after(async () => {
    resolveOldSync(jsonResponse(syncResponse()));
    resolveNewSync(jsonResponse(syncResponse()));
    await Promise.all([oldFlight, newFlight]);
  });
  await Promise.resolve();
  client.abandonAction(action.actionId);

  const oldBody = JSON.parse(String(requests[1]?.init?.body)) as {
    seq: number;
    ackRevision: number;
  };
  const newBody = JSON.parse(String(requests[3]?.init?.body)) as {
    seq: number;
    ackRevision: number;
  };
  assert.equal(oldBody.seq, 5);
  assert.equal(oldBody.ackRevision, 1);
  assert.equal(newBody.seq, 21);
  assert.equal(newBody.ackRevision, 10);

  resolveOldSync(jsonResponse(syncResponse({
    acceptedActionIds: [action.actionId],
    revision: 2,
    serverTimeMs: 122_000,
  })));
  await oldFlight;

  assert.equal(client.getSnapshot().revision, 10);
  assert.equal(client.getSnapshot().serverTimeMs, 200_000);
  assert.equal(client.getSnapshot().players[0]?.name, "new-generation");

  resolveNewSync(jsonResponse(syncResponse({
    acceptedActionIds: [action.actionId],
    players: [{ ...newJoinPlayer, name: "new-sync", stateSeq: 21 }],
    revision: 11,
    serverTimeMs: 201_250,
    leaseUntilMs: 221_250,
  })));
  await newFlight;

  const replayed: string[] = [];
  client.start({
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      replayed.push(...response.acceptedActionIds);
      return applied();
    },
  });
  assert.deepEqual(replayed, []);
  assert.equal(client.getSnapshot().revision, 11);
  assert.equal(client.getSnapshot().serverTimeMs, 201_250);
  assert.equal(client.getSnapshot().players[0]?.name, "new-sync");
});

test("completed action results received while detached replay until a new adapter acknowledges them", async () => {
  const clock = new FakeClock();
  const accepted: WorldAction = {
    actionId: "00000000-0000-4000-8000-000000000011",
    kind: "break",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 1,
    block: 0,
  };
  const rejected: WorldAction = {
    ...accepted,
    actionId: "00000000-0000-4000-8000-000000000012",
    x: 6,
  };
  let requests = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => {
      const request = requests++;
      if (request === 0) return jsonResponse(joinResponse());
      if (request === 1) {
        return jsonResponse(syncResponse({ acceptedActionIds: [accepted.actionId] }));
      }
      return jsonResponse(syncResponse({
        rejectedActions: [{
          actionId: rejected.actionId,
          x: rejected.x,
          y: rejected.y,
          z: rejected.z,
          block: 2,
          reason: "BLOCK_MISMATCH",
        }],
      }));
    },
  });
  const detached = {
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  };
  await client.join();
  client.start(detached);
  client.enqueueAction(accepted);
  client.enqueueAction(rejected);
  client.detach(detached);

  await clock.runNext();
  await clock.runNext();

  const replayed: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      replayed.push(response);
      return applied(response.acceptedActionIds);
    },
  });
  assert.deepEqual(replayed.at(-1)?.acceptedActionIds, [accepted.actionId]);
  assert.deepEqual(replayed.at(-1)?.rejectedActions.map(({ actionId }) => actionId), [rejected.actionId]);
  assert.equal(replayed.at(-1)?.rejectedActions[0]?.reason, "BLOCK_MISMATCH");

  const afterPartialAck: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      afterPartialAck.push(response);
      return applied(response.rejectedActions.map(({ actionId }) => actionId));
    },
  });
  assert.deepEqual(afterPartialAck.at(-1)?.acceptedActionIds, []);
  assert.deepEqual(
    afterPartialAck.at(-1)?.rejectedActions.map(({ actionId }) => actionId),
    [rejected.actionId],
  );

  const afterAck: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      afterAck.push(response);
      return applied();
    },
  });
  assert.deepEqual(afterAck.at(-1)?.acceptedActionIds, []);
  assert.deepEqual(afterAck.at(-1)?.rejectedActions, []);
});

test("abandonAction removes queued work and ignores a later in-flight completion", async () => {
  const clock = new FakeClock();
  const action: WorldAction = {
    actionId: "00000000-0000-4000-8000-000000000013",
    kind: "place",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 0,
    block: 3,
  };
  const requests: Array<{ init?: RequestInit }> = [];
  let resolveSync!: (response: Response) => void;
  const pendingSyncResponse = new Promise<Response>((resolve) => {
    resolveSync = resolve;
  });
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (_input, init) => {
      requests.push({ init });
      if (requests.length === 1) return jsonResponse(joinResponse());
      if (requests.length === 2) return pendingSyncResponse;
      return jsonResponse(syncResponse());
    },
  });
  await client.join();
  client.enqueueAction(action);

  const inFlightSync = clock.runNext();
  await Promise.resolve();
  client.abandonAction(action.actionId);
  resolveSync(jsonResponse(syncResponse({ acceptedActionIds: [action.actionId] })));
  await inFlightSync;

  const body = JSON.parse(String(requests[1]?.init?.body)) as { actions?: unknown };
  assert.deepEqual(body.actions, [action]);
  await clock.runNext();
  const nextBody = JSON.parse(String(requests[2]?.init?.body)) as { actions?: unknown };
  assert.equal(nextBody.actions, undefined);
  const replayed: string[] = [];
  client.start({
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      replayed.push(...response.acceptedActionIds);
      return applied(response.acceptedActionIds);
    },
  });
  assert.deepEqual(replayed, []);
});

test("sync sends only the canonical protocol fields and contains timer callback failures", async () => {
  const clock = new FakeClock();
  const tokenStore = new FakeTokenStore();
  tokenStore.value = "persisted-token";
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const action = {
    actionId: "00000000-0000-4000-8000-000000000001",
    kind: "break",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 1,
    block: 0,
    roomId: "caller-room",
  } as WorldAction & { roomId: string };
  const client = new MultiplayerClient({
    clock,
    tokenStore,
    fetch: async (input, init) => {
      requests.push({ input, init });
      return requests.length === 1
        ? jsonResponse(joinResponse())
        : jsonResponse(syncResponse({ acceptedActionIds: [action.actionId] }));
    },
  });

  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0, roomId: "caller-room" }) as never,
    applySync: () => applied(),
  });
  client.enqueueAction(action);

  await assert.doesNotReject(clock.runNext());

  const syncRequest = requests[1];
  assert.equal(syncRequest?.input, "/api/multiplayer/sync");
  assert.equal(new Headers(syncRequest?.init?.headers).get("authorization"), `Bearer ${SESSION_TOKEN}`);
  const body = JSON.parse(String(syncRequest?.init?.body)) as Record<string, unknown>;
  assert.equal(JSON.stringify(body).includes("roomId"), false);
  assert.deepEqual(Object.keys(body).sort(), [
    "ackRevision",
    "actions",
    "combatAckRevision",
    "pose",
    "protocol",
    "pvpEnabled",
    "seq",
  ]);
  assert.equal(body.protocol, MULTIPLAYER.protocol);
  assert.equal(body.ackRevision, 0);
  assert.equal(body.seq, 5);
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("an adapter stop during sync prevents late publication and scheduling", async () => {
  const clock = new FakeClock();
  let requests = 0;
  const secondPlayer = {
    ...joinResponse().players[0],
    id: TARGET_ID,
    slot: 2,
  };
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(
      requests++ === 0
        ? joinResponse()
        : syncResponse({ players: [...joinResponse().players, secondPlayer] }),
    ),
  });
  await client.join();
  const before = client.getSnapshot();
  let publications = 0;
  let applications = 0;
  client.subscribe(() => publications += 1);
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => {
      applications += 1;
      if (applications === 2) client.stop();
      return applied();
    },
  });

  await assert.doesNotReject(clock.runNext());

  assert.equal(applications, 2);
  assert.equal(client.getSnapshot(), before);
  assert.equal(publications, 0);
  assert.equal(clock.timers.size, 0);
});

test("duel stance is reactive and replaces the normal poll with one immediate reservation", async () => {
  const clock = new FakeClock();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse()),
  });
  await client.join();
  const before = client.getSnapshot();
  let publications = 0;
  client.subscribe(() => publications += 1);

  client.setPvpEnabled(true);

  assert.equal(client.isPvpEnabled(), true);
  assert.equal(client.getSnapshot().pvpEnabled, true);
  assert.notEqual(client.getSnapshot(), before);
  assert.equal(publications, 1);
  assert.deepEqual(clock.delays(), [0]);

  client.setPvpEnabled(true);
  assert.equal(publications, 1);
  assert.deepEqual(clock.delays(), [0]);
});

test("combat readiness gates stance, attacks and one immediate pose sync reservation", async () => {
  const clock = new FakeClock();
  const self = { ...joinResponse().players[0]!, combatReady: false };
  const target = targetPlayer();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse({ players: [self, target] })),
  });
  await client.join();

  assert.equal(client.getSnapshot().combatReady, false);
  client.setPvpEnabled(true);
  assert.equal(client.isPvpEnabled(), false);
  assert.equal(client.enqueueCombatAction(TARGET_ID), null);
  assert.equal(client.syncPoseNow(), false);
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);

  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  assert.equal(client.syncPoseNow(), true);
  assert.equal(client.syncPoseNow(), true);
  assert.deepEqual(clock.delays(), [0]);
});

test("self readiness is monotonic for one identity but missing self fails closed", async () => {
  const clock = new FakeClock();
  const unready = { ...joinResponse().players[0]!, combatReady: false };
  const ready = { ...unready, combatReady: true, pvpEnabled: true };
  const target = targetPlayer();
  let syncs = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input) => {
      if (input === "/api/multiplayer/join") {
        return jsonResponse(joinResponse({ players: [unready, target] }));
      }
      syncs += 1;
      if (syncs === 1) return jsonResponse(syncResponse({ players: [ready, target] }));
      if (syncs === 2) {
        return jsonResponse(syncResponse({ players: [{ ...ready, combatReady: false }, target] }));
      }
      return jsonResponse(syncResponse({ players: [target] }));
    },
  });
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });

  await clock.runNext();
  assert.equal(client.getSnapshot().combatReady, true);
  client.setPvpEnabled(true);
  await clock.runNext();
  assert.equal(client.getSnapshot().combatReady, true);
  assert.equal(client.isPvpEnabled(), true);

  await clock.runNext();
  assert.equal(client.getSnapshot().combatReady, false);
  assert.equal(client.isPvpEnabled(), false);
  assert.equal(client.enqueueCombatAction(TARGET_ID), null);
});

test("a replacement multiplayer identity resets combat readiness and desired stance", async () => {
  const clock = new FakeClock();
  let joins = 0;
  const replacement = {
    ...joinResponse().players[0]!,
    id: REPLACEMENT_SELF_ID,
    combatReady: false,
  };
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input) => {
      if (input === "/api/multiplayer/join") {
        joins += 1;
        return joins === 1
          ? jsonResponse(joinResponse())
          : jsonResponse(joinResponse({
            self: { id: REPLACEMENT_SELF_ID, slot: 1, token: `${"B".repeat(42)}E` },
            players: [replacement],
          }));
      }
      throw new Error("sync offline");
    },
  });
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  client.setPvpEnabled(true);
  await clock.runNext();
  await clock.runNext();

  assert.equal(client.getSnapshot().self?.id, REPLACEMENT_SELF_ID);
  assert.equal(client.getSnapshot().combatReady, false);
  assert.equal(client.isPvpEnabled(), false);
});

test("combat enqueue validates both duelists and sends one world and combat action together", async () => {
  const clock = new FakeClock();
  const self = { ...joinResponse().players[0]!, attackSeq: 7 };
  const target = targetPlayer();
  const optedOut = targetPlayer({ id: OTHER_TARGET_ID, slot: 3, pvpEnabled: false });
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      return requests.length === 1
        ? jsonResponse(joinResponse({ players: [self, target, optedOut] }))
        : jsonResponse(syncResponse({ players: [self, target, optedOut] }));
    },
  });
  await client.join();

  assert.equal(client.enqueueCombatAction(TARGET_ID), null);
  client.setPvpEnabled(true);
  assert.equal(client.enqueueCombatAction(SELF_ID), null);
  assert.equal(client.enqueueCombatAction("00000000-0000-4000-8000-000000000099"), null);
  assert.equal(client.enqueueCombatAction(OTHER_TARGET_ID), null);

  const worldAction: WorldAction = {
    actionId: "00000000-0000-4000-8000-000000000201",
    kind: "break",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 1,
    block: 0,
  };
  client.enqueueAction(worldAction);
  const actionId = client.enqueueCombatAction(TARGET_ID);
  assert.match(actionId ?? "", /^[0-9a-f-]{36}$/i);
  assert.equal(client.enqueueCombatAction(TARGET_ID), null);

  await clock.runNext();

  const body = JSON.parse(String(requests[1]?.init?.body)) as Record<string, unknown>;
  assert.equal(body.pvpEnabled, true);
  assert.equal(body.combatAckRevision, 0);
  assert.deepEqual(body.actions, [worldAction]);
  assert.deepEqual(body.combatActions, [{ actionId, targetPlayerId: TARGET_ID, attackSeq: 8 }]);
});

test("an intent arriving in flight reserves one zero-delay follow-up without a concurrent fetch", async (context) => {
  const clock = new FakeClock();
  const players = [joinResponse().players[0]!, targetPlayer()];
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let resolveFirstSync!: (response: Response) => void;
  const firstSyncResponse = new Promise<Response>((resolve) => {
    resolveFirstSync = resolve;
  });
  let actionId: string | null = null;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (requests.length === 1) return jsonResponse(joinResponse({ players }));
      if (requests.length === 2) return firstSyncResponse;
      return jsonResponse(syncResponse({
        players: [{ ...players[0]!, attackSeq: 1 }, players[1]!],
        acceptedCombatActionIds: actionId ? [actionId] : [],
      }));
    },
  });
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  client.setPvpEnabled(true);

  const firstFlight = clock.runNext();
  context.after(async () => {
    resolveFirstSync(jsonResponse(syncResponse({ players })));
    await firstFlight;
  });
  await Promise.resolve();
  assert.equal(requests.length, 2);

  actionId = client.enqueueCombatAction(TARGET_ID);
  assert.ok(actionId);
  assert.equal(requests.length, 2);
  assert.equal(clock.timers.size, 0);

  resolveFirstSync(jsonResponse(syncResponse({
    players,
  })));
  await firstFlight;

  assert.deepEqual(clock.delays(), [0]);
  assert.equal(requests.length, 2);
  await clock.runNext();
  const body = JSON.parse(String(requests[2]?.init?.body)) as { combatActions?: unknown };
  assert.deepEqual(body.combatActions, [{ actionId, targetPlayerId: TARGET_ID, attackSeq: 1 }]);
});

test("a failed sync and rejoin preserve the exact pending combat action and newer desired stance", async () => {
  const clock = new FakeClock();
  const firstPlayers = [{ ...joinResponse().players[0]!, attackSeq: 7 }, targetPlayer()];
  const resumedPlayers = [
    { ...joinResponse().players[0]!, attackSeq: 8, pvpEnabled: false },
    targetPlayer(),
  ];
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let syncRequests = 0;
  let actionId: string | null = null;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") {
        return jsonResponse(joinResponse({ players: requests.length === 1 ? firstPlayers : resumedPlayers }));
      }
      syncRequests += 1;
      if (syncRequests === 1) throw new Error("response lost after submission");
      return jsonResponse(syncResponse({
        players: resumedPlayers,
        acceptedCombatActionIds: actionId ? [actionId] : [],
      }));
    },
  });
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  });
  client.setPvpEnabled(true);
  actionId = client.enqueueCombatAction(TARGET_ID);
  assert.ok(actionId);

  await clock.runNext();
  const firstBody = JSON.parse(String(requests[1]?.init?.body)) as { combatActions: unknown };
  assert.deepEqual(firstBody.combatActions, [{ actionId, targetPlayerId: TARGET_ID, attackSeq: 8 }]);
  assert.equal(client.getSnapshot().status.state, "reconnecting");

  await clock.runNext();
  assert.equal(client.isPvpEnabled(), true);
  assert.equal(client.getSnapshot().pvpEnabled, true);
  assert.deepEqual(clock.delays(), [0]);

  await clock.runNext();
  const retryBody = JSON.parse(String(requests[3]?.init?.body)) as { combatActions: unknown };
  assert.deepEqual(retryBody.combatActions, firstBody.combatActions);
  assert.notEqual(client.enqueueCombatAction(TARGET_ID), null);
});

test("adapter failures cache accepted and rejected combat results without resubmitting", async () => {
  for (const outcome of ["accepted", "rejected"] as const) {
    const clock = new FakeClock();
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    let actionId: string | null = null;
    const selfAttackSeq = outcome === "accepted" ? 1 : 0;
    const initialPlayers = [joinResponse().players[0]!, targetPlayer()];
    const resolvedPlayers = [{ ...initialPlayers[0]!, attackSeq: selfAttackSeq }, initialPlayers[1]!];
    let joins = 0;
    let syncs = 0;
    const client = new MultiplayerClient({
      clock,
      tokenStore: new FakeTokenStore(),
      fetch: async (input, init) => {
        requests.push({ input, init });
        if (input === "/api/multiplayer/join") {
          joins += 1;
          return jsonResponse(joinResponse({ players: joins === 1 ? initialPlayers : resolvedPlayers }));
        }
        syncs += 1;
        const body = JSON.parse(String(init?.body)) as { combatActions?: unknown[] };
        if (syncs > 1 && body.combatActions !== undefined) {
          return jsonResponse(syncResponse({
            players: resolvedPlayers,
            acceptedCombatActionIds: outcome === "rejected" && actionId ? [actionId] : [],
            rejectedCombatActions: outcome === "accepted" && actionId
              ? [{ actionId, reason: "COOLDOWN" }]
              : [],
          }));
        }
        if (syncs > 1) return jsonResponse(syncResponse({ players: resolvedPlayers }));
        return jsonResponse(syncResponse({
          players: resolvedPlayers,
          acceptedCombatActionIds: outcome === "accepted" && actionId ? [actionId] : [],
          rejectedCombatActions: outcome === "rejected" && actionId
            ? [{ actionId, reason: "COOLDOWN" }]
            : [],
        }));
      },
    });
    await client.join();
    const throwingAdapter: MultiplayerAdapter = {
      getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
      applySync: (response) => {
        const hasResolution = response.acceptedCombatActionIds.length > 0 ||
          response.rejectedCombatActions.length > 0;
        if (hasResolution) throw new Error("combat feedback failed");
        return applied();
      },
    };
    client.start(throwingAdapter);
    client.setPvpEnabled(true);
    actionId = client.enqueueCombatAction(TARGET_ID);
    assert.ok(actionId, outcome);

    await clock.runNext();
    assert.equal(client.getSnapshot().status.state, "reconnecting", outcome);
    client.detach(throwingAdapter);
    await clock.runNext();
    await clock.runNext();

    const secondSyncBody = JSON.parse(String(requests[3]?.init?.body)) as { combatActions?: unknown };
    assert.equal(secondSyncBody.combatActions, undefined, outcome);
    const replayed: Array<{ accepted: string[]; rejected: string[] }> = [];
    client.start({
      getPose: throwingAdapter.getPose,
      applySync: (response) => {
        replayed.push({
          accepted: response.acceptedCombatActionIds,
          rejected: response.rejectedCombatActions.map(({ actionId: id }) => id),
        });
        return applied();
      },
    });
    assert.deepEqual(replayed.at(-1), outcome === "accepted"
      ? { accepted: [actionId], rejected: [] }
      : { accepted: [], rejected: [actionId] }, outcome);
    client.setPvpEnabled(true);
    assert.notEqual(client.enqueueCombatAction(TARGET_ID), null, outcome);
  }
});

test("a detached adapter replays the first rejection without a delayed accepted hit", async () => {
  const clock = new FakeClock();
  const players = [joinResponse().players[0]!, targetPlayer()];
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let actionId: string | null = null;
  let syncs = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") return jsonResponse(joinResponse({ players }));
      syncs += 1;
      const body = JSON.parse(String(init?.body)) as { combatActions?: unknown[] };
      return jsonResponse(syncResponse({
        players,
        acceptedCombatActionIds: syncs > 1 && body.combatActions !== undefined && actionId ? [actionId] : [],
        rejectedCombatActions: syncs === 1 && actionId
          ? [{ actionId, reason: "NOT_AIMED" }]
          : [],
      }));
    },
  });
  await client.join();
  const detached: MultiplayerAdapter = {
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: () => applied(),
  };
  client.start(detached);
  client.setPvpEnabled(true);
  actionId = client.enqueueCombatAction(TARGET_ID);
  assert.ok(actionId);
  client.detach(detached);

  await clock.runNext();
  await clock.runNext();

  const secondBody = JSON.parse(String(requests[2]?.init?.body)) as { combatActions?: unknown };
  assert.equal(secondBody.combatActions, undefined);
  const replayed: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      replayed.push(response);
      return applied();
    },
  });
  assert.deepEqual(replayed.at(-1)?.acceptedCombatActionIds, []);
  assert.deepEqual(replayed.at(-1)?.rejectedCombatActions, [{ actionId, reason: "NOT_AIMED" }]);
  client.setPvpEnabled(true);
  assert.notEqual(client.enqueueCombatAction(TARGET_ID), null);
});

test("world resolutions are validated against only the actions submitted by that flight", async () => {
  const actionA: WorldAction = {
    actionId: "00000000-0000-4000-8000-000000000211",
    kind: "break",
    x: 3,
    y: 4,
    z: 5,
    expectedBlock: 1,
    block: 0,
  };
  const actionB: WorldAction = {
    ...actionA,
    actionId: "00000000-0000-4000-8000-000000000212",
    x: 6,
  };
  const rejectedA = {
    actionId: actionA.actionId,
    x: actionA.x,
    y: actionA.y,
    z: actionA.z,
    block: 2 as const,
    reason: "BLOCK_MISMATCH" as const,
  };
  const rejectedB = {
    ...rejectedA,
    actionId: actionB.actionId,
    x: actionB.x,
  };
  const malicious = [
    {
      name: "unsubmitted accepted B",
      response: syncResponse({ acceptedActionIds: [actionB.actionId] }),
    },
    {
      name: "accepted A plus unsubmitted rejected B",
      response: syncResponse({ acceptedActionIds: [actionA.actionId], rejectedActions: [rejectedB] }),
    },
    {
      name: "rejected A at B coordinates",
      response: syncResponse({ rejectedActions: [{ ...rejectedA, x: actionB.x }] }),
    },
    {
      name: "duplicate rejected A",
      response: syncResponse({ rejectedActions: [rejectedA, rejectedA] }),
    },
  ];

  for (const candidate of malicious) {
    const clock = new FakeClock();
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    let syncs = 0;
    const client = new MultiplayerClient({
      clock,
      tokenStore: new FakeTokenStore(),
      fetch: async (input, init) => {
        requests.push({ input, init });
        if (input === "/api/multiplayer/join") return jsonResponse(joinResponse());
        syncs += 1;
        return jsonResponse(syncs === 1 ? candidate.response : syncResponse());
      },
    });
    const delivered: string[] = [];
    await client.join();
    client.start({
      getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
      applySync: (response) => {
        delivered.push(
          ...response.acceptedActionIds,
          ...response.rejectedActions.map(({ actionId }) => actionId),
        );
        return applied([...response.acceptedActionIds, ...response.rejectedActions.map(({ actionId }) => actionId)]);
      },
    });
    client.enqueueAction(actionA);

    await clock.runNext();
    assert.equal(client.getSnapshot().status.state, "reconnecting", candidate.name);
    assert.deepEqual(delivered, [], candidate.name);
    await clock.runNext();
    await clock.runNext();

    const retry = JSON.parse(String(requests[3]?.init?.body)) as { actions?: unknown };
    assert.deepEqual(retry.actions, [actionA], candidate.name);
  }
});

test("combat ack advances only after adapter success and stale revisions are not delivered again", async () => {
  const clock = new FakeClock();
  const eventFour = combatEvent({ revision: 4, actionId: "00000000-0000-4000-8000-000000000104" });
  const eventFive = combatEvent({ revision: 5, actionId: "00000000-0000-4000-8000-000000000105" });
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let syncRequests = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") return jsonResponse(joinResponse());
      syncRequests += 1;
      return jsonResponse(syncRequests === 1
        ? syncResponse({ combatEvents: [eventFour] })
        : syncRequests === 2
          ? syncResponse({ combatEvents: [eventFour, eventFive] })
          : syncResponse());
    },
  });
  const delivered: number[][] = [];
  let appliedRevision = 0;
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      if (response.combatEvents.length > 0) {
        delivered.push(response.combatEvents.map(({ revision }) => revision));
        appliedRevision = response.combatEvents.at(-1)!.revision;
      }
      return applied([], appliedRevision);
    },
  });

  await clock.runNext();
  await clock.runNext();
  const secondBody = JSON.parse(String(requests[2]?.init?.body)) as { combatAckRevision: number };
  assert.equal(secondBody.combatAckRevision, 4);
  assert.deepEqual(delivered, [[4], [5]]);

  await clock.runNext();
  const thirdBody = JSON.parse(String(requests[3]?.init?.body)) as { combatAckRevision: number };
  assert.equal(thirdBody.combatAckRevision, 5);
});

test("partial combat acknowledgement redelivers only the unapplied suffix", async () => {
  const clock = new FakeClock();
  const eventFour = combatEvent({ revision: 4, actionId: "00000000-0000-4000-8000-000000000114" });
  const eventFive = combatEvent({ revision: 5, actionId: "00000000-0000-4000-8000-000000000115" });
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let syncs = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") return jsonResponse(joinResponse());
      syncs += 1;
      return jsonResponse(syncs <= 2
        ? syncResponse({ combatEvents: [eventFour, eventFive] })
        : syncResponse());
    },
  });
  const delivered: number[][] = [];
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      if (response.combatEvents.length === 0) return applied([], delivered.length === 0 ? 0 : 5);
      delivered.push(response.combatEvents.map(({ revision }) => revision));
      return applied([], response.combatEvents[0]!.revision === 4 && delivered.length === 1 ? 4 : 5);
    },
  });

  await clock.runNext();
  await clock.runNext();

  const secondBody = JSON.parse(String(requests[2]?.init?.body)) as { combatAckRevision: number };
  assert.equal(secondBody.combatAckRevision, 4);
  assert.deepEqual(delivered, [[4, 5], [5]]);
});

test("invalid adapter combat revisions never advance acknowledgement", async () => {
  const incoming = combatEvent({ revision: 4, actionId: "00000000-0000-4000-8000-000000000124" });
  for (const invalidRevision of [-1, 0.5, 5]) {
    const clock = new FakeClock();
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    let syncs = 0;
    const client = new MultiplayerClient({
      clock,
      tokenStore: new FakeTokenStore(),
      fetch: async (input, init) => {
        requests.push({ input, init });
        if (input === "/api/multiplayer/join") return jsonResponse(joinResponse());
        syncs += 1;
        return jsonResponse(syncs === 1 ? syncResponse({ combatEvents: [incoming] }) : syncResponse());
      },
    });
    const adapter: MultiplayerAdapter = {
      getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
      applySync: (response) => response.combatEvents.length > 0
        ? applied([], invalidRevision)
        : applied(),
    };
    await client.join();
    client.start(adapter);

    await clock.runNext();
    assert.equal(client.getSnapshot().status.state, "reconnecting", String(invalidRevision));
    client.detach(adapter);
    await clock.runNext();
    await clock.runNext();

    const retryBody = JSON.parse(String(requests[3]?.init?.body)) as { combatAckRevision: number };
    assert.equal(retryBody.combatAckRevision, 0, String(invalidRevision));
  }
});

test("an adapter throw leaves combat ack unadvanced for the retry after rejoin", async () => {
  const clock = new FakeClock();
  const incoming = combatEvent({ revision: 9, actionId: "00000000-0000-4000-8000-000000000109" });
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  let syncRequests = 0;
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async (input, init) => {
      requests.push({ input, init });
      if (input === "/api/multiplayer/join") return jsonResponse(joinResponse());
      syncRequests += 1;
      return jsonResponse(syncRequests === 1
        ? syncResponse({ combatEvents: [incoming] })
        : syncResponse());
    },
  });
  let shouldThrow = true;
  await client.join();
  client.start({
    getPose: () => ({ x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 }),
    applySync: (response) => {
      if (response.combatEvents.length > 0 && shouldThrow) {
        shouldThrow = false;
        throw new Error("runtime application failed");
      }
      return applied();
    },
  });

  await clock.runNext();
  assert.equal(client.getSnapshot().status.state, "reconnecting");
  await clock.runNext();
  await clock.runNext();

  const retryBody = JSON.parse(String(requests[3]?.init?.body)) as { combatAckRevision: number };
  assert.equal(retryBody.combatAckRevision, 0);
});

test("protocol 2 join parsing rejects unknown nested and top-level keys", async () => {
  const valid = joinResponse();
  const missingCombatReady: Partial<JoinResponse["players"][number]> = { ...valid.players[0]! };
  delete missingCombatReady.combatReady;
  const malformed = [
    { ...valid, unexpected: true },
    { ...valid, room: { ...valid.room, unexpected: true } },
    { ...valid, self: { ...valid.self, unexpected: true } },
    { ...valid, players: [{ ...valid.players[0]!, unexpected: true }] },
    { ...valid, self: { ...valid.self, id: "not-a-uuid" } },
    { ...valid, players: [{ ...valid.players[0]!, id: "not-a-uuid" }] },
    { ...valid, players: [missingCombatReady] },
    { ...valid, players: [{ ...valid.players[0]!, combatReady: "true" }] },
  ];

  for (const response of malformed) {
    const client = new MultiplayerClient({
      clock: new FakeClock(),
      tokenStore: new FakeTokenStore(),
      fetch: async () => jsonResponse(response),
    });
    await assert.doesNotReject(client.join());
    assert.equal(client.getSnapshot().status.state, "reconnecting");
  }
});

test("strict combat response parsing rejects malformed metadata before snapshot mutation", async () => {
  const base = syncResponse({ revision: 8, serverTimeMs: 130_000 });
  const firstEvent = combatEvent({
    revision: 1,
    actionId: "00000000-0000-4000-8000-000000000111",
  });
  const secondEvent = combatEvent({
    revision: 2,
    actionId: "00000000-0000-4000-8000-000000000112",
  });
  const resolutionId = "00000000-0000-4000-8000-000000000113";
  const malformed: Array<{ name: string; response: unknown }> = [
    { name: "top-level key", response: { ...base, unexpected: true } },
    {
      name: "player key",
      response: { ...base, players: [{ ...base.players[0]!, unexpected: true }] },
    },
    {
      name: "player stance",
      response: { ...base, players: [{ ...base.players[0]!, pvpEnabled: "true" }] },
    },
    {
      name: "player readiness",
      response: { ...base, players: [{ ...base.players[0]!, combatReady: "true" }] },
    },
    {
      name: "player id",
      response: { ...base, players: [{ ...base.players[0]!, id: "not-a-uuid" }] },
    },
    {
      name: "event key",
      response: { ...base, combatEvents: [{ ...firstEvent, unexpected: true }] },
    },
    {
      name: "attacker id",
      response: { ...base, combatEvents: [{ ...firstEvent, attackerPlayerId: "not-a-uuid" }] },
    },
    {
      name: "event order",
      response: { ...base, combatEvents: [secondEvent, firstEvent] },
    },
    {
      name: "duplicate event action",
      response: {
        ...base,
        combatEvents: [firstEvent, { ...secondEvent, actionId: firstEvent.actionId }],
      },
    },
    {
      name: "duplicate accepted id",
      response: { ...base, acceptedCombatActionIds: [resolutionId, resolutionId] },
    },
    {
      name: "unsubmitted resolution",
      response: { ...base, acceptedCombatActionIds: [resolutionId] },
    },
    {
      name: "resolution overlap",
      response: {
        ...base,
        acceptedCombatActionIds: [resolutionId],
        rejectedCombatActions: [{ actionId: resolutionId, reason: "NOT_READY" }],
      },
    },
    {
      name: "rejection reason",
      response: {
        ...base,
        rejectedCombatActions: [{ actionId: resolutionId, reason: "INVALID" }],
      },
    },
  ];

  for (const candidate of malformed) {
    const clock = new FakeClock();
    let requests = 0;
    const client = new MultiplayerClient({
      clock,
      tokenStore: new FakeTokenStore(),
      fetch: async () => jsonResponse(requests++ === 0
        ? joinResponse({ revision: 7, serverTimeMs: 129_000 })
        : candidate.response),
    });
    await client.join();
    const before = client.getSnapshot();

    await assert.doesNotReject(clock.runNext(), candidate.name);

    const after = client.getSnapshot();
    assert.equal(after.status.state, "reconnecting", candidate.name);
    assert.equal(after.revision, before.revision, candidate.name);
    assert.equal(after.serverTimeMs, before.serverTimeMs, candidate.name);
    assert.deepEqual(after.players, before.players, candidate.name);
  }
});

test("stop cancels a reserved immediate duel sync", async () => {
  const clock = new FakeClock();
  const client = new MultiplayerClient({
    clock,
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse()),
  });
  await client.join();
  client.setPvpEnabled(true);
  assert.deepEqual(clock.delays(), [0]);

  client.stop();

  assert.equal(clock.timers.size, 0);
  assert.equal(clock.cleared.length, 2);
});

test("network status labels stay exact", () => {
  assert.equal(multiplayerStatusLabel({ state: "connecting", active: 0, maxPlayers: 10 }), "연결 중");
  assert.equal(multiplayerStatusLabel({ state: "online", active: 3, maxPlayers: 10 }), "온라인 3/10");
  assert.equal(multiplayerStatusLabel({ state: "reconnecting", active: 3, maxPlayers: 10 }), "재연결 중");
  assert.equal(multiplayerStatusLabel({ state: "full", active: 10, maxPlayers: 10 }), "방이 가득 찼습니다 (10/10)");
});
