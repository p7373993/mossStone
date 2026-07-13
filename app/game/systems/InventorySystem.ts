import type { InventorySlot, ItemId } from "../types";

const INVENTORY_SIZE = 24;
const SUPPLY_STACK_SIZE = 64;
const DEFAULT_TOOL_DURABILITY = 100;
const TOOL_IDS: readonly ItemId[] = ["wood_pick", "stone_pick", "stone_axe"];

type RecipeOutput = "planks" | "stick" | "workbench" | "wood_pick" | "stone_pick" | "stone_axe" | "amber_lamp";
type Ingredients = Readonly<Partial<Record<ItemId, number>>>;

export type CraftingStation = "hand" | "workbench";
export type Recipe = Readonly<{
  ingredients: Ingredients;
  outputCount: number;
  station: CraftingStation;
}>;

function recipe(
  ingredients: Partial<Record<ItemId, number>>,
  outputCount: number,
  station: CraftingStation,
): Recipe {
  return Object.freeze({
    ingredients: Object.freeze(ingredients),
    outputCount,
    station,
  });
}

export const RECIPES = Object.freeze({
  planks: recipe({ log: 1 }, 4, "hand"),
  stick: recipe({ planks: 2 }, 4, "hand"),
  workbench: recipe({ planks: 4 }, 1, "hand"),
  wood_pick: recipe({ planks: 3, stick: 2 }, 1, "workbench"),
  stone_pick: recipe({ stone: 3, stick: 2 }, 1, "workbench"),
  stone_axe: recipe({ stone: 3, stick: 2 }, 1, "workbench"),
  amber_lamp: recipe({ amber: 1, planks: 2 }, 1, "workbench"),
}) satisfies Readonly<Record<RecipeOutput, Recipe>>;

function isTool(item: ItemId): boolean {
  return TOOL_IDS.includes(item);
}

function cloneSlot(slot: InventorySlot): InventorySlot {
  return slot ? { ...slot } : null;
}

function sameSlot(first: InventorySlot, second: InventorySlot): boolean {
  if (first === null || second === null) return first === second;
  return first.item === second.item &&
    first.count === second.count &&
    first.durability === second.durability;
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

  craft(output: ItemId, workbenchAvailable = false): boolean {
    if (!Object.hasOwn(RECIPES, output)) return false;
    const recipe = RECIPES[output as RecipeOutput];
    if (recipe.station === "workbench" && !workbenchAvailable) return false;
    const ingredients = Object.entries(recipe.ingredients) as Array<[ItemId, number]>;
    if (ingredients.some(([item, count]) => this.count(item) < count)) return false;

    const before = this.snapshot();
    for (const [item, count] of ingredients) this.remove(item, count);
    if (this.add(output, recipe.outputCount)) return true;

    this.replaceSlots(before);
    return false;
  }

  swapSlots(first: number, second: number): boolean {
    if (
      !Number.isInteger(first) ||
      !Number.isInteger(second) ||
      first < 0 ||
      second < 0 ||
      first >= this.slots.length ||
      second >= this.slots.length ||
      first === second
    ) {
      return false;
    }

    if (sameSlot(this.slots[first], this.slots[second])) return false;

    const firstSlot = cloneSlot(this.slots[first]);
    const secondSlot = cloneSlot(this.slots[second]);
    this.slots[first] = secondSlot;
    this.slots[second] = firstSlot;
    return true;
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
