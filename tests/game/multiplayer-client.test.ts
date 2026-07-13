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

const SESSION_TOKEN = "A".repeat(43);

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
    protocol: 1,
    room: { id: "main", seed: 37, epochMs: 1_000, maxPlayers: 10 },
    self: { id: "self", slot: 1, token: SESSION_TOKEN },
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
  assert.equal(tokenStore.value, SESSION_TOKEN);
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
    applySync: () => [],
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

test("join rejects a malformed server session token", async () => {
  const client = new MultiplayerClient({
    clock: new FakeClock(),
    tokenStore: new FakeTokenStore(),
    fetch: async () => jsonResponse(joinResponse({
      self: { id: "self", slot: 1, token: "server-token" },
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
      id: `player-${index}`,
      slot: (index % 10) + 1,
    })),
    [base, { ...base, id: "other-player" }],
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
      id: `player-${index}`,
      slot: (index % 10) + 1,
    })),
    [base, { ...base, id: "other-player" }],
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
    applySync: () => [],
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
    applySync: () => [],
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
    applySync: () => [],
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
      return [];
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
    applySync: () => [],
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
    applySync: () => [],
  };
  const replacement = {
    getPose: () => ({ x: 9, y: 8, z: 7, yaw: 0.5, pitch: -0.25 }),
    applySync: () => [],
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
    applySync: () => [],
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
      return [];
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
    applySync: () => [],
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
      return [];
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
    fetch: async () => jsonResponse(requests++ === 0
      ? joinResponse()
      : syncResponse({
          acceptedActionIds: [accepted.actionId],
          rejectedActions: [{
            actionId: rejected.actionId,
            x: rejected.x,
            y: rejected.y,
            z: rejected.z,
            block: 2,
          }],
        })),
  });
  const detached = {
    getPose: () => ({ x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }),
    applySync: () => [] as string[],
  };
  await client.join();
  client.start(detached);
  client.enqueueAction(accepted);
  client.enqueueAction(rejected);
  client.detach(detached);

  await clock.runNext();

  const replayed: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      replayed.push(response);
      return response.acceptedActionIds;
    },
  });
  assert.deepEqual(replayed.at(-1)?.acceptedActionIds, [accepted.actionId]);
  assert.deepEqual(replayed.at(-1)?.rejectedActions.map(({ actionId }) => actionId), [rejected.actionId]);

  const afterPartialAck: SyncResponse[] = [];
  client.start({
    getPose: detached.getPose,
    applySync: (response) => {
      afterPartialAck.push(response);
      return response.rejectedActions.map(({ actionId }) => actionId);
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
      return [];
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
      return response.acceptedActionIds;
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
    applySync: () => [],
  });
  client.enqueueAction(action);

  await assert.doesNotReject(clock.runNext());

  const syncRequest = requests[1];
  assert.equal(syncRequest?.input, "/api/multiplayer/sync");
  assert.equal(new Headers(syncRequest?.init?.headers).get("authorization"), `Bearer ${SESSION_TOKEN}`);
  const body = JSON.parse(String(syncRequest?.init?.body)) as Record<string, unknown>;
  assert.equal(JSON.stringify(body).includes("roomId"), false);
  assert.deepEqual(Object.keys(body).sort(), ["ackRevision", "actions", "pose", "protocol", "seq"]);
  assert.equal(body.protocol, 1);
  assert.equal(body.ackRevision, 0);
  assert.equal(body.seq, 5);
  assert.deepEqual(clock.delays(), [MULTIPLAYER.syncMs]);
});

test("an adapter stop during sync prevents late publication and scheduling", async () => {
  const clock = new FakeClock();
  let requests = 0;
  const secondPlayer = {
    ...joinResponse().players[0],
    id: "second-player",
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
      return [];
    },
  });

  await assert.doesNotReject(clock.runNext());

  assert.equal(applications, 2);
  assert.equal(client.getSnapshot(), before);
  assert.equal(publications, 0);
  assert.equal(clock.timers.size, 0);
});

test("network status labels stay exact", () => {
  assert.equal(multiplayerStatusLabel({ state: "connecting", active: 0, maxPlayers: 10 }), "연결 중");
  assert.equal(multiplayerStatusLabel({ state: "online", active: 3, maxPlayers: 10 }), "온라인 3/10");
  assert.equal(multiplayerStatusLabel({ state: "reconnecting", active: 3, maxPlayers: 10 }), "재연결 중");
  assert.equal(multiplayerStatusLabel({ state: "full", active: 10, maxPlayers: 10 }), "방이 가득 찼습니다 (10/10)");
});
