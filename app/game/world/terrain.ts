import { createNoise2D } from "simplex-noise";
import { BLOCK, type BlockId, type Vec3 } from "../types";

export type TerrainDecoration = {
  kind: "redberry";
  position: Vec3;
  key: string;
};

export type Terrain = {
  blockAt(x: number, y: number, z: number): BlockId;
  surfaceY(x: number, z: number): number;
  decorations(): TerrainDecoration[];
};

export function canonicalSpawn(
  terrain: Pick<Terrain, "surfaceY">,
  width: number,
  depth: number,
): Vec3 {
  const blockX = Math.floor(width / 2);
  const blockZ = Math.floor(depth / 2);
  return {
    x: blockX + 0.5,
    y: terrain.surfaceY(blockX, blockZ) + 1,
    z: blockZ + 0.5,
  };
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomAt(seed: number, x: number, z: number, salt: number): number {
  let value = seed ^ salt ^ Math.imul(x, 0x1f123bb5) ^ Math.imul(z, 0x5f356495);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  return ((value ^ (value >>> 16)) >>> 0) / 4_294_967_296;
}

export function createTerrain(seed: number, width: number, height: number, depth: number): Terrain {
  const largeNoise = createNoise2D(mulberry32(seed));
  const detailNoise = createNoise2D(mulberry32(seed ^ 0x9e3779b9));
  const amberNoise = createNoise2D(mulberry32(seed ^ 0x51ed270b));
  const spawnX = Math.floor(width / 2);
  const spawnZ = Math.floor(depth / 2);
  let decorationCache: TerrainDecoration[] | undefined;

  const surfaceY = (x: number, z: number): number =>
    18 + Math.round(largeNoise(x / 48, z / 48) * 6 + detailNoise(x / 12, z / 12) * 2);

  const isTreeAnchor = (x: number, z: number): boolean => {
    if (x < 2 || z < 2 || x >= width - 2 || z >= depth - 2 || surfaceY(x, z) < 17) return false;
    if (Math.abs(x - spawnX) <= 2 && Math.abs(z - spawnZ) <= 2) return false;
    return randomAt(seed, x, z, 0x2c9277b5) < 0.022;
  };

  const trunkHeight = (x: number, z: number): number =>
    3 + Math.floor(randomAt(seed, x, z, 0x6d5a56da) * 2);

  const treeBlockAt = (x: number, y: number, z: number): BlockId => {
    if (isTreeAnchor(x, z)) {
      const ground = surfaceY(x, z);
      const height = trunkHeight(x, z);
      if (y > ground && y <= ground + height) return BLOCK.LOG;
    }

    for (let treeX = x - 2; treeX <= x + 2; treeX += 1) {
      for (let treeZ = z - 2; treeZ <= z + 2; treeZ += 1) {
        if (!isTreeAnchor(treeX, treeZ)) continue;
        const crownY = surfaceY(treeX, treeZ) + trunkHeight(treeX, treeZ);
        const relativeY = y - crownY;
        if (relativeY < -1 || relativeY > 1) continue;
        const radius = relativeY === 1 ? 1 : 2;
        const dx = Math.abs(x - treeX);
        const dz = Math.abs(z - treeZ);
        if (dx <= radius && dz <= radius && (radius < 2 || dx < 2 || dz < 2)) return BLOCK.LEAVES;
      }
    }

    return BLOCK.AIR;
  };

  const blockAt = (x: number, y: number, z: number): BlockId => {
    const surface = surfaceY(x, z);
    if (y > surface) return treeBlockAt(x, y, z);
    if (y === surface) return surface < 17 ? BLOCK.SAND : BLOCK.GRASS;
    if (y >= surface - 3) return surface < 17 ? BLOCK.SAND : BLOCK.DIRT;
    if (y < 12 && amberNoise(x / 5 + y * 0.31, z / 5 - y * 0.23) > 0.64) return BLOCK.AMBER_ORE;
    return BLOCK.STONE;
  };

  const decorations = (): TerrainDecoration[] => {
    if (!decorationCache) {
      decorationCache = [];
      for (let x = 1; x < width - 1; x += 1) {
        for (let z = 1; z < depth - 1; z += 1) {
          const y = surfaceY(x, z);
          if (y < 17 || y + 1 >= height || isTreeAnchor(x, z)) continue;
          if (randomAt(seed, x, z, 0x173dd7f9) >= 0.014) continue;
          decorationCache.push({
            kind: "redberry",
            position: { x: x + 0.5, y: y + 1, z: z + 0.5 },
            key: `redberry:${x}:${y + 1}:${z}`,
          });
        }
      }
    }
    return decorationCache;
  };

  return { blockAt, surfaceY, decorations };
}
