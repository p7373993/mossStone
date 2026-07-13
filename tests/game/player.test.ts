import assert from "node:assert/strict";
import test from "node:test";
import { PHYSICS, PLAYER_SAFETY } from "../../app/game/config";
import { PLAYER_WIDTH, moveAabb } from "../../app/game/math/collision";
import {
  findCreatureRayCandidate,
  InteractionSystem,
  raycastVoxel,
  resolveNearestPrimaryTarget,
} from "../../app/game/systems/InteractionSystem";
import { InventorySystem } from "../../app/game/systems/InventorySystem";
import { PlayerController } from "../../app/game/systems/PlayerController";
import { BLOCK } from "../../app/game/types";
import { World } from "../../app/game/world/World";

test("player falls onto a solid floor without tunneling", () => {
  const world = World.empty(8, 8, 8);
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) world.setBlock(x, 0, z, BLOCK.STONE);
  const player = new PlayerController({ x: 4, y: 4, z: 4 });
  for (let i = 0; i < 120; i++) player.step(1 / 60, world, { forward: 0, right: 0, jump: false, sprint: false });
  assert.equal(player.grounded, true);
  assert.ok(player.position.y >= 1);
});

test("voxel DDA returns hit block and placement normal", () => {
  const world = World.empty(8, 8, 8);
  world.setBlock(4, 2, 4, BLOCK.STONE);
  assert.deepEqual(raycastVoxel(world, { x: 4.5, y: 2.5, z: 1 }, { x: 0, y: 0, z: 1 }, 6), {
    block: { x: 4, y: 2, z: 4 },
    normal: { x: 0, y: 0, z: -1 },
    distance: 3,
  });
});

test("swept AABB collision clears only the blocked axis and reports downward grounding", () => {
  const world = World.empty(8, 8, 8);
  world.setBlock(3, 0, 3, BLOCK.STONE);
  world.setBlock(4, 1, 3, BLOCK.STONE);

  const landed = moveAabb(world, { x: 3.5, y: 4, z: 3.5 }, { x: 0, y: -100, z: 0 }, 1);
  assert.deepEqual(landed.position, { x: 3.5, y: 1, z: 3.5 });
  assert.equal(landed.velocity.y, 0);
  assert.equal(landed.grounded, true);
  assert.equal(landed.fallDistance, 3);

  const wall = moveAabb(world, { x: 3.5, y: 1, z: 3.5 }, { x: 100, y: 0, z: 1 }, 1 / 20);
  assert.ok(Math.abs(wall.position.x - 3.69) < 1e-9);
  assert.equal(wall.velocity.x, 0);
  assert.equal(wall.velocity.z, 1);
  assert.equal(wall.grounded, true);
});

test("upward collision never reports grounded", () => {
  const world = World.empty(4, 6, 4);
  world.setBlock(1, 3, 1, BLOCK.STONE);
  const result = moveAabb(world, { x: 1.5, y: 1, z: 1.5 }, { x: 0, y: 100, z: 0 }, 1);
  assert.ok(Math.abs(result.position.y - 1.22) < 1e-9);
  assert.equal(result.velocity.y, 0);
  assert.equal(result.grounded, false);
  assert.equal(result.fallDistance, 0);
});

test("player input is camera-relative, diagonal-safe, sprint-aware, and frame-capped", () => {
  const world = World.empty(32, 32, 32);
  const player = new PlayerController({ x: 16, y: 16, z: 16 });
  player.step(1, world, {
    forward: 1,
    right: 1,
    jump: false,
    sprint: true,
    yaw: Math.PI / 2,
  });

  const horizontalDistance = Math.hypot(player.position.x - 16, player.position.z - 16);
  assert.ok(Math.abs(horizontalDistance - PHYSICS.sprintSpeed / 20) < 1e-9);
  assert.ok(player.position.x < 16);
  assert.ok(player.position.z < 16);
  assert.ok(Math.abs(player.velocity.y + PHYSICS.gravity / 20) < 1e-9);
  assert.ok(player.fallDistance > 0);
});

test("grounded player jumps and fall distance resets after landing", () => {
  const world = World.empty(8, 8, 8);
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) world.setBlock(x, 0, z, BLOCK.STONE);
  const player = new PlayerController({ x: 4, y: 1, z: 4 });

  player.step(1 / 60, world, { forward: 0, right: 0, jump: false, sprint: false });
  assert.equal(player.grounded, true);
  player.step(1 / 60, world, { forward: 0, right: 0, jump: true, sprint: false });
  assert.equal(player.grounded, false);
  assert.ok(player.velocity.y > 0);
  assert.ok(player.position.y > 1);

  for (let i = 0; i < 120; i++) player.step(1 / 60, world, { forward: 0, right: 0, jump: false, sprint: false });
  assert.equal(player.grounded, true);
  assert.equal(player.fallDistance, 0);
});

test("player reports completed landing distance before resetting accumulation", () => {
  const world = World.empty(8, 8, 8);
  for (let x = 0; x < 8; x += 1) {
    for (let z = 0; z < 8; z += 1) world.setBlock(x, 0, z, BLOCK.STONE);
  }
  const player = new PlayerController({ x: 4, y: 5, z: 4 });
  let landedDistance = 0;

  for (let frame = 0; frame < 240 && landedDistance === 0; frame += 1) {
    ({ landedDistance } = player.step(1 / 60, world, {
      forward: 0,
      right: 0,
      jump: false,
      sprint: false,
    }));
  }

  assert.ok(landedDistance > PLAYER_SAFETY.safeFallDistance);
  assert.equal(player.grounded, true);
  assert.equal(player.fallDistance, 0);
});

test("player center is clamped to horizontal world bounds and only the clamped axis stops", () => {
  const world = World.empty(8, 8, 8);
  const halfWidth = PLAYER_WIDTH / 2;
  const player = new PlayerController({ x: halfWidth, y: 4, z: 4 });

  player.step(1 / 20, world, {
    forward: 1,
    right: -1,
    jump: false,
    sprint: true,
    yaw: 0,
  });

  assert.equal(player.position.x, halfWidth);
  assert.equal(player.velocity.x, 0);
  assert.ok(player.position.z < 4);
  assert.ok(player.velocity.z < 0);

  player.position = { x: world.width - halfWidth, y: 4, z: world.depth - halfWidth };
  player.step(1 / 20, world, {
    forward: -1,
    right: 1,
    jump: false,
    sprint: true,
    yaw: 0,
  });
  assert.equal(player.position.x, world.width - halfWidth);
  assert.equal(player.position.z, world.depth - halfWidth);
});

test("voxel DDA normalizes direction and enforces the six-block reach cap", () => {
  const world = World.empty(16, 4, 4);
  world.setBlock(4, 1, 1, BLOCK.STONE);
  world.setBlock(9, 1, 1, BLOCK.STONE);

  assert.deepEqual(raycastVoxel(world, { x: 1, y: 1.5, z: 1.5 }, { x: 2, y: 0, z: 0 }, 100), {
    block: { x: 4, y: 1, z: 1 },
    normal: { x: -1, y: 0, z: 0 },
    distance: 3,
  });
  world.setBlock(4, 1, 1, BLOCK.AIR);
  assert.equal(raycastVoxel(world, { x: 1, y: 1.5, z: 1.5 }, { x: 1, y: 0, z: 0 }, 100), null);
  assert.equal(raycastVoxel(world, { x: 1, y: 1.5, z: 1.5 }, { x: 0, y: 0, z: 0 }, 6), null);
});

test("voxel DDA traverses negatively from an exact grid boundary", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);

  assert.deepEqual(raycastVoxel(world, { x: 3, y: 1.5, z: 1.5 }, { x: -1, y: 0, z: 0 }), {
    block: { x: 1, y: 1, z: 1 },
    normal: { x: 1, y: 0, z: 0 },
    distance: 1,
  });
});

test("breaking waits for hardness, applies pick and axe speeds, awards items, and dirties chunk neighbors", () => {
  const bareWorld = World.empty(32, 4, 4);
  bareWorld.setBlock(15, 1, 1, BLOCK.STONE);
  const bareInventory = new InventorySystem();
  const bare = new InteractionSystem(bareWorld, bareInventory);
  assert.equal(bare.breakBlock({ x: 15, y: 1, z: 1 }, 0.5, 0), false);
  assert.equal(bareWorld.getBlock(15, 1, 1), BLOCK.STONE);
  assert.equal(bareInventory.count("stone"), 0);

  const pickWorld = World.empty(32, 4, 4);
  pickWorld.setBlock(15, 1, 1, BLOCK.STONE);
  const pickInventory = new InventorySystem();
  pickInventory.add("stone_pick", 1, 5);
  const pick = new InteractionSystem(pickWorld, pickInventory);
  assert.equal(pick.breakBlock({ x: 15, y: 1, z: 1 }, 0.5, 0), true);
  assert.equal(pickWorld.getBlock(15, 1, 1), BLOCK.AIR);
  assert.equal(pickInventory.count("stone"), 1);
  assert.deepEqual([...pick.dirtyChunks].sort(), ["0,0", "1,0"]);

  const axeWorld = World.empty(8, 4, 4);
  axeWorld.setBlock(2, 1, 1, BLOCK.LOG);
  const axeInventory = new InventorySystem();
  axeInventory.add("stone_axe");
  const axe = new InteractionSystem(axeWorld, axeInventory);
  assert.equal(axe.breakBlock({ x: 2, y: 1, z: 1 }, 0.3, 0), true);
  assert.equal(axeInventory.count("log"), 1);
});

test("stone and amber break with wrong tools but only award gated resources", () => {
  const bareWorld = World.empty(8, 8, 8);
  bareWorld.setBlock(1, 1, 1, BLOCK.STONE);
  const bareInventory = new InventorySystem();
  const bare = new InteractionSystem(bareWorld, bareInventory);
  assert.equal(bare.breakBlock({ x: 1, y: 1, z: 1 }, 1.5, 0), true);
  assert.equal(bareWorld.getBlock(1, 1, 1), BLOCK.AIR);
  assert.equal(bareInventory.count("stone"), 0);

  const woodWorld = World.empty(8, 8, 8);
  woodWorld.setBlock(2, 1, 1, BLOCK.STONE);
  woodWorld.setBlock(3, 1, 1, BLOCK.AMBER_ORE);
  const woodInventory = new InventorySystem();
  woodInventory.add("wood_pick", 1, 5);
  const wood = new InteractionSystem(woodWorld, woodInventory);
  assert.equal(wood.breakBlock({ x: 2, y: 1, z: 1 }, 0.75, 0), true);
  assert.equal(woodInventory.count("stone"), 1);
  assert.equal(wood.breakBlock({ x: 3, y: 1, z: 1 }, 1, 0), true);
  assert.equal(woodWorld.getBlock(3, 1, 1), BLOCK.AIR);
  assert.equal(woodInventory.count("amber"), 0);

  const stoneWorld = World.empty(8, 8, 8);
  stoneWorld.setBlock(4, 1, 1, BLOCK.AMBER_ORE);
  const stoneInventory = new InventorySystem();
  stoneInventory.add("stone_pick", 1, 5);
  const stone = new InteractionSystem(stoneWorld, stoneInventory);
  assert.equal(stone.breakBlock({ x: 4, y: 1, z: 1 }, 0.5, 0), true);
  assert.equal(stoneInventory.count("amber"), 1);
});

test("batch dirty marking deduplicates shared edits across chunk boundaries", () => {
  const world = World.empty(32, 4, 4);
  const interaction = new InteractionSystem(world, new InventorySystem());

  interaction.markBlocksDirty([
    { x: 15, y: 1, z: 1 },
    { x: 15, y: 2, z: 1 },
    { x: 16, y: 1, z: 1 },
  ]);

  assert.deepEqual(
    interaction.consumeDirtyChunks().sort((left, right) => left.x - right.x || left.z - right.z),
    [{ x: 0, z: 0 }, { x: 1, z: 0 }],
  );
});

test("breaking accumulates progress across calls", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);
  const inventory = new InventorySystem();
  const interaction = new InteractionSystem(world, inventory);
  const target = { x: 1, y: 1, z: 1 };

  assert.equal(interaction.breakBlock(target, 0.6), false);
  assert.equal(interaction.breakBlock(target, 0.6), false);
  assert.equal(interaction.breakBlock(target, 0.3), true);
  assert.equal(world.getBlock(1, 1, 1), BLOCK.AIR);
});

test("breaking exposes bounded progress and resets it after cancellation or completion", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);
  const interaction = new InteractionSystem(world, new InventorySystem());
  const target = { x: 1, y: 1, z: 1 };

  assert.equal(interaction.breakProgress, 0);
  interaction.breakBlock(target, 0.75);
  assert.equal(interaction.breakProgress, 0.5);
  interaction.breakBlock(target, 100);
  assert.equal(interaction.breakProgress, 0);

  world.setBlock(1, 1, 1, BLOCK.STONE);
  interaction.breakBlock(target, 0.75);
  interaction.cancelBreak();
  assert.equal(interaction.breakProgress, 0);
});

test("cancelling a break discards partial progress on the same target", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);
  const inventory = new InventorySystem();
  const interaction = new InteractionSystem(world, inventory);
  const target = { x: 1, y: 1, z: 1 };

  assert.equal(interaction.breakBlock(target, 0.8), false);
  interaction.cancelBreak();
  assert.equal(interaction.breakBlock(target, 0.8), false);
  assert.equal(world.getBlock(1, 1, 1), BLOCK.STONE);
  assert.equal(interaction.breakBlock(target, 0.7), true);
});

test("switching break targets resets progress instead of retaining either target", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);
  world.setBlock(2, 1, 1, BLOCK.STONE);
  const interaction = new InteractionSystem(world, new InventorySystem());
  const first = { x: 1, y: 1, z: 1 };
  const second = { x: 2, y: 1, z: 1 };

  assert.equal(interaction.breakBlock(first, 0.8), false);
  assert.equal(interaction.breakBlock(second, 0.8), false);
  assert.equal(interaction.breakBlock(first, 0.8), false);
  assert.equal(interaction.breakBlock(first, 0.7), true);
  assert.equal(world.getBlock(2, 1, 1), BLOCK.STONE);
});

test("successful breaks decrement tool durability and remove a broken tool", () => {
  const world = World.empty(4, 4, 4);
  world.setBlock(1, 1, 1, BLOCK.STONE);
  world.setBlock(2, 1, 1, BLOCK.STONE);
  const inventory = new InventorySystem();
  inventory.add("stone_pick", 1, 2);
  const interaction = new InteractionSystem(world, inventory);

  assert.equal(interaction.breakBlock({ x: 1, y: 1, z: 1 }, 0.375, 0), true);
  assert.deepEqual(inventory.slots[0], { item: "stone_pick", count: 1, durability: 1 });
  assert.equal(interaction.breakBlock({ x: 2, y: 1, z: 1 }, 0.375, 0), true);
  assert.equal(inventory.slots[0], null);
  assert.equal(inventory.count("stone"), 2);
});

test("placement consumes the selected block and rejects a cell intersecting the player AABB", () => {
  const world = World.empty(8, 8, 8);
  world.setBlock(2, 0, 2, BLOCK.DIRT);
  world.setBlock(3, 0, 3, BLOCK.DIRT);
  const inventory = new InventorySystem();
  inventory.add("stone", 2);
  const interaction = new InteractionSystem(world, inventory);

  assert.equal(interaction.placeBlock({
    block: { x: 2, y: 0, z: 2 },
    normal: { x: 0, y: 1, z: 0 },
    distance: 1,
  }, 0, { x: 5, y: 1, z: 5 }), true);
  assert.equal(world.getBlock(2, 1, 2), BLOCK.STONE);
  assert.equal(inventory.count("stone"), 1);

  assert.equal(interaction.placeBlock({
    block: { x: 3, y: 0, z: 3 },
    normal: { x: 0, y: 1, z: 0 },
    distance: 1,
  }, 0, { x: 3.5, y: 1, z: 3.5 }), false);
  assert.equal(world.getBlock(3, 1, 3), BLOCK.AIR);
  assert.equal(inventory.count("stone"), 1);
});

test("amber lamps are placeable solid blocks and can be recovered", () => {
  const world = World.empty(8, 8, 8);
  world.setBlock(2, 0, 2, BLOCK.DIRT);
  const inventory = new InventorySystem();
  inventory.add("amber_lamp", 1);
  const interaction = new InteractionSystem(world, inventory);

  assert.equal(interaction.placeBlock({
    block: { x: 2, y: 0, z: 2 },
    normal: { x: 0, y: 1, z: 0 },
    distance: 1,
  }, 0, { x: 5, y: 1, z: 5 }), true);
  assert.equal(world.getBlock(2, 1, 2), BLOCK.AMBER_LAMP);
  assert.equal(inventory.count("amber_lamp"), 0);

  assert.equal(interaction.breakBlock({ x: 2, y: 1, z: 2 }, 100, 0), true);
  assert.equal(world.getBlock(2, 1, 2), BLOCK.AIR);
  assert.equal(inventory.count("amber_lamp"), 1);
});

test("redberry decoration harvesting selects within reach and cannot duplicate food", () => {
  const world = new World(4137);
  const decoration = world.decorations()[0];
  assert.ok(decoration);
  const inventory = new InventorySystem();
  const interaction = new InteractionSystem(world, inventory);
  const origin = { x: decoration.position.x, y: decoration.position.y, z: decoration.position.z - 2 };

  const candidate = interaction.decorationCandidate(origin, { x: 0, y: 0, z: 1 });
  assert.ok(candidate);
  assert.equal(candidate.key, decoration.key);
  assert.ok(candidate.distance <= PHYSICS.reach);
  assert.equal(interaction.harvestDecoration(candidate), true);
  assert.equal(inventory.count("redberry"), 2);
  assert.equal(interaction.isDecorationHarvested(decoration.key), true);
  assert.equal(interaction.harvestDecoration(candidate), false);
  assert.equal(inventory.count("redberry"), 2);
});

test("interaction restores harvested decoration keys without sharing caller state", () => {
  const world = new World(4137);
  const key = world.decorations()[0]?.key;
  assert.ok(key);
  const restored = [key];
  const interaction = new InteractionSystem(world, new InventorySystem(), restored);

  restored.length = 0;
  assert.equal(interaction.isDecorationHarvested(key), true);
  assert.equal(interaction.decorationCandidate(
    { x: world.decorations()[0]!.position.x, y: world.decorations()[0]!.position.y, z: world.decorations()[0]!.position.z - 2 },
    { x: 0, y: 0, z: 1 },
  ), null);
});

test("redberry decoration harvesting rejects a decoration beyond the six-block reach", () => {
  const world = new World(4137);
  const decoration = world.decorations()[0];
  assert.ok(decoration);
  const inventory = new InventorySystem();
  const interaction = new InteractionSystem(world, inventory);
  const origin = { x: decoration.position.x, y: decoration.position.y, z: decoration.position.z - 7 };

  assert.equal(interaction.decorationCandidate(origin, { x: 0, y: 0, z: 1 }), null);
  assert.equal(interaction.isDecorationHarvested(decoration.key), false);
  assert.equal(inventory.count("redberry"), 0);
});

test("interaction caches the immutable decoration list instead of cloning it per aim test", () => {
  const world = new World(4137);
  const decorations = world.decorations();
  const decoration = decorations[0];
  assert.ok(decoration);
  let decorationReads = 0;
  world.decorations = () => {
    decorationReads += 1;
    return decorations.map((entry) => ({ ...entry, position: { ...entry.position } }));
  };
  const interaction = new InteractionSystem(world, new InventorySystem());
  const origin = { x: decoration.position.x, y: decoration.position.y, z: decoration.position.z - 2 };

  const first = interaction.decorationCandidate(origin, { x: 0, y: 0, z: 1 });
  const second = interaction.decorationCandidate(origin, { x: 0, y: 0, z: 1 });
  assert.ok(first);
  assert.ok(second);
  assert.equal(interaction.harvestDecoration(first), true);
  assert.equal(decorationReads, 1);
});

test("nearest primary target lets closer creatures and berries win over farther blocks", () => {
  const block = {
    kind: "block" as const,
    distance: 4,
    hit: {
      block: { x: 4, y: 2, z: 4 },
      normal: { x: 0, y: 0, z: -1 },
      distance: 4,
    },
  };
  const creature = { kind: "creature" as const, id: 7, distance: 2 };
  const decoration = { kind: "decoration" as const, key: "berry", distance: 1.5 };

  assert.equal(resolveNearestPrimaryTarget(block, creature, null)?.kind, "creature");
  assert.equal(resolveNearestPrimaryTarget(block, null, decoration)?.kind, "decoration");
});

test("nearest primary target gives block occlusion precedence on nearer and epsilon-tied hits", () => {
  const block = {
    kind: "block" as const,
    distance: 2,
    hit: {
      block: { x: 2, y: 2, z: 2 },
      normal: { x: 0, y: 0, z: -1 },
      distance: 2,
    },
  };
  const nearerBlock = resolveNearestPrimaryTarget(
    block,
    { kind: "creature", id: 7, distance: 3 },
    { kind: "decoration", key: "berry", distance: 4 },
  );
  const tiedBlock = resolveNearestPrimaryTarget(
    block,
    { kind: "creature", id: 7, distance: 2 - 5e-11 },
    { kind: "decoration", key: "berry", distance: 2 },
  );
  const entityTie = resolveNearestPrimaryTarget(
    null,
    { kind: "creature", id: 7, distance: 2 },
    { kind: "decoration", key: "berry", distance: 2 },
  );

  assert.equal(nearerBlock?.kind, "block");
  assert.equal(tiedBlock?.kind, "block");
  assert.equal(entityTie?.kind, "creature");
});

test("creature ray candidates expose the nearest in-reach id and distance", () => {
  const candidate = findCreatureRayCandidate([
    { id: 1, position: { x: 2, y: 0, z: 0 } },
    { id: 2, position: { x: 4, y: 0, z: 0 } },
    { id: 3, position: { x: 7, y: 0, z: 0 } },
  ], { x: 0, y: 0.5, z: 0 }, { x: 1, y: 0, z: 0 });

  assert.deepEqual(candidate, { kind: "creature", id: 1, distance: 2 });
});
