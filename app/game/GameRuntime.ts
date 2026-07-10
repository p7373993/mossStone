"use client";

import {
  Group,
  IcosahedronGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { PointerLockControls } from "three/addons/controls/PointerLockControls.js";
import { AudioSystem } from "./AudioSystem";
import { WORLD } from "./config";
import { SaveStore, SaveStoreError } from "./persistence/SaveStore";
import type { GameSaveV1 } from "./persistence/saveSchema";
import { ChunkRenderer } from "./rendering/ChunkRenderer";
import { WorldEnvironment } from "./rendering/WorldEnvironment";
import { CreatureSystem, type CreatureSnapshot } from "./systems/CreatureSystem";
import { InteractionSystem, raycastVoxel } from "./systems/InteractionSystem";
import { InventorySystem } from "./systems/InventorySystem";
import { PlayerController } from "./systems/PlayerController";
import { SurvivalSystem } from "./systems/SurvivalSystem";
import type { ItemId, RuntimeSnapshot, Vec3 } from "./types";
import { World } from "./world/World";

const FIXED_STEP_SECONDS = 1 / 60;
const MAX_FRAME_SECONDS = 0.25;
const HUD_INTERVAL_SECONDS = 1 / 6;
const HOTBAR_SIZE = 8;
const DEFAULT_TIME_OF_DAY = 0.25;
const ACCUMULATOR_EPSILON = 1e-10;

export type RuntimeListener = () => void;

const INTERACTIVE_KEYBOARD_TAGS = new Set([
  "BUTTON",
  "INPUT",
  "SELECT",
  "TEXTAREA",
  "OPTION",
  "SUMMARY",
]);

const INTERACTIVE_KEYBOARD_ROLES = new Set([
  "button",
  "checkbox",
  "link",
  "menuitem",
  "option",
  "radio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
]);

const INTERACTIVE_KEYBOARD_SELECTOR = [
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "summary",
  "a[href]",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
  "[role='button']",
  "[role='checkbox']",
  "[role='link']",
  "[role='menuitem']",
  "[role='option']",
  "[role='radio']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='switch']",
  "[role='tab']",
  "[role='textbox']",
].join(",");

type KeyboardTargetLike = {
  readonly tagName?: unknown;
  readonly isContentEditable?: unknown;
  readonly tabIndex?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
};

export function isInteractiveKeyboardTarget(target: unknown): boolean {
  if (typeof target !== "object" || target === null) return false;
  const candidate = target as KeyboardTargetLike;

  if (typeof candidate.closest === "function") {
    try {
      if (candidate.closest(INTERACTIVE_KEYBOARD_SELECTOR)) return true;
    } catch {
      // Fall through to the structural checks for non-DOM test doubles.
    }
  }

  const tagName = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
  if (INTERACTIVE_KEYBOARD_TAGS.has(tagName)) return true;
  if (candidate.isContentEditable === true) return true;
  if (typeof candidate.tabIndex === "number" && candidate.tabIndex >= 0) return true;
  if (typeof candidate.getAttribute !== "function") return false;

  if (tagName === "A" && candidate.getAttribute("href") !== null) return true;
  const contentEditable = candidate.getAttribute("contenteditable");
  if (contentEditable !== null && contentEditable.toLowerCase() !== "false") return true;
  const role = candidate.getAttribute("role")?.toLowerCase();
  return role !== undefined && INTERACTIVE_KEYBOARD_ROLES.has(role);
}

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

export type RuntimeCoreOptions = {
  seed: number;
  save?: GameSaveV1 | null;
};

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

function normalizedSeed(seed: number): number {
  return Number.isSafeInteger(seed) ? seed : 0;
}

function startPosition(world: World): Vec3 {
  const x = Math.floor(world.width / 2);
  const z = Math.floor(world.depth / 2);
  return { x: x + 0.5, y: Math.max(1, world.surfaceY(x, z) + 1), z: z + 0.5 };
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

  constructor(options: RuntimeCoreOptions) {
    const saved = options.save ?? null;
    this.seed = normalizedSeed(saved?.seed ?? options.seed);
    this.world = new World(this.seed, saved?.edits ?? []);
    this.respawnPosition = startPosition(this.world);

    const initialPosition = saved?.player.position ?? this.respawnPosition;
    this.player = new PlayerController(initialPosition);
    if (saved) this.player.velocity = cloneVector(saved.player.velocity);

    this.survival = new SurvivalSystem(saved
      ? { health: saved.player.health, hunger: saved.player.hunger }
      : undefined);
    this.interaction = new InteractionSystem(this.world, this.inventory);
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

  pause(): void {
    if (this.phase !== "playing") return;
    this.phase = "paused";
    this.accumulator = 0;
    this.publish();
  }

  resume(): void {
    if (this.phase === "playing" || this.phase === "error") return;
    this.phase = "playing";
    this.accumulator = 0;
    this.message = null;
    this.messageSeconds = 0;
    this.publish();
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
      timeOfDay: this.timeOfDay,
      message: this.message,
    });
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

  craft(item: ItemId): boolean {
    if ((this.phase !== "playing" && this.phase !== "paused") || !this.inventory.craft(item)) return false;
    this.effects.push("craft");
    this.setMessage(`Crafted ${item.replaceAll("_", " ")}.`);
    this.publish();
    return true;
  }

  createSave(savedAt = Date.now()): GameSaveV1 {
    return {
      schemaVersion: 1,
      seed: this.seed,
      edits: this.world.exportEdits(),
      player: {
        position: cloneVector(this.player.position),
        velocity: cloneVector(this.player.velocity),
        health: this.survival.health,
        hunger: this.survival.hunger,
        selectedSlot: this.selectedSlot,
        inventory: this.inventory.snapshot(),
      },
      timeOfDay: this.timeOfDay,
      savedAt,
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

    this.player.step(dt, this.world, {
      forward: this.input.forward,
      right: this.input.right,
      jump: this.input.jump,
      sprint: this.input.sprint,
      yaw: this.input.yaw,
    });

    let survivalEvent = this.survival.tick(dt, { sprinting: this.input.sprint });
    const creatureResult = this.creatures.tick(dt, {
      timeOfDay: this.timeOfDay,
      player: this.player.position,
      world: this.world,
    });
    if (creatureResult.playerDamage > 0) {
      survivalEvent = this.survival.damage(creatureResult.playerDamage) ?? survivalEvent;
    }
    for (const drop of creatureResult.drops) {
      if (this.inventory.add(drop.item)) this.effects.push("pickup");
    }

    this.handleInteraction(dt);
    if (survivalEvent === "died" || this.survival.health <= 0) {
      this.handleDeath();
      return;
    }
    if (survivalEvent === "hurt" || survivalEvent === "starving") this.effects.push("hurt");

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

    const origin = this.player.eyePosition;
    const direction = this.input.lookDirection;
    const hit = raycastVoxel(this.world, origin, direction);

    if (this.input.primary && hit) {
      if (this.interaction.breakBlock(hit, dt, this.selectedSlot)) this.effects.push("break");
    } else if (!this.input.primary) {
      this.interaction.cancelBreak();
    }

    if (primaryPressed && !hit) {
      if (this.attackCreature(origin, direction)) this.effects.push("attack");
      else if (this.interaction.harvestDecoration(origin, direction)) this.effects.push("pickup");
    }

    if (!secondaryPressed) return;
    const selected = this.inventory.slots[this.selectedSlot];
    if (selected?.item === "redberry") {
      if (this.survival.eat("redberry") === "ate" && this.inventory.remove("redberry", 1)) {
        this.effects.push("eat");
        this.publish();
      }
      return;
    }
    if (hit && this.interaction.placeBlock(hit, this.selectedSlot, this.player.position)) {
      this.effects.push("place");
      this.publish();
    }
  }

  private attackCreature(origin: Vec3, direction: Vec3): boolean {
    const length = Math.hypot(direction.x, direction.y, direction.z);
    if (length <= ACCUMULATOR_EPSILON) return false;
    const ray = { x: direction.x / length, y: direction.y / length, z: direction.z / length };
    let target: { id: number; distance: number } | null = null;
    for (const creature of this.creatures.snapshot()) {
      const offset = {
        x: creature.position.x - origin.x,
        y: creature.position.y + 0.5 - origin.y,
        z: creature.position.z - origin.z,
      };
      const distance = offset.x * ray.x + offset.y * ray.y + offset.z * ray.z;
      if (distance < 0 || distance > 6) continue;
      const miss = Math.hypot(
        offset.x - ray.x * distance,
        offset.y - ray.y * distance,
        offset.z - ray.z * distance,
      );
      if (miss <= 0.75 && (!target || distance < target.distance)) target = { id: creature.id, distance };
    }
    return target ? this.creatures.attack(target.id, 1) : false;
  }

  private handleDeath(): void {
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
    this.setMessage("You fell. Half your supplies were lost.", Number.POSITIVE_INFINITY);
    this.publish();
  }

  private setMessage(message: string, seconds = 2.5): void {
    this.message = message;
    this.messageSeconds = seconds;
  }

  private publish(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export function createRuntimeCore(options: RuntimeCoreOptions): RuntimeCore {
  return new RuntimeCore(options);
}

export type GameRuntimeOptions = {
  seed: number;
  save: GameSaveV1 | null;
  onSaveError: (message: string) => void;
  inputMode?: RuntimeInputMode;
  onControlError?: (message: string) => void;
};

type CreatureVisual = {
  group: Group;
  orb: Mesh;
};

export class GameRuntime {
  private readonly core: RuntimeCore;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(72, 1, 0.05, 180);
  private readonly renderer: WebGLRenderer;
  private readonly controls: PointerLockControls | null;
  private readonly chunks: ChunkRenderer;
  private readonly environment: WorldEnvironment;
  private readonly inputMode: RuntimeInputMode;
  private readonly audio = new AudioSystem();
  private readonly saveStore = new SaveStore();
  private readonly creatureRoot = new Group();
  private readonly creatureGeometry = new IcosahedronGeometry(0.52, 1);
  private readonly creatureMaterial = new MeshStandardMaterial({
    color: 0x30464b,
    emissive: 0x5e9b91,
    emissiveIntensity: 0.9,
    flatShading: true,
    roughness: 0.72,
  });
  private readonly creatureFlashMaterial = new MeshStandardMaterial({
    color: 0xffd8ad,
    emissive: 0xff8b5c,
    emissiveIntensity: 1.4,
    flatShading: true,
    roughness: 0.6,
  });
  private readonly creatureVisuals = new Map<number, CreatureVisual>();
  private readonly listeners = new Set<RuntimeListener>();
  private readonly pressedKeys = new Set<string>();
  private readonly lookDirection = new Vector3(0, 0, -1);
  private readonly touchLook: RuntimeLookSource = {
    yaw: 0,
    lookDirection: { x: 0, y: 0, z: -1 },
  };
  private readonly domListeners = new RuntimeCleanupStack();
  private readonly unsubscribeCore: () => void;
  private latestSnapshot: RuntimeSnapshot;
  private saveChain: Promise<void> = Promise.resolve();
  private animationFrame: number | null = null;
  private autosaveTimer: number | null = null;
  private lastFrameAt = 0;
  private started = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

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
    construction.add(() => this.creatureGeometry.dispose());
    construction.add(() => this.creatureMaterial.dispose());
    construction.add(() => this.creatureFlashMaterial.dispose());

    try {
      this.core = createRuntimeCore({ seed: options.seed, save: options.save });
      this.latestSnapshot = this.core.getSnapshot();
      this.inputMode = resolveRuntimeInputMode(
        options.inputMode,
        typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches,
      );
      this.unsubscribeCore = this.core.subscribe(() => {
        this.latestSnapshot = this.core.getSnapshot();
        for (const listener of [...this.listeners]) listener();
      });
      construction.add(this.unsubscribeCore);

      this.renderer = new WebGLRenderer({
        canvas: this.canvas,
        antialias: false,
        powerPreference: "high-performance",
      });
      construction.add(() => this.renderer.forceContextLoss());
      construction.add(() => this.renderer.dispose());
      this.renderer.setClearColor(0x111713, 1);
      this.camera.rotation.order = "YXZ";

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
      this.chunks = new ChunkRenderer(this.scene, this.core.world);
      construction.add(() => this.chunks.dispose());
      this.positionCamera();
      this.resize();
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
    void this.audio.resume();
    this.lockPointer();
  }

  pause(): void {
    if (this.disposed) return;
    this.clearInput();
    this.core.pause();
    if (this.controls?.isLocked) this.controls.unlock();
  }

  resume(): void {
    if (this.disposed) return;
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

  getSnapshot(): RuntimeSnapshot {
    return this.latestSnapshot;
  }

  setInput(input: Partial<InputState>): void {
    if (this.disposed) return;
    if (this.inputMode === "touch") {
      if (input.yaw !== undefined && Number.isFinite(input.yaw)) this.touchLook.yaw = input.yaw;
      if (input.lookDirection && finiteVector(input.lookDirection)) {
        this.touchLook.lookDirection = cloneVector(input.lookDirection);
      }
    }
    this.core.setInput(input);
  }

  selectSlot(index: number): void {
    if (!this.disposed) this.core.selectSlot(index);
  }

  craft(item: ItemId): boolean {
    return !this.disposed && this.core.craft(item);
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.performDispose();
    return this.disposePromise;
  }

  private readonly onAnimationFrame = (now: number): void => {
    if (this.disposed) return;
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
    this.core.setInput(frameLook);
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
    this.syncCreatures();
    for (const effect of this.core.consumeEffects()) this.audio.play(effect);

    if (current.phase === "dead" && this.controls?.isLocked) this.controls.unlock();
    this.renderer.render(this.scene, this.camera);
    this.animationFrame = window.requestAnimationFrame(this.onAnimationFrame);
  };

  private readonly onControlsLock = (): void => {
    if (!this.disposed) void this.audio.resume();
  };

  private readonly onControlsUnlock = (): void => {
    if (!this.disposed && this.started) {
      this.clearInput();
      this.core.pause();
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
    if (event.button === 0) this.core.setInput({ primary: true });
    if (event.button === 2) this.core.setInput({ secondary: true });
    if (event.button === 0 || event.button === 2) event.preventDefault();
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (this.inputMode !== "pointer-lock") return;
    if (event.button === 0) this.core.setInput({ primary: false });
    if (event.button === 2) this.core.setInput({ secondary: false });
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
    this.pause();
    void this.queueSave();
  };

  private readonly onWindowBlur = (): void => this.pause();
  private readonly onResize = (): void => this.resize();
  private readonly onPointerLockError = (): void => this.handleControlError();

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

  private resize(): void {
    if (this.disposed) return;
    const width = Math.max(1, Math.floor(this.canvas.clientWidth || window.innerWidth));
    const height = Math.max(1, Math.floor(this.canvas.clientHeight || window.innerHeight));
    this.environment.setPixelRatio(window.devicePixelRatio || 1);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private syncCreatures(): void {
    const alive = new Set<number>();
    for (const creature of this.core.creatureSnapshot()) {
      alive.add(creature.id);
      let visual = this.creatureVisuals.get(creature.id);
      if (!visual) {
        const group = new Group();
        const orb = new Mesh(this.creatureGeometry, this.creatureMaterial);
        const glow = new PointLight(0x70b2a8, 0.42, 4.5, 2);
        group.add(orb, glow);
        this.creatureRoot.add(group);
        visual = { group, orb };
        this.creatureVisuals.set(creature.id, visual);
      }
      visual.group.position.set(creature.position.x, creature.position.y + 0.55, creature.position.z);
      visual.group.rotation.y += 0.015;
      visual.orb.material = creature.flash > 0 ? this.creatureFlashMaterial : this.creatureMaterial;
    }

    for (const [id, visual] of this.creatureVisuals) {
      if (alive.has(id)) continue;
      this.creatureRoot.remove(visual.group);
      this.creatureVisuals.delete(id);
    }
  }

  private lockPointer(): void {
    if (this.inputMode !== "pointer-lock" || !this.controls) return;
    try {
      this.controls.lock();
    } catch {
      this.handleControlError();
    }
  }

  private handleControlError(): void {
    if (this.disposed || this.inputMode !== "pointer-lock") return;
    applyRuntimeControlError({
      clearInput: () => this.clearInput(),
      pause: () => this.core.pause(),
      notify: this.options.onControlError,
    });
  }

  private queueSave(): Promise<void> {
    const save = this.core.createSave();
    const pending = this.saveChain.then(() => this.saveStore.save(save));
    this.saveChain = pending.catch((error: unknown) => {
      const message = error instanceof SaveStoreError
        ? error.message
        : "Unable to save this world locally.";
      try {
        this.options.onSaveError(message);
      } catch {
        // A UI reporting callback must not break the autosave chain.
      }
    });
    return this.saveChain;
  }

  private async performDispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.animationFrame !== null) window.cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
    if (this.autosaveTimer !== null) window.clearInterval(this.autosaveTimer);
    this.autosaveTimer = null;
    this.detachListeners();
    this.controls?.removeEventListener("lock", this.onControlsLock);
    this.controls?.removeEventListener("unlock", this.onControlsUnlock);
    if (this.controls?.isLocked) this.controls.unlock();
    this.controls?.dispose();
    this.unsubscribeCore();
    this.listeners.clear();

    await this.queueSave();
    await this.audio.close();
    this.chunks.dispose();
    this.environment.dispose();
    this.scene.remove(this.creatureRoot);
    this.creatureVisuals.clear();
    this.creatureRoot.clear();
    this.creatureGeometry.dispose();
    this.creatureMaterial.dispose();
    this.creatureFlashMaterial.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.scene.clear();
  }
}
