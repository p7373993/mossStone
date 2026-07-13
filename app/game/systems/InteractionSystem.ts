import { PHYSICS, WORLD } from "../config";
import { playerAabbIntersectsVoxel } from "../math/collision";
import { BLOCK, type BlockId, type ItemId, type Vec3 } from "../types";
import { blockDefinition } from "../world/blocks";
import type { Decoration, World } from "../world/World";
import type { InventorySystem } from "./InventorySystem";

const EPSILON = 1e-10;
const DECORATION_RADIUS = 0.65;

const BLOCK_HARDNESS: Readonly<Record<BlockId, number>> = Object.freeze({
  [BLOCK.AIR]: 0,
  [BLOCK.GRASS]: 0.45,
  [BLOCK.DIRT]: 0.55,
  [BLOCK.STONE]: 1.5,
  [BLOCK.LOG]: 1.2,
  [BLOCK.LEAVES]: 0.25,
  [BLOCK.AMBER_ORE]: 2,
  [BLOCK.SAND]: 0.4,
  [BLOCK.WORKBENCH]: 1.2,
  [BLOCK.AMBER_LAMP]: 0.8,
});

const BLOCK_ITEMS: Readonly<Record<BlockId, ItemId | null>> = Object.freeze({
  [BLOCK.AIR]: null,
  [BLOCK.GRASS]: "grass",
  [BLOCK.DIRT]: "dirt",
  [BLOCK.STONE]: "stone",
  [BLOCK.LOG]: "log",
  [BLOCK.LEAVES]: "leaves",
  [BLOCK.AMBER_ORE]: "amber",
  [BLOCK.SAND]: "sand",
  [BLOCK.WORKBENCH]: "workbench",
  [BLOCK.AMBER_LAMP]: "amber_lamp",
});

const PLACEABLE_BLOCKS: Readonly<Partial<Record<ItemId, BlockId>>> = Object.freeze({
  grass: BLOCK.GRASS,
  dirt: BLOCK.DIRT,
  stone: BLOCK.STONE,
  log: BLOCK.LOG,
  leaves: BLOCK.LEAVES,
  sand: BLOCK.SAND,
  workbench: BLOCK.WORKBENCH,
  amber_lamp: BLOCK.AMBER_LAMP,
});

export type VoxelHit = {
  block: Vec3;
  normal: Vec3;
  distance: number;
};

export type BlockPrimaryCandidate = {
  kind: "block";
  distance: number;
  hit: VoxelHit;
};

export type CreaturePrimaryCandidate = {
  kind: "creature";
  id: number;
  distance: number;
};

export type DecorationPrimaryCandidate = {
  kind: "decoration";
  key: string;
  distance: number;
};

export type PrimaryTargetCandidate =
  | BlockPrimaryCandidate
  | CreaturePrimaryCandidate
  | DecorationPrimaryCandidate;

type RayAxis = { step: -1 | 0 | 1; maximum: number; delta: number };
type BlockTarget = Vec3 | VoxelHit;

function finiteVector(vector: Vec3): boolean {
  return Number.isFinite(vector.x) && Number.isFinite(vector.y) && Number.isFinite(vector.z);
}

function normalized(vector: Vec3): Vec3 | null {
  if (!finiteVector(vector)) return null;
  const length = Math.hypot(vector.x, vector.y, vector.z);
  if (length <= EPSILON) return null;
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

function rayAxis(origin: number, direction: number): RayAxis {
  if (direction > 0) {
    return { step: 1, maximum: (Math.floor(origin) + 1 - origin) / direction, delta: 1 / direction };
  }
  if (direction < 0) {
    return { step: -1, maximum: (origin - Math.floor(origin)) / -direction, delta: 1 / -direction };
  }
  return { step: 0, maximum: Number.POSITIVE_INFINITY, delta: Number.POSITIVE_INFINITY };
}

function targetBlock(target: BlockTarget): Vec3 {
  return "block" in target ? target.block : target;
}

function placementCell(target: BlockTarget): Vec3 {
  if (!("block" in target)) return target;
  return {
    x: target.block.x + target.normal.x,
    y: target.block.y + target.normal.y,
    z: target.block.z + target.normal.z,
  };
}

function integerPosition(position: Vec3): boolean {
  return Number.isInteger(position.x) && Number.isInteger(position.y) && Number.isInteger(position.z);
}

function toolSpeed(item: ItemId | undefined, block: BlockId): number {
  if ((block === BLOCK.STONE || block === BLOCK.AMBER_ORE) && item === "wood_pick") return 2;
  if ((block === BLOCK.STONE || block === BLOCK.AMBER_ORE) && item === "stone_pick") return 4;
  if ((block === BLOCK.LOG || block === BLOCK.LEAVES || block === BLOCK.WORKBENCH) && item === "stone_axe") return 4;
  return 1;
}

function canDropBlock(block: BlockId, tool: ItemId | undefined): boolean {
  if (block === BLOCK.STONE) return tool === "wood_pick" || tool === "stone_pick";
  if (block === BLOCK.AMBER_ORE) return tool === "stone_pick";
  return true;
}

export function raycastVoxel(
  world: World,
  origin: Vec3,
  direction: Vec3,
  maximumDistance: number = PHYSICS.reach,
): VoxelHit | null {
  if (!finiteVector(origin) || !Number.isFinite(maximumDistance) || maximumDistance <= 0) return null;
  const ray = normalized(direction);
  if (!ray) return null;
  const reach = Math.min(PHYSICS.reach, maximumDistance);
  const block = { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) };
  if (blockDefinition(world.getBlock(block.x, block.y, block.z)).solid) {
    return { block, normal: { x: 0, y: 0, z: 0 }, distance: 0 };
  }

  const axes = {
    x: rayAxis(origin.x, ray.x),
    y: rayAxis(origin.y, ray.y),
    z: rayAxis(origin.z, ray.z),
  };

  while (true) {
    let axis: "x" | "y" | "z";
    if (axes.x.maximum <= axes.y.maximum && axes.x.maximum <= axes.z.maximum) axis = "x";
    else if (axes.y.maximum <= axes.z.maximum) axis = "y";
    else axis = "z";

    const distance = axes[axis].maximum;
    if (distance > reach + EPSILON) return null;
    block[axis] += axes[axis].step;
    axes[axis].maximum += axes[axis].delta;
    if (!blockDefinition(world.getBlock(block.x, block.y, block.z)).solid) continue;

    const normal = { x: 0, y: 0, z: 0 };
    normal[axis] = -axes[axis].step;
    return { block: { ...block }, normal, distance: Math.max(0, distance) };
  }
}

export function findCreatureRayCandidate(
  creatures: ReadonlyArray<{ id: number; position: Vec3 }>,
  origin: Vec3,
  direction: Vec3,
  maximumDistance: number = PHYSICS.reach,
): CreaturePrimaryCandidate | null {
  if (!finiteVector(origin) || !Number.isFinite(maximumDistance) || maximumDistance <= 0) return null;
  const ray = normalized(direction);
  if (!ray) return null;
  const reach = Math.min(PHYSICS.reach, maximumDistance);
  let target: CreaturePrimaryCandidate | null = null;

  for (const creature of creatures) {
    if (!Number.isInteger(creature.id) || !finiteVector(creature.position)) continue;
    const offset = {
      x: creature.position.x - origin.x,
      y: creature.position.y + 0.5 - origin.y,
      z: creature.position.z - origin.z,
    };
    const distance = offset.x * ray.x + offset.y * ray.y + offset.z * ray.z;
    if (distance < 0 || distance > reach) continue;
    const miss = Math.hypot(
      offset.x - ray.x * distance,
      offset.y - ray.y * distance,
      offset.z - ray.z * distance,
    );
    if (miss <= 0.75 && (!target || distance < target.distance)) {
      target = { kind: "creature", id: creature.id, distance };
    }
  }
  return target;
}

export function resolveNearestPrimaryTarget(
  block: BlockPrimaryCandidate | null,
  creature: CreaturePrimaryCandidate | null,
  decoration: DecorationPrimaryCandidate | null,
): PrimaryTargetCandidate | null {
  const entity = creature && decoration
    ? creature.distance <= decoration.distance ? creature : decoration
    : creature ?? decoration;
  if (block && (!entity || block.distance <= entity.distance + EPSILON)) return block;
  return entity;
}

export class InteractionSystem {
  readonly dirtyChunks = new Set<string>();
  readonly harvestedDecorations = new Set<string>();
  private breakingKey: string | null = null;
  private breakingElapsed = 0;
  private breakingHardness = 0;
  private readonly decorations: ReadonlyArray<Decoration>;

  constructor(
    private readonly world: World,
    private readonly inventory: InventorySystem,
    harvestedDecorations: Iterable<string> = [],
  ) {
    this.decorations = world.decorations();
    for (const key of harvestedDecorations) this.harvestedDecorations.add(key);
  }

  get breakProgress(): number {
    if (this.breakingKey === null || this.breakingHardness <= 0) return 0;
    return Math.max(0, Math.min(1, this.breakingElapsed / this.breakingHardness));
  }

  breakBlock(target: BlockTarget, dt: number, selectedSlot = 0): boolean {
    const position = targetBlock(target);
    if (!integerPosition(position) || !Number.isFinite(dt) || dt <= 0) return false;
    const block = this.world.getBlock(position.x, position.y, position.z);
    if (block === BLOCK.AIR) {
      this.resetBreaking();
      return false;
    }

    const key = `${position.x},${position.y},${position.z}`;
    if (key !== this.breakingKey) {
      this.breakingKey = key;
      this.breakingElapsed = 0;
      this.breakingHardness = BLOCK_HARDNESS[block];
    }
    const selected = this.inventory.slots[selectedSlot];
    this.breakingElapsed += dt * toolSpeed(selected?.item, block);
    if (this.breakingElapsed + EPSILON < BLOCK_HARDNESS[block]) return false;

    const item = canDropBlock(block, selected?.item) ? BLOCK_ITEMS[block] : null;
    if (item && !this.inventory.add(item)) return false;
    this.world.setBlock(position.x, position.y, position.z, BLOCK.AIR);
    if (selected && (selected.item === "wood_pick" || selected.item === "stone_pick" || selected.item === "stone_axe")) {
      this.inventory.damageTool(selectedSlot);
    }
    this.markDirty(position);
    this.resetBreaking();
    return true;
  }

  cancelBreak(): void {
    this.resetBreaking();
  }

  placeBlock(target: BlockTarget, selectedSlot: number, playerPosition: Vec3): boolean {
    if (!Number.isInteger(selectedSlot) || selectedSlot < 0 || selectedSlot >= this.inventory.slots.length) return false;
    const position = placementCell(target);
    if (!integerPosition(position) || !finiteVector(playerPosition)) return false;
    if (
      position.x < 0 ||
      position.y < 0 ||
      position.z < 0 ||
      position.x >= this.world.width ||
      position.y >= this.world.height ||
      position.z >= this.world.depth ||
      this.world.getBlock(position.x, position.y, position.z) !== BLOCK.AIR ||
      playerAabbIntersectsVoxel(playerPosition, position)
    ) {
      return false;
    }

    const slot = this.inventory.slots[selectedSlot];
    const block = slot ? PLACEABLE_BLOCKS[slot.item] : undefined;
    if (!slot || block === undefined) return false;

    this.world.setBlock(position.x, position.y, position.z, block);
    this.inventory.slots[selectedSlot] = slot.count === 1 ? null : { ...slot, count: slot.count - 1 };
    this.markDirty(position);
    return true;
  }

  decorationCandidate(
    origin: Vec3,
    direction: Vec3,
    maximumDistance: number = PHYSICS.reach,
  ): DecorationPrimaryCandidate | null {
    if (!finiteVector(origin) || !Number.isFinite(maximumDistance) || maximumDistance <= 0) return null;
    const ray = normalized(direction);
    if (!ray) return null;
    const reach = Math.min(PHYSICS.reach, maximumDistance);
    let selected: DecorationPrimaryCandidate | null = null;

    for (const decoration of this.decorations) {
      if (decoration.kind !== "redberry" || this.harvestedDecorations.has(decoration.key)) continue;
      const offset = {
        x: decoration.position.x - origin.x,
        y: decoration.position.y - origin.y,
        z: decoration.position.z - origin.z,
      };
      const distance = offset.x * ray.x + offset.y * ray.y + offset.z * ray.z;
      if (distance < 0 || distance > reach) continue;
      const closest = {
        x: origin.x + ray.x * distance,
        y: origin.y + ray.y * distance,
        z: origin.z + ray.z * distance,
      };
      if (Math.hypot(
        closest.x - decoration.position.x,
        closest.y - decoration.position.y,
        closest.z - decoration.position.z,
      ) > DECORATION_RADIUS) {
        continue;
      }
      if (!selected || distance < selected.distance) {
        selected = { kind: "decoration", key: decoration.key, distance };
      }
    }

    return selected;
  }

  harvestDecoration(candidate: DecorationPrimaryCandidate): boolean {
    if (
      candidate.kind !== "decoration" ||
      !Number.isFinite(candidate.distance) ||
      candidate.distance < 0 ||
      candidate.distance > PHYSICS.reach ||
      this.harvestedDecorations.has(candidate.key) ||
      !this.decorations.some((decoration) =>
        decoration.kind === "redberry" && decoration.key === candidate.key)
      || !this.inventory.add("redberry", 2)
    ) {
      return false;
    }
    this.harvestedDecorations.add(candidate.key);
    return true;
  }

  isDecorationHarvested(key: string): boolean {
    return this.harvestedDecorations.has(key);
  }

  hasWorkbenchNearby(playerFeet: Vec3): boolean {
    if (!finiteVector(playerFeet)) return false;
    const origin = {
      x: Math.floor(playerFeet.x),
      y: Math.floor(playerFeet.y),
      z: Math.floor(playerFeet.z),
    };
    for (let x = origin.x - 3; x <= origin.x + 3; x += 1) {
      for (let y = origin.y - 3; y <= origin.y + 3; y += 1) {
        for (let z = origin.z - 3; z <= origin.z + 3; z += 1) {
          if (this.world.getBlock(x, y, z) === BLOCK.WORKBENCH) return true;
        }
      }
    }
    return false;
  }

  consumeDirtyChunks(): Array<{ x: number; z: number }> {
    const chunks = [...this.dirtyChunks].map((key) => {
      const [x, z] = key.split(",").map(Number);
      return { x, z };
    });
    this.dirtyChunks.clear();
    return chunks;
  }

  markBlocksDirty(positions: readonly Vec3[]): void {
    for (const position of positions) this.markDirty(position);
  }

  private resetBreaking(): void {
    this.breakingKey = null;
    this.breakingElapsed = 0;
    this.breakingHardness = 0;
  }

  private markDirty(position: Vec3): void {
    const chunkX = Math.floor(position.x / WORLD.chunkSize);
    const chunkZ = Math.floor(position.z / WORLD.chunkSize);
    const maximumChunkX = Math.ceil(this.world.width / WORLD.chunkSize) - 1;
    const maximumChunkZ = Math.ceil(this.world.depth / WORLD.chunkSize) - 1;
    const add = (x: number, z: number): void => {
      if (x >= 0 && z >= 0 && x <= maximumChunkX && z <= maximumChunkZ) this.dirtyChunks.add(`${x},${z}`);
    };

    add(chunkX, chunkZ);
    if (position.x % WORLD.chunkSize === 0) add(chunkX - 1, chunkZ);
    if (position.x % WORLD.chunkSize === WORLD.chunkSize - 1) add(chunkX + 1, chunkZ);
    if (position.z % WORLD.chunkSize === 0) add(chunkX, chunkZ - 1);
    if (position.z % WORLD.chunkSize === WORLD.chunkSize - 1) add(chunkX, chunkZ + 1);
  }
}
