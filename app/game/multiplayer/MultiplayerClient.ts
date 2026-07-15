import { WORLD } from "../config";
import {
  isSessionToken,
  MULTIPLAYER,
  parseJoinResponse as parseJoinResponseContract,
  parseSyncResponse as parseSyncResponseContract,
  type CombatAction,
  type JoinResponse,
  type MultiplayerStatus,
  type PlayerPose,
  type RejectedAction,
  type RemotePlayer,
  type RespawnAction,
  type RespawnResult,
  type SelfDamageAction,
  type SharedRoom,
  type SyncResponse,
  type WorldAction,
  type WorldActionBase,
  type WorldEdit,
} from "./contracts";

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
  applySync(response: SyncResponse): {
    handledWorldActionIds: readonly string[];
    combatRevision: number;
  };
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
  pvpEnabled: boolean;
  combatReady: boolean;
  respawnPending: boolean;
}>;

type MultiplayerSnapshotInput = Omit<MultiplayerSnapshot, "respawnPending">;

export type MultiplayerClientDependencies = {
  fetch?: FetchLike;
  clock?: MultiplayerClock;
  tokenStore?: MultiplayerTokenStore;
};

type RequestFlight = {
  generation: number;
  submittedActionIds: string[];
  submittedActions: WorldAction[];
  submittedCombatActionId: string | null;
  submittedSelfDamageActionId: string | null;
  submittedRespawnActionId: string | null;
  promise: Promise<void>;
};

type CachedCombatResolution =
  | { actionId: string; accepted: true }
  | {
      actionId: string;
      accepted: false;
      rejected: SyncResponse["rejectedCombatActions"][number];
    };

type CachedSelfDamageResolution =
  | { actionId: string; accepted: true }
  | {
      actionId: string;
      accepted: false;
      rejected: SyncResponse["rejectedSelfDamageActions"][number];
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
  pvpEnabled: false,
  combatReady: false,
  respawnPending: false,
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

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function parseCanonicalJoinResponse(value: unknown): JoinResponse {
  const parsed = parseJoinResponseContract(value);
  if (!parsed.ok || parsed.value.protocol !== MULTIPLAYER.protocol) {
    throw new TypeError("Invalid join response");
  }
  return parsed.value;
}

function parseCanonicalSyncResponse(value: unknown): SyncResponse {
  const parsed = parseSyncResponseContract(value);
  if (!parsed.ok || parsed.value.protocol !== MULTIPLAYER.protocol) {
    throw new TypeError("Invalid sync response");
  }
  return parsed.value;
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
    lifeSeq: action.lifeSeq,
  };
}

function sanitizeCombatAction(action: CombatAction): CombatAction {
  return {
    actionId: action.actionId,
    lifeSeq: action.lifeSeq,
    targetPlayerId: action.targetPlayerId,
    targetLifeSeq: action.targetLifeSeq,
    attackSeq: action.attackSeq,
  };
}

function sanitizeSelfDamageAction(action: SelfDamageAction): SelfDamageAction {
  return {
    actionId: action.actionId,
    lifeSeq: action.lifeSeq,
    damageSeq: action.damageSeq,
    damage: action.damage,
    cause: action.cause,
  };
}

function sanitizeRespawnAction(action: RespawnAction): RespawnAction {
  return { actionId: action.actionId, lifeSeq: action.lifeSeq };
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
  private desiredPvpEnabled = false;
  private pendingCombatAction: CombatAction | null = null;
  private cachedCombatResolution: CachedCombatResolution | null = null;
  private pendingSelfDamageAction: SelfDamageAction | null = null;
  private cachedSelfDamageResolution: CachedSelfDamageResolution | null = null;
  private pendingRespawnAction: RespawnAction | null = null;
  private cachedRespawnResult: RespawnResult | null = null;
  private combatAckRevision = 0;
  private combatIdentityKey: string | null = null;
  private canonicalLifeSeq: number | null = null;
  private confirmedCombatReady = false;
  private immediateSyncRequested = false;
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
    this.scheduleSync(this.immediateSyncRequested ? 0 : MULTIPLAYER.syncMs, this.generation);
  }

  detach(adapter: MultiplayerAdapter): void {
    if (this.adapter !== adapter) return;
    this.adapter = null;
    this.setPvpEnabled(false);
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
    this.pendingCombatAction = null;
    this.cachedCombatResolution = null;
    this.pendingSelfDamageAction = null;
    this.cachedSelfDamageResolution = null;
    this.pendingRespawnAction = null;
    this.cachedRespawnResult = null;
    if (this.snapshot.respawnPending) {
      this.snapshot = { ...this.snapshot, respawnPending: false };
    }
    this.immediateSyncRequested = false;
    this.requestFlight = null;
    this.clearTimer();
  }

  enqueueAction(action: WorldActionBase): void {
    const self = this.currentSelfPlayer();
    if (this.stopped || !self || self.health <= 0) return;
    if (this.actions.some((candidate) => candidate.actionId === action.actionId)) return;
    this.actions.push(sanitizeAction({ ...action, lifeSeq: self.lifeSeq }));
    this.requestImmediateSync();
  }

  isPvpEnabled(): boolean {
    return this.desiredPvpEnabled;
  }

  setPvpEnabled(enabled: boolean): void {
    if (
      this.stopped ||
      typeof enabled !== "boolean" ||
      (enabled && !this.snapshot.combatReady) ||
      enabled === this.desiredPvpEnabled
    ) return;
    this.desiredPvpEnabled = enabled;
    this.publish({ ...this.snapshot, pvpEnabled: enabled });
    this.requestImmediateSync();
  }

  syncPoseNow(): boolean {
    if (
      this.stopped ||
      this.snapshot.status.state !== "online" ||
      !this.token ||
      !this.snapshot.room ||
      !this.adapter ||
      (this.currentSelfPlayer()?.health ?? 0) <= 0
    ) {
      return false;
    }
    this.requestImmediateSync();
    return true;
  }

  enqueueCombatAction(targetPlayerId: string): string | null {
    if (
      this.stopped ||
      this.snapshot.status.state !== "online" ||
      !this.desiredPvpEnabled ||
      !this.snapshot.combatReady ||
      this.pendingCombatAction !== null ||
      !uuid(targetPlayerId)
    ) {
      return null;
    }
    const selfId = this.snapshot.self?.id;
    if (!selfId || targetPlayerId === selfId) return null;
    const self = this.snapshot.players.find((player) => player.id === selfId);
    const target = this.snapshot.players.find((player) => player.id === targetPlayerId);
    if (
      !self?.combatReady ||
      self.health <= 0 ||
      !target?.combatReady ||
      target.health <= 0 ||
      !target.pvpEnabled
    ) return null;
    const attackSeq = self.attackSeq + 1;
    if (!Number.isSafeInteger(attackSeq) || attackSeq <= 0) return null;

    const action: CombatAction = {
      actionId: globalThis.crypto.randomUUID(),
      lifeSeq: self.lifeSeq,
      targetPlayerId,
      targetLifeSeq: target.lifeSeq,
      attackSeq,
    };
    this.pendingCombatAction = action;
    this.requestImmediateSync();
    return action.actionId;
  }

  enqueueSelfDamage(damage: number, cause: SelfDamageAction["cause"]): string | null {
    const self = this.currentSelfPlayer();
    if (
      this.stopped ||
      this.pendingSelfDamageAction !== null ||
      this.pendingRespawnAction !== null ||
      !self ||
      self.health <= 0 ||
      !Number.isSafeInteger(damage) ||
      damage < 1 ||
      damage > MULTIPLAYER.maxHealth ||
      (cause !== "fall" && cause !== "void" && cause !== "exhaustion" && cause !== "danger")
    ) {
      return null;
    }
    const damageSeq = self.selfDamageSeq + 1;
    if (!Number.isSafeInteger(damageSeq)) return null;
    const action = sanitizeSelfDamageAction({
      actionId: globalThis.crypto.randomUUID(),
      lifeSeq: self.lifeSeq,
      damageSeq,
      damage,
      cause,
    });
    this.pendingSelfDamageAction = action;
    this.requestImmediateSync();
    return action.actionId;
  }

  requestRespawn(): string | null {
    const self = this.currentSelfPlayer();
    if (
      this.stopped ||
      this.pendingRespawnAction !== null ||
      this.pendingSelfDamageAction !== null ||
      !self ||
      self.health !== 0
    ) {
      return null;
    }
    const action = sanitizeRespawnAction({
      actionId: globalThis.crypto.randomUUID(),
      lifeSeq: self.lifeSeq,
    });
    this.pendingRespawnAction = action;
    this.publish({ ...this.snapshot });
    this.requestImmediateSync();
    return action.actionId;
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

  private publish(next: MultiplayerSnapshotInput): void {
    this.snapshot = {
      ...next,
      respawnPending: this.pendingRespawnAction !== null || this.cachedRespawnResult !== null,
    };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A broken subscriber cannot stop lease renewal for the other clients.
      }
    }
  }

  private publishRespawnPendingIfChanged(): void {
    const pending = this.pendingRespawnAction !== null || this.cachedRespawnResult !== null;
    if (this.snapshot.respawnPending === pending) return;
    this.publish({ ...this.snapshot });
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

  private currentSelfPlayer(): RemotePlayer | null {
    const selfId = this.snapshot.self?.id;
    if (!selfId) return null;
    return this.snapshot.players.find((player) => player.id === selfId) ?? null;
  }

  private resetPrivateStateForIdentity(identityKey: string): void {
    this.combatIdentityKey = identityKey;
    this.actions.length = 0;
    this.acceptedActionIds.clear();
    this.rejectedActions.clear();
    this.inFlightActions.clear();
    this.abandonedActions.clear();
    this.pendingCombatAction = null;
    this.cachedCombatResolution = null;
    this.pendingSelfDamageAction = null;
    this.cachedSelfDamageResolution = null;
    this.pendingRespawnAction = null;
    this.cachedRespawnResult = null;
    this.combatAckRevision = 0;
    this.canonicalLifeSeq = null;
    this.confirmedCombatReady = false;
    this.desiredPvpEnabled = false;
    this.immediateSyncRequested = false;
    this.sequence = 0;
  }

  private dropActionsOutsideLife(lifeSeq: number): void {
    const unresolvedOldWorldActionIds = new Set(
      this.actions
        .filter((action) =>
          action.lifeSeq !== lifeSeq &&
          !this.acceptedActionIds.has(action.actionId) &&
          !this.rejectedActions.has(action.actionId)
        )
        .map((action) => action.actionId),
    );
    const currentOrResolved = this.actions.filter(
      (action) => !unresolvedOldWorldActionIds.has(action.actionId),
    );
    this.actions.length = 0;
    this.actions.push(...currentOrResolved);
    for (const actionId of unresolvedOldWorldActionIds) {
      this.acceptedActionIds.delete(actionId);
      this.rejectedActions.delete(actionId);
      this.inFlightActions.delete(actionId);
      this.abandonedActions.delete(actionId);
    }
    if (
      this.pendingCombatAction !== null &&
      this.pendingCombatAction.lifeSeq !== lifeSeq &&
      this.cachedCombatResolution === null
    ) {
      this.pendingCombatAction = null;
    }
    if (
      this.pendingSelfDamageAction !== null &&
      this.pendingSelfDamageAction.lifeSeq !== lifeSeq &&
      this.cachedSelfDamageResolution === null
    ) {
      this.pendingSelfDamageAction = null;
    }
    if (
      this.pendingRespawnAction !== null &&
      this.pendingRespawnAction.lifeSeq !== lifeSeq &&
      this.cachedRespawnResult === null
    ) {
      this.pendingRespawnAction = null;
    }
    this.confirmedCombatReady = false;
    this.desiredPvpEnabled = false;
    this.immediateSyncRequested = false;
  }

  private combatReadinessFor(
    self: JoinResponse["self"],
    players: readonly RemotePlayer[],
  ): boolean {
    const identityKey = `${self.id}:${self.token}`;
    const identityChanged = this.combatIdentityKey !== identityKey;
    if (identityChanged) this.resetPrivateStateForIdentity(identityKey);
    const selfPlayer = players.find((player) => player.id === self.id);
    if (!selfPlayer) {
      this.desiredPvpEnabled = false;
      if (this.cachedCombatResolution === null) this.pendingCombatAction = null;
      return false;
    }
    if (this.canonicalLifeSeq !== null && this.canonicalLifeSeq !== selfPlayer.lifeSeq) {
      this.dropActionsOutsideLife(selfPlayer.lifeSeq);
    }
    this.canonicalLifeSeq = selfPlayer.lifeSeq;
    this.sequence = identityChanged
      ? selfPlayer.stateSeq
      : Math.max(this.sequence, selfPlayer.stateSeq);
    if (selfPlayer.health <= 0) {
      this.confirmedCombatReady = false;
      this.desiredPvpEnabled = false;
      if (this.cachedCombatResolution === null) this.pendingCombatAction = null;
      return false;
    }
    this.confirmedCombatReady ||= selfPlayer.combatReady;
    if (!this.confirmedCombatReady) {
      this.desiredPvpEnabled = false;
      if (this.cachedCombatResolution === null) this.pendingCombatAction = null;
    }
    return this.confirmedCombatReady;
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
      submittedActions: [],
      submittedCombatActionId: null,
      submittedSelfDamageActionId: null,
      submittedRespawnActionId: null,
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
      const joined = parseCanonicalJoinResponse(await response.json());
      if (!this.isCurrent(generation)) return;

      this.token = joined.self.token;
      this.persistToken(joined.self.token);
      const combatReady = this.combatReadinessFor(joined.self, joined.players);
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
        pvpEnabled: combatReady ? this.desiredPvpEnabled : false,
        combatReady,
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
        if (nextPoll.kind === "sync") {
          this.scheduleSync(this.immediateSyncRequested ? 0 : nextPoll.delay, generation);
        }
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
      submittedActions: [],
      submittedCombatActionId: null,
      submittedSelfDamageActionId: null,
      submittedRespawnActionId: null,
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
    const consumedImmediateRequest = this.immediateSyncRequested;
    this.immediateSyncRequested = false;
    try {
      const lifeSeq = this.canonicalLifeSeq;
      if (lifeSeq === null) throw new TypeError("Missing canonical multiplayer life");
      const self = this.currentSelfPlayer();
      const alive = self?.lifeSeq === lifeSeq && self.health > 0;
      const respawnAction = this.pendingRespawnAction !== null &&
        this.cachedRespawnResult === null &&
        this.pendingRespawnAction.lifeSeq === lifeSeq
        ? sanitizeRespawnAction(this.pendingRespawnAction)
        : null;
      const selfDamageAction = respawnAction === null &&
        this.pendingSelfDamageAction !== null &&
        this.cachedSelfDamageResolution === null &&
        this.pendingSelfDamageAction.lifeSeq === lifeSeq
        ? sanitizeSelfDamageAction(this.pendingSelfDamageAction)
        : null;
      const exclusive = respawnAction !== null || selfDamageAction !== null;
      const queuedActions = !exclusive && alive
        ? this.actions
            .filter((action) =>
              action.lifeSeq === lifeSeq &&
              !this.acceptedActionIds.has(action.actionId) &&
              !this.rejectedActions.has(action.actionId)
            )
            .slice(0, MULTIPLAYER.maxActions)
            .map(sanitizeAction)
        : [];
      for (const action of queuedActions) {
        flight.submittedActionIds.push(action.actionId);
        flight.submittedActions.push(action);
        this.inFlightActions.set(action.actionId, flight);
      }
      const combatAction = exclusive || !alive || this.pendingCombatAction === null ||
        this.cachedCombatResolution !== null || this.pendingCombatAction.lifeSeq !== lifeSeq
        ? null
        : sanitizeCombatAction(this.pendingCombatAction);
      flight.submittedCombatActionId = combatAction?.actionId ?? null;
      flight.submittedSelfDamageActionId = selfDamageAction?.actionId ?? null;
      flight.submittedRespawnActionId = respawnAction?.actionId ?? null;
      const pose = !exclusive && alive && this.adapter
        ? sanitizePose(this.adapter.getPose())
        : undefined;
      const response = await this.fetchImpl("/api/multiplayer/sync", {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          protocol: MULTIPLAYER.protocol,
          seq: ++this.sequence,
          lifeSeq,
          ackRevision: this.snapshot.revision,
          combatAckRevision: this.combatAckRevision,
          pvpEnabled: !exclusive && alive ? this.desiredPvpEnabled : false,
          ...(pose === undefined ? {} : { pose }),
          ...(queuedActions.length === 0 ? {} : { actions: queuedActions }),
          ...(combatAction === null ? {} : { combatActions: [combatAction] }),
          ...(selfDamageAction === null ? {} : { selfDamageActions: [selfDamageAction] }),
          ...(respawnAction === null ? {} : { respawn: respawnAction }),
        }),
      });
      if (!this.isCurrent(generation)) return;
      if (!response.ok) throw new Error(`Sync failed with ${response.status}`);
      const synced = parseCanonicalSyncResponse(await response.json());
      if (!this.isCurrent(generation)) return;
      this.validateWorldActionResolution(synced, flight);
      this.validateCombatActionResolution(synced, flight);
      this.validateSelfDamageActionResolution(synced, flight);
      this.validateRespawnResolution(synced, flight);

      this.recordCombatActionResolution(synced, flight);
      this.recordSelfDamageActionResolution(synced, flight);
      this.recordRespawnResolution(synced, flight);
      this.recordActionResolutions(synced, flight);
      if (this.adapter) {
        this.applySync(this.adapter, synced);
      }
      if (!this.isCurrent(generation)) return;
      const combatReady = this.snapshot.self === null
        ? false
        : this.combatReadinessFor(this.snapshot.self, synced.players);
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
        pvpEnabled: combatReady ? this.desiredPvpEnabled : false,
        combatReady,
      });
      nextPoll = "sync";
    } catch {
      if (!this.isCurrent(generation)) return;
      if (
        consumedImmediateRequest ||
        this.pendingCombatAction !== null ||
        this.pendingSelfDamageAction !== null ||
        this.pendingRespawnAction !== null ||
        this.desiredPvpEnabled
      ) {
        this.immediateSyncRequested = true;
      }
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
        if (nextPoll === "sync") {
          this.scheduleSync(this.immediateSyncRequested ? 0 : MULTIPLAYER.syncMs, generation);
        }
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
      combatEvents: [],
      acceptedCombatActionIds: [],
      rejectedCombatActions: [],
      acceptedSelfDamageActionIds: [],
      rejectedSelfDamageActions: [],
      respawnResult: null,
    });
    this.publishRespawnPendingIfChanged();
  }

  private applySync(adapter: MultiplayerAdapter, response: SyncResponse): void {
    const cachedCombatResolution = this.cachedCombatResolution;
    const cachedSelfDamageResolution = this.cachedSelfDamageResolution;
    const cachedRespawnResult = this.cachedRespawnResult;
    const delivered: SyncResponse = {
      ...response,
      acceptedActionIds: this.pendingAcceptedActionIds(),
      rejectedActions: this.pendingRejectedActions(),
      combatEvents: response.combatEvents.filter(({ revision }) => revision > this.combatAckRevision),
      acceptedCombatActionIds: cachedCombatResolution?.accepted
        ? [cachedCombatResolution.actionId]
        : [],
      rejectedCombatActions: cachedCombatResolution && !cachedCombatResolution.accepted
        ? [cachedCombatResolution.rejected]
        : [],
      acceptedSelfDamageActionIds: cachedSelfDamageResolution?.accepted
        ? [cachedSelfDamageResolution.actionId]
        : [],
      rejectedSelfDamageActions: cachedSelfDamageResolution && !cachedSelfDamageResolution.accepted
        ? [cachedSelfDamageResolution.rejected]
        : [],
      respawnResult: cachedRespawnResult,
    };
    const result = adapter.applySync(delivered);
    if (!isRecord(result) || !Array.isArray(result.handledWorldActionIds)) {
      throw new TypeError("Invalid multiplayer adapter result");
    }
    const maximumCombatRevision = delivered.combatEvents.at(-1)?.revision ?? this.combatAckRevision;
    if (
      !nonNegativeInteger(result.combatRevision) ||
      result.combatRevision > maximumCombatRevision
    ) {
      throw new TypeError("Invalid multiplayer combat revision");
    }
    const deliveredWorldActionIds = new Set([
      ...delivered.acceptedActionIds,
      ...delivered.rejectedActions.map(({ actionId }) => actionId),
    ]);
    for (const actionId of result.handledWorldActionIds) {
      if (typeof actionId !== "string") continue;
      if (!deliveredWorldActionIds.has(actionId)) continue;
      this.acceptedActionIds.delete(actionId);
      this.rejectedActions.delete(actionId);
      const pending = this.actions.filter((action) => action.actionId !== actionId);
      this.actions.length = 0;
      this.actions.push(...pending);
    }
    this.combatAckRevision = Math.max(this.combatAckRevision, result.combatRevision);
    if (cachedCombatResolution && this.cachedCombatResolution === cachedCombatResolution) {
      if (this.pendingCombatAction?.actionId === cachedCombatResolution.actionId) {
        this.pendingCombatAction = null;
      }
      this.cachedCombatResolution = null;
    }
    if (
      cachedSelfDamageResolution &&
      this.cachedSelfDamageResolution === cachedSelfDamageResolution
    ) {
      if (this.pendingSelfDamageAction?.actionId === cachedSelfDamageResolution.actionId) {
        this.pendingSelfDamageAction = null;
      }
      this.cachedSelfDamageResolution = null;
    }
    if (cachedRespawnResult && this.cachedRespawnResult === cachedRespawnResult) {
      const pendingRespawn = this.pendingRespawnAction?.actionId === cachedRespawnResult.actionId
        ? this.pendingRespawnAction
        : null;
      const selfId = this.snapshot.self?.id;
      const canonicalSelf = selfId
        ? delivered.players.find((player) => player.id === selfId)
        : undefined;
      const canonicalRespawnApplied = cachedRespawnResult.status === "accepted" &&
        pendingRespawn !== null &&
        canonicalSelf !== undefined &&
        canonicalSelf.health > 0 &&
        canonicalSelf.lifeSeq > pendingRespawn.lifeSeq;
      if (
        cachedRespawnResult.status === "rejected" ||
        canonicalRespawnApplied
      ) {
        this.pendingRespawnAction = null;
        this.cachedRespawnResult = null;
      }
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

  private recordCombatActionResolution(response: SyncResponse, flight: RequestFlight): void {
    const submittedActionId = flight.submittedCombatActionId;
    if (
      !submittedActionId ||
      this.pendingCombatAction?.actionId !== submittedActionId ||
      this.cachedCombatResolution !== null
    ) {
      return;
    }
    if (response.acceptedCombatActionIds.includes(submittedActionId)) {
      this.cachedCombatResolution = { actionId: submittedActionId, accepted: true };
      return;
    }
    const rejected = response.rejectedCombatActions.find(({ actionId }) => actionId === submittedActionId);
    if (rejected) {
      this.cachedCombatResolution = { actionId: submittedActionId, accepted: false, rejected };
    }
  }

  private recordSelfDamageActionResolution(response: SyncResponse, flight: RequestFlight): void {
    const submittedActionId = flight.submittedSelfDamageActionId;
    if (
      !submittedActionId ||
      this.pendingSelfDamageAction?.actionId !== submittedActionId ||
      this.cachedSelfDamageResolution !== null
    ) {
      return;
    }
    if (response.acceptedSelfDamageActionIds.includes(submittedActionId)) {
      this.cachedSelfDamageResolution = { actionId: submittedActionId, accepted: true };
      return;
    }
    const rejected = response.rejectedSelfDamageActions.find(
      ({ actionId }) => actionId === submittedActionId,
    );
    if (rejected) {
      this.cachedSelfDamageResolution = { actionId: submittedActionId, accepted: false, rejected };
    }
  }

  private recordRespawnResolution(response: SyncResponse, flight: RequestFlight): void {
    const submittedActionId = flight.submittedRespawnActionId;
    if (
      !submittedActionId ||
      response.respawnResult?.actionId !== submittedActionId ||
      this.pendingRespawnAction?.actionId !== submittedActionId ||
      this.cachedRespawnResult !== null
    ) {
      return;
    }
    this.cachedRespawnResult = response.respawnResult;
  }

  private validateWorldActionResolution(response: SyncResponse, flight: RequestFlight): void {
    const submittedById = new Map(flight.submittedActions.map((action) => [action.actionId, action]));
    for (const actionId of response.acceptedActionIds) {
      if (!submittedById.has(actionId)) throw new TypeError("Invalid accepted world action");
    }
    for (const rejected of response.rejectedActions) {
      const submitted = submittedById.get(rejected.actionId);
      if (
        !submitted ||
        rejected.x !== submitted.x ||
        rejected.y !== submitted.y ||
        rejected.z !== submitted.z
      ) {
        throw new TypeError("Invalid rejected world action");
      }
    }
  }

  private validateCombatActionResolution(response: SyncResponse, flight: RequestFlight): void {
    const resolvedActionIds = [
      ...response.acceptedCombatActionIds,
      ...response.rejectedCombatActions.map(({ actionId }) => actionId),
    ];
    if (
      resolvedActionIds.length > 1 ||
      (resolvedActionIds.length === 1 && resolvedActionIds[0] !== flight.submittedCombatActionId)
    ) {
      throw new TypeError("Invalid combat action resolution");
    }
  }

  private validateSelfDamageActionResolution(response: SyncResponse, flight: RequestFlight): void {
    const resolvedActionIds = [
      ...response.acceptedSelfDamageActionIds,
      ...response.rejectedSelfDamageActions.map(({ actionId }) => actionId),
    ];
    if (
      resolvedActionIds.length > 1 ||
      (resolvedActionIds.length === 1 && resolvedActionIds[0] !== flight.submittedSelfDamageActionId)
    ) {
      throw new TypeError("Invalid self damage action resolution");
    }
  }

  private validateRespawnResolution(response: SyncResponse, flight: RequestFlight): void {
    if (
      response.respawnResult !== null &&
      response.respawnResult.actionId !== flight.submittedRespawnActionId
    ) {
      throw new TypeError("Invalid respawn resolution");
    }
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

  private requestImmediateSync(): void {
    if (this.stopped) return;
    this.immediateSyncRequested = true;
    if (this.requestFlight?.generation === this.generation) return;
    if (this.snapshot.status.state === "online" && this.token && this.snapshot.room) {
      this.scheduleSync(0, this.generation);
    }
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
