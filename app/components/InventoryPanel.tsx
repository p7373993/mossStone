"use client";

import { InventorySystem, RECIPES } from "../game/systems/InventorySystem";
import type { InventorySlot, ItemId } from "../game/types";

const ITEM_LABELS: Record<ItemId, string> = {
  grass: "이끼 잔디",
  dirt: "흙",
  stone: "돌",
  log: "통나무",
  leaves: "잎",
  amber: "호박석",
  sand: "모래",
  workbench: "작업대",
  wood_pick: "나무 곡괭이",
  stone_pick: "돌 곡괭이",
  stone_axe: "돌 도끼",
  amber_lamp: "호박빛 등불",
  redberry: "붉은 열매",
};

type RecipeId = keyof typeof RECIPES;

const RECIPE_IDS = Object.keys(RECIPES) as RecipeId[];

type InventoryPanelProps = {
  inventory: InventorySlot[];
  onContinue: () => void;
  onCraft: (item: RecipeId) => void;
};

function itemLabel(slot: InventorySlot, index: number): string {
  if (!slot) return `${index + 1}번 칸, 비어 있음`;
  const durability = slot.durability === undefined ? "" : `, 내구도 ${Math.ceil(slot.durability)}`;
  return `${index + 1}번 칸, ${ITEM_LABELS[slot.item]} ${slot.count}개${durability}`;
}

function recipeIngredients(recipe: RecipeId): string {
  return (Object.entries(RECIPES[recipe]) as Array<[ItemId, number]>)
    .map(([item, count]) => `${ITEM_LABELS[item]} ${count}`)
    .join(" · ");
}

function canCraft(inventory: InventorySlot[], recipe: RecipeId): boolean {
  const simulator = new InventorySystem();
  for (let index = 0; index < simulator.slots.length; index += 1) {
    const slot = inventory[index];
    simulator.slots[index] = slot ? { ...slot } : null;
  }
  return simulator.craft(recipe);
}

export function InventoryPanel({ inventory, onContinue, onCraft }: InventoryPanelProps) {
  return (
    <section className="inventory-panel" role="dialog" aria-modal="true" aria-labelledby="inventory-title">
      <header className="inventory-panel__header">
        <div>
          <span className="panel-kicker">24 SLOTS</span>
          <h2 id="inventory-title">인벤토리</h2>
        </div>
        <button type="button" className="game-button game-button--compact" onClick={onContinue} autoFocus>
          계속하기
        </button>
      </header>

      <div className="inventory-panel__body">
        <ol className="inventory-grid" aria-label="인벤토리 슬롯">
          {inventory.slice(0, 24).map((slot, index) => (
            <li key={index} className="inventory-slot" aria-label={itemLabel(slot, index)}>
              <span className="inventory-slot__number" aria-hidden="true">{index + 1}</span>
              <span className="item-swatch" data-item={slot?.item ?? "empty"} aria-hidden="true" />
              {slot ? (
                <span className="inventory-slot__count" aria-hidden="true">
                  {slot.durability === undefined ? slot.count : Math.ceil(slot.durability)}
                </span>
              ) : null}
            </li>
          ))}
        </ol>

        <section className="crafting-panel" aria-labelledby="crafting-title">
          <div className="crafting-panel__heading">
            <span className="panel-kicker">5 RECIPES</span>
            <h3 id="crafting-title">제작</h3>
          </div>
          <div className="recipe-list">
            {RECIPE_IDS.map((recipe) => {
              const available = canCraft(inventory, recipe);
              return (
                <button
                  key={recipe}
                  type="button"
                  className="recipe-button"
                  disabled={!available}
                  onClick={() => onCraft(recipe)}
                >
                  <span>{ITEM_LABELS[recipe]}</span>
                  <small>{recipeIngredients(recipe)}</small>
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </section>
  );
}
