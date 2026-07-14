import assert from "node:assert/strict";
import test from "node:test";
import {
  CreatureSystem,
  resolveCreatureSurfaceStep,
} from "../../app/game/systems/CreatureSystem";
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

function keepOnly(creatures: CreatureSystem, id: number): void {
  for (const creature of creatures.snapshot()) {
    if (creature.id !== id) assert.equal(creatures.attack(creature.id, 6), true);
  }
}

function targetToward(point: Vec3, destination: Vec3, distance: number): Vec3 {
  const dx = destination.x - point.x;
  const dz = destination.z - point.z;
  const length = Math.hypot(dx, dz);
  assert.ok(length > 0);
  return {
    x: point.x + (dx / length) * distance,
    y: point.y,
    z: point.z + (dz / length) * distance,
  };
}

function addTwoBlockObstacle(world: World, x: number, z: number): void {
  world.setBlock(x, 1, z, BLOCK.STONE);
  world.setBlock(x, 2, z, BLOCK.STONE);
}

function advanceDiagonallyNearCellCorner(
  creatures: CreatureSystem,
  target: { id: number; position: Vec3 },
  world: World,
): { position: Vec3; player: Vec3 } {
  const player = {
    x: target.position.x + 4,
    y: target.position.y,
    z: target.position.z + 4,
  };
  const travel = 0.45 * Math.SQRT2;
  creatures.tick(travel / 2.2, { timeOfDay: NIGHT, player, world });
  const advanced = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(advanced);
  assert.ok(Math.abs(advanced.position.x - (target.position.x + 0.45)) < 1e-9);
  assert.ok(Math.abs(advanced.position.z - (target.position.z + 0.45)) < 1e-9);
  return { position: advanced.position, player };
}

test("Gloams spawn at night and leave at dawn", () => {
  const world = new World(4);
  const creatures = new CreatureSystem(4);
  creatures.tick(1, { timeOfDay: NIGHT, player: { x: 48, y: 24, z: 48 }, world });
  assert.ok(creatures.snapshot().length > 0);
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
    assert.equal(creature.state, "roam");
    assert.equal(creature.yaw, 0);
    assert.equal(creature.animationPhase, 0);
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

test("Gloams drift slowly on valid terrain beyond 18 blocks without falling off invalid surfaces", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(23);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const before = creatures.snapshot()[0];
  keepOnly(creatures, before.id);

  const outsideDetection = { x: -100, y: before.position.y, z: -100 };
  creatures.tick(1, { timeOfDay: NIGHT, player: outsideDetection, world });
  const roaming = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(roaming);
  assert.equal(roaming.state, "roam");
  const roamDistance = Math.hypot(
    roaming.position.x - before.position.x,
    roaming.position.z - before.position.z,
  );
  assert.ok(roamDistance > 0);
  assert.ok(roamDistance <= 0.75);
  assert.ok(Number.isFinite(roaming.yaw));
  const roamFacingAlignment =
    (-Math.sin(roaming.yaw) * (roaming.position.x - before.position.x) +
      -Math.cos(roaming.yaw) * (roaming.position.z - before.position.z)) /
    roamDistance;
  assert.ok(roamFacingAlignment > 1 - 1e-12);

  const beforeInvalidSurface = roaming.position;
  creatures.tick(0.5, {
    timeOfDay: NIGHT,
    player: outsideDetection,
    world: World.empty(64, 8, 64),
  });
  const terrainBlocked = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(terrainBlocked);
  assert.deepEqual(terrainBlocked.position, beforeInvalidSurface);

  const chaseTarget = targetToward(terrainBlocked.position, PLAYER, 10);
  const distanceBefore = Math.hypot(
    terrainBlocked.position.x - chaseTarget.x,
    terrainBlocked.position.z - chaseTarget.z,
  );

  creatures.tick(0.5, { timeOfDay: NIGHT, player: chaseTarget, world });
  const after = creatures.snapshot().find(({ id }) => id === before.id);
  assert.ok(after);
  const travelled = Math.hypot(
    after.position.x - terrainBlocked.position.x,
    after.position.z - terrainBlocked.position.z,
  );
  const distanceAfter = Math.hypot(
    after.position.x - chaseTarget.x,
    after.position.z - chaseTarget.z,
  );
  assert.equal(after.state, "chase");
  assert.ok(Math.abs(travelled - 1.1) < 1e-9);
  assert.ok(Math.abs(distanceBefore - distanceAfter - 1.1) < 1e-9);
  assert.ok(Number.isFinite(after.yaw));
  assert.ok(after.animationPhase > roaming.animationPhase);
});

test("seeded roaming keeps the same heading schedule across tick partitions", () => {
  const world = flatWorld();
  const first = new CreatureSystem(29);
  const second = new CreatureSystem(29);
  first.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  second.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const targetId = first.snapshot()[0].id;
  const startingPosition = first.snapshot()[0].position;
  keepOnly(first, targetId);
  keepOnly(second, targetId);
  const farPlayer = { x: -100, y: 1, z: -100 };

  first.tick(5, { timeOfDay: NIGHT, player: farPlayer, world });
  for (let step = 0; step < 50; step += 1) {
    second.tick(0.1, { timeOfDay: NIGHT, player: farPlayer, world });
  }

  const whole = first.snapshot().find(({ id }) => id === targetId);
  const partitioned = second.snapshot().find(({ id }) => id === targetId);
  assert.ok(whole);
  assert.ok(partitioned);
  assert.ok(
    Math.hypot(
      whole.position.x - startingPosition.x,
      whole.position.z - startingPosition.z,
    ) > 0,
  );
  assert.ok(Math.abs(whole.position.x - partitioned.position.x) < 1e-9);
  assert.ok(Math.abs(whole.position.y - partitioned.position.y) < 1e-9);
  assert.ok(Math.abs(whole.position.z - partitioned.position.z) < 1e-9);
  assert.ok(Math.abs(whole.yaw - partitioned.yaw) < 1e-12);
  assert.equal(whole.state, "roam");
  assert.equal(partitioned.state, "roam");
});

test("roaming collision resolution is stable across equal elapsed-time partitions", () => {
  const wholeWorld = flatWorld();
  const partitionedWorld = flatWorld();
  const whole = new CreatureSystem(0);
  const partitioned = new CreatureSystem(0);
  whole.tick(1, { timeOfDay: NIGHT, player: PLAYER, world: wholeWorld });
  partitioned.tick(1, { timeOfDay: NIGHT, player: PLAYER, world: partitionedWorld });
  const target = whole.snapshot()[0];
  assert.deepEqual(partitioned.snapshot()[0], target);
  keepOnly(whole, target.id);
  keepOnly(partitioned, target.id);
  const obstacleX = Math.floor(target.position.x) + 1;
  const obstacleZ = Math.floor(target.position.z);
  addTwoBlockObstacle(wholeWorld, obstacleX, obstacleZ);
  addTwoBlockObstacle(partitionedWorld, obstacleX, obstacleZ);
  const farPlayer = { x: -100, y: target.position.y, z: -100 };

  whole.tick(0.01, { timeOfDay: NIGHT, player: farPlayer, world: wholeWorld });
  partitioned.tick(0.01, {
    timeOfDay: NIGHT,
    player: farPlayer,
    world: partitionedWorld,
  });
  whole.tick(5, { timeOfDay: NIGHT, player: farPlayer, world: wholeWorld });
  for (let step = 0; step < 50; step += 1) {
    partitioned.tick(0.1, {
      timeOfDay: NIGHT,
      player: farPlayer,
      world: partitionedWorld,
    });
  }
  whole.tick(0.01, { timeOfDay: NIGHT, player: farPlayer, world: wholeWorld });
  partitioned.tick(0.01, {
    timeOfDay: NIGHT,
    player: farPlayer,
    world: partitionedWorld,
  });

  const wholeTarget = whole.snapshot().find(({ id }) => id === target.id);
  const partitionedTarget = partitioned.snapshot().find(({ id }) => id === target.id);
  assert.ok(wholeTarget);
  assert.ok(partitionedTarget);
  assert.ok(Math.abs(wholeTarget.position.x - partitionedTarget.position.x) < 1e-9);
  assert.ok(Math.abs(wholeTarget.position.y - partitionedTarget.position.y) < 1e-9);
  assert.ok(Math.abs(wholeTarget.position.z - partitionedTarget.position.z) < 1e-9);
});

test("extensive roaming never perturbs the deterministic replacement spawn", () => {
  const worlds = [flatWorld(), flatWorld(), flatWorld()];
  const systems = [new CreatureSystem(0), new CreatureSystem(0), new CreatureSystem(0)];
  for (let index = 0; index < systems.length; index += 1) {
    systems[index].tick(1, { timeOfDay: NIGHT, player: PLAYER, world: worlds[index] });
  }
  const removedId = systems[0].snapshot()[0].id;
  assert.deepEqual(systems[1].snapshot(), systems[0].snapshot());
  assert.deepEqual(systems[2].snapshot(), systems[0].snapshot());
  const farPlayer = { x: -100, y: 1, z: -100 };

  systems[0].tick(5, { timeOfDay: NIGHT, player: farPlayer, world: worlds[0] });
  for (let step = 0; step < 50; step += 1) {
    systems[1].tick(0.1, { timeOfDay: NIGHT, player: farPlayer, world: worlds[1] });
  }

  for (let index = 0; index < systems.length; index += 1) {
    assert.equal(systems[index].attack(removedId, 6), true);
    systems[index].tick(0, { timeOfDay: NIGHT, player: PLAYER, world: worlds[index] });
  }
  const replacements = systems.map((system) => system.snapshot().find(({ id }) => id === 5));
  assert.ok(replacements[0]);
  assert.ok(replacements[1]);
  assert.ok(replacements[2]);
  assert.deepEqual(replacements[1].position, replacements[0].position);
  assert.deepEqual(replacements[2].position, replacements[0].position);
});

test("Gloam yaw points its local negative-Z front toward the player while chasing", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(295);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const chaseTarget = {
    x: target.position.x + 6,
    y: target.position.y,
    z: target.position.z + 2,
  };

  creatures.tick(0.1, { timeOfDay: NIGHT, player: chaseTarget, world });
  const chasing = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(chasing);
  assert.equal(chasing.state, "chase");
  const dx = chaseTarget.x - chasing.position.x;
  const dz = chaseTarget.z - chasing.position.z;
  const distance = Math.hypot(dx, dz);
  const localNegativeZ = {
    x: -Math.sin(chasing.yaw),
    z: -Math.cos(chasing.yaw),
  };
  const alignment = localNegativeZ.x * (dx / distance) + localNegativeZ.z * (dz / distance);
  assert.ok(alignment > 1 - 1e-12);
});

test("terrain-safe roaming never crosses a two-block wall", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(30);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const farPlayer = { x: -100, y: target.position.y, z: -100 };

  creatures.tick(0.05, { timeOfDay: NIGHT, player: farPlayer, world });
  const moving = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(moving);
  assert.notDeepEqual(moving.position, target.position);
  const headingX = -Math.sin(moving.yaw);
  const headingZ = -Math.cos(moving.yaw);
  const wallUsesX = Math.abs(headingX) >= Math.abs(headingZ);
  const direction = wallUsesX ? Math.sign(headingX) || 1 : Math.sign(headingZ) || 1;
  const coordinate = wallUsesX ? Math.floor(moving.position.x) : Math.floor(moving.position.z);
  const wallCoordinate = coordinate + (direction > 0 ? 1 : -1);
  for (let cross = 0; cross < (wallUsesX ? world.depth : world.width); cross += 1) {
    const x = wallUsesX ? wallCoordinate : cross;
    const z = wallUsesX ? cross : wallCoordinate;
    addTwoBlockObstacle(world, x, z);
  }

  for (let step = 0; step < 200; step += 1) {
    creatures.tick(0.05, { timeOfDay: NIGHT, player: farPlayer, world });
    const current = creatures.snapshot().find(({ id }) => id === target.id);
    assert.ok(current);
    const axis = wallUsesX ? current.position.x : current.position.z;
    if (direction > 0) assert.ok(axis < wallCoordinate);
    else assert.ok(axis >= wallCoordinate + 1);
  }
});

test("surface resolution climbs and descends one block but rejects a two-block wall", () => {
  const world = flatWorld(16);
  world.setBlock(9, 1, 8, BLOCK.STONE);
  world.setBlock(10, 1, 8, BLOCK.STONE);
  world.setBlock(10, 2, 8, BLOCK.STONE);
  world.setBlock(7, 2, 8, BLOCK.STONE);

  const up = resolveCreatureSurfaceStep(world, { x: 8.5, y: 1, z: 8.5 }, 9.5, 8.5);
  assert.deepEqual(up, { x: 9.5, y: 2, z: 8.5 });
  assert.deepEqual(
    resolveCreatureSurfaceStep(world, { x: 9.5, y: 2, z: 8.5 }, 8.5, 8.5),
    { x: 8.5, y: 1, z: 8.5 },
  );
  assert.equal(
    resolveCreatureSurfaceStep(world, { x: 8.5, y: 1, z: 8.5 }, 10.5, 8.5),
    null,
  );
  assert.equal(
    resolveCreatureSurfaceStep(world, { x: 8.5, y: 1, z: 8.5 }, 7.5, 8.5),
    null,
  );
});

test("terrain-aware chase climbs and descends one block", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(31);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const cellX = Math.floor(target.position.x);
  const cellZ = Math.floor(target.position.z);
  world.setBlock(cellX + 1, 1, cellZ, BLOCK.STONE);
  const player = { x: target.position.x + 4, y: 1, z: target.position.z };

  creatures.tick(0.5, { timeOfDay: NIGHT, player, world });
  const raised = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(raised);
  assert.equal(raised.position.y, 2);

  creatures.tick(0.5, { timeOfDay: NIGHT, player, world });
  const descended = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(descended);
  assert.equal(descended.position.y, 1);
});

test("terrain-aware chase does not cross a two-block wall", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(37);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const wallX = Math.floor(target.position.x) + 1;
  for (let z = 0; z < world.depth; z += 1) {
    world.setBlock(wallX, 1, z, BLOCK.STONE);
    world.setBlock(wallX, 2, z, BLOCK.STONE);
  }
  const player = { x: target.position.x + 4, y: 1, z: target.position.z };

  creatures.tick(5, { timeOfDay: NIGHT, player, world });
  const after = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(after);
  assert.ok(after.position.x < wallX);
});

test("terrain-aware chase uses an axis-separated candidate when the direct step is blocked", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(39);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const advanced = advanceDiagonallyNearCellCorner(creatures, target, world);
  const cellX = Math.floor(advanced.position.x);
  const cellZ = Math.floor(advanced.position.z);
  addTwoBlockObstacle(world, cellX + 1, cellZ + 1);

  creatures.tick(0.1, { timeOfDay: NIGHT, player: advanced.player, world });
  const after = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(after);
  assert.ok(after.position.x > advanced.position.x);
  assert.equal(after.position.z, advanced.position.z);
});

test("terrain-aware chase uses the sole open perpendicular candidate after direct and axes fail", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(41);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const advanced = advanceDiagonallyNearCellCorner(creatures, target, world);
  const cellX = Math.floor(advanced.position.x);
  const cellZ = Math.floor(advanced.position.z);
  addTwoBlockObstacle(world, cellX + 1, cellZ);
  addTwoBlockObstacle(world, cellX, cellZ + 1);
  const player = {
    x: advanced.position.x + 4,
    y: advanced.position.y,
    z: advanced.position.z,
  };

  creatures.tick(0.1, { timeOfDay: NIGHT, player, world });
  const after = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(after);
  assert.equal(after.position.x, advanced.position.x);
  assert.ok(after.position.z < advanced.position.z);
});

test("contact enters windup, confirms one hit after 0.45 seconds, and enters recover", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(43);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const isolatedWorld = World.empty(64, 8, 64);
  const contact = target.position;

  assert.equal(
    creatures.tick(0.01, { timeOfDay: NIGHT, player: contact, world: isolatedWorld }).playerDamage,
    0,
  );
  assert.equal(creatures.snapshot()[0].state, "windup");
  assert.equal(
    creatures.tick(0.44, { timeOfDay: NIGHT, player: contact, world: isolatedWorld }).playerDamage,
    0,
  );
  assert.equal(
    creatures.tick(0.02, { timeOfDay: NIGHT, player: contact, world: isolatedWorld }).playerDamage,
    1,
  );
  assert.equal(creatures.snapshot()[0].state, "recover");
  assert.equal(
    creatures.tick(0.89, { timeOfDay: NIGHT, player: contact, world: isolatedWorld }).playerDamage,
    0,
  );
  assert.equal(creatures.snapshot()[0].state, "recover");
  assert.equal(
    creatures.tick(0.01, { timeOfDay: NIGHT, player: contact, world: isolatedWorld }).playerDamage,
    0,
  );
  // 0.89 + 0.01 can leave a tiny binary residual; EPSILON makes this the exact 0.9s exit.
  assert.equal(creatures.snapshot()[0].state, "windup");
});

test("vertical separation prevents windup entry", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(45);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const isolatedWorld = World.empty(64, 8, 64);
  const verticallyRemote = { ...target.position, y: target.position.y + 10 };

  assert.equal(
    creatures.tick(0.01, { timeOfDay: NIGHT, player: verticallyRemote, world: isolatedWorld })
      .playerDamage,
    0,
  );
  assert.equal(creatures.snapshot()[0].state, "chase");
});

test("moving to 1.86 blocks during windup makes the attack miss", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(47);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const isolatedWorld = World.empty(64, 8, 64);

  creatures.tick(0.01, { timeOfDay: NIGHT, player: target.position, world: isolatedWorld });
  const outsideHitRange = { ...target.position, x: target.position.x + 1.86 };
  assert.equal(
    creatures.tick(0.46, { timeOfDay: NIGHT, player: outsideHitRange, world: isolatedWorld }).playerDamage,
    0,
  );
  assert.equal(creatures.snapshot()[0].state, "chase");
});

test("moving vertically beyond hit range during windup makes the attack miss", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(48);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const isolatedWorld = World.empty(64, 8, 64);

  creatures.tick(0.01, { timeOfDay: NIGHT, player: target.position, world: isolatedWorld });
  const verticallyOutsideHitRange = { ...target.position, y: target.position.y + 1.86 };
  assert.equal(
    creatures.tick(0.46, {
      timeOfDay: NIGHT,
      player: verticallyOutsideHitRange,
      world: isolatedWorld,
    }).playerDamage,
    0,
  );
  assert.equal(creatures.snapshot()[0].state, "chase");
});

test("a nonlethal attack applies one small knockback away from the player and staggers for 0.18 seconds", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(49);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const distanceBefore = Math.hypot(
    target.position.x - PLAYER.x,
    target.position.z - PLAYER.z,
  );

  assert.equal(creatures.attack(target.id, 1), true);
  const knocked = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(knocked);
  assert.equal(knocked.state, "stagger");
  const knockbackDistance = Math.hypot(
    knocked.position.x - target.position.x,
    knocked.position.z - target.position.z,
  );
  assert.ok(knockbackDistance > 0);
  assert.ok(knockbackDistance <= 0.75);
  assert.ok(
    Math.hypot(knocked.position.x - PLAYER.x, knocked.position.z - PLAYER.z) > distanceBefore,
  );

  assert.equal(
    creatures.tick(0.17, { timeOfDay: NIGHT, player: PLAYER, world }).playerDamage,
    0,
  );
  const duringStagger = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(duringStagger);
  assert.equal(duringStagger.state, "stagger");
  assert.deepEqual(duringStagger.position, knocked.position);

  creatures.tick(0.02, { timeOfDay: NIGHT, player: PLAYER, world });
  const afterStagger = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(afterStagger);
  assert.notEqual(afterStagger.state, "stagger");
  assert.deepEqual(afterStagger.position, knocked.position);
});

test("open terrain permits the same knockback that a two-block wall blocks", () => {
  const world = flatWorld();
  const openWorld = flatWorld();
  const creatures = new CreatureSystem(50);
  const openCreatures = new CreatureSystem(50);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  openCreatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world: openWorld });
  const target = creatures.snapshot()[0];
  const openTarget = openCreatures.snapshot()[0];
  keepOnly(creatures, target.id);
  keepOnly(openCreatures, openTarget.id);

  const approach = {
    x: target.position.x + 8,
    y: target.position.y,
    z: target.position.z,
  };
  creatures.tick(0.18, { timeOfDay: NIGHT, player: approach, world });
  openCreatures.tick(0.18, { timeOfDay: NIGHT, player: approach, world: openWorld });
  const nearBoundary = creatures.snapshot().find(({ id }) => id === target.id);
  const openNearBoundary = openCreatures.snapshot().find(({ id }) => id === openTarget.id);
  assert.ok(nearBoundary);
  assert.ok(openNearBoundary);
  assert.deepEqual(openNearBoundary.position, nearBoundary.position);
  const wallX = Math.floor(target.position.x) + 1;
  assert.ok(nearBoundary.position.x < wallX);
  assert.ok(wallX - nearBoundary.position.x < 0.25);
  for (let z = 0; z < world.depth; z += 1) addTwoBlockObstacle(world, wallX, z);

  const playerBehind = {
    x: nearBoundary.position.x - 8,
    y: nearBoundary.position.y,
    z: nearBoundary.position.z,
  };
  creatures.tick(0, { timeOfDay: NIGHT, player: playerBehind, world });
  openCreatures.tick(0, { timeOfDay: NIGHT, player: playerBehind, world: openWorld });
  const beforeAttack = creatures.snapshot().find(({ id }) => id === target.id);
  const openBeforeAttack = openCreatures.snapshot().find(({ id }) => id === openTarget.id);
  assert.ok(beforeAttack);
  assert.ok(openBeforeAttack);
  assert.equal(creatures.attack(target.id, 1), true);
  assert.equal(openCreatures.attack(openTarget.id, 1), true);
  const afterAttack = creatures.snapshot().find(({ id }) => id === target.id);
  const openAfterAttack = openCreatures.snapshot().find(({ id }) => id === openTarget.id);
  assert.ok(afterAttack);
  assert.ok(openAfterAttack);
  assert.ok(openAfterAttack.position.x > openBeforeAttack.position.x);
  assert.deepEqual(afterAttack.position, beforeAttack.position);
  assert.ok(afterAttack.position.x < wallX);
});

test("coincident-player knockback falls back opposite the Gloam's facing direction", () => {
  const world = flatWorld();
  const creatures = new CreatureSystem(51);
  creatures.tick(1, { timeOfDay: NIGHT, player: PLAYER, world });
  const target = creatures.snapshot()[0];
  keepOnly(creatures, target.id);
  const playerToTheRight = {
    x: target.position.x + 8,
    y: target.position.y,
    z: target.position.z,
  };
  creatures.tick(0.01, { timeOfDay: NIGHT, player: playerToTheRight, world });
  const facingRight = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(facingRight);
  assert.ok(-Math.sin(facingRight.yaw) > 1 - 1e-12);

  creatures.tick(0, { timeOfDay: NIGHT, player: facingRight.position, world });
  const beforeAttack = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(beforeAttack);
  assert.equal(creatures.attack(target.id, 1), true);
  const afterAttack = creatures.snapshot().find(({ id }) => id === target.id);
  assert.ok(afterAttack);
  assert.ok(afterAttack.position.x < beforeAttack.position.x);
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
