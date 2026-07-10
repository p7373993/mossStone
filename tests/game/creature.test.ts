import assert from "node:assert/strict";
import test from "node:test";
import { CreatureSystem } from "../../app/game/systems/CreatureSystem";
import { BLOCK } from "../../app/game/types";
import type { Vec3 } from "../../app/game/types";
import { mulberry32 } from "../../app/game/world/terrain";
import { World } from "../../app/game/world/World";

const NIGHT = 0.8;
const PLAYER: Vec3 = { x: 32, y: 1, z: 32 };

function flatWorld(size = 64): World {
  const world = World.empty(size, 8, size);
  for (let x = 0; x < size; x += 1) {
    for (let z = 0; z < size; z += 1) world.setBlock(x, 0, z, BLOCK.STONE);
  }
  return world;
}

function seededForDrop(expected: boolean): number {
  for (let seed = 0; seed < 100; seed += 1) {
    if ((mulberry32(seed)() < 0.4) === expected) return seed;
  }
  throw new Error("unable to find deterministic drop seed");
}

test("Gloams spawn at night, approach the player, and leave at dawn", () => {
  const world = new World(4);
  const creatures = new CreatureSystem(4);
  creatures.tick(1, { timeOfDay: NIGHT, player: { x: 48, y: 24, z: 48 }, world });
  assert.ok(creatures.snapshot().length > 0);
  const before = creatures.snapshot()[0].position;
  creatures.tick(1, { timeOfDay: NIGHT, player: { x: 48, y: 24, z: 48 }, world });
  const after = creatures.snapshot()[0].position;
  assert.ok(Math.hypot(48 - after.x, 48 - after.z) < Math.hypot(48 - before.x, 48 - before.z));
  creatures.tick(1, { timeOfDay: 0.2, player: { x: 48, y: 24, z: 48 }, world });
  assert.equal(creatures.snapshot().length, 0);
});

test("night spawning is deterministic, bounded to four, and uses valid 14-to-24-block surfaces", () => {
  const world = flatWorld();
  const first = new CreatureSystem(19);
  const second = new CreatureSystem(19);

  first.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  second.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const snapshots = first.snapshot();

  assert.deepEqual(snapshots, second.snapshot());
  assert.equal(snapshots.length, 4);
  for (const creature of snapshots) {
    const { x, y, z } = creature.position;
    const distance = Math.hypot(x - PLAYER.x, z - PLAYER.z);
    assert.ok(distance >= 14 && distance <= 24);
    assert.equal(world.getBlock(Math.floor(x), Math.floor(y), Math.floor(z)), BLOCK.AIR);
    assert.notEqual(world.getBlock(Math.floor(x), Math.floor(y) - 1, Math.floor(z)), BLOCK.AIR);
  }
});

test("night boundaries spawn Gloams while daylight and empty terrain do not", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(7);

  creatures.tick(1, { timeOfDay: 0.72, player: PLAYER, world });
  assert.equal(creatures.snapshot().length, 4);
  creatures.tick(1, { timeOfDay: 0.08, player: PLAYER, world });
  assert.equal(creatures.snapshot().length, 0);
  creatures.tick(1, { timeOfDay: 0.079, player: PLAYER, world });
  assert.equal(creatures.snapshot().length, 4);

  const emptyCreatures = new CreatureSystem(7);
  emptyCreatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world: World.empty(64, 8, 64) });
  assert.equal(emptyCreatures.snapshot().length, 0);
});

test("pursuit moves at exactly 1.8 blocks per second", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(23);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const before = creatures.snapshot()[0];
  const distanceBefore = Math.hypot(before.position.x - PLAYER.x, before.position.z - PLAYER.z);

  creatures.tick(0.5, { timeOfDay: NIGHT, player: PLAYER, world });
  const after = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(after);
  const travelled = Math.hypot(
    after.position.x - before.position.x,
    after.position.z - before.position.z,
  );
  const distanceAfter = Math.hypot(after.position.x - PLAYER.x, after.position.z - PLAYER.z);
  assert.ok(Math.abs(travelled - 0.9) < 1e-9);
  assert.ok(Math.abs(distanceBefore - distanceAfter - 0.9) < 1e-9);
});

test("pursuit loses detection five blocks beyond the outer spawn radius", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(29);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const before = creatures.snapshot()[0];
  const towardPlayer = {
    x: PLAYER.x - before.position.x,
    z: PLAYER.z - before.position.z,
  };
  const length = Math.hypot(towardPlayer.x, towardPlayer.z);
  const playerOutsideDetection = {
    x: before.position.x + (towardPlayer.x / length) * 29.01,
    y: before.position.y,
    z: before.position.z + (towardPlayer.z / length) * 29.01,
  };

  creatures.tick(1, { timeOfDay: NIGHT, player: playerOutsideDetection, world });
  const after = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(after);
  assert.deepEqual(after.position, before.position);
});

test("pursuit never crosses into surrounding solid cells", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(31);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const before = creatures.snapshot()[0];
  const cell = {
    x: Math.floor(before.position.x),
    y: Math.floor(before.position.y),
    z: Math.floor(before.position.z),
  };

  for (let x = cell.x - 1; x <= cell.x + 1; x += 1) {
    for (let z = cell.z - 1; z <= cell.z + 1; z += 1) {
      if (x !== cell.x || z !== cell.z) world.setBlock(x, cell.y, z, BLOCK.STONE);
    }
  }

  creatures.tick(5, { timeOfDay: NIGHT, player: PLAYER, world });
  const after = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(after);
  assert.deepEqual(
    { x: Math.floor(after.position.x), z: Math.floor(after.position.z) },
    { x: cell.x, z: cell.z },
  );
  assert.equal(
    world.getBlock(Math.floor(after.position.x), Math.floor(after.position.y), Math.floor(after.position.z)),
    BLOCK.AIR,
  );
});

test("contact deals one damage no more than once every 1.1 seconds", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(43);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const contact = creatures.snapshot()[0].position;

  assert.equal(creatures.tick(0.01, { timeOfDay: NIGHT, player: contact, world }).playerDamage, 1);
  assert.equal(creatures.tick(0.5, { timeOfDay: NIGHT, player: contact, world }).playerDamage, 0);
  assert.equal(creatures.tick(0.6, { timeOfDay: NIGHT, player: contact, world }).playerDamage, 1);
});

test("attacks reduce six health, expose a temporary flash, and reject invalid hits", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(53);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];

  assert.equal(target.health, 6);
  assert.equal(target.flash, 0);
  assert.equal(creatures.attack(-1, 2), false);
  assert.equal(creatures.attack(target.id, 0), false);
  assert.equal(creatures.attack(target.id, 2), true);
  const hurt = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(hurt);
  assert.equal(hurt.health, 4);
  assert.ok(hurt.flash > 0);

  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const recovered = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(recovered);
  assert.equal(recovered.flash, 0);
});

test("lethal attacks deterministically apply the seeded 40-percent amber drop and refill the cap", () => {
  for (const expectedDrop of [true, false]) {
    const seed = seededForDrop(expectedDrop);
    const world = flatWorld();
    const creatures = new CreatureSystem(seed);
    creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
    const target = creatures.snapshot()[0];

    assert.equal(creatures.attack(target.id, 6), true);
    assert.equal(creatures.snapshot().some(({ id }) => id === target.id), false);
    const result = creatures.tick(0.01, { timeOfDay: NIGHT, player: PLAYER, world });
    assert.equal(result.drops.length, expectedDrop ? 1 : 0);
    if (expectedDrop) assert.deepEqual(result.drops[0], { item: "amber", position: target.position });
    assert.equal(creatures.snapshot().length, 4);
  }
});

test("snapshots and drop positions cannot mutate internal creature state", () => {
  const seed = seededForDrop(true);
  const world = flatWorld();
  const creatures = new CreatureSystem(seed);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  const external = creatures.snapshot();
  external[0].position.x = -100;
  external[0].health = -100;

  assert.deepEqual(creatures.snapshot()[0], target);
  creatures.attack(target.id, 6);
  const result = creatures.tick(0.01, { timeOfDay: NIGHT, player: PLAYER, world });
  assert.equal(result.drops.length, 1);
  result.drops[0].position.x = -100;
  assert.notEqual(creatures.snapshot()[0].position.x, -100);
});
