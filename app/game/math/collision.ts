import { PHYSICS } from "../config";
import type { Vec3 } from "../types";
import { blockDefinition } from "../world/blocks";
import type { World } from "../world/World";

export const PLAYER_WIDTH = 0.62;
export const PLAYER_HEIGHT = 1.78;
export const PLAYER_EYE_HEIGHT = 1.62;

const HALF_WIDTH = PLAYER_WIDTH / 2;
const EPSILON = 1e-10;

type Axis = "x" | "y" | "z";
type Bounds = { min: Vec3; max: Vec3 };

export type MoveResult = {
  position: Vec3;
  velocity: Vec3;
  grounded: boolean;
  fallDistance: number;
};

function playerBounds(position: Vec3): Bounds {
  return {
    min: { x: position.x - HALF_WIDTH, y: position.y, z: position.z - HALF_WIDTH },
    max: { x: position.x + HALF_WIDTH, y: position.y + PLAYER_HEIGHT, z: position.z + HALF_WIDTH },
  };
}

function overlapsUnit(minimum: number, maximum: number, cell: number): boolean {
  return minimum < cell + 1 - EPSILON && maximum > cell + EPSILON;
}

function integerRange(minimum: number, maximum: number): readonly [number, number] {
  return [Math.floor(minimum + EPSILON), Math.floor(maximum - EPSILON)];
}

function moveAxis(
  world: World,
  position: Vec3,
  velocity: Vec3,
  axis: Axis,
  dt: number,
): boolean {
  const displacement = velocity[axis] * dt;
  if (displacement === 0) return false;

  const start = playerBounds(position);
  const endPosition = { ...position, [axis]: position[axis] + displacement };
  const end = playerBounds(endPosition);
  const sweptMin = {
    x: Math.min(start.min.x, end.min.x),
    y: Math.min(start.min.y, end.min.y),
    z: Math.min(start.min.z, end.min.z),
  };
  const sweptMax = {
    x: Math.max(start.max.x, end.max.x),
    y: Math.max(start.max.y, end.max.y),
    z: Math.max(start.max.z, end.max.z),
  };
  const [fromX, toX] = integerRange(sweptMin.x, sweptMax.x);
  const [fromY, toY] = integerRange(sweptMin.y, sweptMax.y);
  const [fromZ, toZ] = integerRange(sweptMin.z, sweptMax.z);
  let allowed = displacement;
  let collided = false;

  for (let x = fromX; x <= toX; x += 1) {
    for (let y = fromY; y <= toY; y += 1) {
      for (let z = fromZ; z <= toZ; z += 1) {
        if (!blockDefinition(world.getBlock(x, y, z)).solid) continue;
        const cell = { x, y, z };
        const perpendicular = (["x", "y", "z"] as const).filter((candidate) => candidate !== axis);
        if (perpendicular.some((candidate) => !overlapsUnit(start.min[candidate], start.max[candidate], cell[candidate]))) {
          continue;
        }

        if (displacement > 0) {
          const distance = cell[axis] - start.max[axis];
          if (distance >= -EPSILON && distance < allowed) {
            allowed = Math.max(0, distance);
            collided = true;
          }
        } else {
          const distance = cell[axis] + 1 - start.min[axis];
          if (distance <= EPSILON && distance > allowed) {
            allowed = Math.min(0, distance);
            collided = true;
          }
        }
      }
    }
  }

  position[axis] += allowed;
  if (collided) velocity[axis] = 0;
  return collided;
}

export function playerAabbIntersectsVoxel(position: Vec3, voxel: Vec3): boolean {
  const bounds = playerBounds(position);
  return (
    overlapsUnit(bounds.min.x, bounds.max.x, voxel.x) &&
    overlapsUnit(bounds.min.y, bounds.max.y, voxel.y) &&
    overlapsUnit(bounds.min.z, bounds.max.z, voxel.z)
  );
}

export function moveAabb(world: World, position: Vec3, velocity: Vec3, dt: number): MoveResult {
  const nextPosition = { ...position };
  const nextVelocity = { ...velocity };
  if (!Number.isFinite(dt) || dt <= 0) {
    return { position: nextPosition, velocity: nextVelocity, grounded: false, fallDistance: 0 };
  }

  nextVelocity.y -= PHYSICS.gravity * dt;
  const startY = nextPosition.y;
  const verticalVelocity = nextVelocity.y;
  const verticalCollision = moveAxis(world, nextPosition, nextVelocity, "y", dt);
  moveAxis(world, nextPosition, nextVelocity, "x", dt);
  moveAxis(world, nextPosition, nextVelocity, "z", dt);

  return {
    position: nextPosition,
    velocity: nextVelocity,
    grounded: verticalCollision && verticalVelocity < 0,
    fallDistance: Math.max(0, startY - nextPosition.y),
  };
}
