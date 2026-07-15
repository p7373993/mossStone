import { SURVIVAL } from "../config";
import type { ItemId } from "../types";

export type SurvivalEvent = "hurt" | "starving" | "died" | "ate" | null;

type InitialSurvivalState = { health?: number; hunger?: number };

function bounded(value: number | undefined, maximum: number): number {
  if (value === undefined) return maximum;
  if (!Number.isFinite(value)) return maximum;
  return Math.min(maximum, Math.max(0, value));
}

export class SurvivalSystem {
  health: number;
  hunger: number;
  private hungerElapsed = 0;
  private starvationElapsed = 0;
  private elapsed = 0;
  private lastHurtAt = Number.NEGATIVE_INFINITY;

  constructor(initial: InitialSurvivalState = {}) {
    this.health = bounded(initial.health, SURVIVAL.maxHealth);
    this.hunger = bounded(initial.hunger, SURVIVAL.maxHunger);
  }

  tick(dt: number, state: { sprinting: boolean }): SurvivalEvent {
    if (!Number.isFinite(dt) || dt <= 0 || this.health <= 0) return null;
    this.elapsed += dt;

    if (this.hunger > 0) {
      const hungerRate = state.sprinting ? 2 : 1;
      const secondsUntilStarving = (this.hunger * SURVIVAL.hungerSeconds - this.hungerElapsed) / hungerRate;
      if (dt >= secondsUntilStarving) {
        this.hunger = 0;
        this.hungerElapsed = 0;
        this.starvationElapsed += dt - secondsUntilStarving;
      } else {
        this.hungerElapsed += dt * hungerRate;
      }
      const hungerLost = Math.floor(this.hungerElapsed / SURVIVAL.hungerSeconds);
      if (hungerLost > 0) {
        this.hunger -= hungerLost;
        this.hungerElapsed -= hungerLost * SURVIVAL.hungerSeconds;
      }
      if (this.hunger > 0) return null;
    } else {
      this.starvationElapsed += dt;
    }

    const starvationDamage = Math.floor(this.starvationElapsed / SURVIVAL.starveSeconds);
    if (starvationDamage === 0) return null;
    this.starvationElapsed -= starvationDamage * SURVIVAL.starveSeconds;
    this.health = Math.max(0, this.health - starvationDamage);
    return this.health === 0 ? "died" : "starving";
  }

  tickShared(dt: number, state: { sprinting: boolean }): number {
    const canonicalHealth = this.health;
    this.tick(dt, state);
    const damage = canonicalHealth - this.health;
    this.health = canonicalHealth;
    return damage;
  }

  damage(amount: number, nowSeconds = this.elapsed): SurvivalEvent {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(nowSeconds) || this.health <= 0) return null;
    if (nowSeconds - this.lastHurtAt < SURVIVAL.hurtCooldown) return null;

    this.lastHurtAt = nowSeconds;
    this.health = Math.max(0, this.health - amount);
    return this.health === 0 ? "died" : "hurt";
  }

  damageShared(amount: number, nowSeconds = this.elapsed): number {
    const canonicalHealth = this.health;
    this.damage(amount, nowSeconds);
    const damage = canonicalHealth - this.health;
    this.health = canonicalHealth;
    return damage;
  }

  setAuthoritativeHealth(health: number): void {
    this.health = bounded(health, SURVIVAL.maxHealth);
  }

  applyAuthoritativeDamage(amount: number): SurvivalEvent {
    if (!Number.isFinite(amount) || amount <= 0 || this.health <= 0) return null;
    this.health = Math.max(0, this.health - amount);
    return this.health === 0 ? "died" : "hurt";
  }

  eat(item: ItemId): SurvivalEvent {
    if (item !== "redberry" || this.health <= 0 || this.hunger >= SURVIVAL.maxHunger) return null;
    this.hunger = Math.min(SURVIVAL.maxHunger, this.hunger + 3);
    this.starvationElapsed = 0;
    return "ate";
  }

  reset(): void {
    this.health = SURVIVAL.maxHealth;
    this.hunger = SURVIVAL.maxHunger;
    this.hungerElapsed = 0;
    this.starvationElapsed = 0;
    this.elapsed = 0;
    this.lastHurtAt = Number.NEGATIVE_INFINITY;
  }
}
