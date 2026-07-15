import assert from "node:assert/strict";
import test from "node:test";
import { Group, Light, PerspectiveCamera, Scene } from "three";
import { PLAYER_SAFETY, WORLD } from "../../app/game/config";
import {
  applyRuntimeControlError,
  applyRuntimePauseTransition,
  beginRuntimeTeardown,
  type CombatFeedback,
  createRuntimeCore,
  GameRuntime,
  type GameRuntimeSnapshot,
  chunkOriginForPosition,
  type InputState,
  notifyRuntimeListeners,
  persistHiddenRuntime,
  requestPointerLockSafely,
  runGuardedRuntimeFrame,
  resolveRuntimeInputMode,
  RuntimeCleanupStack,
  selectRuntimeLookSource,
} from "../../app/game/GameRuntime";
import type { GameSaveV1 } from "../../app/game/persistence/saveSchema";
import { centerSkyOnCamera } from "../../app/game/rendering/WorldEnvironment";
import {
  GloamModelFactory,
  type GloamModel,
} from "../../app/game/rendering/GloamModel";
import { FirstPersonRig } from "../../app/game/rendering/FirstPersonRig";
import type {
  CombatEvent,
  RemotePlayer,
  SyncResponse,
  WorldAction,
} from "../../app/game/multiplayer/contracts";
import { RemotePlayersRenderer } from "../../app/game/multiplayer/RemotePlayersRenderer";
import { BLOCK, type InventorySlot, type Vec3 } from "../../app/game/types";
import { itemLabel } from "../../app/game/itemLabels";
import type { CreatureSnapshot } from "../../app/game/systems/CreatureSystem";
import {
  chooseSharedRuntimeRetryLaunch,
  prepareNewSharedLaunch,
  prepareSharedSave,
  scheduleGameShellMount,
} from "../../app/components/GameShell";

function savedGame(overrides: Partial<GameSaveV1> = {}): GameSaveV1 {
  return {
    schemaVersion: 1,
    seed: 9,
    edits: [],
    player: {
      position: { x: 4.5, y: 30, z: 4.5 },
      velocity: { x: 0, y: 0, z: 0 },
      health: 10,
      hunger: 10,
      selectedSlot: 0,
      inventory: Array.from({ length: 24 }, () => null),
    },
    timeOfDay: 0.25,
    savedAt: 1,
    ...overrides,
  };
}

function combatEvent(revision: number, overrides: Partial<CombatEvent> = {}): CombatEvent {
  return {
    revision,
    actionId: `00000000-0000-4000-8000-${revision.toString().padStart(12, "0")}`,
    attackerPlayerId: "10000000-0000-4000-8000-000000000001",
    damage: 2,
    createdAtMs: 1_000 + revision,
    ...overrides,
  };
}

function syncResponse(overrides: Partial<SyncResponse> = {}): SyncResponse {
  return {
    protocol: 3,
    serverTimeMs: 1,
    leaseUntilMs: 2,
    players: [],
    edits: [],
    revision: 0,
    acceptedActionIds: [],
    rejectedActions: [],
    combatEvents: [],
    acceptedCombatActionIds: [],
    rejectedCombatActions: [],
    acceptedSelfDamageActionIds: [],
    rejectedSelfDamageActions: [],
    respawnResult: null,
    ...overrides,
  };
}

const SELF_PLAYER_ID = "30000000-0000-4000-8000-000000000001";
const TARGET_PLAYER_ID = "30000000-0000-4000-8000-000000000002";

function remotePlayer(
  id: string,
  pose: RemotePlayer["pose"],
  overrides: Partial<RemotePlayer> = {},
): RemotePlayer {
  return {
    id,
    slot: id === SELF_PLAYER_ID ? 0 : 1,
    name: id === SELF_PLAYER_ID ? "You" : "Rival",
    color: "#7ccf9a",
    pose,
    stateSeq: 1,
    pvpEnabled: true,
    attackSeq: 0,
    hurtSeq: 0,
    health: 10,
    lifeSeq: 0,
    deathCause: null,
    selfDamageSeq: 0,
    updatedAtMs: 1,
    ...overrides,
  };
}

function initialCombatFeedback(): CombatFeedback {
  return { target: "none", hitPulse: 0, missPulse: 0, hurtPulse: 0 };
}

test("authoritative combat revisions sort, dedupe, damage, publish, and acknowledge", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 10 },
    }),
  });
  let publishes = 0;
  core.subscribe(() => {
    publishes += 1;
  });

  const revision = core.applyCombatEvents([
    combatEvent(5),
    combatEvent(4),
    combatEvent(4, { actionId: "20000000-0000-4000-8000-000000000004" }),
  ]);

  assert.equal(revision, 5);
  assert.equal(core.getSnapshot().health, 6);
  assert.deepEqual(core.consumeEffects(), ["hurt", "hurt"]);
  assert.equal(publishes, 1);

  assert.equal(core.applyCombatEvents([combatEvent(4), combatEvent(5)]), 5);
  assert.equal(core.getSnapshot().health, 6);
  assert.deepEqual(core.consumeEffects(), []);
  assert.equal(publishes, 1);
});

test("lethal PvP damage acknowledges later revisions without damaging the reset player", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: {
        ...savedGame().player,
        health: 2,
        hunger: 3,
      },
    }),
  });

  assert.equal(core.applyCombatEvents([combatEvent(8), combatEvent(7)]), 8);
  const snapshot = core.getSnapshot();
  assert.equal(snapshot.phase, "dead");
  assert.equal(snapshot.health, 10);
  assert.equal(snapshot.hunger, 10);
  assert.equal(snapshot.message, "결투에서 쓰러졌습니다. 물자의 절반을 잃었습니다.");
  assert.deepEqual(core.consumeEffects(), ["death"]);

  assert.equal(core.applyCombatEvents([combatEvent(7), combatEvent(8)]), 8);
  assert.equal(core.getSnapshot().health, 10);
});

test("paused inventory state still accepts authoritative PvP damage", () => {
  const core = createRuntimeCore({ seed: 9 });
  assert.equal(core.pause(), true);

  assert.equal(core.applyCombatEvents([combatEvent(1)]), 1);
  assert.equal(core.getSnapshot().phase, "paused");
  assert.equal(core.getSnapshot().health, 8);
  assert.deepEqual(core.consumeEffects(), ["hurt"]);
});

test("shared combat events advance presentation and ACK without subtracting canonical health", () => {
  const core = createRuntimeCore({ seed: 9, onSelfDamage: () => null });
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, {
    x: 7.5,
    y: 25,
    z: 8.5,
    yaw: 0,
    pitch: 0,
  }, { health: 7 }));

  assert.equal(core.applyCombatEvents([combatEvent(2), combatEvent(1)]), 2);
  assert.equal(core.getSnapshot().health, 7);
  assert.deepEqual(core.consumeEffects(), ["hurt", "hurt"]);
  assert.equal(core.applyCombatEvents([combatEvent(1), combatEvent(2)]), 2);
  assert.equal(core.getSnapshot().health, 7);
});

test("shared canonical self overrides saved health and pose", () => {
  const save = savedGame({
    player: {
      ...savedGame().player,
      position: { x: 4.5, y: 30, z: 4.5 },
      health: 2,
      hunger: 6,
    },
  });
  const core = createRuntimeCore({ seed: 9, save, onSelfDamage: () => null });
  const self = remotePlayer(SELF_PLAYER_ID, {
    x: 12.5,
    y: 27,
    z: 13.5,
    yaw: Math.PI / 2,
    pitch: 0.25,
  }, { health: 8 });

  const transition = core.reconcileMultiplayerSelf(self);

  assert.equal(core.getSnapshot().health, 8);
  assert.equal(core.getSnapshot().hunger, 6);
  assert.deepEqual(core.player.position, { x: 12.5, y: 27, z: 13.5 });
  assert.deepEqual(core.getPose(), self.pose);
  assert.equal(transition.poseChanged, true);
  assert.deepEqual(core.createSave(2).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 0,
  });
});

test("a stale dead self snapshot is a total no-op behind the saved life high-water", () => {
  const canonical = createRuntimeCore({ seed: 9 }).player.position;
  const attempts: Array<{ damage: number; cause: string }> = [];
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  let acceptDamage = false;
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: {
        ...savedGame().player,
        position: { ...canonical },
        hunger: 6,
      },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 5 },
    }),
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: (damage, cause) => {
      attempts.push({ damage, cause });
      return acceptDamage ? "current-life-damage" : null;
    },
  });
  const currentPose = { ...core.getPose() };
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, currentPose, {
    health: 8,
    lifeSeq: 5,
  }));
  core.inventory.slots[1] = { item: "stone", count: 9 };
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  const safePosition = { ...core.player.position };
  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;
  core.step(1 / 60);
  core.player.position = safePosition;
  const inventoryBeforeStale = core.inventory.snapshot();
  const snapshotBeforeStale = core.getSnapshot();
  const poseBeforeStale = core.getPose();

  const result = core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, {
    x: currentPose.x + 20,
    y: currentPose.y + 5,
    z: currentPose.z + 20,
    yaw: 1,
    pitch: -0.25,
  }, {
    health: 0,
    lifeSeq: 4,
    deathCause: "void",
  }));

  assert.deepEqual(result, {
    persistLife: false,
    enteredDeath: false,
    respawned: false,
    poseChanged: false,
  });
  assert.deepEqual(core.getSnapshot(), snapshotBeforeStale);
  assert.deepEqual(core.getPose(), poseBeforeStale);
  assert.deepEqual(core.inventory.snapshot(), inventoryBeforeStale);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  assert.deepEqual(abandoned, []);
  assert.deepEqual(core.consumeEffects(), []);
  assert.deepEqual(core.createSave(2).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 5,
  });

  acceptDamage = true;
  core.step(1 / 60);
  assert.deepEqual(attempts, [
    { damage: 10, cause: "void" },
    { damage: 10, cause: "void" },
  ]);
});

test("a stale alive self snapshot cannot revive or move the current dead life", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0, hunger: 2 },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 5 },
    }),
    onSelfDamage: () => null,
  });
  const currentPose = { x: 12.5, y: 24, z: 13.5, yaw: 0.5, pitch: 0.1 };
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, currentPose, {
    health: 0,
    lifeSeq: 5,
    deathCause: "pvp",
  }));
  const snapshotBeforeStale = core.getSnapshot();
  const poseBeforeStale = core.getPose();

  const result = core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, {
    x: 42.5,
    y: 30,
    z: 43.5,
    yaw: -0.75,
    pitch: -0.2,
  }, {
    health: 10,
    lifeSeq: 4,
  }));

  assert.deepEqual(result, {
    persistLife: false,
    enteredDeath: false,
    respawned: false,
    poseChanged: false,
  });
  assert.deepEqual(core.getSnapshot(), snapshotBeforeStale);
  assert.deepEqual(core.getPose(), poseBeforeStale);
  assert.deepEqual(core.consumeEffects(), []);
  assert.deepEqual(core.createSave(2).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 5,
  });
});

test("shared void damage survives a busy client queue without local death or health loss", () => {
  const attempts: Array<{ damage: number; cause: string }> = [];
  let accept = false;
  const core = createRuntimeCore({
    seed: 9,
    onSelfDamage: (damage, cause) => {
      attempts.push({ damage, cause });
      return accept ? "queued-damage" : null;
    },
  });
  const safe = { ...core.player.position };

  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;
  core.step(1 / 60);
  core.player.position = safe;
  assert.deepEqual(attempts, [{ damage: 10, cause: "void" }]);
  assert.equal(core.getSnapshot().health, 10);
  assert.equal(core.getSnapshot().phase, "playing");

  accept = true;
  core.step(1 / 60);
  assert.deepEqual(attempts, [
    { damage: 10, cause: "void" },
    { damage: 10, cause: "void" },
  ]);
  assert.equal(core.getSnapshot().health, 10);
});

test("persistent shared void damage coalesces while the client queue stays unavailable", () => {
  let attempts = 0;
  let acceptOne = false;
  let accepted = false;
  const core = createRuntimeCore({
    seed: 9,
    onSelfDamage: () => {
      attempts += 1;
      if (!acceptOne || accepted) return null;
      accepted = true;
      return "coalesced-void";
    },
  });
  const safe = { ...core.player.position };
  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;

  for (let frame = 0; frame < 300; frame += 1) core.step(1 / 60);
  core.player.position = safe;
  const attemptsBeforeAcceptance = attempts;
  acceptOne = true;
  core.step(1 / 60);

  assert.equal(accepted, true);
  assert.equal(attempts - attemptsBeforeAcceptance, 1);
  assert.equal(core.getSnapshot().health, 10);
  assert.equal(core.getSnapshot().phase, "playing");
});

test("a replacement multiplayer identity cannot inherit an unaccepted local hazard", () => {
  const attempts: Array<{ damage: number; cause: string }> = [];
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  let accept = false;
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: (damage, cause) => {
      attempts.push({ damage, cause });
      return accept ? "replacement-action" : null;
    },
  });
  const pose = { ...core.getPose() };
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, pose));
  const target = beginOptimisticBreak(core, actions);

  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;
  core.step(1 / 60);
  assert.deepEqual(attempts, [{ damage: 10, cause: "void" }]);

  core.reconcileMultiplayerSelf(remotePlayer(TARGET_PLAYER_ID, pose));
  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  accept = true;
  core.step(1 / 60);

  assert.deepEqual(attempts, [{ damage: 10, cause: "void" }]);
  assert.deepEqual(core.createSave(2).multiplayerLife, {
    playerId: TARGET_PLAYER_ID,
    appliedLifeSeq: 0,
  });
});

test("the first canonical self clears pre-join work when the saved identity does not match", () => {
  const canonical = createRuntimeCore({ seed: 9 }).player.position;
  const attempts: Array<{ damage: number; cause: string }> = [];
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  let acceptDamage = false;
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, position: { ...canonical } },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 2 },
    }),
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: (damage, cause) => {
      attempts.push({ damage, cause });
      return acceptDamage ? "new-identity-damage" : null;
    },
  });
  core.inventory.slots[1] = { item: "stone", count: 9 };
  const inventoryBeforeAction = core.inventory.snapshot();
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  const safePosition = { ...core.player.position };
  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;
  core.step(1 / 60);
  core.player.position = safePosition;
  const firstPose = { ...core.getPose() };

  core.reconcileMultiplayerSelf(remotePlayer(TARGET_PLAYER_ID, firstPose, {
    health: 10,
    lifeSeq: 0,
  }));

  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), false);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.deepEqual(core.inventory.snapshot(), inventoryBeforeAction);
  assert.deepEqual(core.createSave(2).multiplayerLife, {
    playerId: TARGET_PLAYER_ID,
    appliedLifeSeq: 0,
  });

  acceptDamage = true;
  core.step(1 / 60);
  assert.deepEqual(attempts, [{ damage: 10, cause: "void" }]);
});

test("shared fall, starvation, and Gloam hazards enqueue damage without finalizing health", () => {
  const fallIntents: Array<{ damage: number; cause: string }> = [];
  const fall = createRuntimeCore({
    seed: 9,
    onSelfDamage: (damage, cause) => {
      fallIntents.push({ damage, cause });
      return crypto.randomUUID();
    },
  });
  const surface = fall.world.surfaceY(
    Math.floor(fall.player.position.x),
    Math.floor(fall.player.position.z),
  ) + 1;
  fall.player.position.y = surface + PLAYER_SAFETY.safeFallDistance + 3;
  fall.player.velocity.y = 0;
  runUntilSettled(fall);
  assert.ok(fallIntents.some(({ cause, damage }) => cause === "fall" && damage === 3));
  assert.equal(fall.getSnapshot().health, 10);

  const starvationIntents: Array<{ damage: number; cause: string }> = [];
  const starvation = createRuntimeCore({
    seed: 9,
    save: savedGame({ player: { ...savedGame().player, hunger: 0 } }),
    onSelfDamage: (damage, cause) => {
      starvationIntents.push({ damage, cause });
      return crypto.randomUUID();
    },
  });
  for (let step = 0; step < 25; step += 1) starvation.step(0.25);
  assert.ok(starvationIntents.some(({ cause, damage }) => cause === "exhaustion" && damage === 1));
  assert.equal(starvation.getSnapshot().health, 10);

  const dangerIntents: Array<{ damage: number; cause: string }> = [];
  const night = savedGame();
  night.timeOfDay = 0.8;
  const danger = createRuntimeCore({
    seed: 9,
    save: night,
    onSelfDamage: (damage, cause) => {
      dangerIntents.push({ damage, cause });
      return crypto.randomUUID();
    },
  });
  danger.step(1 / 60);
  const gloam = danger.creatureSnapshot()[0];
  assert.ok(gloam);
  danger.player.position = { ...gloam.position };
  danger.player.velocity = { x: 0, y: 0, z: 0 };
  for (let frame = 0; frame < 32; frame += 1) danger.step(1 / 60);
  assert.ok(dangerIntents.some(({ cause, damage }) => cause === "danger" && damage > 0));
  assert.equal(danger.getSnapshot().health, 10);
});

test("runtime chunk origins follow both seeded spawn and saved resume positions", () => {
  const fresh = createRuntimeCore({ seed: 9 });
  assert.deepEqual(chunkOriginForPosition(fresh.player.position), {
    x: Math.floor(fresh.player.position.x / WORLD.chunkSize),
    z: Math.floor(fresh.player.position.z / WORLD.chunkSize),
  });

  const resumed = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: {
        ...savedGame().player,
        position: { x: 63.75, y: 28, z: 17.1 },
      },
    }),
  });
  assert.deepEqual(chunkOriginForPosition(resumed.player.position), { x: 3, z: 1 });
});

test("runtime pointer-lock error reporting deduplicates one attempt and resets for the next", async () => {
  let errors = 0;
  let rejectFirst!: (reason?: unknown) => void;
  const first = requestPointerLockSafely({
    requestPointerLock: () => new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    }),
  }, () => {
    errors += 1;
  });

  rejectFirst(new Error("first denial"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  first.reportError();
  assert.equal(errors, 1);

  const second = requestPointerLockSafely({
    requestPointerLock: () => undefined,
  }, () => {
    errors += 1;
  });
  second.reportError();
  second.reportError();
  assert.equal(errors, 2);
});

function beginOptimisticBreak(
  core: ReturnType<typeof createRuntimeCore>,
  actions: WorldAction[],
): { x: number; y: number; z: number } {
  const eye = core.player.eyePosition;
  const target = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) - 2 };
  core.world.setBlock(target.x, target.y, target.z, BLOCK.DIRT);
  core.setInput({ primary: true, lookDirection: { x: 0, y: 0, z: -1 } });

  for (let frame = 0; frame < 34; frame += 1) core.step(1 / 60);

  assert.equal(actions.length, 1);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  return target;
}

function beginOptimisticPlacement(
  core: ReturnType<typeof createRuntimeCore>,
  actions: WorldAction[],
): { x: number; y: number; z: number } {
  const eye = core.player.eyePosition;
  const target = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) - 2 };
  const placement = { ...target, z: target.z + 1 };
  core.world.setBlock(target.x, target.y, target.z, BLOCK.DIRT);
  core.world.setBlock(placement.x, placement.y, placement.z, BLOCK.AIR);
  core.setInput({ secondary: true, lookDirection: { x: 0, y: 0, z: -1 } });
  core.step(1 / 60);

  assert.equal(actions.length, 1);
  return placement;
}

test("a new canonical dead life rolls back and applies the local inventory penalty exactly once", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone_pick", count: 1, durability: 80 };
  inventory[1] = { item: "stone", count: 9 };
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: () => null,
  });
  for (let index = 0; index < inventory.length; index += 1) {
    const slot = inventory[index];
    core.inventory.slots[index] = slot ? { ...slot } : null;
  }
  const target = beginOptimisticBreak(core, actions);
  assert.deepEqual(core.consumeEffects(), ["break"]);
  const dead = remotePlayer(SELF_PLAYER_ID, {
    x: 18.5,
    y: 24,
    z: 19.5,
    yaw: 0.75,
    pitch: -0.2,
  }, {
    health: 0,
    lifeSeq: 1,
    deathCause: "fall",
  });

  const first = core.reconcileMultiplayerSelf(dead);
  const handledSave = core.createSave(10);

  assert.equal(first.persistLife, true);
  assert.equal(first.enteredDeath, true);
  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.deepEqual(core.inventory.slots[0], { item: "stone_pick", count: 1, durability: 80 });
  assert.deepEqual(core.inventory.slots[1], { item: "stone", count: 4 });
  assert.equal(core.getSnapshot().health, 0);
  assert.equal(core.getSnapshot().phase, "dead");
  assert.deepEqual(core.player.position, { x: 18.5, y: 24, z: 19.5 });
  assert.deepEqual(core.consumeEffects(), ["death"]);
  assert.ok(core.getSnapshot().message);
  assert.deepEqual(handledSave.multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 1,
  });

  const duplicate = core.reconcileMultiplayerSelf(dead);
  assert.equal(duplicate.persistLife, false);
  assert.equal(duplicate.enteredDeath, false);
  assert.deepEqual(core.inventory.slots[1], { item: "stone", count: 4 });
  assert.deepEqual(core.consumeEffects(), []);

  const reloaded = createRuntimeCore({ seed: 9, save: handledSave, onSelfDamage: () => null });
  reloaded.reconcileMultiplayerSelf(dead);
  assert.deepEqual(reloaded.inventory.slots[1], { item: "stone", count: 4 });
  assert.deepEqual(reloaded.consumeEffects(), []);
  assert.equal(reloaded.getSnapshot().phase, "dead");
  assert.equal(reloaded.getSnapshot().message, null);
});

test("an alive higher life applies a missed inventory penalty before one confirmed adoption", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 9 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0, hunger: 2, inventory },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  const alive = remotePlayer(SELF_PLAYER_ID, {
    x: 21.5,
    y: 26,
    z: 22.5,
    yaw: -0.5,
    pitch: 0.1,
  }, { health: 10, lifeSeq: 2 });

  const first = core.reconcileMultiplayerSelf(alive);
  assert.equal(first.persistLife, true);
  assert.equal(first.respawned, true);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 4 });
  assert.deepEqual({
    phase: core.getSnapshot().phase,
    health: core.getSnapshot().health,
    hunger: core.getSnapshot().hunger,
  }, { phase: "playing", health: 10, hunger: 10 });
  assert.deepEqual(core.player.position, { x: 21.5, y: 26, z: 22.5 });
  assert.deepEqual(core.consumeEffects(), []);

  core.survival.hunger = 7;
  const duplicate = core.reconcileMultiplayerSelf(alive);
  assert.equal(duplicate.persistLife, false);
  assert.equal(duplicate.respawned, false);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 4 });
  assert.equal(core.getSnapshot().hunger, 7);
});

test("an alive life gap applies one inventory penalty for every missing epoch", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 9 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0, hunger: 2, inventory },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  const alive = remotePlayer(SELF_PLAYER_ID, {
    x: 31.5,
    y: 25,
    z: 32.5,
    yaw: 0.2,
    pitch: -0.1,
  }, { health: 10, lifeSeq: 3 });

  const first = core.reconcileMultiplayerSelf(alive);

  assert.equal(first.persistLife, true);
  assert.equal(first.respawned, true);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 2 });
  assert.deepEqual(core.createSave(4).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 3,
  });

  const duplicate = core.reconcileMultiplayerSelf(alive);
  assert.equal(duplicate.persistLife, false);
  assert.equal(duplicate.respawned, false);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 2 });
  assert.deepEqual(core.consumeEffects(), []);
});

test("a dead life gap applies every missing penalty but presents the current death once", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 9 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, inventory },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  const dead = remotePlayer(SELF_PLAYER_ID, {
    x: 14.5,
    y: 24,
    z: 15.5,
    yaw: -0.3,
    pitch: 0.15,
  }, { health: 0, lifeSeq: 3, deathCause: "fall" });

  const first = core.reconcileMultiplayerSelf(dead);

  assert.equal(first.persistLife, true);
  assert.equal(first.enteredDeath, true);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 2 });
  assert.deepEqual(core.consumeEffects(), ["death"]);
  assert.ok(core.getSnapshot().message);
  assert.deepEqual(core.createSave(4).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 3,
  });

  const duplicate = core.reconcileMultiplayerSelf(dead);
  assert.equal(duplicate.persistLife, false);
  assert.equal(duplicate.enteredDeath, false);
  assert.deepEqual(core.inventory.slots[0], { item: "stone", count: 2 });
  assert.deepEqual(core.consumeEffects(), []);
});

test("a confirmed same-life respawn restores survival and canonical pose only once", () => {
  const save = savedGame({
    player: { ...savedGame().player, health: 0, hunger: 3 },
    multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 4 },
  });
  const core = createRuntimeCore({ seed: 9, save, onSelfDamage: () => null });
  const dead = remotePlayer(SELF_PLAYER_ID, {
    x: 8.5,
    y: 25,
    z: 9.5,
    yaw: 0,
    pitch: 0,
  }, { health: 0, lifeSeq: 4, deathCause: "pvp" });
  core.reconcileMultiplayerSelf(dead);
  assert.equal(core.getSnapshot().phase, "dead");

  const alive = remotePlayer(SELF_PLAYER_ID, {
    x: 48.5,
    y: 24,
    z: 48.5,
    yaw: 0.4,
    pitch: -0.1,
  }, { health: 10, lifeSeq: 4 });
  const confirmed = core.reconcileMultiplayerSelf(alive);
  assert.equal(confirmed.respawned, true);
  assert.deepEqual({
    phase: core.getSnapshot().phase,
    health: core.getSnapshot().health,
    hunger: core.getSnapshot().hunger,
  }, { phase: "playing", health: 10, hunger: 10 });
  const confirmedPose = core.getPose();
  assert.deepEqual(
    { x: confirmedPose.x, y: confirmedPose.y, z: confirmedPose.z },
    { x: alive.pose.x, y: alive.pose.y, z: alive.pose.z },
  );
  assert.ok(Math.abs(confirmedPose.yaw - alive.pose.yaw) < 1e-12);
  assert.ok(Math.abs(confirmedPose.pitch - alive.pose.pitch) < 1e-12);

  core.survival.hunger = 6;
  const duplicate = core.reconcileMultiplayerSelf(alive);
  assert.equal(duplicate.respawned, false);
  assert.equal(core.getSnapshot().hunger, 6);
});

test("continuing in the shared room keeps personal state but replaces local world state", () => {
  const local = savedGame({
    seed: 9,
    edits: [{ x: 1, y: 2, z: 3, block: 4 }],
    timeOfDay: 0.8,
    harvestedDecorations: ["redberry:1:2:3"],
  });

  const shared = prepareSharedSave(local, 37, 0.25);

  assert.deepEqual(shared, {
    ...local,
    seed: 37,
    edits: [],
    timeOfDay: 0.25,
    harvestedDecorations: [],
  });
  assert.equal(shared.player, local.player);
  assert.deepEqual(local.edits, [{ x: 1, y: 2, z: 3, block: 4 }]);
  assert.equal(local.seed, 9);
  assert.equal(local.timeOfDay, 0.8);
  assert.deepEqual(local.harvestedDecorations, ["redberry:1:2:3"]);
});

test("continuing with the same shared seed preserves harvested decoration keys", () => {
  const local = savedGame({ harvestedDecorations: ["redberry:4:5:6"] });

  const shared = prepareSharedSave(local, local.seed, 0.5);

  assert.deepEqual(shared.harvestedDecorations, ["redberry:4:5:6"]);
  assert.notEqual(shared.harvestedDecorations, local.harvestedDecorations);
  shared.harvestedDecorations?.push("redberry:7:8:9");
  assert.deepEqual(local.harvestedDecorations, ["redberry:4:5:6"]);
});

test("new shared launch captures the room seed before clearing the local save", async () => {
  let currentRoomSeed = 37;

  const launch = await prepareNewSharedLaunch(currentRoomSeed, async () => {
    currentRoomSeed = 99;
  });

  assert.deepEqual(launch, { seed: 37, save: null });
});

test("cancelled mount work never dispatches its automatic join", () => {
  let scheduled!: () => void;
  let joins = 0;
  const cancel = scheduleGameShellMount(
    () => joins += 1,
    (callback) => {
      scheduled = callback;
    },
  );

  cancel();
  scheduled();

  assert.equal(joins, 0);
});

test("runtime retry normalizes an active local save to the shared room", () => {
  const local = savedGame({ seed: 9, edits: [{ x: 1, y: 2, z: 3, block: 4 }], timeOfDay: 0.8 });

  assert.deepEqual(chooseSharedRuntimeRetryLaunch(local, null, 37, 0.25), {
    seed: 37,
    save: prepareSharedSave(local, 37, 0.25),
  });
});

test("shared edits apply once per new revision and deduplicate affected chunks", () => {
  const core = createRuntimeCore({ seed: 9 });
  const edits = [
    {
      x: 15,
      y: 40,
      z: 1,
      block: BLOCK.STONE,
      revision: 1,
      updatedBy: "remote-one",
      updatedAtMs: 100,
    },
    {
      x: 16,
      y: 40,
      z: 1,
      block: BLOCK.DIRT,
      revision: 2,
      updatedBy: "remote-two",
      updatedAtMs: 101,
    },
  ] as const;

  core.applySharedEdits(edits);

  assert.equal(core.world.getBlock(15, 40, 1), BLOCK.STONE);
  assert.equal(core.world.getBlock(16, 40, 1), BLOCK.DIRT);
  assert.deepEqual(
    core.consumeDirtyChunks().sort((left, right) => left.x - right.x || left.z - right.z),
    [{ x: 0, z: 0 }, { x: 1, z: 0 }],
  );

  core.applySharedEdits([{
    ...edits[0],
    x: 2,
    block: BLOCK.LOG,
  }]);
  assert.notEqual(core.world.getBlock(2, 40, 1), BLOCK.LOG);
  assert.deepEqual(core.consumeDirtyChunks(), []);
});

test("shared workbench edits publish only when inclusive three-block proximity changes", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.player.position = { x: 20.75, y: 20.9, z: 20.25 };
  let updates = 0;
  core.subscribe(() => updates += 1);

  assert.equal(core.getSnapshot().workbenchNearby, false);
  core.applySharedEdits([{
    x: 23,
    y: 17,
    z: 23,
    block: BLOCK.WORKBENCH,
    revision: 1,
    updatedBy: "remote-one",
    updatedAtMs: 100,
  }]);
  assert.equal(core.getSnapshot().workbenchNearby, true);
  assert.equal(updates, 1);

  core.applySharedEdits([{
    x: 23,
    y: 17,
    z: 23,
    block: BLOCK.AIR,
    revision: 2,
    updatedBy: "remote-one",
    updatedAtMs: 101,
  }]);
  assert.equal(core.getSnapshot().workbenchNearby, false);
  assert.equal(updates, 2);

  core.applySharedEdits([{
    x: 24,
    y: 20,
    z: 20,
    block: BLOCK.WORKBENCH,
    revision: 3,
    updatedBy: "remote-one",
    updatedAtMs: 102,
  }]);
  assert.equal(core.getSnapshot().workbenchNearby, false);
  assert.equal(updates, 2);
});

test("shared time updates paused snapshots and multiplayer saves omit local edits", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.world.setBlock(1, 40, 1, BLOCK.STONE);
  core.pause();

  core.setSharedTime(0.875);

  assert.equal(core.getSnapshot().phase, "paused");
  assert.equal(core.getSnapshot().timeOfDay, 0.875);
  assert.ok(core.createSave(1).edits.length > 0);
  assert.deepEqual(core.createSave(2, false).edits, []);
});

test("runtime exposes a finite multiplayer pose including yaw and pitch", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.setInput({
    yaw: Math.PI / 3,
    lookDirection: { x: 0, y: 0.5, z: -Math.sqrt(0.75) },
  });

  const pose = core.getPose();

  assert.deepEqual(
    { x: pose.x, y: pose.y, z: pose.z },
    core.player.position,
  );
  assert.ok(Math.abs(pose.yaw - Math.PI / 3) < 1e-12);
  assert.ok(Math.abs(pose.pitch - Math.asin(0.5)) < 1e-12);
  assert.ok(Object.values(pose).every(Number.isFinite));
});

test("combat readiness recovery returns to the seeded spawn without resetting survival progress", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 7 };
  inventory[1] = { item: "stone_pick", count: 1, durability: 63 };
  const save = savedGame({
    player: {
      position: { x: 9.5, y: 28, z: 12.5 },
      velocity: { x: 4, y: -6, z: 2 },
      health: 6,
      hunger: 4,
      selectedSlot: 1,
      inventory,
    },
    timeOfDay: 0.83,
  });
  const core = createRuntimeCore({ seed: save.seed, save });
  const canonical = createRuntimeCore({ seed: save.seed }).player.position;
  core.player.grounded = true;
  core.player.fallDistance = 11;
  core.setInput({
    forward: 1,
    sprint: true,
    primary: true,
    yaw: Math.PI / 2,
    lookDirection: { x: 1, y: 0, z: 0 },
  });
  const eye = core.player.eyePosition;
  core.world.setBlock(Math.floor(eye.x) + 2, Math.floor(eye.y), Math.floor(eye.z), BLOCK.STONE);
  core.step(1 / 60);
  assert.ok(core.getSnapshot().breakProgress > 0);
  const timeBeforeRecovery = core.getSnapshot().timeOfDay;
  let publishes = 0;
  core.subscribe(() => {
    publishes += 1;
  });

  core.returnToSpawnForCombat();

  const recovered = core.createSave(100);
  assert.deepEqual(recovered.player.position, canonical);
  assert.deepEqual(recovered.player.velocity, { x: 0, y: 0, z: 0 });
  assert.equal(core.player.grounded, false);
  assert.equal(core.player.fallDistance, 0);
  assert.equal(core.getSnapshot().breakProgress, 0);
  assert.equal(recovered.player.health, 6);
  assert.equal(recovered.player.hunger, 4);
  assert.equal(recovered.player.selectedSlot, 1);
  assert.deepEqual(recovered.player.inventory, inventory);
  assert.equal(recovered.timeOfDay, timeBeforeRecovery);
  assert.equal(core.getSnapshot().phase, "playing");
  assert.deepEqual(core.getPose(), { ...canonical, yaw: 0, pitch: 0 });
  assert.equal(publishes, 1);
});

test("combat readiness recovery abandons and rolls back an optimistic world action", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
  });
  core.inventory.slots[0] = { item: "stone_pick", count: 1, durability: 75 };
  const inventoryBefore = core.inventory.snapshot();
  const target = beginOptimisticBreak(core, actions);
  assert.notDeepEqual(core.inventory.snapshot(), inventoryBefore);

  core.returnToSpawnForCombat();

  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), false);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.deepEqual(core.inventory.snapshot(), inventoryBefore);
});

test("GameRuntime combat recovery refreshes camera and pending dirty chunks once", () => {
  const events: string[] = [];
  const runtime = {
    disposed: false,
    clearInput: () => events.push("clear-input"),
    core: {
      returnToSpawnForCombat: () => events.push("core"),
      consumeDirtyChunks: () => {
        events.push("consume-dirty");
        return [{ x: 2, z: 3 }];
      },
    },
    positionCamera: () => events.push("camera"),
    chunks: {
      queueDirty: (chunks: readonly { x: number; z: number }[]) => {
        events.push(`queue:${chunks[0]?.x},${chunks[0]?.z}`);
      },
    },
  };

  GameRuntime.prototype.returnToSpawnForCombat.call(runtime);

  assert.deepEqual(events, ["clear-input", "core", "camera", "consume-dirty", "queue:2,3"]);
});

test("runtime adapter acknowledges only action results handled by its current core", () => {
  const resolved: string[] = [];
  const runtime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: "self" } }),
      },
    },
    core: {
      applyCombatEvents: () => 0,
      applySharedEdits: () => undefined,
      consumeDirtyChunks: () => [],
      getSnapshot: () => ({ phase: "playing" as const }),
      resolveWorldAction: ({ actionId }: { actionId: string }) => {
        resolved.push(actionId);
        return actionId === "handled";
      },
    },
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  };
  const response = syncResponse({
    acceptedActionIds: ["handled", "not-pending"],
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;

  const result = applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(resolved, ["handled", "not-pending"]);
  assert.deepEqual(result, { handledWorldActionIds: ["handled"], combatRevision: 0 });
});

test("a cached accepted receipt resolves before identity death and canonical edits", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: () => null,
  });
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, core.getPose(), {
    health: 10,
    lifeSeq: 0,
  }));
  core.inventory.slots[0] = { item: "dirt", count: 5 };
  core.inventory.slots[1] = { item: "stone", count: 9 };
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  assert.deepEqual(core.inventory.slots[0], { item: "dirt", count: 6 });
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    started: false,
    combatRevision: 0,
    combatFeedback: initialCombatFeedback(),
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: initialCombatFeedback() },
    listeners: new Set<() => void>(),
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: TARGET_PLAYER_ID } }),
      },
    },
    core,
    queueSave: () => Promise.resolve(),
    syncCameraToCanonicalPose: () => undefined,
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const deadReplacement = remotePlayer(TARGET_PLAYER_ID, {
    x: 18.5,
    y: 24,
    z: 19.5,
    yaw: 0.4,
    pitch: -0.1,
  }, { health: 0, lifeSeq: 1, deathCause: "danger" });

  const result = applyMultiplayerSync.call(runtime, syncResponse({
    players: [deadReplacement],
    edits: [{
      ...target,
      block: BLOCK.LOG,
      revision: 1,
      updatedBy: TARGET_PLAYER_ID,
      updatedAtMs: 2,
    }],
    revision: 1,
    acceptedActionIds: [actions[0]!.actionId],
  }));

  assert.deepEqual(result, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.deepEqual(abandoned, []);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.LOG);
  assert.deepEqual(core.inventory.slots[0], { item: "dirt", count: 3 });
  assert.deepEqual(core.inventory.slots[1], { item: "stone", count: 4 });
  assert.equal(core.getSnapshot().phase, "dead");
  assert.deepEqual(core.consumeEffects(), ["death"]);
});

test("a cached rejected receipt resolves before new death and canonical edits", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
    onWorldActionAbandoned: (actionId) => abandoned.push(actionId),
    onSelfDamage: () => null,
  });
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, core.getPose(), {
    health: 10,
    lifeSeq: 0,
  }));
  core.inventory.slots[0] = { item: "dirt", count: 5 };
  core.inventory.slots[1] = { item: "stone", count: 9 };
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    started: false,
    combatRevision: 0,
    combatFeedback: initialCombatFeedback(),
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: initialCombatFeedback() },
    listeners: new Set<() => void>(),
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    queueSave: () => Promise.resolve(),
    syncCameraToCanonicalPose: () => undefined,
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const dead = remotePlayer(SELF_PLAYER_ID, {
    x: 20.5,
    y: 24,
    z: 21.5,
    yaw: -0.2,
    pitch: 0.1,
  }, { health: 0, lifeSeq: 1, deathCause: "fall" });

  const result = applyMultiplayerSync.call(runtime, syncResponse({
    players: [dead],
    edits: [{
      ...target,
      block: BLOCK.LOG,
      revision: 1,
      updatedBy: TARGET_PLAYER_ID,
      updatedAtMs: 2,
    }],
    revision: 1,
    rejectedActions: [{
      actionId: actions[0]!.actionId,
      ...target,
      block: BLOCK.STONE,
    }],
  }));

  assert.deepEqual(result, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.deepEqual(abandoned, []);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.LOG);
  assert.deepEqual(core.inventory.slots[0], { item: "dirt", count: 2 });
  assert.deepEqual(core.inventory.slots[1], { item: "stone", count: 4 });
  assert.equal(core.getSnapshot().phase, "dead");
  assert.deepEqual(core.consumeEffects(), ["death"]);
});

test("an accepted receipt remains handled after a later adapter throw and exact redelivery", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "dirt", count: 5 };
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  const confirmedBeforeReceipt = core.createSave(1).player.inventory;
  let throwAfterReceipt = true;
  const runtime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    chunks: { queueDirty: () => undefined },
    remotePlayers: {
      update: () => {
        if (throwAfterReceipt) throw new Error("after accepted receipt");
      },
    },
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const response = syncResponse({ acceptedActionIds: [actions[0]!.actionId] });

  assert.throws(
    () => applyMultiplayerSync.call(runtime, response),
    /after accepted receipt/,
  );
  const confirmedAfterFirstDelivery = core.createSave(2).player.inventory;
  assert.deepEqual(confirmedBeforeReceipt[0], { item: "dirt", count: 5 });
  assert.deepEqual(confirmedAfterFirstDelivery[0], { item: "dirt", count: 6 });
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);

  throwAfterReceipt = false;
  const redelivered = applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(redelivered, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.deepEqual(core.createSave(3).player.inventory, confirmedAfterFirstDelivery);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  assert.equal(core.resolveWorldAction({ accepted: true, actionId: "unknown-action" }), false);
});

test("a rejected receipt remains handled after a later adapter throw and exact redelivery", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "dirt", count: 5 };
  const inventoryBeforeAction = core.inventory.snapshot();
  const target = beginOptimisticBreak(core, actions);
  core.consumeEffects();
  let resolutionPublishes = 0;
  core.subscribe(() => {
    resolutionPublishes += 1;
  });
  let throwAfterReceipt = true;
  const runtime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    chunks: { queueDirty: () => undefined },
    remotePlayers: {
      update: () => {
        if (throwAfterReceipt) throw new Error("after rejected receipt");
      },
    },
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const response = syncResponse({
    rejectedActions: [{
      actionId: actions[0]!.actionId,
      ...target,
      block: BLOCK.STONE,
    }],
  });

  assert.throws(
    () => applyMultiplayerSync.call(runtime, response),
    /after rejected receipt/,
  );
  assert.equal(resolutionPublishes, 1);
  assert.deepEqual(core.inventory.snapshot(), inventoryBeforeAction);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.STONE);

  throwAfterReceipt = false;
  const redelivered = applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(redelivered, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.equal(resolutionPublishes, 1);
  assert.deepEqual(core.inventory.snapshot(), inventoryBeforeAction);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.STONE);
});

test("an accepted receipt remains acknowledged after the runtime core is replaced", () => {
  const actions: WorldAction[] = [];
  const firstCore = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
  });
  firstCore.inventory.slots[0] = { item: "dirt", count: 5 };
  const target = beginOptimisticBreak(firstCore, actions);
  const response = syncResponse({ acceptedActionIds: [actions[0]!.actionId] });
  const firstRuntime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core: firstCore,
    chunks: { queueDirty: () => undefined },
    remotePlayers: {
      update: () => {
        throw new Error("replace after accepted receipt");
      },
    },
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof firstRuntime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;

  assert.throws(
    () => applyMultiplayerSync.call(firstRuntime, response),
    /replace after accepted receipt/,
  );
  firstRuntime.disposed = true;
  const replacementCore = createRuntimeCore({
    seed: 9,
    save: firstCore.createSave(2),
  });
  const replacementRuntime = {
    ...firstRuntime,
    disposed: false,
    core: replacementCore,
    remotePlayers: { update: () => undefined },
  };
  const inventoryAfterReplacement = replacementCore.inventory.snapshot();

  const redelivered = applyMultiplayerSync.call(replacementRuntime, response);

  assert.deepEqual(redelivered, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.deepEqual(replacementCore.inventory.snapshot(), inventoryAfterReplacement);
  assert.equal(replacementCore.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  assert.equal(replacementCore.resolveWorldAction({
    accepted: true,
    actionId: globalThis.crypto.randomUUID(),
  }), false);
});

test("a rejected receipt remains acknowledged after replacement while abandoned ids stay unknown", () => {
  const actions: WorldAction[] = [];
  const firstCore = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => actions.push(action),
  });
  firstCore.inventory.slots[0] = { item: "dirt", count: 5 };
  const inventoryBeforeAction = firstCore.inventory.snapshot();
  const target = beginOptimisticBreak(firstCore, actions);
  const response = syncResponse({
    rejectedActions: [{
      actionId: actions[0]!.actionId,
      ...target,
      block: BLOCK.STONE,
    }],
  });
  const firstRuntime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core: firstCore,
    chunks: { queueDirty: () => undefined },
    remotePlayers: {
      update: () => {
        throw new Error("replace after rejected receipt");
      },
    },
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof firstRuntime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;

  assert.throws(
    () => applyMultiplayerSync.call(firstRuntime, response),
    /replace after rejected receipt/,
  );
  firstRuntime.disposed = true;
  const replacementActions: WorldAction[] = [];
  const replacementCore = createRuntimeCore({
    seed: 9,
    save: firstCore.createSave(2),
    onWorldAction: (action) => replacementActions.push(action),
  });
  const replacementRuntime = {
    ...firstRuntime,
    disposed: false,
    core: replacementCore,
    remotePlayers: { update: () => undefined },
  };
  const inventoryAfterReplacement = replacementCore.inventory.snapshot();

  const redelivered = applyMultiplayerSync.call(replacementRuntime, response);

  assert.deepEqual(redelivered, {
    handledWorldActionIds: [actions[0]!.actionId],
    combatRevision: 0,
  });
  assert.deepEqual(replacementCore.inventory.snapshot(), inventoryAfterReplacement);
  assert.deepEqual(inventoryAfterReplacement, inventoryBeforeAction);
  assert.equal(replacementCore.world.getBlock(target.x, target.y, target.z), BLOCK.STONE);

  replacementCore.inventory.slots[0] = { item: "dirt", count: 1 };
  beginOptimisticBreak(replacementCore, replacementActions);
  const abandonedActionId = replacementCore.cancelPendingWorldAction();
  assert.equal(abandonedActionId, replacementActions[0]!.actionId);
  assert.equal(replacementCore.resolveWorldAction({
    accepted: true,
    actionId: abandonedActionId,
  }), false);
});

test("the page receipt journal is bounded and refreshes recently redelivered ids", () => {
  const handledIds: string[] = [];
  for (let index = 0; index < 64; index += 1) {
    const actions: WorldAction[] = [];
    const core = createRuntimeCore({
      seed: 9,
      onWorldAction: (action) => actions.push(action),
    });
    beginOptimisticBreak(core, actions);
    assert.equal(core.resolveWorldAction({
      accepted: true,
      actionId: actions[0]!.actionId,
    }), true);
    handledIds.push(actions[0]!.actionId);
  }
  const observer = createRuntimeCore({ seed: 9 });
  assert.equal(observer.resolveWorldAction({ accepted: true, actionId: handledIds[0]! }), true);

  const extraActions: WorldAction[] = [];
  const extraCore = createRuntimeCore({
    seed: 9,
    onWorldAction: (action) => extraActions.push(action),
  });
  beginOptimisticBreak(extraCore, extraActions);
  assert.equal(extraCore.resolveWorldAction({
    accepted: true,
    actionId: extraActions[0]!.actionId,
  }), true);

  const replacement = createRuntimeCore({ seed: 9 });
  assert.equal(replacement.resolveWorldAction({ accepted: true, actionId: handledIds[1]! }), false);
  assert.equal(replacement.resolveWorldAction({ accepted: true, actionId: handledIds[0]! }), true);
  assert.equal(replacement.resolveWorldAction({
    accepted: true,
    actionId: extraActions[0]!.actionId,
  }), true);
});

test("runtime adapter queues an immediate save once for a handled canonical death", () => {
  const core = createRuntimeCore({ seed: 9, onSelfDamage: () => null });
  let saves = 0;
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    combatRevision: 0,
    combatFeedback: initialCombatFeedback(),
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: initialCombatFeedback() },
    listeners: new Set<() => void>(),
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    queueSave: () => {
      saves += 1;
      return Promise.resolve();
    },
    syncCameraToCanonicalPose: () => undefined,
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const dead = remotePlayer(SELF_PLAYER_ID, {
    x: 10.5,
    y: 24,
    z: 11.5,
    yaw: 0,
    pitch: 0,
  }, { health: 0, lifeSeq: 1, deathCause: "danger" });

  applyMultiplayerSync.call(runtime, syncResponse({ players: [dead] }));
  applyMultiplayerSync.call(runtime, syncResponse({ players: [dead] }));

  assert.equal(saves, 1);
  assert.deepEqual(core.createSave(3).multiplayerLife, {
    playerId: SELF_PLAYER_ID,
    appliedLifeSeq: 1,
  });
});

test("confirmed respawn refreshes camera and runtime gates once even when pose is unchanged", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0 },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  const pose = { x: 8.5, y: 24, z: 9.5, yaw: 0, pitch: 0 };
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, pose, {
    health: 0,
    lifeSeq: 1,
    deathCause: "void",
  }));
  let cameraSyncs = 0;
  let audioResumes = 0;
  let pointerLocks = 0;
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    started: true,
    lastFrameAt: 0,
    combatRevision: 0,
    combatFeedback: initialCombatFeedback(),
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: initialCombatFeedback() },
    listeners: new Set<() => void>(),
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    queueSave: () => Promise.resolve(),
    syncCameraToCanonicalPose: () => {
      cameraSyncs += 1;
    },
    audio: {
      resume: () => {
        audioResumes += 1;
        return Promise.resolve();
      },
    },
    lockPointer: () => {
      pointerLocks += 1;
    },
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;
  const alive = remotePlayer(SELF_PLAYER_ID, pose, { health: 10, lifeSeq: 1 });

  applyMultiplayerSync.call(runtime, syncResponse({ players: [alive] }));
  applyMultiplayerSync.call(runtime, syncResponse({ players: [alive] }));

  assert.equal(cameraSyncs, 1);
  assert.equal(audioResumes, 1);
  assert.equal(pointerLocks, 1);
});

test("shared resume requests server respawn without locally reviving", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0 },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, {
    x: 8.5,
    y: 24,
    z: 9.5,
    yaw: 0,
    pitch: 0,
  }, { health: 0, lifeSeq: 1, deathCause: "void" }));
  let requests = 0;
  let audioResumes = 0;
  let pointerLocks = 0;
  const runtime = {
    disposed: false,
    started: true,
    core,
    options: {
      multiplayerClient: {
        requestRespawn: () => {
          requests += 1;
          return "respawn-action";
        },
      },
    },
    audio: {
      resume: () => {
        audioResumes += 1;
        return Promise.resolve();
      },
    },
    lockPointer: () => {
      pointerLocks += 1;
    },
  };

  GameRuntime.prototype.resume.call(runtime);

  assert.equal(requests, 1);
  assert.equal(core.getSnapshot().phase, "dead");
  assert.equal(core.getSnapshot().health, 0);
  assert.equal(audioResumes, 0);
  assert.equal(pointerLocks, 0);
});

test("starting a canonical-dead runtime schedules rendering without restoring pointer control", () => {
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, health: 0 },
      multiplayerLife: { playerId: SELF_PLAYER_ID, appliedLifeSeq: 1 },
    }),
    onSelfDamage: () => null,
  });
  core.reconcileMultiplayerSelf(remotePlayer(SELF_PLAYER_ID, {
    x: 8.5,
    y: 24,
    z: 9.5,
    yaw: 0,
    pitch: 0,
  }, { health: 0, lifeSeq: 1, deathCause: "void" }));
  let frames = 0;
  let intervals = 0;
  let audioResumes = 0;
  let pointerLocks = 0;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      requestAnimationFrame: () => {
        frames += 1;
        return 1;
      },
      setInterval: () => {
        intervals += 1;
        return 2;
      },
    },
  });
  try {
    const runtime = Object.assign(Object.create(GameRuntime.prototype), {
      disposed: false,
      started: false,
      core,
      attachListeners: () => undefined,
      lastFrameAt: 0,
      animationFrame: null,
      autosaveTimer: null,
      audio: {
        resume: () => {
          audioResumes += 1;
          return Promise.resolve();
        },
      },
      lockPointer: () => {
        pointerLocks += 1;
      },
    });

    GameRuntime.prototype.start.call(runtime);

    assert.equal(runtime.started, true);
    assert.equal(frames, 1);
    assert.equal(intervals, 1);
    assert.equal(audioResumes, 0);
    assert.equal(pointerLocks, 0);
  } finally {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});

test("runtime adapter queues one dirty batch after receipt resolution and shared edits", () => {
  const events: string[] = [];
  const dirtyBatches: Array<Array<{ x: number; z: number }>> = [];
  const runtime = {
    disposed: false,
    combatRevision: 0,
    pendingCombatActionIds: new Set<string>(),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: "self" } }),
      },
    },
    core: {
      applyCombatEvents: () => 0,
      applySharedEdits: () => events.push("shared-edits"),
      consumeDirtyChunks: () => {
        events.push("consume-dirty");
        return [{ x: 1, z: 2 }];
      },
      resolveWorldAction: () => {
        events.push("resolve-action");
        return true;
      },
      getSnapshot: () => ({ phase: "playing" as const }),
    },
    chunks: {
      queueDirty: (dirty: Array<{ x: number; z: number }>) => {
        events.push("queue-dirty");
        dirtyBatches.push(dirty);
      },
    },
    remotePlayers: { update: () => events.push("remote-players") },
  };
  const response = syncResponse({
    revision: 1,
    acceptedActionIds: ["handled"],
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;

  applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(dirtyBatches, [[{ x: 1, z: 2 }]]);
  assert.deepEqual(events, [
    "resolve-action",
    "shared-edits",
    "remote-players",
    "consume-dirty",
    "queue-dirty",
  ]);
});

test("runtime adapter acknowledges combat and pulses accepted, rejected, and incoming hits once", () => {
  const core = createRuntimeCore({ seed: 9, onSelfDamage: () => null });
  const feedback = initialCombatFeedback();
  let notifications = 0;
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    combatRevision: 0,
    combatFeedback: feedback,
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: feedback } satisfies GameRuntimeSnapshot,
    listeners: new Set([() => {
      notifications += 1;
    }]),
    pendingCombatActionIds: new Set([
      "40000000-0000-4000-8000-000000000001",
      "40000000-0000-4000-8000-000000000002",
    ]),
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: SELF_PLAYER_ID } }),
      },
    },
    core,
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  });
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(
      this: typeof runtime,
      response: SyncResponse,
    ): { handledWorldActionIds: readonly string[]; combatRevision: number };
  }).applyMultiplayerSync;

  const accepted = applyMultiplayerSync.call(runtime, syncResponse({
    combatEvents: [combatEvent(3)],
    acceptedCombatActionIds: ["40000000-0000-4000-8000-000000000001"],
  }));

  assert.deepEqual(accepted, { handledWorldActionIds: [], combatRevision: 3 });
  assert.equal(core.getSnapshot().health, 10);
  assert.deepEqual(runtime.combatFeedback, {
    target: "none",
    hitPulse: 1,
    missPulse: 0,
    hurtPulse: 1,
  });

  const rejected = applyMultiplayerSync.call(runtime, syncResponse({
    combatEvents: [combatEvent(3)],
    rejectedCombatActions: [{
      actionId: "40000000-0000-4000-8000-000000000002",
      reason: "COOLDOWN",
    }],
  }));

  assert.deepEqual(rejected, { handledWorldActionIds: [], combatRevision: 3 });
  assert.equal(core.getSnapshot().health, 10);
  assert.deepEqual(runtime.combatFeedback, {
    target: "none",
    hitPulse: 1,
    missPulse: 1,
    hurtPulse: 1,
  });
  assert.equal(notifications, 2);
});

test("combat feedback snapshots stay cached until target-kind or a pulse changes", () => {
  const feedback = initialCombatFeedback();
  const coreSnapshot = createRuntimeCore({ seed: 9 }).getSnapshot();
  let notifications = 0;
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    combatFeedback: feedback,
    latestSnapshot: { ...coreSnapshot, combatFeedback: feedback } satisfies GameRuntimeSnapshot,
    listeners: new Set([() => {
      notifications += 1;
    }]),
  });
  const updateCombatFeedback = (GameRuntime.prototype as unknown as {
    updateCombatFeedback(
      this: typeof runtime,
      patch: Partial<CombatFeedback>,
    ): boolean;
  }).updateCombatFeedback;
  const initialSnapshot = runtime.latestSnapshot;

  assert.equal(updateCombatFeedback.call(runtime, { target: "none" }), false);
  assert.equal(runtime.latestSnapshot, initialSnapshot);
  assert.equal(notifications, 0);

  assert.equal(updateCombatFeedback.call(runtime, { target: "pvp" }), true);
  const targetedSnapshot = runtime.latestSnapshot;
  assert.notEqual(targetedSnapshot, initialSnapshot);
  assert.equal(targetedSnapshot.combatFeedback.target, "pvp");
  assert.equal(notifications, 1);

  assert.equal(updateCombatFeedback.call(runtime, { target: "pvp" }), false);
  assert.equal(runtime.latestSnapshot, targetedSnapshot);
  assert.equal(notifications, 1);

  assert.equal(updateCombatFeedback.call(runtime, { hitPulse: 1 }), true);
  assert.equal(runtime.latestSnapshot.combatFeedback.hitPulse, 1);
  assert.equal(notifications, 2);
});

function inputRuntimeHarness(options: {
  online?: boolean;
  desiredPvp?: boolean;
  enqueue?: (targetPlayerId: string) => string | null;
  targetDistance?: number;
} = {}) {
  const core = createRuntimeCore({ seed: 9 });
  const origin = core.player.eyePosition;
  const distance = options.targetDistance ?? 2;
  const target = remotePlayer(TARGET_PLAYER_ID, {
    x: origin.x + distance + 0.42,
    y: origin.y - 0.9,
    z: origin.z,
    yaw: 0,
    pitch: 0,
  });
  const forwarded: Array<Partial<InputState>> = [];
  const forwardInput = core.setInput.bind(core);
  core.setInput = (input: Partial<InputState>): void => {
    forwarded.push({
      ...input,
      ...(input.lookDirection ? { lookDirection: { ...input.lookDirection } } : {}),
    });
    forwardInput(input);
  };
  core.creatureSnapshot = () => [];
  core.interaction.decorationCandidate = () => null;

  const enqueueCalls: string[] = [];
  const swingCalls: string[] = [];
  const feedback = initialCombatFeedback();
  const client = {
    getSnapshot: () => ({
      status: {
        state: options.online === false ? "reconnecting" : "online",
        active: 2,
        maxPlayers: 10,
      },
      self: { id: SELF_PLAYER_ID, slot: 0, token: "token" },
    }),
    isPvpEnabled: () => options.desiredPvp !== false,
    enqueueCombatAction: (targetPlayerId: string) => {
      enqueueCalls.push(targetPlayerId);
      return options.enqueue
        ? options.enqueue(targetPlayerId)
        : `50000000-0000-4000-8000-${enqueueCalls.length.toString().padStart(12, "0")}`;
    },
  };
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    inputMode: "touch" as const,
    touchLook: { yaw: 0, lookDirection: { x: 0, y: 0, z: -1 } },
    activeLookDirection: { x: 0, y: 0, z: -1 },
    rawPrimaryDown: false,
    consumedPrimaryPress: false,
    pressedKeys: new Set<string>(),
    pendingCombatActionIds: new Set<string>(),
    firstPersonRig: { swing: () => swingCalls.push("swing") },
    combatFeedback: feedback,
    latestSnapshot: { ...core.getSnapshot(), combatFeedback: feedback } satisfies GameRuntimeSnapshot,
    listeners: new Set<() => void>(),
    options: { multiplayerClient: client },
    remotePlayers: {
      snapshots: () => [target],
    },
    core,
    controls: null,
    queueSave: () => Promise.resolve(),
  });
  return { runtime, core, target, origin, forwarded, enqueueCalls, swingCalls, client };
}

test("PvP targeting requires online local consent and loses tied rays to every local occluder", () => {
  const base = inputRuntimeHarness();
  const resolvePrimaryCombatTarget = (GameRuntime.prototype as unknown as {
    resolvePrimaryCombatTarget(
      this: typeof base.runtime,
      direction: Vec3,
      nowMs: number,
    ): { kind: CombatFeedback["target"]; playerId?: string };
  }).resolvePrimaryCombatTarget;
  const forward = { x: 1, y: 0, z: 0 };

  assert.deepEqual(resolvePrimaryCombatTarget.call(base.runtime, forward, 1), {
    kind: "pvp",
    playerId: TARGET_PLAYER_ID,
  });

  const offline = inputRuntimeHarness({ online: false });
  assert.deepEqual(resolvePrimaryCombatTarget.call(offline.runtime, forward, 1), { kind: "none" });
  const optedOut = inputRuntimeHarness({ desiredPvp: false });
  assert.deepEqual(resolvePrimaryCombatTarget.call(optedOut.runtime, forward, 1), { kind: "none" });

  base.core.creatureSnapshot = () => [{
    id: 7,
    position: { x: base.origin.x + 2, y: base.origin.y - 0.5, z: base.origin.z },
    health: 3,
    flash: 0,
    state: "roam",
    yaw: 0,
    animationPhase: 0,
  }];
  assert.deepEqual(resolvePrimaryCombatTarget.call(base.runtime, forward, 1), { kind: "gloam" });

  base.core.creatureSnapshot = () => [];
  base.core.interaction.decorationCandidate = () => ({
    kind: "decoration",
    key: "tied-berry",
    distance: 2,
  });
  assert.deepEqual(resolvePrimaryCombatTarget.call(base.runtime, forward, 1), { kind: "none" });

  const blocked = inputRuntimeHarness({ targetDistance: 1.5 });
  const blockX = Math.floor(blocked.origin.x) + 2;
  blocked.core.world.setBlock(blockX, Math.floor(blocked.origin.y), Math.floor(blocked.origin.z), BLOCK.STONE);
  assert.deepEqual(resolvePrimaryCombatTarget.call(blocked.runtime, forward, 1), { kind: "none" });
});

test("runtime PvP targeting follows an opted-in target's latest authoritative move", () => {
  const harness = inputRuntimeHarness();
  const scene = new Scene();
  const remotePlayers = new RemotePlayersRenderer(scene);
  const oldPose = {
    x: harness.origin.x,
    y: harness.origin.y - 0.9,
    z: harness.origin.z + 2.42,
    yaw: 0,
    pitch: 0,
  };
  const latestPose = {
    x: harness.origin.x + 2.42,
    y: harness.origin.y - 0.9,
    z: harness.origin.z,
    yaw: -Math.PI / 2,
    pitch: 0,
  };
  remotePlayers.update([
    remotePlayer(TARGET_PLAYER_ID, oldPose, { pvpEnabled: true }),
  ], SELF_PLAYER_ID, 0);
  remotePlayers.render(0);
  remotePlayers.update([
    remotePlayer(TARGET_PLAYER_ID, latestPose, {
      stateSeq: 2,
      pvpEnabled: true,
      updatedAtMs: 1_000,
    }),
  ], SELF_PLAYER_ID, 1_000);
  harness.runtime.remotePlayers = remotePlayers;

  const resolvePrimaryCombatTarget = (GameRuntime.prototype as unknown as {
    resolvePrimaryCombatTarget(
      this: typeof harness.runtime,
      direction: Vec3,
      nowMs: number,
    ): { kind: CombatFeedback["target"]; playerId?: string };
  }).resolvePrimaryCombatTarget;

  assert.deepEqual(
    resolvePrimaryCombatTarget.call(harness.runtime, { x: 1, y: 0, z: 0 }, 1_000),
    { kind: "pvp", playerId: TARGET_PLAYER_ID },
  );
  assert.deepEqual(remotePlayers.snapshots(1_000)[0]?.pose, latestPose);

  remotePlayers.dispose();
});

test("runtime enqueues only targets inside the Worker's feet-to-feet range boundary", () => {
  const exact = inputRuntimeHarness();
  const beyond = inputRuntimeHarness();
  exact.core.player.position.x = 20;
  exact.target.pose.x = 16.8;
  exact.target.pose.y = exact.core.player.position.y;
  exact.target.pose.z = exact.core.player.position.z;
  beyond.core.player.position.x = 20;
  beyond.target.pose.x = 16.799_999;
  beyond.target.pose.y = beyond.core.player.position.y;
  beyond.target.pose.z = beyond.core.player.position.z;
  const setExactInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof exact.runtime,
    input: Partial<InputState>,
  ) => void;
  const setBeyondInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof beyond.runtime,
    input: Partial<InputState>,
  ) => void;

  setExactInput.call(exact.runtime, {
    primary: true,
    lookDirection: { x: -1, y: 0, z: 0 },
  });
  setBeyondInput.call(beyond.runtime, {
    primary: true,
    lookDirection: { x: -1, y: 0, z: 0 },
  });

  assert.deepEqual(exact.enqueueCalls, [TARGET_PLAYER_ID]);
  assert.equal(exact.forwarded.at(-1)?.primary, false);
  assert.deepEqual(beyond.enqueueCalls, []);
  assert.equal(beyond.forwarded.at(-1)?.primary, true);
});

test("a successful PvP enqueue consumes one held primary press and reset paths allow the next", () => {
  const { runtime, forwarded, enqueueCalls } = inputRuntimeHarness();
  const setInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof runtime,
    input: Partial<InputState>,
  ) => void;

  setInput.call(runtime, { primary: true, lookDirection: { x: 1, y: 0, z: 0 } });
  assert.deepEqual(enqueueCalls, [TARGET_PLAYER_ID]);
  assert.equal(forwarded.at(-1)?.primary, false);
  assert.equal(runtime.rawPrimaryDown, true);
  assert.equal(runtime.consumedPrimaryPress, true);

  setInput.call(runtime, { primary: true });
  assert.deepEqual(enqueueCalls, [TARGET_PLAYER_ID]);
  assert.equal(forwarded.at(-1)?.primary, false);

  setInput.call(runtime, { primary: false });
  assert.equal(runtime.rawPrimaryDown, false);
  assert.equal(runtime.consumedPrimaryPress, false);
  setInput.call(runtime, { primary: true });
  assert.equal(enqueueCalls.length, 2);

  assert.equal(GameRuntime.prototype.pause.call(runtime), true);
  assert.equal(runtime.rawPrimaryDown, false);
  assert.equal(runtime.consumedPrimaryPress, false);
  assert.equal(forwarded.at(-1)?.primary, false);
});

test("enqueue failure forwards local primary while held repeats do not enqueue again", () => {
  const { runtime, forwarded, enqueueCalls } = inputRuntimeHarness({ enqueue: () => null });
  const setInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof runtime,
    input: Partial<InputState>,
  ) => void;

  setInput.call(runtime, { primary: true, lookDirection: { x: 1, y: 0, z: 0 } });
  assert.equal(forwarded.at(-1)?.primary, true);
  assert.equal(runtime.consumedPrimaryPress, false);
  setInput.call(runtime, { primary: true });
  assert.equal(forwarded.at(-1)?.primary, true);
  assert.equal(enqueueCalls.length, 1);
});

test("paused input never initiates a PvP attack even though paused players can be damaged", () => {
  const { runtime, core, enqueueCalls } = inputRuntimeHarness();
  assert.equal(core.pause(), true);
  const setInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof runtime,
    input: Partial<InputState>,
  ) => void;

  setInput.call(runtime, { primary: true, lookDirection: { x: 1, y: 0, z: 0 } });

  assert.deepEqual(enqueueCalls, []);
  assert.equal(runtime.consumedPrimaryPress, false);
});

test("pointer input uses the current look while touch can replace it on the same primary edge", () => {
  const pointer = inputRuntimeHarness();
  pointer.runtime.inputMode = "pointer-lock";
  const pointerSetInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof pointer.runtime,
    input: Partial<InputState>,
  ) => void;
  pointerSetInput.call(pointer.runtime, { lookDirection: { x: 1, y: 0, z: 0 } });
  pointerSetInput.call(pointer.runtime, { primary: true });
  assert.deepEqual(pointer.enqueueCalls, [TARGET_PLAYER_ID]);

  const touch = inputRuntimeHarness();
  const touchSetInput = GameRuntime.prototype.setInput as unknown as (
    this: typeof touch.runtime,
    input: Partial<InputState>,
  ) => void;
  touchSetInput.call(touch.runtime, {
    primary: true,
    lookDirection: { x: 1, y: 0, z: 0 },
  });
  assert.deepEqual(touch.enqueueCalls, [TARGET_PLAYER_ID]);
});

function runtimeCreature(overrides: Partial<CreatureSnapshot> = {}): CreatureSnapshot {
  return {
    id: 17,
    position: { x: 4, y: 5, z: 6 },
    health: 4,
    flash: 0.1,
    state: "windup",
    yaw: 1.25,
    animationPhase: 0.4,
    ...overrides,
  };
}

test("runtime maps Gloam snapshots onto named, animated, light-free shared models", () => {
  const creatureRoot = new Group();
  const gloamFactory = new GloamModelFactory();
  const creatureVisuals = new Map<number, { model: GloamModel }>();
  let snapshots: CreatureSnapshot[] = [runtimeCreature()];
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    core: { creatureSnapshot: () => snapshots },
    creatureRoot,
    gloamFactory,
    creatureVisuals,
  });
  const syncCreatures = (GameRuntime.prototype as unknown as {
    syncCreatures(this: typeof runtime, dt: number): void;
  }).syncCreatures;

  syncCreatures.call(runtime, 0.1);

  const model = creatureVisuals.get(17)?.model;
  assert.ok(model);
  assert.equal(model.root.parent, creatureRoot);
  assert.deepEqual(model.root.position.toArray(), [4, 5, 6]);
  assert.equal(model.root.rotation.y, 1.25);
  assert.equal(model.root.rotation.x, -0.08);
  assert.equal(model.parts.hurtGlow.visible, true);
  assert.ok(model.root.getObjectByName("gloam-body"));
  assert.ok(model.root.getObjectByName("gloam-eye"));
  assert.ok(model.root.getObjectByName("gloam-left-claw"));
  assert.ok(model.root.getObjectByName("gloam-middle-tendril"));
  let lights = 0;
  model.root.traverse((object) => {
    if (object instanceof Light) lights += 1;
  });
  assert.equal(lights, 0);

  snapshots = [runtimeCreature({ state: "stagger", animationPhase: 0.25, flash: 0 })];
  syncCreatures.call(runtime, 0.05);
  assert.notEqual(model.root.rotation.z, 0);
  assert.equal(model.parts.hurtGlow.visible, false);

  snapshots = [];
  syncCreatures.call(runtime, 0.05);
  assert.equal(model.root.parent, null);
  assert.equal(creatureVisuals.size, 0);
  assert.doesNotThrow(() => gloamFactory.create());
  gloamFactory.dispose();
});

test("runtime mounts the first-person rig under a scene-owned camera", () => {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const firstPersonRig = new FirstPersonRig();
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    scene,
    camera,
    firstPersonRig,
  });
  const mountFirstPersonRig = (GameRuntime.prototype as unknown as {
    mountFirstPersonRig(this: typeof runtime): void;
  }).mountFirstPersonRig;

  mountFirstPersonRig.call(runtime);

  assert.equal(camera.parent, scene);
  assert.equal(firstPersonRig.root.parent, camera);
  assert.equal(scene.getObjectByName("first-person-rig"), firstPersonRig.root);
  firstPersonRig.dispose();
});

test("runtime caches held-item silhouettes while updating the rig every frame", () => {
  const firstPersonRig = new FirstPersonRig();
  const setItems: Array<string | null> = [];
  const updates: number[] = [];
  const originalSetItem = firstPersonRig.setItem.bind(firstPersonRig);
  const originalUpdate = firstPersonRig.update.bind(firstPersonRig);
  firstPersonRig.setItem = (item) => {
    setItems.push(item);
    originalSetItem(item);
  };
  firstPersonRig.update = (dt) => {
    updates.push(dt);
    originalUpdate(dt);
  };
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    firstPersonRig,
    selectedFirstPersonItem: undefined,
  });
  const syncFirstPerson = (GameRuntime.prototype as unknown as {
    syncFirstPerson(
      this: typeof runtime,
      snapshot: Pick<GameRuntimeSnapshot, "hotbar" | "selectedSlot">,
      dt: number,
    ): void;
  }).syncFirstPerson;
  const hotbar: InventorySlot[] = [
    { item: "stone", count: 1 },
    { item: "stone_pick", count: 1, durability: 12 },
    ...Array.from({ length: 6 }, () => null),
  ];

  syncFirstPerson.call(runtime, { hotbar, selectedSlot: 0 }, 0.1);
  syncFirstPerson.call(runtime, { hotbar, selectedSlot: 0 }, 0.2);
  syncFirstPerson.call(runtime, { hotbar, selectedSlot: 1 }, 0.3);
  syncFirstPerson.call(runtime, { hotbar: Array.from({ length: 8 }, () => null), selectedSlot: 1 }, 0.4);

  assert.deepEqual(setItems, ["stone", "stone_pick", null]);
  assert.deepEqual(updates, [0.1, 0.2, 0.3, 0.4]);
  assert.equal(firstPersonRig.parts.heldItem.visible, false);
  firstPersonRig.dispose();
});

test("raw playing primary edges swing once for local, Gloam, PvP, and enqueue fallback attempts", () => {
  const local = inputRuntimeHarness({ online: false });
  const gloam = inputRuntimeHarness({ online: false });
  gloam.core.creatureSnapshot = () => [runtimeCreature({
    position: {
      x: gloam.origin.x + 2,
      y: gloam.origin.y - 0.5,
      z: gloam.origin.z,
    },
  })];
  const pvp = inputRuntimeHarness();
  const fallback = inputRuntimeHarness({ enqueue: () => null });
  const paused = inputRuntimeHarness();
  paused.core.pause();
  const cases = [local, gloam, pvp, fallback];

  for (const candidate of cases) {
    GameRuntime.prototype.setInput.call(candidate.runtime, {
      primary: true,
      lookDirection: { x: 1, y: 0, z: 0 },
    });
    GameRuntime.prototype.setInput.call(candidate.runtime, { primary: true });
    assert.deepEqual(candidate.swingCalls, ["swing"]);
  }
  GameRuntime.prototype.setInput.call(paused.runtime, {
    primary: true,
    lookDirection: { x: 1, y: 0, z: 0 },
  });
  assert.deepEqual(paused.swingCalls, []);

  GameRuntime.prototype.setInput.call(local.runtime, { primary: false });
  GameRuntime.prototype.setInput.call(local.runtime, { primary: true });
  assert.deepEqual(local.swingCalls, ["swing", "swing"]);
});

test("constructor rollback and normal teardown dispose both model owners exactly once", async () => {
  const originalFactoryDispose = GloamModelFactory.prototype.dispose;
  const originalRigDispose = FirstPersonRig.prototype.dispose;
  let rollbackFactoryDisposals = 0;
  let rollbackRigDisposals = 0;
  GloamModelFactory.prototype.dispose = function disposeFactoryForRollback() {
    rollbackFactoryDisposals += 1;
    originalFactoryDispose.call(this);
  };
  FirstPersonRig.prototype.dispose = function disposeRigForRollback() {
    rollbackRigDisposals += 1;
    originalRigDispose.call(this);
  };
  try {
    assert.throws(() => new GameRuntime({} as HTMLCanvasElement, {
      seed: 9,
      save: null,
      onSaveError: () => undefined,
    }));
  } finally {
    GloamModelFactory.prototype.dispose = originalFactoryDispose;
    FirstPersonRig.prototype.dispose = originalRigDispose;
  }
  assert.equal(rollbackFactoryDisposals, 1);
  assert.equal(rollbackRigDisposals, 1);

  const gloamFactory = new GloamModelFactory();
  const firstPersonRig = new FirstPersonRig();
  let factoryDisposals = 0;
  let rigDisposals = 0;
  const disposeFactory = gloamFactory.dispose.bind(gloamFactory);
  const disposeRig = firstPersonRig.dispose.bind(firstPersonRig);
  gloamFactory.dispose = () => {
    factoryDisposals += 1;
    disposeFactory();
  };
  firstPersonRig.dispose = () => {
    rigDisposals += 1;
    disposeRig();
  };
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  scene.add(camera);
  camera.add(firstPersonRig.root);
  const runtime = Object.assign(Object.create(GameRuntime.prototype), {
    disposed: false,
    disposePromise: null,
    core: {
      cancelPendingWorldAction: () => null,
    },
    options: {},
    multiplayerAdapter: null,
    animationFrame: null,
    autosaveTimer: null,
    queueSave: () => Promise.resolve(),
    audio: { close: () => Promise.resolve() },
    controls: null,
    unsubscribeCore: () => undefined,
    listeners: new Set(),
    chunks: { dispose: () => undefined },
    environment: { dispose: () => undefined },
    remotePlayers: { dispose: () => undefined },
    scene,
    camera,
    creatureRoot: new Group(),
    creatureVisuals: new Map(),
    gloamFactory,
    firstPersonRig,
    renderer: { dispose: () => undefined },
    detachListeners: () => undefined,
    stopRuntimeLoop: () => undefined,
  });

  const firstDispose = GameRuntime.prototype.dispose.call(runtime);
  const secondDispose = GameRuntime.prototype.dispose.call(runtime);
  assert.equal(firstDispose, secondDispose);
  await firstDispose;

  assert.equal(factoryDisposals, 1);
  assert.equal(rigDisposals, 1);
  assert.equal(firstPersonRig.root.parent, null);
});

test("rejected optimistic break restores its canonical block and full inventory", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone_pick", count: 1, durability: 2 };
  inventory[5] = { item: "amber", count: 3 };
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  for (let index = 0; index < inventory.length; index += 1) {
    const slot = inventory[index];
    core.inventory.slots[index] = slot ? { ...slot } : null;
  }
  const eye = core.player.eyePosition;
  const target = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) - 2 };
  const blockedTarget = { ...target, z: target.z - 1 };
  core.world.setBlock(target.x, target.y, target.z, BLOCK.STONE);
  core.world.setBlock(blockedTarget.x, blockedTarget.y, blockedTarget.z, BLOCK.DIRT);
  const before = core.createSave(1).player.inventory;
  core.setInput({ primary: true, lookDirection: { x: 0, y: 0, z: -1 } });

  for (let frame = 0; frame < 24; frame += 1) core.step(1 / 60);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, "break");
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  assert.notDeepEqual(core.inventory.snapshot(), before);

  for (let frame = 0; frame < 90; frame += 1) core.step(1 / 60);
  assert.equal(actions.length, 1);
  assert.equal(core.world.getBlock(blockedTarget.x, blockedTarget.y, blockedTarget.z), BLOCK.DIRT);

  core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    x: target.x,
    y: target.y,
    z: target.z,
    block: BLOCK.DIRT,
  });

  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.deepEqual(core.createSave(3).player.inventory, before);
});

test("accepted optimistic action keeps the local mutation and reward", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  const eye = core.player.eyePosition;
  const target = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) - 2 };
  core.world.setBlock(target.x, target.y, target.z, BLOCK.DIRT);
  core.setInput({ primary: true, lookDirection: { x: 0, y: 0, z: -1 } });

  for (let frame = 0; frame < 34; frame += 1) core.step(1 / 60);
  const rewarded = core.inventory.snapshot();
  assert.equal(actions.length, 1);

  core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId });

  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.AIR);
  assert.deepEqual(core.createSave(2).player.inventory, rewarded);
});

test("queued saves keep confirmed inventory during an optimistic break and use the reward after acceptance", async () => {
  const actions: WorldAction[] = [];
  const queued: GameSaveV1[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  const before = core.inventory.snapshot();
  beginOptimisticBreak(core, actions);
  const provisional = core.inventory.snapshot();
  const runtime = {
    core,
    options: { multiplayerClient: {}, onSaveError: () => undefined },
    saveChain: Promise.resolve(),
    saveStore: {
      save: async (save: GameSaveV1) => {
        queued.push(save);
      },
    },
  };
  const queueSave = (GameRuntime.prototype as unknown as {
    queueSave(this: typeof runtime): Promise<void>;
  }).queueSave;

  assert.notDeepEqual(provisional, before);
  await queueSave.call(runtime);
  assert.deepEqual(queued[0]?.player.inventory, before);

  core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId });
  await queueSave.call(runtime);
  assert.deepEqual(queued[1]?.player.inventory, provisional);
});

test("createSave keeps confirmed inventory during an optimistic placement and follows current state after rejection", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "stone", count: 2 };
  const before = core.inventory.snapshot();
  const placement = beginOptimisticPlacement(core, actions);

  assert.equal(core.inventory.count("stone"), 1);
  assert.deepEqual(core.createSave(1).player.inventory, before);

  core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    ...placement,
    block: BLOCK.AIR,
  });
  assert.equal(core.inventory.remove("stone", 1), true);
  assert.deepEqual(core.createSave(2).player.inventory, core.inventory.snapshot());
  assert.equal(core.createSave(3).player.inventory[0]?.count, 1);
});

test("pending optimistic action blocks crafting so rejection cannot erase a later craft", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "log", count: 4 };
  beginOptimisticBreak(core, actions);

  assert.equal(core.craft("workbench"), false);
  assert.equal(core.inventory.count("log"), 4);
  assert.equal(core.inventory.count("workbench"), 0);
});

test("pending optimistic action blocks eating so rejection cannot erase survival changes", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "redberry", count: 1 };
  core.survival.hunger = 5;
  beginOptimisticBreak(core, actions);
  core.setInput({ primary: false, secondary: true });

  core.step(1 / 60);

  assert.equal(core.survival.hunger, 5);
  assert.equal(core.inventory.count("redberry"), 1);
});

test("pending optimistic action blocks decoration harvesting", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  beginOptimisticBreak(core, actions);
  core.setInput({ primary: false });
  core.step(1 / 60);

  let harvests = 0;
  core.creatures.snapshot = () => [];
  core.interaction.decorationCandidate = () => ({
    kind: "decoration",
    key: "pending-redberry",
    distance: 0.1,
  });
  core.interaction.harvestDecoration = () => {
    harvests += 1;
    core.inventory.add("redberry", 2);
    return true;
  };
  core.setInput({ primary: true });

  core.step(1 / 60);

  assert.equal(harvests, 0);
  assert.equal(core.inventory.count("redberry"), 0);
});

test("creature drops wait for an optimistic rejection rollback and then survive it", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  const target = beginOptimisticBreak(core, actions);
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return { playerDamage: 0, drops: [{ item: "amber", position: { ...core.player.position } }] };
  };
  core.setInput({ primary: false });

  core.step(1 / 60);
  assert.equal(core.inventory.count("amber"), 0);

  core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    ...target,
    block: BLOCK.DIRT,
  });

  assert.equal(core.inventory.count("amber"), 1);
  assert.equal(core.inventory.count("dirt"), 0);
});

test("creature drops flush after an optimistic action is accepted", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  beginOptimisticBreak(core, actions);
  core.creatures.tick = () => ({
    playerDamage: 0,
    drops: [{ item: "amber", position: { ...core.player.position } }],
  });
  core.setInput({ primary: false });

  core.step(1 / 60);
  assert.equal(core.inventory.count("amber"), 0);

  core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId });

  assert.equal(core.inventory.count("amber"), 1);
  assert.equal(core.inventory.count("dirt"), 1);
});

test("a deferred creature drop survives an accepted action while full and enters exactly once after space opens", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "stone", count: 2 };
  for (let index = 1; index < core.inventory.slots.length; index += 1) {
    core.inventory.slots[index] = { item: "log", count: 64 };
  }
  beginOptimisticPlacement(core, actions);
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return { playerDamage: 0, drops: [{ item: "amber", position: { ...core.player.position } }] };
  };
  core.setInput({ secondary: false });
  core.step(1 / 60);

  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), true);
  assert.equal(core.inventory.count("amber"), 0);
  core.consumeEffects();

  core.inventory.slots[23] = null;
  core.step(1 / 60);
  core.step(1 / 60);

  assert.equal(core.inventory.count("amber"), 1);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 1);
});

test("a deferred creature drop survives a rejected action while full and enters exactly once after space opens", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "dirt", count: 63 };
  for (let index = 1; index < core.inventory.slots.length; index += 1) {
    core.inventory.slots[index] = { item: "log", count: 64 };
  }
  const target = beginOptimisticBreak(core, actions);
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return { playerDamage: 0, drops: [{ item: "amber", position: { ...core.player.position } }] };
  };
  core.setInput({ primary: false });
  core.step(1 / 60);

  assert.equal(core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    ...target,
    block: BLOCK.DIRT,
  }), true);
  assert.equal(core.inventory.count("amber"), 0);
  core.consumeEffects();

  core.inventory.slots[23] = null;
  core.step(1 / 60);
  core.step(1 / 60);

  assert.equal(core.inventory.count("amber"), 1);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 1);
});

test("an immediate creature drop rejected by a full inventory is not retried later", () => {
  const core = createRuntimeCore({ seed: 9 });
  for (let index = 0; index < core.inventory.slots.length; index += 1) {
    core.inventory.slots[index] = { item: "log", count: 64 };
  }
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return { playerDamage: 0, drops: [{ item: "amber", position: { ...core.player.position } }] };
  };

  core.step(1 / 60);
  core.inventory.slots[23] = null;
  core.step(1 / 60);

  assert.equal(core.inventory.count("amber"), 0);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 0);
});

test("lethal damage discards a deferred drop while rolling back a full-inventory placement", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
    onWorldActionAbandoned: (actionId: string) => abandoned.push(actionId),
  });
  core.inventory.slots[0] = { item: "stone", count: 2 };
  for (let index = 1; index < core.inventory.slots.length; index += 1) {
    core.inventory.slots[index] = { item: "log", count: index === 23 ? 1 : 64 };
  }
  const placement = beginOptimisticPlacement(core, actions);
  assert.ok(core.inventory.slots.every((slot) => slot !== null));
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return {
      playerDamage: core.survival.health,
      drops: [{ item: "amber", position: { ...core.player.position } }],
    };
  };
  core.setInput({ secondary: false });

  core.step(1 / 60);

  assert.equal(core.getSnapshot().phase, "dead");
  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.world.getBlock(placement.x, placement.y, placement.z), BLOCK.AIR);
  assert.equal(core.inventory.count("stone"), 1);
  assert.equal(core.inventory.slots[23], null);
  assert.equal(core.inventory.count("amber"), 0);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 0);
  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), false);

  core.resume();
  core.step(1 / 60);

  assert.equal(core.inventory.count("amber"), 0);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 0);
});

test("lethal damage discards a deferred drop while rolling back a full-inventory break", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
    onWorldActionAbandoned: (actionId: string) => abandoned.push(actionId),
  });
  core.inventory.slots[0] = { item: "dirt", count: 63 };
  for (let index = 1; index < core.inventory.slots.length; index += 1) {
    core.inventory.slots[index] = { item: "log", count: index === 23 ? 1 : 64 };
  }
  const target = beginOptimisticBreak(core, actions);
  assert.ok(core.inventory.slots.every((slot) => slot !== null));
  let emitted = false;
  core.creatures.tick = () => {
    if (emitted) return { playerDamage: 0, drops: [] };
    emitted = true;
    return {
      playerDamage: core.survival.health,
      drops: [{ item: "amber", position: { ...core.player.position } }],
    };
  };
  core.setInput({ primary: false });

  core.step(1 / 60);

  assert.equal(core.getSnapshot().phase, "dead");
  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.equal(core.inventory.count("dirt"), 31);
  assert.equal(core.inventory.slots[23], null);
  assert.equal(core.inventory.count("amber"), 0);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 0);
  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), false);

  core.resume();
  core.step(1 / 60);

  assert.equal(core.inventory.count("amber"), 0);
  assert.equal(core.consumeEffects().filter((effect) => effect === "pickup").length, 0);
});

test("death abandons and rolls back a pending action before normal inventory drops", () => {
  const actions: WorldAction[] = [];
  const abandoned: string[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
    onWorldActionAbandoned: (actionId: string) => abandoned.push(actionId),
  });
  core.inventory.slots[0] = { item: "log", count: 4 };
  const target = beginOptimisticBreak(core, actions);
  core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;

  core.step(1 / 60);

  assert.deepEqual(abandoned, [actions[0]!.actionId]);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.equal(core.inventory.count("log"), 2);
  assert.equal(core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    ...target,
    block: BLOCK.DIRT,
  }), false);
  assert.equal(core.inventory.count("log"), 2);
});

test("runtime disposal cancellation returns the abandoned id and saves rolled-back state", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "log", count: 4 };
  const target = beginOptimisticBreak(core, actions);

  const abandonedActionId = core.cancelPendingWorldAction();
  const save = core.createSave(1, false);

  assert.equal(abandonedActionId, actions[0]!.actionId);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), BLOCK.DIRT);
  assert.deepEqual(save.player.inventory[0], { item: "log", count: 4 });
  assert.equal(core.inventory.count("dirt"), 0);
});

test("accepted optimistic placement keeps the consumed item and placed block", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "stone", count: 2 };
  const placement = beginOptimisticPlacement(core, actions);

  assert.equal(actions[0]!.kind, "place");
  assert.equal(actions[0]!.expectedBlock, BLOCK.AIR);
  assert.equal(actions[0]!.block, BLOCK.STONE);
  assert.equal(core.inventory.count("stone"), 1);
  assert.equal(core.world.getBlock(placement.x, placement.y, placement.z), BLOCK.STONE);

  assert.equal(core.resolveWorldAction({ accepted: true, actionId: actions[0]!.actionId }), true);
  assert.equal(core.inventory.count("stone"), 1);
  assert.equal(core.world.getBlock(placement.x, placement.y, placement.z), BLOCK.STONE);
});

test("rejected optimistic placement restores the consumed item and canonical block", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "stone", count: 2 };
  const placement = beginOptimisticPlacement(core, actions);

  assert.equal(core.resolveWorldAction({
    accepted: false,
    actionId: actions[0]!.actionId,
    ...placement,
    block: BLOCK.LOG,
  }), true);

  assert.equal(core.inventory.count("stone"), 2);
  assert.equal(core.world.getBlock(placement.x, placement.y, placement.z), BLOCK.LOG);
});

test("runtime advances fixed simulation time and publishes bounded HUD snapshots", () => {
  const core = createRuntimeCore({ seed: 9 });
  const started = core.getSnapshot().timeOfDay;
  let updates = 0;
  core.subscribe(() => updates++);

  for (let index = 0; index < 120; index += 1) core.step(1 / 60);

  assert.ok(core.getSnapshot().timeOfDay > started);
  assert.ok(updates >= 1 && updates <= 12);
});

test("runtime snapshots expose all 24 inventory slots for the crafting panel", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[23] = { item: "amber", count: 3 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, inventory },
    }),
  });

  const snapshot = core.getSnapshot();
  assert.equal(snapshot.inventory.length, 24);
  assert.deepEqual(snapshot.inventory[23], { item: "amber", count: 3 });
  assert.notEqual(snapshot.inventory, inventory);
});

test("runtime slot moves swap with the selected hotbar slot and publish only real changes", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.inventory.slots[0] = { item: "stone_pick", count: 1, durability: 37.5 };
  core.inventory.slots[23] = { item: "planks", count: 41 };
  let updates = 0;
  core.subscribe(() => updates += 1);

  assert.equal(core.moveInventorySlot(23), true);
  assert.deepEqual(core.getSnapshot().inventory[0], { item: "planks", count: 41 });
  assert.deepEqual(core.getSnapshot().inventory[23], { item: "stone_pick", count: 1, durability: 37.5 });
  assert.equal(updates, 1);
  assert.equal(core.moveInventorySlot(0), false);
  assert.equal(core.moveInventorySlot(-1), false);
  assert.equal(core.moveInventorySlot(24), false);
  assert.equal(updates, 1);
});

test("pending optimistic actions block inventory slot moves", () => {
  const actions: WorldAction[] = [];
  const core = createRuntimeCore({
    seed: 9,
    onWorldAction: (action: WorldAction) => actions.push(action),
  });
  core.inventory.slots[0] = { item: "planks", count: 4 };
  core.inventory.slots[23] = { item: "stick", count: 2 };
  beginOptimisticBreak(core, actions);
  const before = core.inventory.snapshot();
  let updates = 0;
  core.subscribe(() => updates += 1);

  assert.equal(core.moveInventorySlot(23), false);
  assert.deepEqual(core.inventory.snapshot(), before);
  assert.equal(updates, 0);
});

test("runtime restores and clones harvested decoration keys in local saves", () => {
  const key = "redberry:4:5:6";
  const core = createRuntimeCore({ seed: 9, save: savedGame({ harvestedDecorations: [key] }) });

  assert.equal(core.isDecorationHarvested(key), true);
  const save = core.createSave(2);
  assert.deepEqual(save.harvestedDecorations, [key]);
  save.harvestedDecorations?.push("redberry:7:8:9");
  assert.equal(core.isDecorationHarvested("redberry:7:8:9"), false);
});

test("pause freezes simulation and resume restarts it", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.step(1 / 60);
  assert.equal(core.pause(), true);
  assert.equal(core.pause(), false);
  const stopped = core.getSnapshot().timeOfDay;

  core.step(1);
  assert.equal(core.getSnapshot().phase, "paused");
  assert.equal(core.getSnapshot().timeOfDay, stopped);

  core.resume();
  core.step(1 / 60);
  assert.equal(core.getSnapshot().phase, "playing");
  assert.ok(core.getSnapshot().timeOfDay > stopped);
});

test("playing-to-paused transition clears input, unlocks, and queues exactly one save", () => {
  const transitions: string[] = [];
  let playing = true;
  const actions = {
    clearInput: () => transitions.push("clear"),
    pause: () => {
      transitions.push("pause");
      if (!playing) return false;
      playing = false;
      return true;
    },
    unlockPointer: () => transitions.push("unlock"),
    queueSave: () => transitions.push("save"),
  };

  assert.equal(applyRuntimePauseTransition(actions), true);
  assert.equal(applyRuntimePauseTransition(actions), false);
  assert.deepEqual(transitions, [
    "clear",
    "pause",
    "unlock",
    "save",
    "clear",
    "pause",
  ]);
});

test("page hide saves a paused craft snapshot without duplicating the playing transition save", () => {
  let phase: "playing" | "paused" | "dead" = "playing";
  let snapshotVersion = 0;
  const saves: number[] = [];
  const actions = {
    pause: () => {
      if (phase !== "playing") return false;
      phase = "paused";
      saves.push(snapshotVersion);
      return true;
    },
    queueSave: () => saves.push(snapshotVersion),
  };

  persistHiddenRuntime(actions);
  assert.deepEqual(saves, [0]);

  snapshotVersion += 1; // A paused inventory craft mutates the latest snapshot.
  persistHiddenRuntime(actions);
  assert.deepEqual(saves, [0, 1]);

  phase = "dead";
  snapshotVersion += 1;
  persistHiddenRuntime(actions);
  assert.deepEqual(saves, [0, 1, 2]);
});

test("idle and secondary-only ticks skip creature and decoration target scans", () => {
  const core = createRuntimeCore({ seed: 9 });
  const originalCreatures = core.creatures.snapshot.bind(core.creatures);
  const originalDecoration = core.interaction.decorationCandidate.bind(core.interaction);
  let creatureScans = 0;
  let decorationScans = 0;
  core.creatures.snapshot = () => {
    creatureScans += 1;
    return originalCreatures();
  };
  core.interaction.decorationCandidate = (...args) => {
    decorationScans += 1;
    return originalDecoration(...args);
  };

  core.step(1 / 60);
  core.setInput({ secondary: true });
  core.step(1 / 60);
  assert.deepEqual({ creatureScans, decorationScans }, { creatureScans: 0, decorationScans: 0 });

  core.setInput({ secondary: false, primary: true });
  core.step(1 / 60);
  assert.deepEqual({ creatureScans, decorationScans }, { creatureScans: 1, decorationScans: 1 });
});

test("frame failure enters error once, clears input, never reschedules, and contains callback throws", () => {
  const core = createRuntimeCore({ seed: 9 });
  const transitions: string[] = [];
  let notifications = 0;
  const actions = {
    advance: () => {
      transitions.push("advance");
      throw new Error("renderer failed");
    },
    schedule: () => transitions.push("schedule"),
    fail: () => core.fail(),
    stop: () => transitions.push("stop"),
    clearInput: () => transitions.push("clear"),
    beginTeardown: () => transitions.push("teardown"),
    notify: () => {
      notifications += 1;
      throw new Error("UI callback failed");
    },
  };

  assert.doesNotThrow(() => runGuardedRuntimeFrame(actions));
  assert.equal(core.getSnapshot().phase, "error");
  assert.equal(notifications, 1);
  assert.deepEqual(transitions, ["advance", "stop", "clear", "teardown"]);

  assert.doesNotThrow(() => runGuardedRuntimeFrame(actions));
  assert.equal(notifications, 1);
  assert.equal(transitions.includes("schedule"), false);
});

test("subscriber exceptions are isolated for core publication and browser-runtime fanout", () => {
  const core = createRuntimeCore({ seed: 9 });
  const transitions: string[] = [];
  core.subscribe(() => {
    transitions.push("core:throw");
    throw new Error("broken core subscriber");
  });
  core.subscribe(() => transitions.push("core:later"));

  assert.doesNotThrow(() => core.pause());
  assert.deepEqual(transitions, ["core:throw", "core:later"]);

  transitions.length = 0;
  assert.doesNotThrow(() => notifyRuntimeListeners([
    () => {
      transitions.push("runtime:throw");
      throw new Error("broken runtime subscriber");
    },
    () => transitions.push("runtime:later"),
  ]));
  assert.deepEqual(transitions, ["runtime:throw", "runtime:later"]);
});

test("a throwing fail action still tears down and notifies exactly once", () => {
  const transitions: string[] = [];
  let failCalls = 0;
  let notifications = 0;
  const actions = {
    advance: () => {
      throw new Error("frame failed");
    },
    schedule: () => transitions.push("schedule"),
    fail: () => {
      failCalls += 1;
      if (failCalls === 1) throw new Error("error-phase subscriber failed");
      return false;
    },
    stop: () => transitions.push("stop"),
    clearInput: () => transitions.push("clear"),
    beginTeardown: () => transitions.push("teardown"),
    notify: () => {
      notifications += 1;
    },
  };

  runGuardedRuntimeFrame(actions);
  runGuardedRuntimeFrame(actions);

  assert.deepEqual(transitions, ["stop", "clear", "teardown", "stop", "clear"]);
  assert.equal(notifications, 1);
});

test("teardown starts save and audio before synchronously releasing every resource", async () => {
  const transitions: string[] = [];
  let finishSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  let settled = false;

  const teardown = beginRuntimeTeardown({
    startSave: () => {
      transitions.push("save:start");
      return pendingSave;
    },
    startAudioClose: () => {
      transitions.push("audio:start");
      return Promise.resolve();
    },
    releases: [
      () => transitions.push("listeners:release"),
      () => {
        transitions.push("renderer:throw");
        throw new Error("cleanup failed");
      },
      () => transitions.push("context:release"),
    ],
  });
  void teardown.then(() => {
    settled = true;
  });

  assert.deepEqual(transitions, [
    "save:start",
    "audio:start",
    "listeners:release",
    "renderer:throw",
    "context:release",
  ]);
  await Promise.resolve();
  assert.equal(settled, false);
  finishSave();
  await teardown;
  assert.equal(settled, true);
});

test("the paused inventory can craft without advancing the world", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "planks", count: 4 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({
      player: { ...savedGame().player, inventory },
    }),
  });
  core.pause();
  const stopped = core.getSnapshot().timeOfDay;

  assert.equal(core.craft("workbench"), true);
  assert.equal(core.getSnapshot().timeOfDay, stopped);
  assert.deepEqual(core.getSnapshot().inventory[0], { item: "workbench", count: 1 });
  assert.equal(core.getSnapshot().message, `${itemLabel("workbench")} 제작 완료`);
});

test("runtime requires an inclusive nearby workbench for advanced recipes", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 3 };
  inventory[1] = { item: "stick", count: 2 };
  const core = createRuntimeCore({
    seed: 9,
    save: savedGame({ player: { ...savedGame().player, inventory } }),
  });
  core.player.position = { x: 20.75, y: 20.9, z: 20.25 };

  assert.equal(core.craft("stone_pick"), false);
  assert.equal(core.inventory.count("stone"), 3);
  assert.equal(core.inventory.count("stick"), 2);

  core.world.setBlock(23, 17, 23, BLOCK.WORKBENCH);
  assert.equal(core.getSnapshot().workbenchNearby, true);
  assert.equal(core.craft("stone_pick"), true);
  assert.equal(core.inventory.count("stone_pick"), 1);
});

test("time of day wraps into the normalized day range", () => {
  const core = createRuntimeCore({ seed: 9, save: savedGame({ timeOfDay: 0.99999 }) });

  core.step(1 / 60);

  assert.ok(core.getSnapshot().timeOfDay >= 0);
  assert.ok(core.getSnapshot().timeOfDay < 0.001);
});

test("fixed stepping is deterministic across render-frame partitions", () => {
  const first = createRuntimeCore({ seed: 37 });
  const second = createRuntimeCore({ seed: 37 });
  first.setInput({ forward: 1, right: 0.25, sprint: true });
  second.setInput({ forward: 1, right: 0.25, sprint: true });

  for (let index = 0; index < 60; index += 1) first.step(1 / 60);
  for (let index = 0; index < 10; index += 1) second.step(0.1);

  assert.deepEqual(first.createSave(100), second.createSave(100));
});

test("runtime input mode honors an explicit choice and otherwise follows coarse-pointer detection", () => {
  assert.equal(resolveRuntimeInputMode(undefined, false), "pointer-lock");
  assert.equal(resolveRuntimeInputMode(undefined, true), "touch");
  assert.equal(resolveRuntimeInputMode("pointer-lock", true), "pointer-lock");
  assert.equal(resolveRuntimeInputMode("touch", false), "touch");
});

test("frame look selection preserves touch look state instead of taking pointer-lock camera state", () => {
  const touch = { yaw: 1.25, lookDirection: { x: -0.8, y: 0.2, z: -0.4 } };
  const pointer = { yaw: -0.5, lookDirection: { x: 0.4, y: 0, z: -0.9 } };

  assert.deepEqual(selectRuntimeLookSource("touch", touch, pointer), touch);
  assert.deepEqual(selectRuntimeLookSource("pointer-lock", touch, pointer), pointer);
  assert.notEqual(selectRuntimeLookSource("touch", touch, pointer).lookDirection, touch.lookDirection);
});

test("touch yaw drives camera-relative core movement", () => {
  const core = createRuntimeCore({ seed: 9 });
  const before = core.createSave(1).player.position;
  core.setInput({
    forward: 1,
    yaw: Math.PI / 2,
    lookDirection: { x: -1, y: 0, z: 0 },
  });

  for (let index = 0; index < 6; index += 1) core.step(1 / 60);

  const after = core.createSave(1).player.position;
  assert.ok(after.x < before.x);
  assert.ok(Math.abs(after.z - before.z) < 1e-9);
});

test("pointer-lock errors clear input, pause, and notify the control-error boundary", () => {
  const transitions: string[] = [];
  applyRuntimeControlError({
    clearInput: () => transitions.push("clear"),
    pause: () => transitions.push("pause"),
    notify: (message) => transitions.push(`notify:${message}`),
  });

  assert.deepEqual(transitions, [
    "clear",
    "pause",
    "notify:Pointer lock was denied. Choose play to try again.",
  ]);
});

test("runtime cleanup stack removes tracked listeners once in reverse order", () => {
  const transitions: string[] = [];
  const stack = new RuntimeCleanupStack();
  stack.listen(
    () => transitions.push("attach:first"),
    () => transitions.push("detach:first"),
  );
  stack.listen(
    () => transitions.push("attach:second"),
    () => transitions.push("detach:second"),
  );

  assert.equal(stack.size, 2);
  stack.dispose();
  stack.dispose();

  assert.equal(stack.size, 0);
  assert.deepEqual(transitions, [
    "attach:first",
    "attach:second",
    "detach:second",
    "detach:first",
  ]);
});

test("sky centering follows the camera without retaining the world origin", () => {
  const sky = { x: WORLD.size / 2, y: 0, z: WORLD.size / 2 };
  const camera = { x: 92.5, y: 31.25, z: 3.5 };

  centerSkyOnCamera(sky, camera);

  assert.deepEqual(sky, camera);
});

test("death drops half of supplies, resets survival, and respawns at the seeded start", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 5 };
  inventory[1] = { item: "stone_pick", count: 1, durability: 71 };
  const safeSpawn = createRuntimeCore({ seed: 9 }).createSave(1).player.position;
  const save = savedGame({
    player: {
      position: safeSpawn,
      velocity: { x: 0, y: 0, z: 0 },
      health: 1,
      hunger: 0,
      selectedSlot: 0,
      inventory,
    },
  });
  const core = createRuntimeCore({ seed: 9, save });

  for (let index = 0; index < 361; index += 1) core.step(1 / 60);

  const snapshot = core.getSnapshot();
  const respawned = core.createSave(100);
  assert.equal(snapshot.phase, "dead");
  assert.equal(snapshot.health, 10);
  assert.equal(snapshot.hunger, 10);
  assert.equal(snapshot.message, "기력이 다했습니다. 물자의 절반을 잃었습니다.");
  assert.deepEqual(snapshot.hotbar[0], { item: "stone", count: 2 });
  assert.deepEqual(snapshot.hotbar[1], { item: "stone_pick", count: 1, durability: 71 });
  assert.deepEqual(respawned.player.velocity, { x: 0, y: 0, z: 0 });
  assert.equal(respawned.player.position.x, Math.floor(WORLD.size / 2) + 0.5);
  assert.equal(respawned.player.position.z, Math.floor(WORLD.size / 2) + 0.5);
});

test("lethal Gloam contact telegraphs before reporting the danger cause in Korean", () => {
  const initial = createRuntimeCore({ seed: 9 });
  const nightSave = initial.createSave(1);
  nightSave.timeOfDay = 0.8;
  nightSave.player.health = 1;
  const core = createRuntimeCore({ seed: 9, save: nightSave });

  core.step(1 / 60);
  const gloam = core.creatureSnapshot()[0];
  assert.ok(gloam);
  core.player.position = { ...gloam.position };
  core.player.velocity = { x: 0, y: 0, z: 0 };
  core.step(1 / 60);

  assert.equal(core.getSnapshot().phase, "playing");
  assert.equal(core.getSnapshot().health, 1);
  assert.equal(core.creatureSnapshot()[0]?.state, "windup");
  for (let frame = 0; frame < 26; frame += 1) core.step(1 / 60);
  assert.equal(core.getSnapshot().phase, "playing");
  assert.equal(core.getSnapshot().health, 1);

  core.step(2 / 60);
  assert.equal(core.getSnapshot().phase, "dead");
  assert.equal(core.getSnapshot().message, "글룸에게 쓰러졌습니다. 물자의 절반을 잃었습니다.");
});

function runUntilSettled(core: ReturnType<typeof createRuntimeCore>, maximumFrames = 600): void {
  for (let frame = 0; frame < maximumFrames; frame += 1) {
    core.step(1 / 60);
    if (core.getSnapshot().phase === "dead" || core.player.grounded) return;
  }
  assert.fail("player did not land or die within the frame budget");
}

test("safe falls preserve health while longer falls apply whole-block damage", () => {
  const safe = createRuntimeCore({ seed: 9 });
  const safeSurface = safe.world.surfaceY(
    Math.floor(safe.player.position.x),
    Math.floor(safe.player.position.z),
  ) + 1;
  safe.player.position.y = safeSurface + PLAYER_SAFETY.safeFallDistance;
  safe.player.velocity.y = 0;
  runUntilSettled(safe);
  assert.equal(safe.getSnapshot().health, 10);
  assert.notEqual(safe.getSnapshot().phase, "dead");

  const damaging = createRuntimeCore({ seed: 9 });
  const damagingSurface = damaging.world.surfaceY(
    Math.floor(damaging.player.position.x),
    Math.floor(damaging.player.position.z),
  ) + 1;
  damaging.player.position.y = damagingSurface + PLAYER_SAFETY.safeFallDistance + 3;
  damaging.player.velocity.y = 0;
  runUntilSettled(damaging);
  assert.equal(damaging.getSnapshot().health, 7);
  assert.equal(damaging.getSnapshot().phase, "playing");
});

test("lethal falls and the void use normal death drops and safe respawn", () => {
  for (const cause of ["fall", "void"] as const) {
    const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
    inventory[0] = { item: "stone", count: 5 };
    const core = createRuntimeCore({
      seed: 9,
      save: savedGame({
        player: {
          ...savedGame().player,
          inventory,
          health: cause === "fall" ? 2 : 10,
        },
      }),
    });

    if (cause === "fall") {
      const surface = core.world.surfaceY(
        Math.floor(core.player.position.x),
        Math.floor(core.player.position.z),
      ) + 1;
      core.player.position.y = surface + PLAYER_SAFETY.safeFallDistance + 5;
      core.player.velocity.y = 0;
      runUntilSettled(core);
    } else {
      core.player.position.y = PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon;
      core.step(1 / 60);
    }

    const snapshot = core.getSnapshot();
    const respawned = core.createSave(101);
    assert.equal(snapshot.phase, "dead");
    assert.deepEqual(snapshot.inventory[0], { item: "stone", count: 2 });
    assert.equal(respawned.player.position.x, Math.floor(WORLD.size / 2) + 0.5);
    assert.equal(respawned.player.position.z, Math.floor(WORLD.size / 2) + 0.5);
    assert.ok(snapshot.message?.includes(cause === "void" ? "공허" : "떨어"));
  }
});

test("directly supplied invalid typed saves fall back to a safe spawn", () => {
  const invalid = savedGame();
  invalid.player.position.x = 1e308;
  invalid.player.velocity.y = -1e308;

  const core = createRuntimeCore({ seed: 9, save: invalid });
  const restored = core.createSave(1);

  assert.equal(restored.player.position.x, Math.floor(WORLD.size / 2) + 0.5);
  assert.equal(restored.player.position.z, Math.floor(WORLD.size / 2) + 0.5);
  assert.deepEqual(restored.player.velocity, { x: 0, y: 0, z: 0 });
});

test("holding primary through air cancels partial mining progress", () => {
  const core = createRuntimeCore({ seed: 9 });
  const eye = core.player.eyePosition;
  const target = {
    x: Math.floor(eye.x),
    y: Math.floor(eye.y),
    z: Math.floor(eye.z) - 2,
  };
  core.world.setBlock(target.x, target.y, target.z, 3);
  core.setInput({ primary: true, lookDirection: { x: 0, y: 0, z: -1 } });
  for (let frame = 0; frame < 48; frame += 1) core.step(1 / 60);

  core.setInput({ lookDirection: { x: 0, y: 1, z: 0 } });
  core.step(1 / 60);
  core.setInput({ lookDirection: { x: 0, y: 0, z: -1 } });
  for (let frame = 0; frame < 48; frame += 1) core.step(1 / 60);

  assert.equal(core.world.getBlock(target.x, target.y, target.z), 3);
  for (let frame = 0; frame < 42; frame += 1) core.step(1 / 60);
  assert.equal(core.world.getBlock(target.x, target.y, target.z), 0);
});

test("runtime snapshots publish bounded mining progress and monotonic completion pulses", () => {
  const core = createRuntimeCore({ seed: 9 });
  const eye = core.player.eyePosition;
  const first = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) - 2 };
  core.world.setBlock(first.x, first.y, first.z, 3);
  core.setInput({ primary: true, lookDirection: { x: 0, y: 0, z: -1 } });

  for (let frame = 0; frame < 45; frame += 1) core.step(1 / 60);
  assert.ok(Math.abs(core.getSnapshot().breakProgress - 0.5) < 1e-9);
  assert.equal(core.getSnapshot().breakPulse, 0);
  for (let frame = 0; frame < 45; frame += 1) core.step(1 / 60);
  assert.equal(core.getSnapshot().breakProgress, 0);
  assert.equal(core.getSnapshot().breakPulse, 1);

  const second = { ...first, z: first.z - 1 };
  core.world.setBlock(second.x, second.y, second.z, 1);
  core.setInput({ primary: false });
  core.step(1 / 60);
  core.setInput({ primary: true });
  for (let frame = 0; frame < 27; frame += 1) core.step(1 / 60);
  assert.equal(core.getSnapshot().breakPulse, 2);
});
