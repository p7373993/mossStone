import assert from "node:assert/strict";
import test from "node:test";
import { InventorySystem, RECIPES } from "../../app/game/systems/InventorySystem";
import { SurvivalSystem } from "../../app/game/systems/SurvivalSystem";
import type { InventorySlot, ItemId } from "../../app/game/types";

const CRAFT_CASES = [
  { output: "workbench", inputs: [["log", 4]], expected: { item: "workbench", count: 1 } },
  { output: "wood_pick", inputs: [["log", 3]], expected: { item: "wood_pick", count: 1, durability: 100 } },
  {
    output: "stone_pick",
    inputs: [["stone", 3], ["log", 2]],
    expected: { item: "stone_pick", count: 1, durability: 100 },
  },
  {
    output: "stone_axe",
    inputs: [["stone", 3], ["log", 2]],
    expected: { item: "stone_axe", count: 1, durability: 100 },
  },
  {
    output: "amber_lamp",
    inputs: [["amber", 1], ["log", 1]],
    expected: { item: "amber_lamp", count: 1 },
  },
] satisfies ReadonlyArray<{
  output: ItemId;
  inputs: ReadonlyArray<readonly [ItemId, number]>;
  expected: Exclude<InventorySlot, null>;
}>;

test("inventory exposes 24 slots with 64-item supply stacks and single-item tools", () => {
  const inventory = new InventorySystem();
  assert.equal(inventory.slots.length, 24);

  assert.equal(inventory.add("stone", 65), true);
  assert.deepEqual(inventory.slots.slice(0, 2), [
    { item: "stone", count: 64 },
    { item: "stone", count: 1 },
  ]);
  assert.equal(inventory.add("redberry", 65), true);
  assert.equal(inventory.slots.filter((slot) => slot?.item === "redberry").length, 2);
  assert.equal(inventory.add("wood_pick", 2, 12), true);
  assert.deepEqual(inventory.slots.filter((slot) => slot?.item === "wood_pick"), [
    { item: "wood_pick", count: 1, durability: 12 },
    { item: "wood_pick", count: 1, durability: 12 },
  ]);
});

test("exports exactly the five first-release recipes", () => {
  assert.deepEqual(RECIPES, {
    workbench: { log: 4 },
    wood_pick: { log: 3 },
    stone_pick: { stone: 3, log: 2 },
    stone_axe: { stone: 3, log: 2 },
    amber_lamp: { amber: 1, log: 1 },
  });
});

for (const recipe of CRAFT_CASES) {
  test(`crafting ${recipe.output} consumes exact inputs and creates the expected output`, () => {
    const inventory = new InventorySystem();
    for (const [item, count] of recipe.inputs) inventory.add(item, count);

    assert.equal(inventory.craft(recipe.output), true);
    for (const [item] of recipe.inputs) assert.equal(inventory.count(item), 0);
    assert.equal(inventory.count(recipe.output), 1);
    assert.deepEqual(inventory.snapshot().filter((slot) => slot !== null), [recipe.expected]);
  });
}

test("crafting is atomic when inputs or output space are missing", () => {
  const missingInputs = new InventorySystem();
  missingInputs.add("stone", 2);
  const beforeMissingInputs = missingInputs.snapshot();
  assert.equal(missingInputs.craft("stone_pick"), false);
  assert.deepEqual(missingInputs.snapshot(), beforeMissingInputs);

  const full = new InventorySystem();
  full.add("wood_pick", 23, 10);
  full.add("log", 5);
  const beforeFull = full.snapshot();
  assert.equal(full.craft("workbench"), false);
  assert.deepEqual(full.snapshot(), beforeFull);
});

test("damageTool decrements durability and removes a broken tool", () => {
  const inventory = new InventorySystem();
  inventory.add("stone_pick", 1, 2);
  assert.deepEqual(inventory.damageTool(0), { item: "stone_pick", count: 1, durability: 1 });
  assert.equal(inventory.damageTool(0), null);
  assert.equal(inventory.count("stone_pick"), 0);
});

test("starvation damages and redberries restore hunger", () => {
  const survival = new SurvivalSystem({ health: 10, hunger: 1 });
  survival.tick(50, { sprinting: false });
  assert.equal(survival.hunger, 0);
  assert.equal(survival.tick(6, { sprinting: false }), "starving");
  assert.equal(survival.health, 9);
  survival.eat("redberry");
  assert.equal(survival.hunger, 3);
});

test("hunger depletion carries leftover time across the starvation boundary", () => {
  const survival = new SurvivalSystem({ health: 10, hunger: 1 });
  survival.tick(50, { sprinting: false });
  assert.equal(survival.hunger, 0);
  assert.equal(survival.health, 10);
  assert.equal(survival.tick(1, { sprinting: false }), "starving");
  assert.equal(survival.health, 9);
});

test("sprinting doubles hunger drain and eating is bounded to redberries", () => {
  const survival = new SurvivalSystem({ health: 10, hunger: 2 });
  survival.tick(22.5, { sprinting: true });
  assert.equal(survival.hunger, 1);
  assert.equal(survival.eat("stone"), null);
  assert.equal(survival.hunger, 1);
  assert.equal(survival.eat("redberry"), "ate");
  assert.equal(survival.hunger, 4);
  survival.hunger = 9;
  assert.equal(survival.eat("redberry"), "ate");
  assert.equal(survival.hunger, 10);
});

test("damage observes hurt cooldown, emits death once, and reset clears state", () => {
  const survival = new SurvivalSystem({ health: 4, hunger: 0 });
  survival.tick(5, { sprinting: false });
  assert.equal(survival.damage(1, 10), "hurt");
  assert.equal(survival.health, 3);
  assert.equal(survival.damage(1, 10.64), null);
  assert.equal(survival.health, 3);
  assert.equal(survival.damage(3, 10.65), "died");
  assert.equal(survival.health, 0);
  assert.equal(survival.damage(1, 20), null);

  survival.reset();
  assert.deepEqual({ health: survival.health, hunger: survival.hunger }, { health: 10, hunger: 10 });
  survival.hunger = 0;
  assert.equal(survival.tick(1, { sprinting: false }), null);
  assert.equal(survival.health, 10);
  assert.equal(survival.damage(1, 10.65), "hurt");
});

test("death removes half of stackable supplies but preserves tools", () => {
  const inventory = new InventorySystem();
  inventory.add("stone", 9);
  inventory.add("stone_pick", 1, 80);
  const dropped = inventory.dropOnDeath();
  assert.equal(inventory.count("stone"), 4);
  assert.equal(inventory.count("stone_pick"), 1);
  assert.deepEqual(dropped, [{ item: "stone", count: 5 }]);
});

test("death drops half of each supply slot in a multi-slot stack and preserves tools", () => {
  const inventory = new InventorySystem();
  inventory.add("stone", 65);
  inventory.add("stone_pick", 1, 80);

  assert.deepEqual(inventory.dropOnDeath(), [
    { item: "stone", count: 32 },
    { item: "stone", count: 1 },
  ]);
  assert.deepEqual(inventory.slots.slice(0, 3), [
    { item: "stone", count: 32 },
    null,
    { item: "stone_pick", count: 1, durability: 80 },
  ]);
});
