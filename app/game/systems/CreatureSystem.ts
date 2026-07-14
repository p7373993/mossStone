import type { ItemId, Vec3 } from "../types";
import { blockDefinition } from "../world/blocks";
import { mulberry32 } from "../world/terrain";
import type { World } from "../world/World";

const MAX_CREATURES = 4;
const MAX_SPAWN_ATTEMPTS = 256;
const MIN_SPAWN_DISTANCE = 14;
const MAX_SPAWN_DISTANCE = 24;
const DETECTION_RANGE = 18;
const CHASE_SPEED = 2.2;
const ROAM_SPEED = 0.55;
const ROAM_TURN_SECONDS = 1.75;
const ROAM_FIXED_STEP_SECONDS = 1 / 60;
const MAX_ROAM_STEPS_PER_TICK = 360;
const MOVEMENT_STEP = 0.25;
const KNOCKBACK_DISTANCE = 0.6;
const WINDUP_ENTRY_DISTANCE = 1.65;
const WINDUP_SECONDS = 0.45;
const HIT_CONFIRM_DISTANCE = 1.85;
const RECOVER_SECONDS = 0.9;
const STAGGER_SECONDS = 0.18;
const HEALTH = 6;
const HIT_FLASH_SECONDS = 0.18;
const AMBER_DROP_CHANCE = 0.4;
const SPAWN_RANDOM_SALT = 0x6a09e667;
const EPSILON = 1e-10;

export type CreatureState = "roam" | "chase" | "windup" | "recover" | "stagger";

export type CreatureSnapshot = {
  id: number;
  position: Vec3;
  health: number;
  flash: number;
  state: CreatureState;
  yaw: number;
  animationPhase: number;
};

type Creature = CreatureSnapshot & {
  stateTimer: number;
  roamAccumulator: number;
  roamHeading: number;
  roamTimer: number;
  roamTurn: number;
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

function spatialDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function roamHeading(seed: number, id: number, turn: number): number {
  let value = (seed ^ Math.imul(id, 0x9e3779b1) ^ Math.imul(turn + 1, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  value = Math.imul(value, 0x846ca68b);
  value ^= value >>> 16;
  return ((value >>> 0) / 0x1_0000_0000) * Math.PI * 2;
}

function canStandAt(world: World, x: number, y: number, z: number): boolean {
  if (
    x < 0 ||
    y < 1 ||
    z < 0 ||
    x >= world.width ||
    y + 1 >= world.height ||
    z >= world.depth
  ) {
    return false;
  }
  return (
    blockDefinition(world.getBlock(x, y - 1, z)).solid &&
    !blockDefinition(world.getBlock(x, y, z)).solid &&
    !blockDefinition(world.getBlock(x, y + 1, z)).solid
  );
}

export function resolveCreatureSurfaceStep(
  world: World,
  from: Vec3,
  x: number,
  z: number,
): Vec3 | null {
  if (!Number.isFinite(from.y) || !Number.isFinite(x) || !Number.isFinite(z)) return null;
  const cellX = Math.floor(x);
  const cellZ = Math.floor(z);
  const baseY = Math.floor(from.y);
  for (const y of [baseY, baseY + 1, baseY - 1]) {
    if (canStandAt(world, cellX, y, cellZ)) return { x, y, z };
  }
  return null;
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

export class CreatureSystem {
  private readonly creatures: Creature[] = [];
  private readonly spawnRandom: () => number;
  private readonly dropRandom: () => number;
  private readonly roamSeed: number;
  private readonly pendingDrops: Drop[] = [];
  private lastPlayer: Vec3 | null = null;
  private lastWorld: World | null = null;
  private nextId = 1;

  constructor(seed: number) {
    const normalizedSeed = Number.isFinite(seed) ? seed : 0;
    this.spawnRandom = mulberry32(normalizedSeed ^ SPAWN_RANDOM_SALT);
    this.dropRandom = mulberry32(normalizedSeed);
    this.roamSeed = normalizedSeed >>> 0;
  }

  tick(dt: number, context: TickContext): { playerDamage: number; drops: Drop[] } {
    this.lastPlayer = clonePosition(context.player);
    this.lastWorld = context.world;
    const drops = this.consumeDrops();
    if (!isNight(context.timeOfDay)) {
      this.creatures.length = 0;
      return { playerDamage: 0, drops };
    }

    const elapsed = Number.isFinite(dt) && dt > 0 ? dt : 0;
    let playerDamage = 0;
    for (const creature of this.creatures) {
      creature.flash = Math.max(0, creature.flash - elapsed);
      creature.animationPhase += elapsed;
      playerDamage += this.updateCreature(creature, context.player, context.world, elapsed);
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
    if (creature.health > 0) {
      creature.state = "stagger";
      creature.stateTimer = STAGGER_SECONDS;
      this.applyKnockback(creature);
      return true;
    }

    this.creatures.splice(index, 1);
    if (this.dropRandom() < AMBER_DROP_CHANCE) {
      this.pendingDrops.push({ item: "amber", position: clonePosition(creature.position) });
    }
    return true;
  }

  snapshot(): CreatureSnapshot[] {
    return this.creatures.map(({ id, position, health, flash, state, yaw, animationPhase }) => ({
      id,
      position: clonePosition(position),
      health,
      flash,
      state,
      yaw,
      animationPhase,
    }));
  }

  private updateCreature(creature: Creature, player: Vec3, world: World, dt: number): number {
    const navigationDistance = horizontalDistance(creature.position, player);
    const attackDistance = spatialDistance(creature.position, player);
    if (creature.state === "windup") {
      this.facePlayer(creature, player);
      creature.stateTimer = Math.max(0, creature.stateTimer - dt);
      if (creature.stateTimer > EPSILON) return 0;
      if (Number.isFinite(attackDistance) && attackDistance <= HIT_CONFIRM_DISTANCE + EPSILON) {
        creature.state = "recover";
        creature.stateTimer = RECOVER_SECONDS;
        return 1;
      }
      this.enterActiveState(creature, player);
      return 0;
    }

    if (creature.state === "recover" || creature.state === "stagger") {
      creature.stateTimer = Math.max(0, creature.stateTimer - dt);
      if (creature.stateTimer > EPSILON) return 0;
      this.enterActiveState(creature, player);
      return 0;
    }

    if (!Number.isFinite(navigationDistance) || navigationDistance > DETECTION_RANGE) {
      creature.state = "roam";
      creature.stateTimer = 0;
      this.roam(creature, world, dt);
      return 0;
    }
    if (Number.isFinite(attackDistance) && attackDistance <= WINDUP_ENTRY_DISTANCE + EPSILON) {
      this.beginWindup(creature, player);
      return 0;
    }

    creature.state = "chase";
    creature.stateTimer = 0;
    this.pursue(creature, player, world, dt);
    if (spatialDistance(creature.position, player) <= WINDUP_ENTRY_DISTANCE + EPSILON) {
      this.beginWindup(creature, player);
    }
    return 0;
  }

  private enterActiveState(creature: Creature, player: Vec3): void {
    const navigationDistance = horizontalDistance(creature.position, player);
    const attackDistance = spatialDistance(creature.position, player);
    if (!Number.isFinite(navigationDistance) || navigationDistance > DETECTION_RANGE) {
      creature.state = "roam";
      creature.stateTimer = 0;
    } else if (
      Number.isFinite(attackDistance) &&
      attackDistance <= WINDUP_ENTRY_DISTANCE + EPSILON
    ) {
      this.beginWindup(creature, player);
    } else {
      creature.state = "chase";
      creature.stateTimer = 0;
      this.facePlayer(creature, player);
    }
  }

  private beginWindup(creature: Creature, player: Vec3): void {
    creature.state = "windup";
    creature.stateTimer = WINDUP_SECONDS;
    this.facePlayer(creature, player);
  }

  private facePlayer(creature: Creature, player: Vec3): void {
    const dx = player.x - creature.position.x;
    const dz = player.z - creature.position.z;
    if (!Number.isFinite(dx) || !Number.isFinite(dz) || Math.hypot(dx, dz) <= EPSILON) return;
    creature.yaw = Math.atan2(-dx, -dz);
  }

  private roam(creature: Creature, world: World, dt: number): void {
    const maximumAccumulatedTime = ROAM_FIXED_STEP_SECONDS * MAX_ROAM_STEPS_PER_TICK;
    creature.roamAccumulator = Math.min(
      maximumAccumulatedTime,
      creature.roamAccumulator + dt,
    );
    const stepCount = Math.min(
      MAX_ROAM_STEPS_PER_TICK,
      Math.floor((creature.roamAccumulator + EPSILON) / ROAM_FIXED_STEP_SECONDS),
    );
    for (let step = 0; step < stepCount; step += 1) {
      this.integrateRoamStep(creature, world, ROAM_FIXED_STEP_SECONDS);
    }
    creature.roamAccumulator = Math.max(
      0,
      creature.roamAccumulator - stepCount * ROAM_FIXED_STEP_SECONDS,
    );
  }

  private integrateRoamStep(creature: Creature, world: World, dt: number): void {
    let remaining = dt;
    while (remaining > EPSILON) {
      if (creature.roamTimer <= EPSILON) {
        creature.roamTurn += 1;
        creature.roamHeading = roamHeading(this.roamSeed, creature.id, creature.roamTurn);
        creature.roamTimer = ROAM_TURN_SECONDS;
      }

      const duration = Math.min(remaining, creature.roamTimer);
      const dx = Math.cos(creature.roamHeading) * ROAM_SPEED * duration;
      const dz = Math.sin(creature.roamHeading) * ROAM_SPEED * duration;
      creature.yaw = Math.atan2(-dx, -dz);
      this.moveWithTerrainCandidates(creature, world, dx, dz);
      remaining = Math.max(0, remaining - duration);
      creature.roamTimer = Math.max(0, creature.roamTimer - duration);
    }
  }

  private pursue(creature: Creature, player: Vec3, world: World, dt: number): void {
    if (dt <= 0) return;
    const distance = horizontalDistance(creature.position, player);
    if (!Number.isFinite(distance) || distance <= WINDUP_ENTRY_DISTANCE) return;

    this.facePlayer(creature, player);
    const travel = Math.min(CHASE_SPEED * dt, distance - WINDUP_ENTRY_DISTANCE);
    const dx = ((player.x - creature.position.x) / distance) * travel;
    const dz = ((player.z - creature.position.z) / distance) * travel;
    this.moveWithTerrainCandidates(creature, world, dx, dz);
  }

  private moveWithTerrainCandidates(
    creature: Creature,
    world: World,
    dx: number,
    dz: number,
  ): void {
    const travel = Math.hypot(dx, dz);
    if (!Number.isFinite(travel) || travel <= EPSILON) return;
    const steps = Math.max(1, Math.ceil(travel / MOVEMENT_STEP));
    const stepX = dx / steps;
    const stepZ = dz / steps;

    for (let step = 0; step < steps; step += 1) {
      const next = this.resolveMovementCandidate(world, creature.position, stepX, stepZ);
      if (next) creature.position = next;
    }
  }

  private applyKnockback(creature: Creature): void {
    if (!this.lastWorld) return;
    let dx = this.lastPlayer ? creature.position.x - this.lastPlayer.x : Number.NaN;
    let dz = this.lastPlayer ? creature.position.z - this.lastPlayer.z : Number.NaN;
    let distance = Math.hypot(dx, dz);
    if (!Number.isFinite(distance) || distance <= EPSILON) {
      dx = Math.sin(creature.yaw);
      dz = Math.cos(creature.yaw);
      distance = Math.hypot(dx, dz);
    }
    if (!Number.isFinite(distance) || distance <= EPSILON) return;

    const steps = Math.max(1, Math.ceil(KNOCKBACK_DISTANCE / MOVEMENT_STEP));
    const stepX = (dx / distance) * (KNOCKBACK_DISTANCE / steps);
    const stepZ = (dz / distance) * (KNOCKBACK_DISTANCE / steps);
    for (let step = 0; step < steps; step += 1) {
      const next = resolveCreatureSurfaceStep(
        this.lastWorld,
        creature.position,
        creature.position.x + stepX,
        creature.position.z + stepZ,
      );
      if (!next) break;
      creature.position = next;
    }
  }

  private resolveMovementCandidate(world: World, from: Vec3, dx: number, dz: number): Vec3 | null {
    const candidates: Array<readonly [number, number]> = [
      [from.x + dx, from.z + dz],
      [from.x + dx, from.z],
      [from.x, from.z + dz],
      [from.x - dz, from.z + dx],
      [from.x + dz, from.z - dx],
    ];
    const seen = new Set<string>();
    for (const [x, z] of candidates) {
      if (Math.hypot(x - from.x, z - from.z) <= EPSILON) continue;
      const key = `${x},${z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const resolved = resolveCreatureSurfaceStep(world, from, x, z);
      if (resolved) return resolved;
    }
    return null;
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
        state: "roam",
        yaw: 0,
        animationPhase: 0,
        stateTimer: 0,
        roamAccumulator: 0,
        roamHeading: roamHeading(this.roamSeed, this.nextId, 0),
        roamTimer: ROAM_TURN_SECONDS,
        roamTurn: 0,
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
