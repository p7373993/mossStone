import type { InventorySlot, ItemId } from "../types";

const INVENTORY_SIZE = 24;
const SUPPLY_STACK_SIZE = 64;
const DEFAULT_TOOL_DURABILITY = 100;
const TOOL_IDS: readonly ItemId[] = ["wood_pick", "stone_pick", "stone_axe"];

type RecipeOutput = "workbench" | "wood_pick" | "stone_pick" | "stone_axe" | "amber_lamp";
type Ingredients = Readonly<Partial<Record<ItemId, number>>>;

export const RECIPES = Object.freeze({
  workbench: Object.freeze({ log: 4 }),
  wood_pick: Object.freeze({ log: 3 }),
  stone_pick: Object.freeze({ stone: 3, log: 2 }),
  stone_axe: Object.freeze({ stone: 3, log: 2 }),
  amber_lamp: Object.freeze({ amber: 1, log: 1 }),
}) satisfies Readonly<Record<RecipeOutput, Ingredients>>;

function isTool(item: ItemId): boolean {
  return TOOL_IDS.includes(item);
}

function cloneSlot(slot: InventorySlot): InventorySlot {
  return slot ? { ...slot } : null;
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

export class InventorySystem {
  readonly slots: InventorySlot[] = Array.from({ length: INVENTORY_SIZE }, () => null);

  add(item: ItemId, count = 1, durability?: number): boolean {
    if (!isPositiveInteger(count)) return false;
    if (isTool(item) && durability !== undefined && (!Number.isFinite(durability) || durability <= 0)) return false;

    const next = this.snapshot();
    const maxStack = isTool(item) ? 1 : SUPPLY_STACK_SIZE;
    const toolDurability = isTool(item) ? (durability ?? DEFAULT_TOOL_DURABILITY) : undefined;
    let remaining = count;

    if (maxStack > 1) {
      for (const slot of next) {
        if (!slot || slot.item !== item || slot.count >= maxStack) continue;
        const added = Math.min(remaining, maxStack - slot.count);
        slot.count += added;
        remaining -= added;
        if (remaining === 0) break;
      }
    }

    for (let index = 0; remaining > 0 && index < next.length; index += 1) {
      if (next[index]) continue;
      const added = Math.min(remaining, maxStack);
      next[index] = toolDurability === undefined
        ? { item, count: added }
        : { item, count: added, durability: toolDurability };
      remaining -= added;
    }

    if (remaining > 0) return false;
    this.replaceSlots(next);
    return true;
  }

  remove(item: ItemId, count: number): boolean {
    if (!isPositiveInteger(count) || this.count(item) < count) return false;

    const next = this.snapshot();
    let remaining = count;
    for (let index = 0; remaining > 0 && index < next.length; index += 1) {
      const slot = next[index];
      if (!slot || slot.item !== item) continue;
      const removed = Math.min(remaining, slot.count);
      slot.count -= removed;
      remaining -= removed;
      if (slot.count === 0) next[index] = null;
    }
    this.replaceSlots(next);
    return true;
  }

  count(item: ItemId): number {
    return this.slots.reduce((total, slot) => total + (slot?.item === item ? slot.count : 0), 0);
  }

  craft(output: ItemId): boolean {
    if (!Object.hasOwn(RECIPES, output)) return false;
    const recipe = RECIPES[output as RecipeOutput];
    const ingredients = Object.entries(recipe) as Array<[ItemId, number]>;
    if (ingredients.some(([item, count]) => this.count(item) < count)) return false;

    const before = this.snapshot();
    for (const [item, count] of ingredients) this.remove(item, count);
    if (this.add(output)) return true;

    this.replaceSlots(before);
    return false;
  }

  damageTool(slot: number, amount = 1): InventorySlot {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.slots.length) return null;
    const current = this.slots[slot];
    if (!current || !isTool(current.item) || !Number.isFinite(amount) || amount <= 0) return cloneSlot(current);

    const durability = (current.durability ?? DEFAULT_TOOL_DURABILITY) - amount;
    if (durability <= 0) {
      this.slots[slot] = null;
      return null;
    }

    const damaged = { ...current, durability };
    this.slots[slot] = damaged;
    return { ...damaged };
  }

  dropOnDeath(): Array<{ item: ItemId; count: number }> {
    const dropped: Array<{ item: ItemId; count: number }> = [];
    for (let index = 0; index < this.slots.length; index += 1) {
      const slot = this.slots[index];
      if (!slot || isTool(slot.item)) continue;
      const count = Math.ceil(slot.count / 2);
      dropped.push({ item: slot.item, count });
      const remaining = slot.count - count;
      this.slots[index] = remaining > 0 ? { ...slot, count: remaining } : null;
    }
    return dropped;
  }

  snapshot(): InventorySlot[] {
    return this.slots.map(cloneSlot);
  }

  private replaceSlots(next: InventorySlot[]): void {
    for (let index = 0; index < INVENTORY_SIZE; index += 1) this.slots[index] = cloneSlot(next[index]);
  }
}
