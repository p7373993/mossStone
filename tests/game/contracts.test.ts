import assert from "node:assert/strict";
import test from "node:test";
import { PHYSICS, PLAYER_SAFETY, SURVIVAL, WORLD } from "../../app/game/config";
import { BLOCK } from "../../app/game/types";

test("locks the first-release game contract", () => {
  assert.deepEqual(WORLD, { size: 96, height: 48, chunkSize: 16, daySeconds: 480 });
  assert.deepEqual(PHYSICS, { gravity: 24, jumpSpeed: 8.2, walkSpeed: 4.4, sprintSpeed: 6.4, reach: 6 });
  assert.deepEqual(PLAYER_SAFETY, {
    safeFallDistance: 3,
    fallDamagePerBlock: 1,
    voidY: -8,
    maximumSavedY: 52,
    maximumSavedVerticalSpeed: 64,
    boundaryEpsilon: 1e-6,
  });
  assert.equal(Object.isFrozen(PLAYER_SAFETY), true);
  assert.deepEqual(SURVIVAL, { maxHealth: 10, maxHunger: 10, hungerSeconds: 45, starveSeconds: 6, hurtCooldown: 0.65 });
  assert.deepEqual(BLOCK, {
    AIR: 0,
    GRASS: 1,
    DIRT: 2,
    STONE: 3,
    LOG: 4,
    LEAVES: 5,
    AMBER_ORE: 6,
    SAND: 7,
    WORKBENCH: 8,
    AMBER_LAMP: 9,
  });
});
