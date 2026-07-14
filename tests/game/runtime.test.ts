import assert from "node:assert/strict";
import test from "node:test";
import { PLAYER_SAFETY, WORLD } from "../../app/game/config";
import {
  applyRuntimeControlError,
  applyRuntimePauseTransition,
  beginRuntimeTeardown,
  createRuntimeCore,
  GameRuntime,
  chunkOriginForPosition,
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
import type { SyncResponse, WorldAction } from "../../app/game/multiplayer/contracts";
import { BLOCK, type InventorySlot } from "../../app/game/types";
import { itemLabel } from "../../app/game/itemLabels";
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

test("runtime adapter acknowledges only action results handled by its current core", () => {
  const resolved: string[] = [];
  const runtime = {
    disposed: false,
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: "self" } }),
      },
    },
    core: {
      applySharedEdits: () => undefined,
      consumeDirtyChunks: () => [],
      resolveWorldAction: ({ actionId }: { actionId: string }) => {
        resolved.push(actionId);
        return actionId === "handled";
      },
    },
    chunks: { queueDirty: () => undefined },
    remotePlayers: { update: () => undefined },
  };
  const response: SyncResponse = {
    protocol: 1,
    serverTimeMs: 1,
    leaseUntilMs: 2,
    players: [],
    edits: [],
    revision: 0,
    acceptedActionIds: ["handled", "not-pending"],
    rejectedActions: [],
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(this: typeof runtime, response: SyncResponse): readonly string[];
  }).applyMultiplayerSync;

  const handled = applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(resolved, ["handled", "not-pending"]);
  assert.deepEqual(handled, ["handled"]);
});

test("runtime adapter queues one dirty batch after shared edits and action resolution", () => {
  const events: string[] = [];
  const dirtyBatches: Array<Array<{ x: number; z: number }>> = [];
  const runtime = {
    disposed: false,
    options: {
      multiplayerClient: {
        getSnapshot: () => ({ room: null, self: { id: "self" } }),
      },
    },
    core: {
      applySharedEdits: () => events.push("shared-edits"),
      consumeDirtyChunks: () => {
        events.push("consume-dirty");
        return [{ x: 1, z: 2 }];
      },
      resolveWorldAction: () => {
        events.push("resolve-action");
        return true;
      },
    },
    chunks: {
      queueDirty: (dirty: Array<{ x: number; z: number }>) => {
        events.push("queue-dirty");
        dirtyBatches.push(dirty);
      },
    },
    remotePlayers: { update: () => events.push("remote-players") },
  };
  const response: SyncResponse = {
    protocol: 1,
    serverTimeMs: 1,
    leaseUntilMs: 2,
    players: [],
    edits: [],
    revision: 1,
    acceptedActionIds: ["handled"],
    rejectedActions: [],
  };
  const applyMultiplayerSync = (GameRuntime.prototype as unknown as {
    applyMultiplayerSync(this: typeof runtime, response: SyncResponse): readonly string[];
  }).applyMultiplayerSync;

  applyMultiplayerSync.call(runtime, response);

  assert.deepEqual(dirtyBatches, [[{ x: 1, z: 2 }]]);
  assert.deepEqual(events, [
    "shared-edits",
    "remote-players",
    "resolve-action",
    "consume-dirty",
    "queue-dirty",
  ]);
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
