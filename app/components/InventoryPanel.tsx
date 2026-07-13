"use client";

import { InventorySystem, RECIPES } from "../game/systems/InventorySystem";
import { ITEM_LABELS } from "../game/itemLabels";
import type { InventorySlot, ItemId } from "../game/types";

type RecipeId = keyof typeof RECIPES;

const RECIPE_IDS = Object.keys(RECIPES) as RecipeId[];

type InventoryPanelProps = {
  inventory: InventorySlot[];
  selectedSlot: number;
  workbenchNearby: boolean;
  onContinue: () => void;
  onCraft: (item: RecipeId) => void;
  onMoveSlot: (index: number) => void;
};

function itemLabel(slot: InventorySlot, index: number, selectedSlot: number): string {
  const exchange = selectedSlot === index
    ? "현재 선택된 핫바 칸, 교환 기준"
    : `${selectedSlot + 1}번 핫바 칸과 교환`;
  if (!slot) return `${index + 1}번 칸, 비어 있음, ${exchange}`;
  const durability = slot.durability === undefined ? "" : `, 내구도 ${Math.ceil(slot.durability)}`;
  return `${index + 1}번 칸, ${ITEM_LABELS[slot.item]} ${slot.count}개${durability}, ${exchange}`;
}

function recipeIngredients(recipe: RecipeId): string {
  return (Object.entries(RECIPES[recipe].ingredients) as Array<[ItemId, number]>)
    .map(([item, count]) => `${ITEM_LABELS[item]} ${count}`)
    .join(" · ");
}

function canCraft(inventory: InventorySlot[], recipe: RecipeId, workbenchNearby: boolean): boolean {
  const simulator = new InventorySystem();
  for (let index = 0; index < simulator.slots.length; index += 1) {
    const slot = inventory[index];
    simulator.slots[index] = slot ? { ...slot } : null;
  }
  return simulator.craft(recipe, workbenchNearby);
}

function stationLabel(recipe: RecipeId, workbenchNearby: boolean): string {
  if (RECIPES[recipe].station === "hand") return "손 제작";
  return workbenchNearby ? "작업대 제작 가능" : "작업대 필요";
}

export function InventoryPanel({
  inventory,
  selectedSlot,
  workbenchNearby,
  onContinue,
  onCraft,
  onMoveSlot,
}: InventoryPanelProps) {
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
            <li key={index}>
              <button
                type="button"
                className="inventory-slot"
                aria-label={itemLabel(slot, index, selectedSlot)}
                aria-current={selectedSlot === index ? "true" : undefined}
                data-selected={selectedSlot === index}
                onClick={() => onMoveSlot(index)}
              >
                <span className="inventory-slot__number" aria-hidden="true">{index + 1}</span>
                <span className="item-swatch" data-item={slot?.item ?? "empty"} aria-hidden="true" />
                {slot && slot.count > 1 ? (
                  <span className="inventory-slot__count" aria-hidden="true">{slot.count}</span>
                ) : null}
                {slot?.durability !== undefined ? (
                  <span className="item-durability" aria-hidden="true">
                    <span style={{ width: `${Math.max(0, Math.min(100, slot.durability))}%` }} />
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ol>

        <section className="crafting-panel" aria-labelledby="crafting-title">
          <div className="crafting-panel__heading">
            <span className="panel-kicker">{RECIPE_IDS.length} RECIPES</span>
            <h3 id="crafting-title">제작</h3>
          </div>
          <div className="recipe-list">
            {RECIPE_IDS.map((recipe) => {
              const definition = RECIPES[recipe];
              const available = canCraft(inventory, recipe, workbenchNearby);
              return (
                <button
                  key={recipe}
                  type="button"
                  className="recipe-button"
                  disabled={!available}
                  onClick={() => onCraft(recipe)}
                >
                  <span>{ITEM_LABELS[recipe]}</span>
                  <small>{recipeIngredients(recipe)} → {definition.outputCount}개</small>
                  <small className="recipe-button__station" data-ready={definition.station === "hand" || workbenchNearby}>
                    {stationLabel(recipe, workbenchNearby)}
                  </small>
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </section>
  );
}
