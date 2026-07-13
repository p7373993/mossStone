import { WORLD } from "../config";
import { BLOCK, type BlockId, type Vec3 } from "../types";
import { createTerrain, type Terrain } from "./terrain";

export type WorldEdit = { x: number; y: number; z: number; block: BlockId };
export type Decoration = { kind: "redberry"; position: Vec3; key: string };

type Bounds = { width: number; height: number; depth: number };

function keyFor(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

export class World {
  private readonly edits = new Map<string, BlockId>();
  private bounds: Bounds = { width: WORLD.size, height: WORLD.height, depth: WORLD.size };
  private terrain: Terrain | null;
  private blockCache: Uint8Array | undefined;
  private generatedMask: Uint8Array | undefined;

  constructor(readonly seed: number, edits: WorldEdit[] = [], terrain?: Terrain | null) {
    this.terrain = terrain === undefined
      ? createTerrain(seed, this.bounds.width, this.bounds.height, this.bounds.depth)
      : terrain;
    this.applyEdits(edits);
  }

  static empty(width: number, height: number, depth: number): World {
    const world = new World(0, [], null);
    world.bounds = {
      width: Math.max(0, Math.trunc(width)),
      height: Math.max(0, Math.trunc(height)),
      depth: Math.max(0, Math.trunc(depth)),
    };
    world.terrain = null;
    world.edits.clear();
    return world;
  }

  get width(): number {
    return this.bounds.width;
  }

  get height(): number {
    return this.bounds.height;
  }

  get depth(): number {
    return this.bounds.depth;
  }

  getBlock(x: number, y: number, z: number): BlockId {
    if (!this.inBounds(x, y, z)) return BLOCK.AIR;
    const edit = this.edits.get(keyFor(x, y, z));
    if (edit !== undefined) return edit;
    if (!this.terrain) return BLOCK.AIR;

    this.ensureProceduralCache();
    const index = this.cacheIndex(x, y, z);
    if (this.generatedMask[index] === 0) {
      this.blockCache[index] = this.terrain.blockAt(x, y, z);
      this.generatedMask[index] = 1;
    }
    return this.blockCache[index] as BlockId;
  }

  setBlock(x: number, y: number, z: number, block: BlockId): boolean {
    if (!this.inBounds(x, y, z)) return false;
    const key = keyFor(x, y, z);
    const edit = this.edits.get(key);
    let changed: boolean;
    if (edit !== undefined) {
      changed = edit !== block;
    } else if (!this.terrain) {
      changed = block !== BLOCK.AIR;
    } else {
      const index = this.cacheIndex(x, y, z);
      changed = this.generatedMask?.[index] === 1
        ? this.blockCache?.[index] !== block
        : true;
    }
    this.edits.set(key, block);
    return changed;
  }

  surfaceY(x: number, z: number): number {
    if (!Number.isInteger(x) || !Number.isInteger(z) || x < 0 || z < 0 || x >= this.width || z >= this.depth) {
      return -1;
    }
    return this.terrain?.surfaceY(x, z) ?? -1;
  }

  decorations(): Decoration[] {
    if (!this.terrain) return [];
    return this.terrain.decorations().map(({ kind, key, position }) => ({
      kind,
      key,
      position: { ...position },
    }));
  }

  exportEdits(): WorldEdit[] {
    return [...this.edits].map(([key, block]) => {
      const [x, y, z] = key.split(",").map(Number);
      return { x, y, z, block };
    });
  }

  applyEdits(edits: readonly WorldEdit[]): Vec3[] {
    const changed: Vec3[] = [];
    for (const { x, y, z, block } of edits) {
      if (this.setBlock(x, y, z, block)) changed.push({ x, y, z });
    }
    return changed;
  }

  private inBounds(x: number, y: number, z: number): boolean {
    return (
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      Number.isInteger(z) &&
      x >= 0 &&
      y >= 0 &&
      z >= 0 &&
      x < this.width &&
      y < this.height &&
      z < this.depth
    );
  }

  private cacheIndex(x: number, y: number, z: number): number {
    return x + this.width * (z + this.depth * y);
  }

  private ensureProceduralCache(): void {
    if (this.blockCache && this.generatedMask) return;
    const cells = this.width * this.height * this.depth;
    this.blockCache = new Uint8Array(cells);
    this.generatedMask = new Uint8Array(cells);
  }
}
