import type { ItemId, Vec3 } from "../types";
import { blockDefinition } from "../world/blocks";
import { mulberry32 } from "../world/terrain";
import type { World } from "../world/World";

const MAX_CREATURES = 4;
const MAX_SPAWN_ATTEMPTS = 256;
const MIN_SPAWN_DISTANCE = 14;
const MAX_SPAWN_DISTANCE = 24;
const DETECTION_LOSS_BUFFER = 5;
const PURSUIT_SPEED = 1.8;
const MOVEMENT_STEP = 0.25;
const CONTACT_DISTANCE = 0.9;
const CONTACT_COOLDOWN = 1.1;
const HEALTH = 6;
const HIT_FLASH_SECONDS = 0.18;
const AMBER_DROP_CHANCE = 0.4;
const SPAWN_RANDOM_SALT = 0x6a09e667;
const EPSILON = 1e-10;

export type CreatureSnapshot = {
  id: number;
  position: Vec3;
  health: number;
  flash: number;
};

type Creature = CreatureSnapshot & {
  contactCooldown: number;
};

type Drop = { item: ItemId; position: Vec3 };

type TickContext = {
  timeOfDay: number;
  player: Vec3;
  world: World;
};

function clonePosition(position: Vec3): Vec3 {
  return { ...position };
}

function isNight(timeOfDay: number): boolean {
  return Number.isFinite(timeOfDay) && (timeOfDay >= 0.72 || timeOfDay < 0.08);
}

function horizontalDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function validSurfaceY(world: World, x: number, z: number): number | null {
  if (x < 0 || z < 0 || x >= world.width || z >= world.depth) return null;
  for (let y = world.height - 2; y >= 0; y -= 1) {
    if (
      blockDefinition(world.getBlock(x, y, z)).solid &&
      !blockDefinition(world.getBlock(x, y + 1, z)).solid
    ) {
      return y + 1;
    }
  }
  return null;
}

function canOccupy(world: World, position: Vec3): boolean {
  if (
    position.x < 0 ||
    position.y < 0 ||
    position.z < 0 ||
    position.x >= world.width ||
    position.y >= world.height ||
    position.z >= world.depth
  ) {
    return false;
  }
  return !blockDefinition(
    world.getBlock(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)),
  ).solid;
}

export class CreatureSystem {
  private readonly creatures: Creature[] = [];
  private readonly spawnRandom: () => number;
  private readonly dropRandom: () => number;
  private readonly pendingDrops: Drop[] = [];
  private nextId = 1;

  constructor(seed: number) {
    const normalizedSeed = Number.isFinite(seed) ? seed : 0;
    this.spawnRandom = mulberry32(normalizedSeed ^ SPAWN_RANDOM_SALT);
    this.dropRandom = mulberry32(normalizedSeed);
  }

  tick(dt: number, context: TickContext): { playerDamage: number; drops: Drop[] } {
    const drops = this.consumeDrops();
    if (!isNight(context.timeOfDay)) {
      this.creatures.length = 0;
      return { playerDamage: 0, drops };
    }

    const elapsed = Number.isFinite(dt) && dt > 0 ? dt : 0;
    let playerDamage = 0;
    for (const creature of this.creatures) {
      creature.flash = Math.max(0, creature.flash - elapsed);
      creature.contactCooldown = Math.max(0, creature.contactCooldown - elapsed);
      this.pursue(creature, context.player, context.world, elapsed);
      if (
        Math.hypot(
          creature.position.x - context.player.x,
          creature.position.y - context.player.y,
          creature.position.z - context.player.z,
        ) <= CONTACT_DISTANCE &&
        creature.contactCooldown <= EPSILON
      ) {
        playerDamage += 1;
        creature.contactCooldown = CONTACT_COOLDOWN;
      }
    }

    this.fillSpawnCap(context.player, context.world);
    return { playerDamage, drops };
  }

  attack(id: number, damage: number): boolean {
    if (!Number.isFinite(damage) || damage <= 0) return false;
    const index = this.creatures.findIndex((creature) => creature.id === id);
    if (index < 0) return false;

    const creature = this.creatures[index];
    creature.health = Math.max(0, creature.health - damage);
    creature.flash = HIT_FLASH_SECONDS;
    if (creature.health > 0) return true;

    this.creatures.splice(index, 1);
    if (this.dropRandom() < AMBER_DROP_CHANCE) {
      this.pendingDrops.push({ item: "amber", position: clonePosition(creature.position) });
    }
    return true;
  }

  snapshot(): CreatureSnapshot[] {
    return this.creatures.map(({ id, position, health, flash }) => ({
      id,
      position: clonePosition(position),
      health,
      flash,
    }));
  }

  private pursue(creature: Creature, player: Vec3, world: World, dt: number): void {
    if (dt <= 0) return;
    const distance = horizontalDistance(creature.position, player);
    if (
      !Number.isFinite(distance) ||
      distance <= CONTACT_DISTANCE ||
      distance > MAX_SPAWN_DISTANCE + DETECTION_LOSS_BUFFER
    ) {
      return;
    }

    const travel = Math.min(PURSUIT_SPEED * dt, distance - CONTACT_DISTANCE);
    const dx = ((player.x - creature.position.x) / distance) * travel;
    const dz = ((player.z - creature.position.z) / distance) * travel;
    const steps = Math.max(1, Math.ceil(travel / MOVEMENT_STEP));
    const stepX = dx / steps;
    const stepZ = dz / steps;

    for (let step = 0; step < steps; step += 1) {
      const nextX = { ...creature.position, x: creature.position.x + stepX };
      if (canOccupy(world, nextX)) creature.position.x = nextX.x;
      const nextZ = { ...creature.position, z: creature.position.z + stepZ };
      if (canOccupy(world, nextZ)) creature.position.z = nextZ.z;
    }
  }

  private fillSpawnCap(player: Vec3, world: World): void {
    let attempts = 0;
    while (this.creatures.length < MAX_CREATURES && attempts < MAX_SPAWN_ATTEMPTS) {
      attempts += 1;
      const angle = this.spawnRandom() * Math.PI * 2;
      const radius = MIN_SPAWN_DISTANCE + this.spawnRandom() * (MAX_SPAWN_DISTANCE - MIN_SPAWN_DISTANCE);
      const x = Math.floor(player.x + Math.cos(angle) * radius);
      const z = Math.floor(player.z + Math.sin(angle) * radius);
      const y = validSurfaceY(world, x, z);
      if (y === null) continue;

      const position = { x: x + 0.5, y, z: z + 0.5 };
      const distance = horizontalDistance(position, player);
      if (distance < MIN_SPAWN_DISTANCE || distance > MAX_SPAWN_DISTANCE) continue;
      if (
        this.creatures.some((creature) =>
          Math.floor(creature.position.x) === x &&
          Math.floor(creature.position.y) === y &&
          Math.floor(creature.position.z) === z,
        )
      ) {
        continue;
      }

      this.creatures.push({
        id: this.nextId,
        position,
        health: HEALTH,
        flash: 0,
        contactCooldown: 0,
      });
      this.nextId += 1;
    }
  }

  private consumeDrops(): Drop[] {
    const drops = this.pendingDrops.map(({ item, position }) => ({ item, position: clonePosition(position) }));
    this.pendingDrops.length = 0;
    return drops;
  }
}
