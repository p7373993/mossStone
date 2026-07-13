import assert from "node:assert/strict";
import test from "node:test";
import { WORLD } from "../../app/game/config";
import { ATLAS_TILE_COUNT } from "../../app/game/rendering/textureAtlas";
import { BLOCK } from "../../app/game/types";
import { BLOCKS } from "../../app/game/world/blocks";
import { World } from "../../app/game/world/World";
import { meshChunk } from "../../app/game/world/meshChunk";

test("same seed matches while a different seed changes the sampled terrain", () => {
  const a = new World(4137);
  const b = new World(4137);
  const c = new World(4138);
  const samples: Array<[number, number]> = [];
  for (let x = 0; x < WORLD.size; x += 12) {
    for (let z = 0; z < WORLD.size; z += 12) samples.push([x, z]);
  }

  for (const [x, z] of samples) assert.equal(a.surfaceY(x, z), b.surfaceY(x, z));
  assert.ok(samples.some(([x, z]) => a.surfaceY(x, z) !== c.surfaceY(x, z)));
});

test("world reads and writes stay inside the 96 by 96 by 48 bounds", () => {
  const world = new World(4137);
  assert.deepEqual({ width: world.width, height: world.height, depth: world.depth }, {
    width: 96,
    height: 48,
    depth: 96,
  });

  for (const [x, y, z] of [
    [-1, 0, 0],
    [WORLD.size, 0, 0],
    [0, -1, 0],
    [0, WORLD.height, 0],
    [0, 0, -1],
    [0, 0, WORLD.size],
  ]) {
    assert.equal(world.getBlock(x, y, z), BLOCK.AIR);
    world.setBlock(x, y, z, BLOCK.STONE);
  }
  assert.deepEqual(world.exportEdits(), []);
});

test("constructor and applyEdits preserve AIR and placed-block overrides", () => {
  const baseline = new World(4137);
  const surface = baseline.surfaceY(3, 3);
  const initialEdits = [
    { x: 3, y: surface, z: 3, block: BLOCK.AIR },
    { x: 4, y: WORLD.height - 1, z: 4, block: BLOCK.WORKBENCH },
  ];
  const world = new World(4137, initialEdits);

  assert.equal(world.getBlock(3, surface, 3), BLOCK.AIR);
  assert.equal(world.getBlock(4, WORLD.height - 1, 4), BLOCK.WORKBENCH);
  assert.deepEqual(world.exportEdits(), initialEdits);

  const applied = { x: 5, y: WORLD.height - 1, z: 5, block: BLOCK.STONE } as const;
  world.applyEdits([applied]);
  assert.equal(world.getBlock(applied.x, applied.y, applied.z), BLOCK.STONE);
  assert.deepEqual(world.exportEdits(), [...initialEdits, applied]);
});

test("redberry decorations are deterministic and have stable unique keys", () => {
  const a = new World(4137);
  const b = new World(4137);
  const first = a.decorations();
  const repeated = a.decorations();

  assert.ok(first.length > 0);
  assert.deepEqual(first, repeated);
  assert.deepEqual(first, b.decorations());
  assert.equal(new Set(first.map(({ key }) => key)).size, first.length);
  for (const decoration of first) {
    assert.equal(decoration.kind, "redberry");
    assert.match(decoration.key, /^redberry:\d+:\d+:\d+$/);
  }
});

test("terrain uses grass or sand over three subsurface layers and seeded stone", () => {
  const world = new World(4137);
  let grass: { x: number; y: number; z: number } | undefined;
  let sand: { x: number; y: number; z: number } | undefined;

  for (let x = 0; x < WORLD.size && (!grass || !sand); x += 1) {
    for (let z = 0; z < WORLD.size && (!grass || !sand); z += 1) {
      const y = world.surfaceY(x, z);
      if (y >= 17 && !grass) grass = { x, y, z };
      if (y < 17 && !sand) sand = { x, y, z };
    }
  }
  if (!grass || !sand) assert.fail("expected both grass and sand terrain columns");

  assert.equal(world.getBlock(grass.x, grass.y, grass.z), BLOCK.GRASS);
  for (let depth = 1; depth <= 3; depth += 1) {
    assert.equal(world.getBlock(grass.x, grass.y - depth, grass.z), BLOCK.DIRT);
  }
  assert.equal(world.getBlock(grass.x, grass.y - 4, grass.z), BLOCK.STONE);

  assert.equal(world.getBlock(sand.x, sand.y, sand.z), BLOCK.SAND);
  for (let depth = 1; depth <= 3; depth += 1) {
    assert.equal(world.getBlock(sand.x, sand.y - depth, sand.z), BLOCK.SAND);
  }
});

test("block registry and every exported definition are frozen", () => {
  assert.equal(Object.isFrozen(BLOCKS), true);
  for (const definition of Object.values(BLOCKS)) assert.equal(Object.isFrozen(definition), true);
});

test("amber lamp is block 9 with a solid ninth atlas tile definition", () => {
  assert.equal(BLOCK.AMBER_LAMP, 9);
  assert.equal(ATLAS_TILE_COUNT, 9);
  assert.deepEqual(BLOCKS[BLOCK.AMBER_LAMP], {
    id: BLOCK.AMBER_LAMP,
    tile: 8,
    solid: true,
  });
});

test("an amber lamp mesh keeps ninth-tile UVs inside the atlas", () => {
  const world = World.empty(1, 1, 1);
  world.setBlock(0, 0, 0, BLOCK.AMBER_LAMP);
  const mesh = meshChunk(world, 0, 0);
  const uValues = Array.from(mesh.uvs).filter((_, index) => index % 2 === 0);

  assert.equal(mesh.indices.length / 6, 6);
  assert.ok(mesh.uvs.every((uv) => uv >= 0 && uv <= 1));
  assert.ok(Math.abs(Math.min(...uValues) - 8 / 9) < 1e-6);
  assert.ok(Math.abs(Math.max(...uValues) - 1) < 1e-6);
});

test("chunk meshing removes the shared face between adjacent blocks", () => {
  const world = World.empty(2, 2, 2);
  world.setBlock(0, 0, 0, BLOCK.STONE);
  world.setBlock(1, 0, 0, BLOCK.STONE);
  const mesh = meshChunk(world, 0, 0);
  assert.equal(mesh.indices.length / 6, 10);
});

test("chunk mesh fields are consistent typed arrays with valid geometry data", () => {
  const world = World.empty(2, 2, 2);
  world.setBlock(0, 0, 0, BLOCK.GRASS);
  const mesh = meshChunk(world, 0, 0);

  assert.ok(mesh.positions instanceof Float32Array);
  assert.ok(mesh.normals instanceof Float32Array);
  assert.ok(mesh.uvs instanceof Float32Array);
  assert.ok(mesh.shades instanceof Float32Array);
  assert.ok(mesh.indices instanceof Uint32Array);

  const vertexCount = mesh.positions.length / 3;
  assert.ok(vertexCount > 0);
  assert.equal(mesh.positions.length % 3, 0);
  assert.equal(mesh.normals.length, vertexCount * 3);
  assert.equal(mesh.uvs.length, vertexCount * 2);
  assert.equal(mesh.shades.length, vertexCount);
  assert.equal(mesh.indices.length % 6, 0);
  assert.ok(mesh.indices.every((index) => index < vertexCount));
  assert.ok(mesh.uvs.every((uv) => uv >= 0 && uv <= 1));
  assert.ok(mesh.shades.every((shade) => shade >= 0 && shade <= 1));

  for (let offset = 0; offset < mesh.normals.length; offset += 3) {
    const normal = [mesh.normals[offset], mesh.normals[offset + 1], mesh.normals[offset + 2]];
    assert.ok(normal.every((component) => component === -1 || component === 0 || component === 1));
    assert.equal(normal.reduce<number>((sum, component) => sum + Math.abs(component), 0), 1);
  }

  for (let offset = 0; offset < mesh.indices.length; offset += 3) {
    const a = mesh.indices[offset];
    const b = mesh.indices[offset + 1];
    const c = mesh.indices[offset + 2];
    const ax = mesh.positions[a * 3];
    const ay = mesh.positions[a * 3 + 1];
    const az = mesh.positions[a * 3 + 2];
    const ab = [mesh.positions[b * 3] - ax, mesh.positions[b * 3 + 1] - ay, mesh.positions[b * 3 + 2] - az];
    const ac = [mesh.positions[c * 3] - ax, mesh.positions[c * 3 + 1] - ay, mesh.positions[c * 3 + 2] - az];
    const cross = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const dot =
      cross[0] * mesh.normals[a * 3] +
      cross[1] * mesh.normals[a * 3 + 1] +
      cross[2] * mesh.normals[a * 3 + 2];
    assert.ok(dot > 0, `triangle ${offset / 3} winding must agree with its face normal`);
  }
});

test("chunk boundary neighbors cull the shared x face in both meshes", () => {
  const world = World.empty(32, 1, 1);
  world.setBlock(15, 0, 0, BLOCK.STONE);
  world.setBlock(16, 0, 0, BLOCK.STONE);

  assert.equal(meshChunk(world, 0, 0).indices.length / 6, 5);
  assert.equal(meshChunk(world, 1, 0).indices.length / 6, 5);
});
