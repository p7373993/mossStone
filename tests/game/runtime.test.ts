import assert from "node:assert/strict";
import test from "node:test";
import { WORLD } from "../../app/game/config";
import { createRuntimeCore } from "../../app/game/GameRuntime";
import type { GameSaveV1 } from "../../app/game/persistence/saveSchema";
import type { InventorySlot } from "../../app/game/types";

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

test("runtime advances fixed simulation time and publishes bounded HUD snapshots", () => {
  const core = createRuntimeCore({ seed: 9 });
  const started = core.getSnapshot().timeOfDay;
  let updates = 0;
  core.subscribe(() => updates++);

  for (let index = 0; index < 120; index += 1) core.step(1 / 60);

  assert.ok(core.getSnapshot().timeOfDay > started);
  assert.ok(updates >= 1 && updates <= 12);
});

test("pause freezes simulation and resume restarts it", () => {
  const core = createRuntimeCore({ seed: 9 });
  core.step(1 / 60);
  core.pause();
  const stopped = core.getSnapshot().timeOfDay;

  core.step(1);
  assert.equal(core.getSnapshot().phase, "paused");
  assert.equal(core.getSnapshot().timeOfDay, stopped);

  core.resume();
  core.step(1 / 60);
  assert.equal(core.getSnapshot().phase, "playing");
  assert.ok(core.getSnapshot().timeOfDay > stopped);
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

test("death drops half of supplies, resets survival, and respawns at the seeded start", () => {
  const inventory: InventorySlot[] = Array.from({ length: 24 }, () => null);
  inventory[0] = { item: "stone", count: 5 };
  inventory[1] = { item: "stone_pick", count: 1, durability: 71 };
  const save = savedGame({
    player: {
      position: { x: 4.5, y: 30, z: 4.5 },
      velocity: { x: 2, y: -1, z: 3 },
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
  assert.deepEqual(snapshot.hotbar[0], { item: "stone", count: 2 });
  assert.deepEqual(snapshot.hotbar[1], { item: "stone_pick", count: 1, durability: 71 });
  assert.notDeepEqual(respawned.player.position, save.player.position);
  assert.deepEqual(respawned.player.velocity, { x: 0, y: 0, z: 0 });
  assert.equal(respawned.player.position.x, Math.floor(WORLD.size / 2) + 0.5);
  assert.equal(respawned.player.position.z, Math.floor(WORLD.size / 2) + 0.5);
});
