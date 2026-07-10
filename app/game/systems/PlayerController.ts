import { PHYSICS } from "../config";
import {
  PLAYER_EYE_HEIGHT,
  PLAYER_HEIGHT,
  PLAYER_WIDTH,
  moveAabb,
} from "../math/collision";
import type { Vec3 } from "../types";
import type { World } from "../world/World";

export type PlayerInput = {
  forward: number;
  right: number;
  jump: boolean;
  sprint: boolean;
  yaw?: number;
};

export type PlayerStepResult = {
  landedDistance: number;
};

export class PlayerController {
  static readonly width = PLAYER_WIDTH;
  static readonly height = PLAYER_HEIGHT;
  static readonly eyeHeight = PLAYER_EYE_HEIGHT;

  position: Vec3;
  velocity: Vec3 = { x: 0, y: 0, z: 0 };
  grounded = false;
  fallDistance = 0;
  yaw = 0;

  constructor(position: Vec3) {
    this.position = { ...position };
  }

  get eyePosition(): Vec3 {
    return { x: this.position.x, y: this.position.y + PLAYER_EYE_HEIGHT, z: this.position.z };
  }

  step(dt: number, world: World, input: PlayerInput, cameraYaw?: number): PlayerStepResult {
    if (!Number.isFinite(dt) || dt <= 0) return { landedDistance: 0 };
    const frameDt = Math.min(dt, 1 / 20);
    const requestedYaw = cameraYaw ?? input.yaw;
    if (requestedYaw !== undefined && Number.isFinite(requestedYaw)) this.yaw = requestedYaw;

    let forward = Number.isFinite(input.forward) ? input.forward : 0;
    let right = Number.isFinite(input.right) ? input.right : 0;
    const magnitude = Math.hypot(forward, right);
    if (magnitude > 1) {
      forward /= magnitude;
      right /= magnitude;
    }
    const speed = input.sprint ? PHYSICS.sprintSpeed : PHYSICS.walkSpeed;
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    this.velocity.x = (-sin * forward + cos * right) * speed;
    this.velocity.z = (-cos * forward - sin * right) * speed;

    if (input.jump && this.grounded) {
      this.velocity.y = PHYSICS.jumpSpeed;
      this.grounded = false;
      this.fallDistance = 0;
    }

    const result = moveAabb(world, this.position, this.velocity, frameDt);
    const position = { ...result.position };
    const velocity = { ...result.velocity };
    const halfWidth = PLAYER_WIDTH / 2;
    const minimumX = halfWidth;
    const maximumX = world.width - halfWidth;
    const minimumZ = halfWidth;
    const maximumZ = world.depth - halfWidth;
    const clampedX = Math.max(minimumX, Math.min(maximumX, position.x));
    const clampedZ = Math.max(minimumZ, Math.min(maximumZ, position.z));
    if (clampedX !== position.x) velocity.x = 0;
    if (clampedZ !== position.z) velocity.z = 0;
    position.x = clampedX;
    position.z = clampedZ;

    const landedDistance = result.grounded
      ? this.fallDistance + result.fallDistance
      : 0;
    this.position = position;
    this.velocity = velocity;
    this.grounded = result.grounded;
    this.fallDistance = this.grounded ? 0 : this.fallDistance + result.fallDistance;
    return { landedDistance };
  }
}
