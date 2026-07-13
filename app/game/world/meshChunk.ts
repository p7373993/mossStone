import { WORLD } from "../config";
import { ATLAS_TILE_COUNT } from "../rendering/textureAtlas";
import { BLOCK } from "../types";
import { blockDefinition } from "./blocks";
import type { World } from "./World";

export type MeshData = {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  shades: Float32Array;
  indices: Uint32Array;
};

type Face = {
  neighbor: readonly [number, number, number];
  normal: readonly [number, number, number];
  corners: readonly (readonly [number, number, number])[];
  shade: number;
};

const FACES: readonly Face[] = [
  { neighbor: [1, 0, 0], normal: [1, 0, 0], corners: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]], shade: 0.85 },
  { neighbor: [-1, 0, 0], normal: [-1, 0, 0], corners: [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]], shade: 0.8 },
  { neighbor: [0, 1, 0], normal: [0, 1, 0], corners: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], shade: 1 },
  { neighbor: [0, -1, 0], normal: [0, -1, 0], corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], shade: 0.55 },
  { neighbor: [0, 0, 1], normal: [0, 0, 1], corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], shade: 0.75 },
  { neighbor: [0, 0, -1], normal: [0, 0, -1], corners: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], shade: 0.7 },
];

export function meshChunk(world: World, chunkX: number, chunkZ: number): MeshData {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const shades: number[] = [];
  const indices: number[] = [];
  const startX = Math.trunc(chunkX) * WORLD.chunkSize;
  const startZ = Math.trunc(chunkZ) * WORLD.chunkSize;

  for (let x = startX; x < startX + WORLD.chunkSize; x += 1) {
    for (let y = 0; y < world.height; y += 1) {
      for (let z = startZ; z < startZ + WORLD.chunkSize; z += 1) {
        const block = world.getBlock(x, y, z);
        if (block === BLOCK.AIR) continue;
        const { tile } = blockDefinition(block);
        const u0 = tile / ATLAS_TILE_COUNT;
        const u1 = (tile + 1) / ATLAS_TILE_COUNT;

        for (const face of FACES) {
          const [neighborX, neighborY, neighborZ] = face.neighbor;
          if (world.getBlock(x + neighborX, y + neighborY, z + neighborZ) !== BLOCK.AIR) continue;

          const vertex = positions.length / 3;
          for (const [cornerX, cornerY, cornerZ] of face.corners) {
            positions.push(x + cornerX, y + cornerY, z + cornerZ);
            normals.push(...face.normal);
            shades.push(face.shade);
          }
          uvs.push(u0, 0, u1, 0, u1, 1, u0, 1);
          indices.push(vertex, vertex + 1, vertex + 2, vertex, vertex + 2, vertex + 3);
        }
      }
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    shades: new Float32Array(shades),
    indices: new Uint32Array(indices),
  };
}
