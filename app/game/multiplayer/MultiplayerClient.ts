import { WORLD } from "../config";
import {
  isSessionToken,
  MULTIPLAYER,
  parsePose,
  type JoinResponse,
  type MultiplayerStatus,
  type PlayerPose,
  type RejectedAction,
  type RemotePlayer,
  type SharedRoom,
  type SyncResponse,
  type WorldAction,
  type WorldEdit,
} from "./contracts";
import { BLOCK, type BlockId } from "../types";

export const MULTIPLAYER_TOKEN_KEY = "moss-and-stone.multiplayer-token.v1";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type TimerCallback = () => void | Promise<void>;

export type MultiplayerClock = {
  now(): number;
  setTimeout(callback: TimerCallback, delay: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type MultiplayerTokenStore = {
  get(): string | null;
  set(token: string): void;
};

export type MultiplayerAdapter = {
  getPose(): PlayerPose;
  applySync(response: SyncResponse): readonly string[];
};

export type MultiplayerSnapshot = Readonly<{
  status: MultiplayerStatus;
  room: SharedRoom | null;
  self: JoinResponse["self"] | null;
  players: JoinResponse["players"];
  edits: WorldEdit[];
  revision: number;
  serverTimeMs: number | null;
  leaseUntilMs: number | null;
  timeOfDay: number;
}>;

export type MultiplayerClientDependencies = {
  fetch?: FetchLike;
  clock?: MultiplayerClock;
  tokenStore?: MultiplayerTokenStore;
};

type RequestFlight = {
  generation: number;
  submittedActionIds: string[];
  promise: Promise<void>;
};

type TimerReservation = {
  handle: unknown;
};

const INITIAL_STATUS: MultiplayerStatus = {
  state: "connecting",
  active: 0,
  maxPlayers: MULTIPLAYER.maxPlayers,
};

const INITIAL_SNAPSHOT: MultiplayerSnapshot = {
  status: INITIAL_STATUS,
  room: null,
  self: null,
  players: [],
  edits: [],
  revision: 0,
  serverTimeMs: null,
  leaseUntilMs: null,
  timeOfDay: 0.25,
};

function browserClock(): MultiplayerClock {
  return {
    now: Date.now,
    setTimeout(callback, delay) {
      return globalThis.setTimeout(() => {
        void Promise.resolve(callback()).catch(() => undefined);
      }, delay);
    },
    clearTimeout(handle) {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    },
  };
}

function browserTokenStore(): MultiplayerTokenStore {
  return {
    get: () => globalThis.localStorage.getItem(MULTIPLAYER_TOKEN_KEY),
    set: (token) => globalThis.localStorage.setItem(MULTIPLAYER_TOKEN_KEY, token),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

const BLOCK_IDS = new Set<number>(Object.values(BLOCK));

function blockId(value: unknown): value is BlockId {
  return typeof value === "number" && Number.isInteger(value) && BLOCK_IDS.has(value);
}

function worldCoordinate(value: unknown, maximumExclusive: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < maximumExclusive;
}

function parseRemotePlayer(value: unknown): RemotePlayer {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) {
    throw new TypeError("Invalid remote player");
  }
  if (
    !Number.isInteger(value.slot) ||
    (value.slot as number) < 1 ||
    (value.slot as number) > MULTIPLAYER.maxPlayers ||
    typeof value.name !== "string" ||
    typeof value.color !== "string" ||
    !nonNegativeInteger(value.stateSeq) ||
    !finiteNumber(value.updatedAtMs)
  ) {
    throw new TypeError("Invalid remote player");
  }
  const pose = parsePose(value.pose);
  if (!pose.ok) throw new TypeError("Invalid remote player pose");
  return {
    id: value.id,
    slot: value.slot as number,
    name: value.name,
    color: value.color,
    pose: pose.value,
    stateSeq: value.stateSeq,
    updatedAtMs: value.updatedAtMs,
  };
}

function parsePlayers(value: unknown): RemotePlayer[] {
  if (!Array.isArray(value) || value.length > MULTIPLAYER.maxPlayers) {
    throw new TypeError("Invalid remote players");
  }
  const players = value.map(parseRemotePlayer);
  const ids = new Set<string>();
  const slots = new Set<number>();
  for (const player of players) {
    if (ids.has(player.id) || slots.has(player.slot)) throw new TypeError("Duplicate remote player");
    ids.add(player.id);
    slots.add(player.slot);
  }
  return players;
}

function parseWorldEdit(value: unknown): WorldEdit {
  if (!isRecord(value)) throw new TypeError("Invalid world edit");
  if (
    !worldCoordinate(value.x, WORLD.size) ||
    !worldCoordinate(value.y, WORLD.height) ||
    !worldCoordinate(value.z, WORLD.size) ||
    !blockId(value.block) ||
    !nonNegativeInteger(value.revision) ||
    typeof value.updatedBy !== "string" ||
    !finiteNumber(value.updatedAtMs)
  ) {
    throw new TypeError("Invalid world edit");
  }
  return {
    x: value.x,
    y: value.y,
    z: value.z,
    block: value.block,
    revision: value.revision,
    updatedBy: value.updatedBy,
    updatedAtMs: value.updatedAtMs,
  };
}

function parseRejectedAction(value: unknown): RejectedAction {
  if (!isRecord(value) || typeof value.actionId !== "string" || value.actionId.length === 0) {
    throw new TypeError("Invalid rejected action");
  }
  if (
    !worldCoordinate(value.x, WORLD.size) ||
    !worldCoordinate(value.y, WORLD.height) ||
    !worldCoordinate(value.z, WORLD.size) ||
    !blockId(value.block)
  ) {
    throw new TypeError("Invalid rejected action");
  }
  return { actionId: value.actionId, x: value.x, y: value.y, z: value.z, block: value.block };
}

function parseJoinResponse(value: unknown): JoinResponse {
  if (!isRecord(value) || value.protocol !== MULTIPLAYER.protocol) throw new TypeError("Invalid join response");
  if (!isRecord(value.room) || value.room.id !== MULTIPLAYER.roomId) throw new TypeError("Invalid shared room");
  if (
    !Number.isSafeInteger(value.room.seed) ||
    !nonNegativeInteger(value.room.epochMs) ||
    value.room.maxPlayers !== MULTIPLAYER.maxPlayers
  ) {
    throw new TypeError("Invalid shared room");
  }
  if (
    !isRecord(value.self) ||
    typeof value.self.id !== "string" ||
    value.self.id.length === 0 ||
    !Number.isInteger(value.self.slot) ||
    (value.self.slot as number) < 1 ||
    (value.self.slot as number) > MULTIPLAYER.maxPlayers ||
    typeof value.self.token !== "string" ||
    !isSessionToken(value.self.token)
  ) {
    throw new TypeError("Invalid multiplayer identity");
  }
  if (!Array.isArray(value.players) || !Array.isArray(value.edits)) throw new TypeError("Invalid join snapshot");
  if (
    !nonNegativeInteger(value.revision) ||
    !finiteNumber(value.serverTimeMs) ||
    !finiteNumber(value.leaseUntilMs) ||
    value.leaseMs !== MULTIPLAYER.leaseMs ||
    value.syncMs !== MULTIPLAYER.syncMs
  ) {
    throw new TypeError("Invalid join timing");
  }
  return {
    protocol: MULTIPLAYER.protocol,
    room: {
      id: MULTIPLAYER.roomId,
      seed: value.room.seed as number,
      epochMs: value.room.epochMs as number,
      maxPlayers: MULTIPLAYER.maxPlayers,
    },
    self: { id: value.self.id, slot: value.self.slot as number, token: value.self.token },
    players: parsePlayers(value.players),
    edits: value.edits.map(parseWorldEdit),
    revision: value.revision,
    serverTimeMs: value.serverTimeMs,
    leaseUntilMs: value.leaseUntilMs,
    leaseMs: MULTIPLAYER.leaseMs,
    syncMs: MULTIPLAYER.syncMs,
  };
}

function parseSyncResponse(value: unknown): SyncResponse {
  if (!isRecord(value) || value.protocol !== MULTIPLAYER.protocol) throw new TypeError("Invalid sync response");
  if (
    !finiteNumber(value.serverTimeMs) ||
    !finiteNumber(value.leaseUntilMs) ||
    !Array.isArray(value.players) ||
    !Array.isArray(value.edits) ||
    !nonNegativeInteger(value.revision) ||
    !Array.isArray(value.acceptedActionIds) ||
    !Array.isArray(value.rejectedActions)
  ) {
    throw new TypeError("Invalid sync snapshot");
  }
  if (!value.acceptedActionIds.every((actionId) => typeof actionId === "string" && actionId.length > 0)) {
    throw new TypeError("Invalid accepted action IDs");
  }
  return {
    protocol: MULTIPLAYER.protocol,
    serverTimeMs: value.serverTimeMs,
    leaseUntilMs: value.leaseUntilMs,
    players: parsePlayers(value.players),
    edits: value.edits.map(parseWorldEdit),
    revision: value.revision,
    acceptedActionIds: value.acceptedActionIds as string[],
    rejectedActions: value.rejectedActions.map(parseRejectedAction),
  };
}

function activePlayerCount(players: JoinResponse["players"]): number {
  return Math.min(Math.max(players.length, 0), MULTIPLAYER.maxPlayers);
}

function normalizedTimeOfDay(room: SharedRoom, serverTimeMs: number): number {
  const day = (serverTimeMs - room.epochMs) / (WORLD.daySeconds * 1_000);
  return ((day % 1) + 1) % 1;
}

function sanitizePose(pose: PlayerPose): PlayerPose {
  return { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch };
}

function sanitizeAction(action: WorldAction): WorldAction {
  return {
    actionId: action.actionId,
    kind: action.kind,
    x: action.x,
    y: action.y,
    z: action.z,
    expectedBlock: action.expectedBlock,
    block: action.block,
  };
}

export function multiplayerStatusLabel(status: MultiplayerStatus): string {
  if (status.state === "online") return `온라인 ${status.active}/10`;
  if (status.state === "reconnecting") return "재연결 중";
  if (status.state === "full") return "방이 가득 찼습니다 (10/10)";
  return "연결 중";
}

export class MultiplayerClient {
  private readonly fetchImpl: FetchLike;
  private readonly clock: MultiplayerClock;
  private readonly tokenStore: MultiplayerTokenStore;
  private readonly listeners = new Set<() => void>();
  private readonly editsByPosition = new Map<string, WorldEdit>();
  private readonly actions: WorldAction[] = [];
  private readonly acceptedActionIds = new Set<string>();
  private readonly rejectedActions = new Map<string, RejectedAction>();
  private readonly inFlightActions = new Map<string, RequestFlight>();
  private readonly abandonedActions = new Map<string, RequestFlight>();
  private snapshot: MultiplayerSnapshot = INITIAL_SNAPSHOT;
  private timer: TimerReservation | null = null;
  private requestFlight: RequestFlight | null = null;
  private adapter: MultiplayerAdapter | null = null;
  private token: string | null = null;
  private serverTimeOffsetMs: number | null = null;
  private sequence = 0;
  private generation = 0;
  private stopped = false;

  constructor(dependencies: MultiplayerClientDependencies = {}) {
    this.fetchImpl = dependencies.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.clock = dependencies.clock ?? browserClock();
    this.tokenStore = dependencies.tokenStore ?? browserTokenStore();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MultiplayerSnapshot => this.snapshot;

  getSharedTimeOfDay = (): number => {
    if (!this.snapshot.room || this.serverTimeOffsetMs === null) return this.snapshot.timeOfDay;
    return normalizedTimeOfDay(this.snapshot.room, this.clock.now() + this.serverTimeOffsetMs);
  };

  async join(): Promise<void> {
    this.activate();
    const generation = this.generation;
    this.clearTimer();
    await this.performJoin(generation);
  }

  start(adapter: MultiplayerAdapter): void {
    this.activate();
    this.adapter = adapter;
    if (this.snapshot.status.state !== "online") {
      const delay = this.snapshot.status.state === "full" ? MULTIPLAYER.retryMs : MULTIPLAYER.syncMs;
      this.scheduleJoin(delay, this.generation);
      return;
    }

    try {
      this.applyCurrentSnapshot(adapter);
    } catch {
      this.publishReconnecting();
      this.scheduleJoin(MULTIPLAYER.syncMs, this.generation);
      return;
    }
    this.scheduleSync(MULTIPLAYER.syncMs, this.generation);
  }

  detach(adapter: MultiplayerAdapter): void {
    if (this.adapter === adapter) this.adapter = null;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.generation += 1;
    this.adapter = null;
    this.actions.length = 0;
    this.acceptedActionIds.clear();
    this.rejectedActions.clear();
    this.inFlightActions.clear();
    this.abandonedActions.clear();
    this.requestFlight = null;
    this.clearTimer();
  }

  enqueueAction(action: WorldAction): void {
    if (this.actions.some((candidate) => candidate.actionId === action.actionId)) return;
    this.actions.push(sanitizeAction(action));
  }

  abandonAction(actionId: string): void {
    if (typeof actionId !== "string" || actionId.length === 0) return;
    const pending = this.actions.filter((action) => action.actionId !== actionId);
    this.actions.length = 0;
    this.actions.push(...pending);
    this.acceptedActionIds.delete(actionId);
    this.rejectedActions.delete(actionId);
    const flight = this.inFlightActions.get(actionId);
    if (flight) this.abandonedActions.set(actionId, flight);
  }

  private activate(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.generation += 1;
  }

  private isCurrent(generation: number): boolean {
    return !this.stopped && generation === this.generation;
  }

  private publish(next: MultiplayerSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A broken subscriber cannot stop lease renewal for the other clients.
      }
    }
  }

  private publishReconnecting(): void {
    if (this.stopped) return;
    this.publish({
      ...this.snapshot,
      status: {
        state: "reconnecting",
        active: this.snapshot.status.active,
        maxPlayers: MULTIPLAYER.maxPlayers,
      },
    });
  }

  private safeStoredToken(): string | null {
    try {
      const token = this.tokenStore.get();
      return isSessionToken(token) ? token : null;
    } catch {
      return null;
    }
  }

  private persistToken(token: string): void {
    try {
      this.tokenStore.set(token);
    } catch {
      // Storage can be unavailable in private or policy-restricted browser contexts.
    }
  }

  private performJoin(generation: number): Promise<void> {
    const activeFlight = this.requestFlight;
    if (activeFlight?.generation === generation) return activeFlight.promise;
    const flight: RequestFlight = {
      generation,
      submittedActionIds: [],
      promise: Promise.resolve(),
    };
    this.requestFlight = flight;
    flight.promise = Promise.resolve().then(() => this.runJoin(flight));
    return flight.promise;
  }

  private async runJoin(flight: RequestFlight): Promise<void> {
    const { generation } = flight;
    if (!this.isCurrent(generation)) return;
    let nextPoll: { kind: "join" | "sync"; delay: number } | null = null;
    try {
      this.token ??= this.safeStoredToken();
      const response = await this.fetchImpl("/api/multiplayer/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol: MULTIPLAYER.protocol,
          ...(this.token === null ? {} : { sessionToken: this.token }),
        }),
      });
      if (!this.isCurrent(generation)) return;
      if (response.status === 409) {
        this.publish({
          ...this.snapshot,
          status: { state: "full", active: 10, maxPlayers: MULTIPLAYER.maxPlayers },
        });
        nextPoll = { kind: "join", delay: MULTIPLAYER.retryMs };
        return;
      }
      if (!response.ok) throw new Error(`Join failed with ${response.status}`);
      const joined = parseJoinResponse(await response.json());
      if (!this.isCurrent(generation)) return;

      this.token = joined.self.token;
      this.persistToken(joined.self.token);
      this.sequence = Math.max(
        this.sequence,
        joined.players.find((player) => player.id === joined.self.id)?.stateSeq ?? 0,
      );
      this.replaceEdits(joined.edits);
      const timeOfDay = this.captureSharedTime(joined.room, joined.serverTimeMs);
      this.publish({
        status: {
          state: "online",
          active: activePlayerCount(joined.players),
          maxPlayers: MULTIPLAYER.maxPlayers,
        },
        room: joined.room,
        self: joined.self,
        players: joined.players,
        edits: this.sortedEdits(),
        revision: joined.revision,
        serverTimeMs: joined.serverTimeMs,
        leaseUntilMs: joined.leaseUntilMs,
        timeOfDay,
      });
      if (this.adapter) this.applyCurrentSnapshot(this.adapter);
      nextPoll = { kind: "sync", delay: MULTIPLAYER.syncMs };
    } catch {
      if (!this.isCurrent(generation)) return;
      this.publishReconnecting();
      nextPoll = { kind: "join", delay: MULTIPLAYER.syncMs };
    } finally {
      const ownsCurrentFlight = this.requestFlight === flight;
      if (ownsCurrentFlight) this.requestFlight = null;
      if (ownsCurrentFlight && this.isCurrent(generation) && nextPoll) {
        if (nextPoll.kind === "sync") this.scheduleSync(nextPoll.delay, generation);
        if (nextPoll.kind === "join") this.scheduleJoin(nextPoll.delay, generation);
      }
    }
  }

  private performSync(generation: number): Promise<void> {
    const activeFlight = this.requestFlight;
    if (activeFlight?.generation === generation) return activeFlight.promise;
    const room = this.snapshot.room;
    if (!this.token || !room) {
      return this.performJoin(generation);
    }

    const flight: RequestFlight = {
      generation,
      submittedActionIds: [],
      promise: Promise.resolve(),
    };
    this.requestFlight = flight;
    flight.promise = Promise.resolve().then(() => this.runSync(flight, room));
    return flight.promise;
  }

  private async runSync(flight: RequestFlight, room: SharedRoom): Promise<void> {
    const { generation } = flight;
    if (!this.isCurrent(generation)) return;
    let nextPoll: "sync" | "join" | null = null;
    try {
      const queuedActions = this.actions.slice(0, MULTIPLAYER.maxActions).map(sanitizeAction);
      for (const action of queuedActions) {
        flight.submittedActionIds.push(action.actionId);
        this.inFlightActions.set(action.actionId, flight);
      }
      const pose = this.adapter ? sanitizePose(this.adapter.getPose()) : undefined;
      const response = await this.fetchImpl("/api/multiplayer/sync", {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          protocol: MULTIPLAYER.protocol,
          seq: ++this.sequence,
          ackRevision: this.snapshot.revision,
          ...(pose === undefined ? {} : { pose }),
          ...(queuedActions.length === 0 ? {} : { actions: queuedActions }),
        }),
      });
      if (!this.isCurrent(generation)) return;
      if (!response.ok) throw new Error(`Sync failed with ${response.status}`);
      const synced = parseSyncResponse(await response.json());
      if (!this.isCurrent(generation)) return;

      this.recordActionResolutions(synced, flight);
      this.removeCompletedActions(synced);
      if (this.adapter) this.applySync(this.adapter, synced);
      if (!this.isCurrent(generation)) return;
      this.mergeEdits(synced.edits);
      const timeOfDay = this.captureSharedTime(room, synced.serverTimeMs);
      this.publish({
        ...this.snapshot,
        status: {
          state: "online",
          active: activePlayerCount(synced.players),
          maxPlayers: MULTIPLAYER.maxPlayers,
        },
        players: synced.players,
        edits: this.sortedEdits(),
        revision: synced.revision,
        serverTimeMs: synced.serverTimeMs,
        leaseUntilMs: synced.leaseUntilMs,
        timeOfDay,
      });
      nextPoll = "sync";
    } catch {
      if (!this.isCurrent(generation)) return;
      this.publishReconnecting();
      nextPoll = "join";
    } finally {
      for (const actionId of flight.submittedActionIds) {
        if (this.inFlightActions.get(actionId) === flight) this.inFlightActions.delete(actionId);
        if (this.abandonedActions.get(actionId) === flight) this.abandonedActions.delete(actionId);
      }
      const ownsCurrentFlight = this.requestFlight === flight;
      if (ownsCurrentFlight) this.requestFlight = null;
      if (ownsCurrentFlight && this.isCurrent(generation)) {
        if (nextPoll === "sync") this.scheduleSync(MULTIPLAYER.syncMs, generation);
        if (nextPoll === "join") this.scheduleJoin(MULTIPLAYER.syncMs, generation);
      }
    }
  }

  private applyCurrentSnapshot(adapter: MultiplayerAdapter): void {
    const { serverTimeMs, leaseUntilMs } = this.snapshot;
    if (serverTimeMs === null || leaseUntilMs === null) return;
    this.applySync(adapter, {
      protocol: MULTIPLAYER.protocol,
      serverTimeMs,
      leaseUntilMs,
      players: this.snapshot.players,
      edits: this.snapshot.edits,
      revision: this.snapshot.revision,
      acceptedActionIds: this.pendingAcceptedActionIds(),
      rejectedActions: this.pendingRejectedActions(),
    });
  }

  private applySync(adapter: MultiplayerAdapter, response: SyncResponse): void {
    const delivered = {
      ...response,
      acceptedActionIds: this.pendingAcceptedActionIds(),
      rejectedActions: this.pendingRejectedActions(),
    };
    const handledActionIds = adapter.applySync(delivered);
    if (!Array.isArray(handledActionIds)) return;
    for (const actionId of handledActionIds) {
      if (typeof actionId !== "string") continue;
      this.acceptedActionIds.delete(actionId);
      this.rejectedActions.delete(actionId);
    }
  }

  private recordActionResolutions(response: SyncResponse, flight: RequestFlight): void {
    for (const actionId of response.acceptedActionIds) {
      if (this.abandonedActions.get(actionId) === flight) {
        this.abandonedActions.delete(actionId);
        continue;
      }
      this.rejectedActions.delete(actionId);
      this.acceptedActionIds.add(actionId);
    }
    for (const rejected of response.rejectedActions) {
      if (this.abandonedActions.get(rejected.actionId) === flight) {
        this.abandonedActions.delete(rejected.actionId);
        continue;
      }
      this.acceptedActionIds.delete(rejected.actionId);
      this.rejectedActions.set(rejected.actionId, rejected);
    }
  }

  private removeCompletedActions(response: SyncResponse): void {
    const completed = new Set([
      ...response.acceptedActionIds,
      ...response.rejectedActions.map((action) => action.actionId),
    ]);
    if (completed.size === 0) return;
    const pending = this.actions.filter((action) => !completed.has(action.actionId));
    this.actions.length = 0;
    this.actions.push(...pending);
  }

  private pendingAcceptedActionIds(): string[] {
    return [...this.acceptedActionIds];
  }

  private pendingRejectedActions(): RejectedAction[] {
    return [...this.rejectedActions.values()];
  }

  private captureSharedTime(room: SharedRoom, serverTimeMs: number): number {
    const receivedAtMs = this.clock.now();
    this.serverTimeOffsetMs = serverTimeMs - receivedAtMs;
    return normalizedTimeOfDay(room, receivedAtMs + this.serverTimeOffsetMs);
  }

  private replaceEdits(edits: WorldEdit[]): void {
    this.editsByPosition.clear();
    this.mergeEdits(edits);
  }

  private mergeEdits(edits: WorldEdit[]): void {
    for (const edit of edits) {
      const key = `${edit.x}:${edit.y}:${edit.z}`;
      const current = this.editsByPosition.get(key);
      if (!current || edit.revision >= current.revision) this.editsByPosition.set(key, edit);
    }
  }

  private sortedEdits(): WorldEdit[] {
    return [...this.editsByPosition.values()].sort((left, right) => left.revision - right.revision);
  }

  private scheduleJoin(delay: number, generation: number): void {
    if (this.requestFlight?.generation === generation) return;
    this.schedule(delay, generation, () => this.performJoin(generation));
  }

  private scheduleSync(delay: number, generation: number): void {
    if (this.requestFlight?.generation === generation) return;
    this.schedule(delay, generation, () => this.performSync(generation));
  }

  private schedule(delay: number, generation: number, task: () => Promise<void>): void {
    if (!this.isCurrent(generation)) return;
    this.clearTimer();
    if (!this.isCurrent(generation)) return;
    const reservation: TimerReservation = { handle: null };
    this.timer = reservation;
    try {
      reservation.handle = this.clock.setTimeout(async () => {
        if (this.timer !== reservation) return;
        this.timer = null;
        if (!this.isCurrent(generation)) return;
        try {
          await task();
        } catch {
          if (!this.isCurrent(generation)) return;
          this.publishReconnecting();
          this.scheduleJoin(MULTIPLAYER.syncMs, generation);
        }
      }, delay);
    } catch {
      if (this.timer !== reservation) return;
      this.timer = null;
      if (this.isCurrent(generation)) this.publishReconnecting();
    }
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    const reservation = this.timer;
    this.timer = null;
    try {
      this.clock.clearTimeout(reservation.handle);
    } catch {
      if (!this.stopped) this.publishReconnecting();
    }
  }
}
