import assert from "node:assert/strict";
import test from "node:test";
import {
  MultiplayerClient,
  multiplayerStatusLabel,
  type MultiplayerClock,
  type MultiplayerTokenStore,
} from "../../app/game/multiplayer/MultiplayerClient";
import {
  MULTIPLAYER,
  type JoinResponse,
  type SyncResponse,
  type WorldAction,
} from "../../app/game/multiplayer/contracts";

class FakeClock implements MultiplayerClock {
  nowValue = 121_000;
  nowCalls = 0;
  nextId = 1;
  readonly timers = new Map<number, { callback: () => void | Promise<void>; delay: number }>();
  readonly cleared: number[] = [];

  now = (): number => {
    this.nowCalls += 1;
    return this.nowValue;
  };

  setTimeout = (callback: () => void | Promise<void>, delay: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { callback, delay });
    return id;
  };

  clearTimeout = (id: unknown): void => {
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
    protocol: 1,
    room: { id: "main", seed: 37, epochMs: 1_000, maxPlayers: 10 },
    self: { id: "self", slot: 1, token: "server-token" },
    players: [{
      id: "self",
      slot: 1,
      name: "탐험가 01",
      color: "#d8a657",
      pose: { x: 48.5, y: 24, z: 48.5, yaw: 0, pitch: 0 },
      stateSeq: 4,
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
    protocol: 1,
    serverTimeMs: 122_250,
    leaseUntilMs: 142_250,
    players: joinResponse().players,
    edits: [],
    revision: 0,
    acceptedActionIds: [],
    rejectedActions: [],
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
  assert.equal(tokenStore.value, "server-token");
  assert.equal(requests[0]?.input, "/api/multiplayer/join");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), { protocol: 1 });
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
    applySync: () => undefined,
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

  assert.deepEqual(requestBody, { protocol: 1 });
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
    applySync: () => undefined,
  });
  client.enqueueAction(action);

  await assert.doesNotReject(clock.runNext());

  const syncRequest = requests[1];
  assert.equal(syncRequest?.input, "/api/multiplayer/sync");
  assert.equal(new Headers(syncRequest?.init?.headers).get("authorization"), "Bearer server-token");
  const body = JSON.parse(String(syncRequest?.init?.body)) as Record<string, unknown>;
  assert.equal(JSON.stringify(body).includes("roomId"), false);
  assert.deepEqual(Object.keys(body).sort(), ["ackRevision", "actions", "pose", "protocol", "seq"]);
  assert.equal(body.protocol, 1);
  assert.equal(body.ackRevision, 0);
  assert.equal(body.seq, 5);
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("network status labels stay exact", () => {
  assert.equal(multiplayerStatusLabel({ state: "connecting", active: 0, maxPlayers: 10 }), "연결 중");
  assert.equal(multiplayerStatusLabel({ state: "online", active: 3, maxPlayers: 10 }), "온라인 3/10");
  assert.equal(multiplayerStatusLabel({ state: "reconnecting", active: 3, maxPlayers: 10 }), "재연결 중");
  assert.equal(multiplayerStatusLabel({ state: "full", active: 10, maxPlayers: 10 }), "방이 가득 찼습니다 (10/10)");
});
