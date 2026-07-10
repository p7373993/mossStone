import assert from "node:assert/strict";
import test from "node:test";
import { World } from "../../app/game/world/World";
import { meshChunk } from "../../app/game/world/meshChunk";
import { BLOCK } from "../../app/game/types";

test("same seed produces the same terrain and edits override it", () => {
  const a = new World(4137);
  const b = new World(4137);
  for (const [x, z] of [[3, 3], [19, 44], [70, 9]]) assert.equal(a.surfaceY(x, z), b.surfaceY(x, z));
  const y = a.surfaceY(3, 3);
  a.setBlock(3, y, 3, BLOCK.AIR);
  assert.equal(a.getBlock(3, y, 3), BLOCK.AIR);
  assert.deepEqual(a.exportEdits(), [{ x: 3, y, z: 3, block: BLOCK.AIR }]);
});

test("chunk meshing removes the shared face between adjacent blocks", () => {
  const world = World.empty(2, 2, 2);
  world.setBlock(0, 0, 0, BLOCK.STONE);
  world.setBlock(1, 0, 0, BLOCK.STONE);
  const mesh = meshChunk(world, 0, 0);
  assert.equal(mesh.indices.length / 6, 10);
});
