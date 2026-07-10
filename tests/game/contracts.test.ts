import assert from "node:assert/strict";
import test from "node:test";
import { WORLD, SURVIVAL } from "../../app/game/config";
import { BLOCK } from "../../app/game/types";

test("locks the first-release world and survival contract", () => {
  assert.deepEqual(WORLD, { size: 96, height: 48, chunkSize: 16, daySeconds: 480 });
  assert.equal(SURVIVAL.maxHealth, 10);
  assert.equal(SURVIVAL.maxHunger, 10);
  assert.equal(BLOCK.AMBER_ORE, 6);
  assert.equal(BLOCK.WORKBENCH, 8);
});
