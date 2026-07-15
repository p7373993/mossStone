"use client";

import {
  Group,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { PointerLockControls } from "three/addons/controls/PointerLockControls.js";
import { AudioSystem } from "./AudioSystem";
import { PLAYER_SAFETY, SURVIVAL, WORLD } from "./config";
import { isInteractiveKeyboardTarget } from "./input/keyboardTarget";
import { itemLabel } from "./itemLabels";
import { SaveStore, SaveStoreError } from "./persistence/SaveStore";
import { parseGameSave, type GameSaveV1 } from "./persistence/saveSchema";
import type { MultiplayerAdapter, MultiplayerClient } from "./multiplayer/MultiplayerClient";
import { findPvpRayCandidate } from "./multiplayer/combatTargeting";
import {
  MULTIPLAYER,
  type CombatEvent,
  type PlayerPose,
  type RemotePlayer,
  type SelfDamageAction,
  type SyncResponse,
  type WorldAction,
  type WorldEdit as SharedWorldEdit,
} from "./multiplayer/contracts";
import { RemotePlayersRenderer } from "./multiplayer/RemotePlayersRenderer";
import { ChunkRenderer, type DirtyChunk } from "./rendering/ChunkRenderer";
import { FirstPersonRig } from "./rendering/FirstPersonRig";
import {
  animateGloam,
  GloamModelFactory,
  type GloamModel,
} from "./rendering/GloamModel";
import { WorldEnvironment } from "./rendering/WorldEnvironment";
import { CreatureSystem, type CreatureSnapshot } from "./systems/CreatureSystem";
import {
  findCreatureRayCandidate,
  InteractionSystem,
  raycastVoxel,
  resolveNearestPrimaryTarget,
  type BlockPrimaryCandidate,
} from "./systems/InteractionSystem";
import { InventorySystem } from "./systems/InventorySystem";
import { PlayerController } from "./systems/PlayerController";
import { SurvivalSystem } from "./systems/SurvivalSystem";
import {
  BLOCK,
  type BlockId,
  type InventorySlot,
  type ItemId,
  type RuntimeSnapshot,
  type Vec3,
  type WorldActionResolution,
} from "./types";
import { World } from "./world/World";
import { canonicalSpawn } from "./world/terrain";

export { isInteractiveKeyboardTarget };

const FIXED_STEP_SECONDS = 1 / 60;
const MAX_FRAME_SECONDS = 0.25;
const HUD_INTERVAL_SECONDS = 1 / 6;
const HOTBAR_SIZE = 8;
const DEFAULT_TIME_OF_DAY = 0.25;
const ACCUMULATOR_EPSILON = 1e-10;
// RuntimeCore permits one pending world action. A page-scoped journal survives
// runtime replacement while covering consecutive adapter failures without growth.
const MAX_HANDLED_WORLD_ACTION_IDS = 64;
const handledWorldActionIdsForPage = new Set<string>();

function refreshHandledWorldAction(actionId: string): boolean {
  if (!handledWorldActionIdsForPage.delete(actionId)) return false;
  handledWorldActionIdsForPage.add(actionId);
  return true;
}

function rememberHandledWorldAction(actionId: string): void {
  handledWorldActionIdsForPage.delete(actionId);
  handledWorldActionIdsForPage.add(actionId);
  if (handledWorldActionIdsForPage.size <= MAX_HANDLED_WORLD_ACTION_IDS) return;
  const oldest = handledWorldActionIdsForPage.values().next().value;
  if (oldest !== undefined) handledWorldActionIdsForPage.delete(oldest);
}

export function chunkOriginForPosition(
  position: Readonly<Pick<Vec3, "x" | "z">>,
): DirtyChunk {
  return {
    x: Math.floor(position.x / WORLD.chunkSize),
    z: Math.floor(position.z / WORLD.chunkSize),
  };
}

type PointerLockRequestElement = {
  requestPointerLock(options?: PointerLockOptions): unknown;
};

export type PointerLockAttempt = {
  reportError(): void;
};

export function requestPointerLockSafely(
  element: PointerLockRequestElement,
  onError: () => void,
): PointerLockAttempt {
  let reported = false;
  const attempt: PointerLockAttempt = {
    reportError: () => {
      if (reported) return;
      reported = true;
      try {
        onError();
      } catch {
        // A UI error callback must not turn a handled pointer-lock failure into
        // another unhandled rejection.
      }
    },
  };

  let result: unknown;
  try {
    result = element.requestPointerLock({ unadjustedMovement: false });
  } catch {
    attempt.reportError();
    return attempt;
  }

  if ((typeof result === "object" && result !== null) || typeof result === "function") {
    let then: unknown;
    try {
      then = (result as { then?: unknown }).then;
    } catch {
      attempt.reportError();
      return attempt;
    }
    if (typeof then === "function") {
      void Promise.resolve(result).then(undefined, () => attempt.reportError());
    }
  }
  return attempt;
}

export type RuntimeListener = () => void;

export type CombatFeedback = Readonly<{
  target: "none" | "gloam" | "pvp";
  hitPulse: number;
  missPulse: number;
  hurtPulse: number;
}>;

export type GameRuntimeSnapshot = RuntimeSnapshot & Readonly<{
  combatFeedback: CombatFeedback;
}>;

export type InputState = {
  forward: number;
  right: number;
  jump: boolean;
  sprint: boolean;
  primary: boolean;
  secondary: boolean;
  yaw: number;
  lookDirection: Vec3;
};

export type RuntimeInputMode = "pointer-lock" | "touch";

export type RuntimeLookSource = Pick<InputState, "yaw" | "lookDirection">;

export function resolveRuntimeInputMode(
  requested: RuntimeInputMode | undefined,
  coarsePointer: boolean,
): RuntimeInputMode {
  return requested ?? (coarsePointer ? "touch" : "pointer-lock");
}

export function selectRuntimeLookSource(
  mode: RuntimeInputMode,
  touch: RuntimeLookSource,
  pointerLock: RuntimeLookSource,
): RuntimeLookSource {
  const selected = mode === "touch" ? touch : pointerLock;
  return { yaw: selected.yaw, lookDirection: cloneVector(selected.lookDirection) };
}

export const POINTER_LOCK_ERROR_MESSAGE = "Pointer lock was denied. Choose play to try again.";

type RuntimeControlErrorActions = {
  clearInput: () => void;
  pause: () => void;
  notify?: (message: string) => void;
};

export function applyRuntimeControlError(
  actions: RuntimeControlErrorActions,
  message = POINTER_LOCK_ERROR_MESSAGE,
): void {
  actions.clearInput();
  actions.pause();
  try {
    actions.notify?.(message);
  } catch {
    // Control-error reporting must not interrupt runtime cleanup.
  }
}

type RuntimePauseActions = {
  clearInput: () => void;
  pause: () => boolean;
  unlockPointer?: () => void;
  queueSave: () => void;
};

export function applyRuntimePauseTransition(actions: RuntimePauseActions): boolean {
  actions.clearInput();
  if (!actions.pause()) return false;
  try {
    actions.unlockPointer?.();
  } finally {
    actions.queueSave();
  }
  return true;
}

type HiddenRuntimePersistenceActions = {
  pause: () => boolean;
  queueSave: () => void;
};

export function persistHiddenRuntime(actions: HiddenRuntimePersistenceActions): void {
  if (actions.pause()) return;
  actions.queueSave();
}

type GuardedRuntimeFrameActions = {
  advance: () => void;
  schedule: () => void;
  fail: () => boolean;
  stop: () => void;
  clearInput: () => void;
  beginTeardown: () => void;
  notify?: () => void;
};

function safely(action: (() => void) | undefined): void {
  try {
    action?.();
  } catch {
    // Runtime recovery and teardown are best effort by design.
  }
}

export function notifyRuntimeListeners(listeners: Iterable<RuntimeListener>): void {
  for (const listener of listeners) safely(listener);
}

export function runGuardedRuntimeFrame(actions: GuardedRuntimeFrameActions): boolean {
  try {
    actions.advance();
    actions.schedule();
    return true;
  } catch {
    let firstFailure = false;
    try {
      firstFailure = actions.fail();
    } catch {
      firstFailure = true;
    }
    safely(actions.stop);
    safely(actions.clearInput);
    if (firstFailure) {
      safely(actions.beginTeardown);
      safely(actions.notify);
    }
    return false;
  }
}

type RuntimeTeardownActions = {
  startSave: () => Promise<unknown>;
  startAudioClose: () => Promise<unknown>;
  releases: ReadonlyArray<() => void>;
};

function startBestEffort(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function beginRuntimeTeardown(actions: RuntimeTeardownActions): Promise<void> {
  const save = startBestEffort(actions.startSave);
  const audio = startBestEffort(actions.startAudioClose);
  for (const release of actions.releases) safely(release);
  return Promise.allSettled([save, audio]).then(() => undefined);
}

export const RUNTIME_ERROR_MESSAGE = "게임 실행 중 문제가 발생했습니다. 저장된 월드에서 다시 시작해 주세요.";

export class RuntimeCleanupStack {
  private readonly cleanups: Array<() => void> = [];

  get size(): number {
    return this.cleanups.length;
  }

  add(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  listen(attach: () => void, detach: () => void): void {
    attach();
    this.add(detach);
  }

  release(): void {
    this.cleanups.length = 0;
  }

  dispose(): void {
    const pending = this.cleanups.splice(0).reverse();
    for (const cleanup of pending) {
      try {
        cleanup();
      } catch {
        // Continue unwinding so one faulty target cannot leak later resources.
      }
    }
  }
}

export type RuntimeEffect = "break" | "place" | "pickup" | "hurt" | "craft" | "death" | "eat" | "attack";
type RuntimeDeathCause = "fall" | "void" | "exhaustion" | "danger" | "pvp";

export type RuntimeCoreOptions = {
  seed: number;
  save?: GameSaveV1 | null;
  onWorldAction?: (action: WorldAction) => void;
  onWorldActionAbandoned?: (actionId: string) => void;
  onSelfDamage?: (
    damage: number,
    cause: SelfDamageAction["cause"],
  ) => string | null;
};

type PendingWorldAction = {
  action: WorldAction;
  inventory: InventorySlot[];
};

type PendingSelfDamage = {
  damage: number;
  cause: SelfDamageAction["cause"];
};

export type MultiplayerSelfReconciliation = Readonly<{
  persistLife: boolean;
  enteredDeath: boolean;
  respawned: boolean;
  poseChanged: boolean;
}>;

const DEFAULT_INPUT: InputState = Object.freeze({
  forward: 0,
  right: 0,
  jump: false,
  sprint: false,
  primary: false,
  secondary: false,
  yaw: 0,
  lookDirection: Object.freeze({ x: 0, y: 0, z: -1 }),
});

function cloneVector(vector: Vec3): Vec3 {
  return { x: vector.x, y: vector.y, z: vector.z };
}

function finiteVector(vector: Vec3): boolean {
  return Number.isFinite(vector.x) && Number.isFinite(vector.y) && Number.isFinite(vector.z);
}

function boundedAxis(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

function boundedWorldPosition(value: number, maximumExclusive: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(maximumExclusive - 1e-6, value));
}

function normalizedYaw(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}

function normalizedSeed(seed: number): number {
  return Number.isSafeInteger(seed) ? seed : 0;
}

function lookDirectionForPose(pose: Pick<PlayerPose, "yaw" | "pitch">): Vec3 {
  const horizontal = Math.cos(pose.pitch);
  return {
    x: -Math.sin(pose.yaw) * horizontal,
    y: Math.sin(pose.pitch),
    z: -Math.cos(pose.yaw) * horizontal,
  };
}

function deathMessage(cause: RuntimeDeathCause): string {
  return cause === "void"
    ? "怨듯뿀 ?꾨옒濡??⑥뼱議뚯뒿?덈떎. 臾쇱옄???덈컲???껋뿀?듬땲??"
    : cause === "fall"
      ? "?덈Т ?믪? 怨녹뿉???⑥뼱議뚯뒿?덈떎. 臾쇱옄???덈컲???껋뿀?듬땲??"
      : cause === "exhaustion"
        ? "湲곕젰???ㅽ뻽?듬땲?? 臾쇱옄???덈컲???껋뿀?듬땲??"
        : cause === "pvp"
          ? "寃고닾?먯꽌 ?곕윭議뚯뒿?덈떎. 臾쇱옄???덈컲???껋뿀?듬땲??"
          : "湲猷몄뿉寃??곕윭議뚯뒿?덈떎. 臾쇱옄???덈컲???껋뿀?듬땲??";
}

function validCombatEvent(event: CombatEvent): boolean {
  return (
    typeof event === "object" &&
    event !== null &&
    Number.isSafeInteger(event.revision) &&
    event.revision > 0 &&
    typeof event.actionId === "string" &&
    event.actionId.length > 0 &&
    typeof event.attackerPlayerId === "string" &&
    event.attackerPlayerId.length > 0 &&
    event.damage === MULTIPLAYER.combatDamage &&
    Number.isSafeInteger(event.createdAtMs) &&
    event.createdAtMs >= 0
  );
}

function validatedSave(save: GameSaveV1 | null | undefined): GameSaveV1 | null {
  if (!save) return null;
  try {
    return parseGameSave(save);
  } catch {
    return null;
  }
}

export function fallDamageForDistance(distance: number): number {
  if (!Number.isFinite(distance)) return 0;
  return Math.floor(Math.max(0, distance - PLAYER_SAFETY.safeFallDistance))
    * PLAYER_SAFETY.fallDamagePerBlock;
}

function cloneSnapshot(snapshot: RuntimeSnapshot): RuntimeSnapshot {
  return {
    ...snapshot,
    hotbar: snapshot.hotbar.map((slot) => (slot ? { ...slot } : null)),
    inventory: snapshot.inventory.map((slot) => (slot ? { ...slot } : null)),
  };
}

export class RuntimeCore {
  readonly seed: number;
  readonly world: World;
  readonly inventory = new InventorySystem();
  readonly survival: SurvivalSystem;
  readonly player: PlayerController;
  readonly interaction: InteractionSystem;
  readonly creatures: CreatureSystem;

  private readonly listeners = new Set<RuntimeListener>();
  private readonly effects: RuntimeEffect[] = [];
  private readonly respawnPosition: Vec3;
  private input: InputState = { ...DEFAULT_INPUT, lookDirection: cloneVector(DEFAULT_INPUT.lookDirection) };
  private phase: RuntimeSnapshot["phase"] = "playing";
  private selectedSlot = 0;
  private timeOfDay = DEFAULT_TIME_OF_DAY;
  private message: string | null = null;
  private messageSeconds = 0;
  private accumulator = 0;
  private hudElapsed = 0;
  private secondaryWasDown = false;
  private primaryWasDown = false;
  private breakPulse = 0;
  private sharedRevision = 0;
  private lastCombatRevision = 0;
  private pendingWorldAction: PendingWorldAction | null = null;
  private readonly pendingSelfDamage: PendingSelfDamage[] = [];
  private readonly deferredDrops: ItemId[] = [];
  private readonly onWorldAction: ((action: WorldAction) => void) | null;
  private readonly onWorldActionAbandoned: ((actionId: string) => void) | null;
  private readonly onSelfDamage: RuntimeCoreOptions["onSelfDamage"];
  private multiplayerLife: GameSaveV1["multiplayerLife"];
  private canonicalPlayerId: string | null = null;

  constructor(options: RuntimeCoreOptions) {
    const saved = validatedSave(options.save);
    this.onWorldAction = options.onWorldAction ?? null;
    this.onWorldActionAbandoned = options.onWorldActionAbandoned ?? null;
    this.onSelfDamage = options.onSelfDamage;
    this.seed = normalizedSeed(saved?.seed ?? options.seed);
    this.world = new World(this.seed, saved?.edits ?? []);
    this.respawnPosition = canonicalSpawn(this.world, this.world.width, this.world.depth);
    this.multiplayerLife = saved?.multiplayerLife
      ? { ...saved.multiplayerLife }
      : undefined;

    const initialPosition = saved?.player.position ?? this.respawnPosition;
    this.player = new PlayerController(initialPosition);
    if (saved) this.player.velocity = cloneVector(saved.player.velocity);

    this.survival = new SurvivalSystem(saved
      ? { health: saved.player.health, hunger: saved.player.hunger }
      : undefined);
    this.interaction = new InteractionSystem(
      this.world,
      this.inventory,
      saved?.harvestedDecorations ?? [],
    );
    this.creatures = new CreatureSystem(this.seed);

    if (saved) {
      for (let index = 0; index < this.inventory.slots.length; index += 1) {
        const slot = saved.player.inventory[index];
        this.inventory.slots[index] = slot ? { ...slot } : null;
      }
      this.selectedSlot = saved.player.selectedSlot;
      this.timeOfDay = saved.timeOfDay;
    }
  }

  step(frameSeconds: number): void {
    if (this.phase !== "playing" || !Number.isFinite(frameSeconds) || frameSeconds <= 0) return;
    this.accumulator += Math.min(frameSeconds, MAX_FRAME_SECONDS);

    while (this.accumulator + ACCUMULATOR_EPSILON >= FIXED_STEP_SECONDS && this.phase === "playing") {
      this.tick(FIXED_STEP_SECONDS);
      this.accumulator = Math.max(0, this.accumulator - FIXED_STEP_SECONDS);
    }
  }

  pause(): boolean {
    if (this.phase !== "playing") return false;
    this.phase = "paused";
    this.accumulator = 0;
    this.publish();
    return true;
  }

  resume(): void {
    if (this.phase === "playing" || this.phase === "error") return;
    this.phase = "playing";
    this.accumulator = 0;
    this.message = null;
    this.messageSeconds = 0;
    this.publish();
  }

  fail(): boolean {
    if (this.phase === "error") return false;
    this.phase = "error";
    this.accumulator = 0;
    this.publish();
    return true;
  }

  subscribe(listener: RuntimeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): RuntimeSnapshot {
    const inventory = this.inventory.snapshot();
    return cloneSnapshot({
      phase: this.phase,
      health: this.survival.health,
      hunger: this.survival.hunger,
      selectedSlot: this.selectedSlot,
      hotbar: inventory.slice(0, HOTBAR_SIZE),
      inventory,
      workbenchNearby: this.interaction.hasWorkbenchNearby(this.player.position),
      timeOfDay: this.timeOfDay,
      message: this.message,
      breakProgress: this.interaction.breakProgress,
      breakPulse: this.breakPulse,
    });
  }

  applySharedEdits(edits: readonly SharedWorldEdit[]): void {
    const fresh = edits
      .filter((edit) => edit.revision > this.sharedRevision)
      .toSorted((left, right) => left.revision - right.revision);
    if (fresh.length === 0) return;
    const workbenchNearby = this.interaction.hasWorkbenchNearby(this.player.position);
    this.sharedRevision = fresh[fresh.length - 1]!.revision;
    const changed = this.world.applyEdits(fresh);
    this.interaction.markBlocksDirty(changed);
    if (workbenchNearby !== this.interaction.hasWorkbenchNearby(this.player.position)) this.publish();
  }

  applyCombatEvents(events: readonly CombatEvent[]): number {
    let lethal = this.phase === "dead" || this.phase === "error";
    let hurt = false;
    const ordered = events
      .filter(validCombatEvent)
      .toSorted((left, right) => left.revision - right.revision);

    for (const event of ordered) {
      if (event.revision <= this.lastCombatRevision) continue;
      this.lastCombatRevision = event.revision;
      if (this.onSelfDamage) {
        if (!lethal && this.survival.health > 0) {
          this.effects.push("hurt");
          hurt = true;
        }
        continue;
      }
      if (lethal) continue;

      const survivalEvent = this.survival.applyAuthoritativeDamage(event.damage);
      if (survivalEvent === "died") {
        lethal = true;
        this.handleDeath("pvp");
      } else if (survivalEvent === "hurt") {
        this.effects.push("hurt");
        hurt = true;
      }
    }

    if (hurt && !lethal) this.publish();

    return this.lastCombatRevision;
  }

  reconcileMultiplayerSelf(self: RemotePlayer): MultiplayerSelfReconciliation {
    if (!this.onSelfDamage) {
      return {
        persistLife: false,
        enteredDeath: false,
        respawned: false,
        poseChanged: false,
      };
    }

    const firstCanonicalSnapshot = this.canonicalPlayerId !== self.id;
    const sameSavedIdentity = this.multiplayerLife?.playerId === self.id;
    const replacingCanonicalIdentity = firstCanonicalSnapshot &&
      (this.canonicalPlayerId !== null || !sameSavedIdentity);
    const appliedLifeSeq = sameSavedIdentity
      ? this.multiplayerLife.appliedLifeSeq
      : null;
    if (appliedLifeSeq !== null && self.lifeSeq < appliedLifeSeq) {
      return {
        persistLife: false,
        enteredDeath: false,
        respawned: false,
        poseChanged: false,
      };
    }
    const missingLifeEpochs = appliedLifeSeq === null
      ? 0
      : self.lifeSeq - appliedLifeSeq;
    const enteredDeath = self.health === 0 && (appliedLifeSeq === null || missingLifeEpochs > 0);
    const missedDeath = self.health > 0 && missingLifeEpochs > 0;
    const inventoryPenaltyEpochs = appliedLifeSeq === null
      ? Number(enteredDeath)
      : missingLifeEpochs;
    const applyInventoryPenalty = inventoryPenaltyEpochs > 0;
    const wasDead = this.phase === "dead";
    const hadDeadHealth = this.survival.health <= 0;
    let changed = false;
    let persistLife = false;

    if (replacingCanonicalIdentity) this.pendingSelfDamage.length = 0;
    if (
      replacingCanonicalIdentity ||
      applyInventoryPenalty ||
      (self.health === 0 && !wasDead)
    ) {
      this.deferredDrops.length = 0;
      const abandonedActionId = this.rollbackPendingWorldAction();
      if (abandonedActionId) {
        try {
          this.onWorldActionAbandoned?.(abandonedActionId);
        } catch {
          // Canonical life reconciliation must remain idempotent even if an
          // optional integration callback is broken.
        }
        changed = true;
      }
    }

    if (applyInventoryPenalty) {
      // Inventory is intentionally local-trust state in shared rooms. The
      // persisted life high-water makes its death penalty exactly-once for
      // this local player identity, but cannot make inventory authoritative.
      for (let epoch = 0; epoch < inventoryPenaltyEpochs; epoch += 1) {
        if (this.inventory.dropOnDeath().length === 0) break;
      }
      this.multiplayerLife = {
        playerId: self.id,
        appliedLifeSeq: self.lifeSeq,
      };
      persistLife = true;
      changed = true;
    } else if (appliedLifeSeq === null) {
      this.multiplayerLife = {
        playerId: self.id,
        appliedLifeSeq: self.lifeSeq,
      };
      persistLife = true;
    }
    this.canonicalPlayerId = self.id;

    let poseChanged = false;
    let respawned = false;
    const healthChanged = this.survival.health !== self.health;
    if (self.health === 0) {
      this.pendingSelfDamage.length = 0;
      this.survival.setAuthoritativeHealth(0);
      poseChanged = this.applyCanonicalPose(self.pose);
      if (this.phase !== "dead") {
        this.phase = "dead";
        this.accumulator = 0;
        changed = true;
      }
      if (enteredDeath) {
        this.effects.push("death");
        this.setMessage(deathMessage(self.deathCause ?? "danger"), Number.POSITIVE_INFINITY);
        changed = true;
      }
    } else {
      respawned = wasDead || hadDeadHealth || missedDeath;
      if (respawned) {
        this.pendingSelfDamage.length = 0;
        this.survival.reset();
        this.survival.setAuthoritativeHealth(self.health);
        poseChanged = this.applyCanonicalPose(self.pose);
        this.phase = "playing";
        this.accumulator = 0;
        this.message = null;
        this.messageSeconds = 0;
        changed = true;
      } else {
        this.survival.setAuthoritativeHealth(self.health);
        if (firstCanonicalSnapshot) {
          poseChanged = this.applyCanonicalPose(self.pose);
        }
      }
    }

    if (healthChanged || poseChanged) changed = true;
    if (changed) this.publish();
    return { persistLife, enteredDeath, respawned, poseChanged };
  }

  setSharedTime(timeOfDay: number): void {
    if (!Number.isFinite(timeOfDay)) return;
    const normalized = ((timeOfDay % 1) + 1) % 1;
    if (normalized === this.timeOfDay) return;
    this.timeOfDay = normalized;
    this.publish();
  }

  getPose(): PlayerPose {
    return {
      x: boundedWorldPosition(this.player.position.x, this.world.width),
      y: boundedWorldPosition(this.player.position.y, this.world.height),
      z: boundedWorldPosition(this.player.position.z, this.world.depth),
      yaw: normalizedYaw(this.input.yaw),
      pitch: Math.asin(Math.max(-1, Math.min(1, this.input.lookDirection.y))),
    };
  }

  resolveWorldAction(result: WorldActionResolution): boolean {
    if (refreshHandledWorldAction(result.actionId)) return true;
    const pending = this.pendingWorldAction;
    if (!pending || pending.action.actionId !== result.actionId) return false;
    this.pendingWorldAction = null;
    if (result.accepted) {
      const published = this.flushDeferredDrops();
      rememberHandledWorldAction(result.actionId);
      if (published) this.publish();
      return true;
    }

    this.restorePendingWorldAction(pending, result.x, result.y, result.z, result.block);
    this.flushDeferredDrops();
    rememberHandledWorldAction(result.actionId);
    this.publish();
    return true;
  }

  cancelPendingWorldAction(): string | null {
    const actionId = this.rollbackPendingWorldAction();
    if (!actionId) return null;
    this.publish();
    return actionId;
  }

  returnToSpawnForCombat(): void {
    const abandonedActionId = this.rollbackPendingWorldAction();
    if (abandonedActionId) this.onWorldActionAbandoned?.(abandonedActionId);
    this.player.position = cloneVector(this.respawnPosition);
    this.player.velocity = { x: 0, y: 0, z: 0 };
    this.player.grounded = false;
    this.player.fallDistance = 0;
    this.input = { ...DEFAULT_INPUT, lookDirection: cloneVector(DEFAULT_INPUT.lookDirection) };
    this.primaryWasDown = false;
    this.secondaryWasDown = false;
    this.accumulator = 0;
    this.interaction.cancelBreak();
    this.publish();
  }

  setInput(input: Partial<InputState>): void {
    if (input.forward !== undefined && Number.isFinite(input.forward)) this.input.forward = boundedAxis(input.forward);
    if (input.right !== undefined && Number.isFinite(input.right)) this.input.right = boundedAxis(input.right);
    if (typeof input.jump === "boolean") this.input.jump = input.jump;
    if (typeof input.sprint === "boolean") this.input.sprint = input.sprint;
    if (typeof input.primary === "boolean") this.input.primary = input.primary;
    if (typeof input.secondary === "boolean") this.input.secondary = input.secondary;
    if (input.yaw !== undefined && Number.isFinite(input.yaw)) this.input.yaw = input.yaw;
    if (input.lookDirection && finiteVector(input.lookDirection)) {
      this.input.lookDirection = cloneVector(input.lookDirection);
    }
  }

  selectSlot(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= HOTBAR_SIZE || index === this.selectedSlot) return;
    this.selectedSlot = index;
    this.publish();
  }

  moveInventorySlot(index: number): boolean {
    if (
      this.pendingWorldAction ||
      (this.phase !== "playing" && this.phase !== "paused") ||
      !this.inventory.swapSlots(this.selectedSlot, index)
    ) {
      return false;
    }
    this.publish();
    return true;
  }

  craft(item: ItemId): boolean {
    if (
      this.pendingWorldAction ||
      (this.phase !== "playing" && this.phase !== "paused") ||
      !this.inventory.craft(item, this.interaction.hasWorkbenchNearby(this.player.position))
    ) return false;
    this.effects.push("craft");
    this.setMessage(`${itemLabel(item)} 제작 완료`);
    this.publish();
    return true;
  }

  createSave(savedAt = Date.now(), includeEdits = true): GameSaveV1 {
    const inventory = this.pendingWorldAction
      ? this.pendingWorldAction.inventory.map((slot) => (slot ? { ...slot } : null))
      : this.inventory.snapshot();
    return {
      schemaVersion: 1,
      seed: this.seed,
      edits: includeEdits ? this.world.exportEdits() : [],
      player: {
        position: cloneVector(this.player.position),
        velocity: cloneVector(this.player.velocity),
        health: this.survival.health,
        hunger: this.survival.hunger,
        selectedSlot: this.selectedSlot,
        inventory,
      },
      timeOfDay: this.timeOfDay,
      savedAt,
      harvestedDecorations: [...this.interaction.harvestedDecorations].toSorted(),
      ...(this.multiplayerLife
        ? { multiplayerLife: { ...this.multiplayerLife } }
        : {}),
    };
  }

  consumeEffects(): RuntimeEffect[] {
    const pending = [...this.effects];
    this.effects.length = 0;
    return pending;
  }

  consumeDirtyChunks(): Array<{ x: number; z: number }> {
    return this.interaction.consumeDirtyChunks();
  }

  creatureSnapshot(): CreatureSnapshot[] {
    return this.creatures.snapshot();
  }

  isDecorationHarvested(key: string): boolean {
    return this.interaction.isDecorationHarvested(key);
  }

  private tick(dt: number): void {
    this.timeOfDay = (this.timeOfDay + dt / WORLD.daySeconds) % 1;
    this.flushPendingSelfDamage();

    if (this.player.position.y < PLAYER_SAFETY.voidY) {
      if (this.onSelfDamage) {
        this.queueSharedSelfDamage(SURVIVAL.maxHealth, "void");
      } else {
        this.handleDeath("void");
      }
      return;
    }

    const playerStep = this.player.step(dt, this.world, {
      forward: this.input.forward,
      right: this.input.right,
      jump: this.input.jump,
      sprint: this.input.sprint,
      yaw: this.input.yaw,
    });

    if (this.player.position.y < PLAYER_SAFETY.voidY) {
      if (this.onSelfDamage) {
        this.queueSharedSelfDamage(SURVIVAL.maxHealth, "void");
      } else {
        this.handleDeath("void");
      }
      return;
    }

    let survivalEvent: ReturnType<SurvivalSystem["tick"]> = null;
    if (this.onSelfDamage) {
      const starvationDamage = this.survival.tickShared(dt, { sprinting: this.input.sprint });
      if (starvationDamage > 0) {
        this.queueSharedSelfDamage(starvationDamage, "exhaustion");
      }
    } else {
      survivalEvent = this.survival.tick(dt, { sprinting: this.input.sprint });
    }
    let deathCause: RuntimeDeathCause | null = survivalEvent === "died" ? "exhaustion" : null;
    const fallDamage = fallDamageForDistance(playerStep.landedDistance);
    if (fallDamage > 0) {
      if (this.onSelfDamage) {
        const damage = this.survival.damageShared(fallDamage);
        if (damage > 0) this.queueSharedSelfDamage(damage, "fall");
      } else {
        const fallEvent = this.survival.damage(fallDamage);
        if (fallEvent === "died") deathCause = "fall";
        survivalEvent = fallEvent ?? survivalEvent;
      }
    }
    const creatureResult = this.creatures.tick(dt, {
      timeOfDay: this.timeOfDay,
      player: this.player.position,
      world: this.world,
    });
    if (creatureResult.playerDamage > 0) {
      if (this.onSelfDamage) {
        const damage = this.survival.damageShared(creatureResult.playerDamage);
        if (damage > 0) this.queueSharedSelfDamage(damage, "danger");
      } else {
        const creatureEvent = this.survival.damage(creatureResult.playerDamage);
        if (creatureEvent === "died") deathCause = "danger";
        survivalEvent = creatureEvent ?? survivalEvent;
      }
    }
    for (const drop of creatureResult.drops) {
      if (this.pendingWorldAction) {
        this.deferredDrops.push(drop.item);
      } else if (this.inventory.add(drop.item)) {
        this.effects.push("pickup");
      }
    }

    this.handleInteraction(dt);
    if (!this.onSelfDamage && (survivalEvent === "died" || this.survival.health <= 0)) {
      this.handleDeath(deathCause ?? "danger");
      return;
    }
    if (!this.pendingWorldAction && this.flushDeferredDrops()) this.publish();
    if (!this.onSelfDamage && (survivalEvent === "hurt" || survivalEvent === "starving")) {
      this.effects.push("hurt");
    }

    if (this.messageSeconds > 0) {
      this.messageSeconds = Math.max(0, this.messageSeconds - dt);
      if (this.messageSeconds === 0) this.message = null;
    }

    this.hudElapsed += dt;
    if (this.hudElapsed + ACCUMULATOR_EPSILON >= HUD_INTERVAL_SECONDS) {
      this.hudElapsed %= HUD_INTERVAL_SECONDS;
      this.publish();
    }
  }

  private handleInteraction(dt: number): void {
    const primaryPressed = this.input.primary && !this.primaryWasDown;
    const secondaryPressed = this.input.secondary && !this.secondaryWasDown;
    this.primaryWasDown = this.input.primary;
    this.secondaryWasDown = this.input.secondary;

    if (!this.input.primary) this.interaction.cancelBreak();
    if (!this.input.primary && !secondaryPressed) return;

    const selected = this.inventory.slots[this.selectedSlot];
    if (!this.pendingWorldAction && !this.input.primary && selected?.item === "redberry") {
      if (this.survival.eat("redberry") === "ate" && this.inventory.remove("redberry", 1)) {
        this.effects.push("eat");
        this.publish();
      }
      return;
    }

    const origin = this.player.eyePosition;
    const direction = this.input.lookDirection;
    const hit = raycastVoxel(this.world, origin, direction);

    if (this.input.primary) {
      const block: BlockPrimaryCandidate | null = hit
        ? { kind: "block", distance: hit.distance, hit }
        : null;
      const creature = findCreatureRayCandidate(this.creatures.snapshot(), origin, direction);
      const decoration = this.interaction.decorationCandidate(origin, direction);
      const nearest = resolveNearestPrimaryTarget(block, creature, decoration);

      if (nearest?.kind === "block") {
        if (this.pendingWorldAction) {
          this.interaction.cancelBreak();
        } else {
          const position = nearest.hit.block;
          const expectedBlock = this.world.getBlock(position.x, position.y, position.z);
          const inventory = this.onWorldAction ? this.inventory.snapshot() : null;
          if (this.interaction.breakBlock(nearest.hit, dt, this.selectedSlot)) {
            if (inventory) {
              this.beginWorldAction("break", position, expectedBlock, BLOCK.AIR, inventory);
            }
            this.breakPulse += 1;
            this.effects.push("break");
          }
        }
      } else {
        this.interaction.cancelBreak();
      }

      if (primaryPressed && nearest?.kind === "creature") {
        if (this.creatures.attack(nearest.id, 1)) this.effects.push("attack");
      } else if (!this.pendingWorldAction && primaryPressed && nearest?.kind === "decoration") {
        if (this.interaction.harvestDecoration(nearest)) this.effects.push("pickup");
      }
    }

    if (!secondaryPressed) return;
    if (selected?.item === "redberry") {
      if (this.pendingWorldAction) return;
      if (this.survival.eat("redberry") === "ate" && this.inventory.remove("redberry", 1)) {
        this.effects.push("eat");
        this.publish();
      }
      return;
    }
    if (!hit || this.pendingWorldAction) return;
    const position = {
      x: hit.block.x + hit.normal.x,
      y: hit.block.y + hit.normal.y,
      z: hit.block.z + hit.normal.z,
    };
    const expectedBlock = this.world.getBlock(position.x, position.y, position.z);
    const inventory = this.onWorldAction ? this.inventory.snapshot() : null;
    if (this.interaction.placeBlock(hit, this.selectedSlot, this.player.position)) {
      if (inventory) {
        this.beginWorldAction(
          "place",
          position,
          expectedBlock,
          this.world.getBlock(position.x, position.y, position.z),
          inventory,
        );
      }
      this.effects.push("place");
      this.publish();
    }
  }

  private beginWorldAction(
    kind: WorldAction["kind"],
    position: Vec3,
    expectedBlock: WorldAction["expectedBlock"],
    block: WorldAction["block"],
    inventory: InventorySlot[],
  ): void {
    if (!this.onWorldAction || this.pendingWorldAction) return;
    const action: WorldAction = {
      actionId: globalThis.crypto.randomUUID(),
      kind,
      x: position.x,
      y: position.y,
      z: position.z,
      expectedBlock,
      block,
    };
    this.pendingWorldAction = {
      action,
      inventory: inventory.map((slot) => (slot ? { ...slot } : null)),
    };
    this.onWorldAction(action);
  }

  private queueSharedSelfDamage(
    damage: number,
    cause: SelfDamageAction["cause"],
  ): void {
    if (!this.onSelfDamage || !Number.isFinite(damage) || damage <= 0) return;
    const boundedDamage = Math.min(
      SURVIVAL.maxHealth,
      Math.max(1, Math.trunc(damage)),
    );
    const matching = this.pendingSelfDamage.find((pending) => pending.cause === cause);
    if (matching) {
      matching.damage = Math.min(SURVIVAL.maxHealth, matching.damage + boundedDamage);
    } else {
      this.pendingSelfDamage.push({ damage: boundedDamage, cause });
    }
    this.flushPendingSelfDamage();
  }

  private flushPendingSelfDamage(): void {
    const enqueue = this.onSelfDamage;
    if (!enqueue) return;
    while (this.pendingSelfDamage.length > 0) {
      const pending = this.pendingSelfDamage[0]!;
      let actionId: string | null;
      try {
        actionId = enqueue(pending.damage, pending.cause);
      } catch {
        return;
      }
      if (!actionId) return;
      this.pendingSelfDamage.shift();
    }
  }

  private applyCanonicalPose(pose: PlayerPose): boolean {
    const currentPitch = Math.asin(Math.max(-1, Math.min(1, this.input.lookDirection.y)));
    const changed =
      this.player.position.x !== pose.x ||
      this.player.position.y !== pose.y ||
      this.player.position.z !== pose.z ||
      normalizedYaw(this.input.yaw) !== normalizedYaw(pose.yaw) ||
      currentPitch !== pose.pitch;
    this.player.position = { x: pose.x, y: pose.y, z: pose.z };
    this.player.velocity = { x: 0, y: 0, z: 0 };
    this.player.grounded = false;
    this.player.fallDistance = 0;
    this.input = {
      ...DEFAULT_INPUT,
      yaw: pose.yaw,
      lookDirection: lookDirectionForPose(pose),
    };
    this.primaryWasDown = false;
    this.secondaryWasDown = false;
    this.interaction.cancelBreak();
    return changed;
  }

  private handleDeath(cause: RuntimeDeathCause = "danger"): void {
    this.deferredDrops.length = 0;
    const abandonedActionId = this.cancelPendingWorldAction();
    if (abandonedActionId) this.onWorldActionAbandoned?.(abandonedActionId);
    this.inventory.dropOnDeath();
    this.survival.reset();
    this.player.position = cloneVector(this.respawnPosition);
    this.player.velocity = { x: 0, y: 0, z: 0 };
    this.player.grounded = false;
    this.player.fallDistance = 0;
    this.input = { ...DEFAULT_INPUT, lookDirection: cloneVector(DEFAULT_INPUT.lookDirection) };
    this.phase = "dead";
    this.accumulator = 0;
    this.effects.push("death");
    const message = cause === "void"
      ? "공허 아래로 떨어졌습니다. 물자의 절반을 잃었습니다."
      : cause === "fall"
        ? "너무 높은 곳에서 떨어졌습니다. 물자의 절반을 잃었습니다."
        : cause === "exhaustion"
          ? "기력이 다했습니다. 물자의 절반을 잃었습니다."
          : cause === "pvp"
            ? "결투에서 쓰러졌습니다. 물자의 절반을 잃었습니다."
          : "글룸에게 쓰러졌습니다. 물자의 절반을 잃었습니다.";
    this.setMessage(message, Number.POSITIVE_INFINITY);
    this.publish();
  }

  private restorePendingWorldAction(
    pending: PendingWorldAction,
    x: number,
    y: number,
    z: number,
    block: BlockId,
  ): void {
    for (let index = 0; index < this.inventory.slots.length; index += 1) {
      const slot = pending.inventory[index];
      this.inventory.slots[index] = slot ? { ...slot } : null;
    }
    this.world.setBlock(x, y, z, block);
    this.interaction.markBlocksDirty([{ x, y, z }]);
  }

  private rollbackPendingWorldAction(): string | null {
    const pending = this.pendingWorldAction;
    if (!pending) return null;
    this.pendingWorldAction = null;
    const { action } = pending;
    this.restorePendingWorldAction(
      pending,
      action.x,
      action.y,
      action.z,
      action.expectedBlock,
    );
    this.flushDeferredDrops();
    return action.actionId;
  }

  private flushDeferredDrops(): boolean {
    let changed = false;
    const remaining: ItemId[] = [];
    for (const item of this.deferredDrops) {
      if (!this.inventory.add(item)) {
        remaining.push(item);
        continue;
      }
      changed = true;
      this.effects.push("pickup");
    }
    this.deferredDrops.length = 0;
    this.deferredDrops.push(...remaining);
    return changed;
  }

  private setMessage(message: string, seconds = 2.5): void {
    this.message = message;
    this.messageSeconds = seconds;
  }

  private publish(): void {
    notifyRuntimeListeners([...this.listeners]);
  }
}

export function createRuntimeCore(options: RuntimeCoreOptions): RuntimeCore {
  return new RuntimeCore(options);
}

export type GameRuntimeOptions = {
  seed: number;
  save: GameSaveV1 | null;
  onSaveError: (warning: RuntimeSaveWarning) => void;
  multiplayerClient?: MultiplayerClient;
  inputMode?: RuntimeInputMode;
  onControlError?: (message: string) => void;
  onRuntimeError?: (message: string) => void;
};

export type RuntimeSaveWarning = "storage-full" | "save-failed";

type CreatureVisual = {
  model: GloamModel;
};

type PrimaryCombatTarget =
  | { kind: "none" }
  | { kind: "gloam" }
  | { kind: "pvp"; playerId: string };

const INITIAL_COMBAT_FEEDBACK: CombatFeedback = Object.freeze({
  target: "none",
  hitPulse: 0,
  missPulse: 0,
  hurtPulse: 0,
});

export class GameRuntime {
  private readonly core: RuntimeCore;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(72, 1, 0.05, 180);
  private readonly renderer: WebGLRenderer;
  private readonly controls: PointerLockControls | null;
  private readonly chunks: ChunkRenderer;
  private readonly environment: WorldEnvironment;
  private readonly remotePlayers: RemotePlayersRenderer;
  private readonly inputMode: RuntimeInputMode;
  private readonly audio = new AudioSystem();
  private readonly saveStore = new SaveStore();
  private readonly creatureRoot = new Group();
  private readonly gloamFactory = new GloamModelFactory();
  private readonly firstPersonRig = new FirstPersonRig();
  private readonly creatureVisuals = new Map<number, CreatureVisual>();
  private readonly listeners = new Set<RuntimeListener>();
  private readonly pressedKeys = new Set<string>();
  private readonly lookDirection = new Vector3(0, 0, -1);
  private readonly touchLook: RuntimeLookSource = {
    yaw: 0,
    lookDirection: { x: 0, y: 0, z: -1 },
  };
  private activeLookDirection = cloneVector(DEFAULT_INPUT.lookDirection);
  private readonly domListeners = new RuntimeCleanupStack();
  private readonly unsubscribeCore: () => void;
  private latestSnapshot: GameRuntimeSnapshot;
  private combatFeedback: CombatFeedback = INITIAL_COMBAT_FEEDBACK;
  private combatRevision = 0;
  private readonly pendingCombatActionIds = new Set<string>();
  private rawPrimaryDown = false;
  private consumedPrimaryPress = false;
  private selectedFirstPersonItem: ItemId | null | undefined;
  private saveChain: Promise<void> = Promise.resolve();
  private animationFrame: number | null = null;
  private autosaveTimer: number | null = null;
  private lastFrameAt = 0;
  private started = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private multiplayerAdapter: MultiplayerAdapter | null = null;
  private pointerLockAttempt: PointerLockAttempt | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: GameRuntimeOptions,
  ) {
    const construction = new RuntimeCleanupStack();
    construction.add(() => void this.audio.close());
    construction.add(() => this.scene.clear());
    construction.add(() => this.scene.remove(this.creatureRoot));
    construction.add(() => this.creatureVisuals.clear());
    construction.add(() => this.creatureRoot.clear());
    construction.add(() => this.gloamFactory.dispose());
    construction.add(() => this.firstPersonRig.dispose());

    try {
      this.core = createRuntimeCore({
        seed: options.seed,
        save: options.save,
        onWorldAction: options.multiplayerClient
          ? (action) => options.multiplayerClient?.enqueueAction(action)
          : undefined,
        onWorldActionAbandoned: options.multiplayerClient
          ? (actionId) => options.multiplayerClient?.abandonAction(actionId)
          : undefined,
        onSelfDamage: options.multiplayerClient
          ? (damage, cause) => options.multiplayerClient?.enqueueSelfDamage(damage, cause) ?? null
          : undefined,
      });
      this.latestSnapshot = {
        ...this.core.getSnapshot(),
        combatFeedback: this.combatFeedback,
      };
      this.inputMode = resolveRuntimeInputMode(
        options.inputMode,
        typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches,
      );
      this.unsubscribeCore = this.core.subscribe(() => {
        this.latestSnapshot = {
          ...this.core.getSnapshot(),
          combatFeedback: this.combatFeedback,
        };
        notifyRuntimeListeners([...this.listeners]);
      });
      construction.add(this.unsubscribeCore);

      this.renderer = new WebGLRenderer({
        canvas: this.canvas,
        antialias: false,
        powerPreference: "high-performance",
      });
      construction.add(() => this.renderer.dispose());
      this.renderer.setClearColor(0x111713, 1);
      this.camera.rotation.order = "YXZ";
      this.mountFirstPersonRig();
      this.syncFirstPerson(this.latestSnapshot, 0);

      this.controls = this.inputMode === "pointer-lock"
        ? new PointerLockControls(this.camera, this.canvas)
        : null;
      if (this.controls) {
        construction.add(() => this.controls?.dispose());
        this.controls.pointerSpeed = 0.78;
        this.controls.addEventListener("lock", this.onControlsLock);
        construction.add(() => this.controls?.removeEventListener("lock", this.onControlsLock));
        this.controls.addEventListener("unlock", this.onControlsUnlock);
        construction.add(() => this.controls?.removeEventListener("unlock", this.onControlsUnlock));
      }

      this.creatureRoot.name = "gloams";
      this.scene.add(this.creatureRoot);
      this.environment = new WorldEnvironment(this.scene, this.renderer);
      construction.add(() => this.environment.dispose());
      this.chunks = new ChunkRenderer(
        this.scene,
        this.core.world,
        chunkOriginForPosition(this.core.player.position),
      );
      construction.add(() => this.chunks.dispose());
      this.remotePlayers = new RemotePlayersRenderer(this.scene);
      construction.add(() => this.remotePlayers.dispose());
      this.positionCamera();
      this.resize();
      if (options.multiplayerClient) {
        const adapter: MultiplayerAdapter = {
          getPose: () => this.getPose(),
          applySync: (response) => this.applyMultiplayerSync(response),
        };
        this.multiplayerAdapter = adapter;
        construction.add(() => options.multiplayerClient?.detach(adapter));
        options.multiplayerClient.start(adapter);
      }
      construction.release();
    } catch (error) {
      construction.dispose();
      throw error;
    }
  }

  start(): void {
    if (this.disposed) return;
    if (this.started) {
      this.resume();
      return;
    }
    this.started = true;
    this.attachListeners();
    this.lastFrameAt = performance.now();
    this.animationFrame = window.requestAnimationFrame(this.onAnimationFrame);
    this.autosaveTimer = window.setInterval(() => void this.queueSave(), 15_000);
    if (this.core.getSnapshot().phase !== "dead") {
      void this.audio.resume();
      this.lockPointer();
    }
  }

  pause(): boolean {
    if (this.disposed) return false;
    return this.pauseForMenu(true);
  }

  resume(): void {
    if (this.disposed) return;
    if (
      this.options.multiplayerClient &&
      this.core.getSnapshot().phase === "dead"
    ) {
      this.options.multiplayerClient.requestRespawn();
      return;
    }
    if (!this.started) {
      this.start();
      return;
    }
    this.clearInput();
    this.core.resume();
    this.lastFrameAt = performance.now();
    void this.audio.resume();
    this.lockPointer();
  }

  subscribe(listener: RuntimeListener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): GameRuntimeSnapshot {
    return this.latestSnapshot;
  }

  getPose(): PlayerPose {
    return this.core.getPose();
  }

  setInput(input: Partial<InputState>): void {
    if (this.disposed) return;
    if (this.inputMode === "touch") {
      if (input.yaw !== undefined && Number.isFinite(input.yaw)) this.touchLook.yaw = input.yaw;
      if (input.lookDirection && finiteVector(input.lookDirection)) {
        this.touchLook.lookDirection = cloneVector(input.lookDirection);
      }
    }
    if (input.lookDirection && finiteVector(input.lookDirection)) {
      this.activeLookDirection = cloneVector(input.lookDirection);
    }

    const nextInput: Partial<InputState> = { ...input };
    const primaryProvided = typeof input.primary === "boolean";
    const primaryRising = input.primary === true && !this.rawPrimaryDown;
    const playingPrimaryRising =
      primaryRising && this.core.getSnapshot().phase === "playing";
    if (playingPrimaryRising) this.firstPersonRig.swing();
    let target: PrimaryCombatTarget | null = null;
    if ((input.lookDirection && finiteVector(input.lookDirection)) || primaryRising) {
      target = this.resolvePrimaryCombatTarget(this.activeLookDirection, performance.now());
      this.updateCombatFeedback({ target: target.kind });
    }

    if (primaryProvided) {
      if (input.primary) {
        this.rawPrimaryDown = true;
        if (
          playingPrimaryRising &&
          target?.kind === "pvp"
        ) {
          const actionId = this.options.multiplayerClient?.enqueueCombatAction(target.playerId) ?? null;
          if (actionId) {
            this.pendingCombatActionIds.add(actionId);
            this.consumedPrimaryPress = true;
          }
        }
      } else {
        this.rawPrimaryDown = false;
        this.consumedPrimaryPress = false;
      }
      nextInput.primary = input.primary && !this.consumedPrimaryPress;
    }

    this.core.setInput(nextInput);
  }

  selectSlot(index: number): void {
    if (!this.disposed) this.core.selectSlot(index);
  }

  moveInventorySlot(index: number): boolean {
    return !this.disposed && this.core.moveInventorySlot(index);
  }

  craft(item: ItemId): boolean {
    return !this.disposed && this.core.craft(item);
  }

  returnToSpawnForCombat(): void {
    if (this.disposed) return;
    this.clearInput();
    this.core.returnToSpawnForCombat();
    this.positionCamera();
    this.chunks.queueDirty(this.core.consumeDirtyChunks());
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.performDispose();
    return this.disposePromise;
  }

  private readonly onAnimationFrame = (now: number): void => {
    if (this.disposed) return;
    this.animationFrame = null;
    runGuardedRuntimeFrame({
      advance: () => {
        const elapsed = Math.max(0, Math.min(MAX_FRAME_SECONDS, (now - this.lastFrameAt) / 1_000));
        this.lastFrameAt = now;

        if (this.controls) this.controls.getDirection(this.lookDirection);
        const frameLook = selectRuntimeLookSource(
          this.inputMode,
          this.touchLook,
          {
            yaw: this.camera.rotation.y,
            lookDirection: {
              x: this.lookDirection.x,
              y: this.lookDirection.y,
              z: this.lookDirection.z,
            },
          },
        );
        this.setInput(frameLook);
        if (this.inputMode === "touch") {
          const pitch = Math.asin(Math.max(-1, Math.min(1, frameLook.lookDirection.y)));
          this.camera.rotation.set(pitch, frameLook.yaw, 0, "YXZ");
        }
        this.core.step(elapsed);
        this.positionCamera();

        const current = this.core.getSnapshot();
        this.environment.update(current.timeOfDay, this.camera.position);
        this.chunks.queueDirty(this.core.consumeDirtyChunks());
        this.chunks.rebuildNext();
        this.chunks.syncDecorations((key) => this.core.isDecorationHarvested(key));
        this.syncCreatures(elapsed);
        this.syncFirstPerson(current, elapsed);
        this.remotePlayers.render(now);
        for (const effect of this.core.consumeEffects()) this.audio.play(effect);

        if (current.phase === "dead" && this.controls?.isLocked) this.controls.unlock();
        this.renderer.render(this.scene, this.camera);
      },
      schedule: () => {
        if (!this.disposed) this.animationFrame = window.requestAnimationFrame(this.onAnimationFrame);
      },
      fail: () => this.core.fail(),
      stop: () => this.stopRuntimeLoop(),
      clearInput: () => this.clearInput(),
      beginTeardown: () => void this.dispose(),
      notify: () => this.options.onRuntimeError?.(RUNTIME_ERROR_MESSAGE),
    });
  };

  private resolvePrimaryCombatTarget(direction: Vec3, nowMs: number): PrimaryCombatTarget {
    const origin = this.core.player.eyePosition;
    const hit = raycastVoxel(this.core.world, origin, direction);
    const block: BlockPrimaryCandidate | null = hit
      ? { kind: "block", distance: hit.distance, hit }
      : null;
    const creature = findCreatureRayCandidate(
      this.core.creatureSnapshot(),
      origin,
      direction,
    );
    const decoration = this.core.interaction.decorationCandidate(origin, direction);
    const local = resolveNearestPrimaryTarget(block, creature, decoration);
    const client = this.options.multiplayerClient;
    const multiplayer = client?.getSnapshot();

    if (
      client &&
      multiplayer?.status.state === "online" &&
      client.isPvpEnabled() &&
      multiplayer.self?.id
    ) {
      const pvp = findPvpRayCandidate(
        this.remotePlayers.snapshots(nowMs),
        multiplayer.self.id,
        origin,
        direction,
        local?.distance ?? null,
        this.core.player.position,
      );
      if (pvp) return { kind: "pvp", playerId: pvp.playerId };
    }

    return local?.kind === "creature" ? { kind: "gloam" } : { kind: "none" };
  }

  private updateCombatFeedback(patch: Partial<CombatFeedback>): boolean {
    const next: CombatFeedback = Object.freeze({
      ...this.combatFeedback,
      ...patch,
    });
    if (
      next.target === this.combatFeedback.target &&
      next.hitPulse === this.combatFeedback.hitPulse &&
      next.missPulse === this.combatFeedback.missPulse &&
      next.hurtPulse === this.combatFeedback.hurtPulse
    ) {
      return false;
    }
    this.combatFeedback = next;
    this.latestSnapshot = { ...this.latestSnapshot, combatFeedback: next };
    notifyRuntimeListeners([...this.listeners]);
    return true;
  }

  private applyMultiplayerSync(response: SyncResponse): {
    handledWorldActionIds: readonly string[];
    combatRevision: number;
  } {
    if (this.disposed) {
      return { handledWorldActionIds: [], combatRevision: this.combatRevision };
    }
    const handledActionIds: string[] = [];
    const multiplayer = this.options.multiplayerClient?.getSnapshot();
    for (const actionId of response.acceptedActionIds) {
      if (this.core.resolveWorldAction({ accepted: true, actionId })) {
        handledActionIds.push(actionId);
      }
    }
    for (const rejected of response.rejectedActions) {
      if (this.core.resolveWorldAction({ accepted: false, ...rejected })) {
        handledActionIds.push(rejected.actionId);
      }
    }
    const selfId = multiplayer?.self?.id;
    const canonicalSelf = selfId
      ? response.players.find((player) => player.id === selfId)
      : undefined;
    if (canonicalSelf) {
      const reconciliation = this.core.reconcileMultiplayerSelf(canonicalSelf);
      if (reconciliation.persistLife) void this.queueSave();
      if (reconciliation.poseChanged || reconciliation.respawned) {
        this.syncCameraToCanonicalPose(canonicalSelf.pose);
      }
      if (reconciliation.respawned && this.started) {
        this.lastFrameAt = performance.now();
        void this.audio.resume();
        this.lockPointer();
      }
    }
    this.core.applySharedEdits(response.edits);
    if (multiplayer?.room) {
      const elapsedDays = (response.serverTimeMs - multiplayer.room.epochMs)
        / (WORLD.daySeconds * 1_000);
      this.core.setSharedTime(((elapsedDays % 1) + 1) % 1);
    }
    this.remotePlayers.update(
      response.players,
      selfId ?? null,
      performance.now(),
    );
    const previousCombatRevision = this.combatRevision;
    const phaseBeforeCombat = this.core.getSnapshot().phase;
    this.combatRevision = this.core.applyCombatEvents(response.combatEvents);
    let acceptedCombatActions = 0;
    let rejectedCombatActions = 0;
    for (const actionId of response.acceptedCombatActionIds) {
      if (!this.pendingCombatActionIds.delete(actionId)) continue;
      acceptedCombatActions += 1;
    }
    for (const rejected of response.rejectedCombatActions) {
      if (!this.pendingCombatActionIds.delete(rejected.actionId)) continue;
      rejectedCombatActions += 1;
    }
    const receivedDamage =
      this.combatRevision > previousCombatRevision &&
      phaseBeforeCombat !== "dead" &&
      phaseBeforeCombat !== "error";
    if (acceptedCombatActions > 0 || rejectedCombatActions > 0 || receivedDamage) {
      this.updateCombatFeedback({
        hitPulse: this.combatFeedback.hitPulse + acceptedCombatActions,
        missPulse: this.combatFeedback.missPulse + rejectedCombatActions,
        hurtPulse: this.combatFeedback.hurtPulse + Number(receivedDamage),
      });
    }
    this.chunks.queueDirty(this.core.consumeDirtyChunks());
    return {
      handledWorldActionIds: handledActionIds,
      combatRevision: this.combatRevision,
    };
  }

  private readonly onControlsLock = (): void => {
    if (!this.disposed) void this.audio.resume();
  };

  private readonly onControlsUnlock = (): void => {
    if (!this.disposed && this.started) {
      this.pauseForMenu(false);
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (
      this.disposed ||
      this.core.getSnapshot().phase !== "playing" ||
      isInteractiveKeyboardTarget(event.target)
    ) {
      return;
    }
    const digit = /^Digit([1-8])$/.exec(event.code);
    if (digit) {
      this.selectSlot(Number(digit[1]) - 1);
      event.preventDefault();
      return;
    }
    if (!["KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft", "ShiftRight"].includes(event.code)) return;
    this.pressedKeys.add(event.code);
    this.updateKeyboardInput();
    event.preventDefault();
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (!this.pressedKeys.delete(event.code)) return;
    this.updateKeyboardInput();
    event.preventDefault();
  };

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (
      this.disposed ||
      this.inputMode !== "pointer-lock" ||
      !this.controls?.isLocked ||
      this.core.getSnapshot().phase !== "playing"
    ) {
      return;
    }
    if (event.button === 0) this.setInput({ primary: true });
    if (event.button === 2) this.setInput({ secondary: true });
    if (event.button === 0 || event.button === 2) event.preventDefault();
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (this.inputMode !== "pointer-lock") return;
    if (event.button === 0) this.setInput({ primary: false });
    if (event.button === 2) this.setInput({ secondary: false });
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (
      this.disposed ||
      this.inputMode !== "pointer-lock" ||
      this.core.getSnapshot().phase !== "playing"
    ) {
      return;
    }
    const selected = this.core.getSnapshot().selectedSlot;
    const direction = event.deltaY >= 0 ? 1 : -1;
    this.selectSlot((selected + direction + HOTBAR_SIZE) % HOTBAR_SIZE);
    event.preventDefault();
  };

  private readonly onContextMenu = (event: MouseEvent): void => event.preventDefault();

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState !== "hidden") return;
    persistHiddenRuntime({
      pause: () => this.pause(),
      queueSave: () => void this.queueSave(),
    });
  };

  private readonly onWindowBlur = (): void => {
    this.pause();
  };
  private readonly onResize = (): void => this.resize();
  private readonly onPointerLockError = (): void => {
    if (this.pointerLockAttempt) this.pointerLockAttempt.reportError();
    else this.handleControlError();
  };

  private attachListeners(): void {
    if (this.domListeners.size > 0) return;
    try {
      this.domListeners.listen(
        () => window.addEventListener("keydown", this.onKeyDown),
        () => window.removeEventListener("keydown", this.onKeyDown),
      );
      this.domListeners.listen(
        () => window.addEventListener("keyup", this.onKeyUp),
        () => window.removeEventListener("keyup", this.onKeyUp),
      );
      this.domListeners.listen(
        () => window.addEventListener("blur", this.onWindowBlur),
        () => window.removeEventListener("blur", this.onWindowBlur),
      );
      this.domListeners.listen(
        () => window.addEventListener("resize", this.onResize),
        () => window.removeEventListener("resize", this.onResize),
      );
      this.domListeners.listen(
        () => document.addEventListener("visibilitychange", this.onVisibilityChange),
        () => document.removeEventListener("visibilitychange", this.onVisibilityChange),
      );

      if (this.inputMode === "pointer-lock") {
        this.domListeners.listen(
          () => document.addEventListener("pointerlockerror", this.onPointerLockError),
          () => document.removeEventListener("pointerlockerror", this.onPointerLockError),
        );
        this.domListeners.listen(
          () => window.addEventListener("mouseup", this.onMouseUp),
          () => window.removeEventListener("mouseup", this.onMouseUp),
        );
        this.domListeners.listen(
          () => this.canvas.addEventListener("mousedown", this.onMouseDown),
          () => this.canvas.removeEventListener("mousedown", this.onMouseDown),
        );
        this.domListeners.listen(
          () => this.canvas.addEventListener("wheel", this.onWheel, { passive: false }),
          () => this.canvas.removeEventListener("wheel", this.onWheel),
        );
        this.domListeners.listen(
          () => this.canvas.addEventListener("contextmenu", this.onContextMenu),
          () => this.canvas.removeEventListener("contextmenu", this.onContextMenu),
        );
      }
    } catch (error) {
      this.domListeners.dispose();
      throw error;
    }
  }

  private detachListeners(): void {
    this.domListeners.dispose();
  }

  private updateKeyboardInput(): void {
    const forward = Number(this.pressedKeys.has("KeyW")) - Number(this.pressedKeys.has("KeyS"));
    const right = Number(this.pressedKeys.has("KeyD")) - Number(this.pressedKeys.has("KeyA"));
    this.core.setInput({
      forward,
      right,
      jump: this.pressedKeys.has("Space"),
      sprint: this.pressedKeys.has("ShiftLeft") || this.pressedKeys.has("ShiftRight"),
    });
  }

  private clearInput(): void {
    this.pressedKeys.clear();
    this.rawPrimaryDown = false;
    this.consumedPrimaryPress = false;
    this.core.setInput({
      forward: 0,
      right: 0,
      jump: false,
      sprint: false,
      primary: false,
      secondary: false,
    });
  }

  private positionCamera(): void {
    const eye = this.core.player.eyePosition;
    this.camera.position.set(eye.x, eye.y, eye.z);
  }

  private syncCameraToCanonicalPose(pose: PlayerPose): void {
    const lookDirection = lookDirectionForPose(pose);
    this.touchLook.yaw = pose.yaw;
    this.touchLook.lookDirection = cloneVector(lookDirection);
    this.activeLookDirection = cloneVector(lookDirection);
    this.camera.rotation.set(pose.pitch, pose.yaw, 0, "YXZ");
    this.positionCamera();
  }

  private mountFirstPersonRig(): void {
    this.scene.add(this.camera);
    this.camera.add(this.firstPersonRig.root);
  }

  private syncFirstPerson(
    snapshot: Pick<RuntimeSnapshot, "hotbar" | "selectedSlot">,
    dt: number,
  ): void {
    const selected = snapshot.hotbar[snapshot.selectedSlot]?.item ?? null;
    if (selected !== this.selectedFirstPersonItem) {
      this.selectedFirstPersonItem = selected;
      this.firstPersonRig.setItem(selected);
    }
    this.firstPersonRig.update(dt);
  }

  private resize(): void {
    if (this.disposed) return;
    const width = Math.max(1, Math.floor(this.canvas.clientWidth || window.innerWidth));
    const height = Math.max(1, Math.floor(this.canvas.clientHeight || window.innerHeight));
    this.environment.setPixelRatio(window.devicePixelRatio || 1);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private syncCreatures(dt: number): void {
    const alive = new Set<number>();
    for (const creature of this.core.creatureSnapshot()) {
      alive.add(creature.id);
      let visual = this.creatureVisuals.get(creature.id);
      if (!visual) {
        const model = this.gloamFactory.create();
        this.creatureRoot.add(model.root);
        visual = { model };
        this.creatureVisuals.set(creature.id, visual);
      }
      visual.model.root.position.set(
        creature.position.x,
        creature.position.y,
        creature.position.z,
      );
      visual.model.root.rotation.y = creature.yaw;
      animateGloam(visual.model, {
        dt,
        state: creature.state,
        animationPhase: creature.animationPhase,
        flash: creature.flash,
      });
    }

    for (const [id, visual] of this.creatureVisuals) {
      if (alive.has(id)) continue;
      visual.model.root.removeFromParent();
      this.creatureVisuals.delete(id);
    }
  }

  private lockPointer(): void {
    if (this.inputMode !== "pointer-lock" || !this.controls) return;
    this.pointerLockAttempt = requestPointerLockSafely(
      this.canvas,
      () => this.handleControlError(),
    );
  }

  private handleControlError(): void {
    if (this.disposed || this.inputMode !== "pointer-lock") return;
    applyRuntimeControlError({
      clearInput: () => this.clearInput(),
      pause: () => void this.pauseForMenu(false),
      notify: this.options.onControlError,
    });
  }

  private pauseForMenu(unlockPointer: boolean): boolean {
    return applyRuntimePauseTransition({
      clearInput: () => this.clearInput(),
      pause: () => this.core.pause(),
      unlockPointer: unlockPointer && this.controls?.isLocked
        ? () => this.controls?.unlock()
        : undefined,
      queueSave: () => void this.queueSave(),
    });
  }

  private queueSave(): Promise<void> {
    const save = this.core.createSave(Date.now(), this.options.multiplayerClient === undefined);
    const pending = this.saveChain.then(() => this.saveStore.save(save));
    this.saveChain = pending.catch((error: unknown) => {
      const warning: RuntimeSaveWarning = error instanceof SaveStoreError
        ? "storage-full"
        : "save-failed";
      try {
        this.options.onSaveError(warning);
      } catch {
        // A UI reporting callback must not break the autosave chain.
      }
    });
    return this.saveChain;
  }

  private stopRuntimeLoop(): void {
    if (this.animationFrame !== null) window.cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
    if (this.autosaveTimer !== null) window.clearInterval(this.autosaveTimer);
    this.autosaveTimer = null;
  }

  private async performDispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const abandonedActionId = this.core.cancelPendingWorldAction();
    if (abandonedActionId) this.options.multiplayerClient?.abandonAction(abandonedActionId);
    if (this.multiplayerAdapter) {
      this.options.multiplayerClient?.detach(this.multiplayerAdapter);
      this.multiplayerAdapter = null;
    }
    this.stopRuntimeLoop();
    await beginRuntimeTeardown({
      startSave: () => this.queueSave(),
      startAudioClose: () => this.audio.close(),
      releases: [
        () => this.detachListeners(),
        () => this.controls?.removeEventListener("lock", this.onControlsLock),
        () => this.controls?.removeEventListener("unlock", this.onControlsUnlock),
        () => {
          if (this.controls?.isLocked) this.controls.unlock();
        },
        () => this.controls?.dispose(),
        () => this.unsubscribeCore(),
        () => this.listeners.clear(),
        () => this.chunks.dispose(),
        () => this.environment.dispose(),
        () => this.remotePlayers.dispose(),
        () => this.scene.remove(this.creatureRoot),
        () => this.creatureVisuals.clear(),
        () => this.creatureRoot.clear(),
        () => this.firstPersonRig.dispose(),
        () => this.gloamFactory.dispose(),
        () => this.scene.remove(this.camera),
        () => this.renderer.dispose(),
        () => this.scene.clear(),
      ],
    });
  }
}
