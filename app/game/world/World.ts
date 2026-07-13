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

  constructor(readonly seed: number, edits: WorldEdit[] = []) {
    this.terrain = createTerrain(seed, this.bounds.width, this.bounds.height, this.bounds.depth);
    this.applyEdits(edits);
  }

  static empty(width: number, height: number, depth: number): World {
    const world = new World(0);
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
    return this.terrain?.blockAt(x, y, z) ?? BLOCK.AIR;
  }

  setBlock(x: number, y: number, z: number, block: BlockId): boolean {
    if (!this.inBounds(x, y, z)) return false;
    const changed = this.getBlock(x, y, z) !== block;
    this.edits.set(keyFor(x, y, z), block);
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
}
