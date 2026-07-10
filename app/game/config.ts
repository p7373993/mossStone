export const WORLD = { size: 96, height: 48, chunkSize: 16, daySeconds: 480 } as const;
export const PHYSICS = { gravity: 24, jumpSpeed: 8.2, walkSpeed: 4.4, sprintSpeed: 6.4, reach: 6 } as const;
export const PLAYER_SAFETY = Object.freeze({
  safeFallDistance: 3,
  fallDamagePerBlock: 1,
  voidY: -8,
  maximumSavedY: WORLD.height + 4,
  maximumSavedVerticalSpeed: 64,
  boundaryEpsilon: 1e-6,
});
export const SURVIVAL = { maxHealth: 10, maxHunger: 10, hungerSeconds: 45, starveSeconds: 6, hurtCooldown: 0.65 } as const;
