"use client";

import type { InventorySlot, ItemId, RuntimeSnapshot } from "../game/types";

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

type GameHudProps = {
  inactive: boolean;
  snapshot: RuntimeSnapshot;
  onOpenInventory: () => void;
  onPause: () => void;
  onSelectSlot: (index: number) => void;
};

function formatTime(timeOfDay: number): string {
  const totalMinutes = Math.floor((((timeOfDay % 1) + 1) % 1) * 24 * 60);
  const hours = Math.floor(totalMinutes / 60).toString().padStart(2, "0");
  const minutes = (totalMinutes % 60).toString().padStart(2, "0");
  return `${hours}:${minutes}`;
}

function slotLabel(slot: InventorySlot, index: number): string {
  if (!slot) return `${index + 1}번 슬롯, 비어 있음`;
  return `${index + 1}번 슬롯, ${ITEM_LABELS[slot.item]} ${slot.count}개`;
}

function Meter({
  label,
  value,
  tone,
}: {
  label: "HEALTH" | "HUNGER";
  value: number;
  tone: "health" | "hunger";
}) {
  return (
    <div className="hud-meter">
      <span className="hud-meter__label">{label}</span>
      <div
        className="hud-meter__pips"
        role="meter"
        aria-label={label === "HEALTH" ? "체력" : "배고픔"}
        aria-valuemin={0}
        aria-valuemax={10}
        aria-valuenow={value}
      >
        {Array.from({ length: 10 }, (_, index) => (
          <span
            key={index}
            className="hud-meter__pip"
            data-tone={tone}
            data-filled={index < Math.ceil(value)}
            aria-hidden="true"
          />
        ))}
      </div>
    </div>
  );
}

export function GameHud({ inactive, snapshot, onOpenInventory, onPause, onSelectSlot }: GameHudProps) {
  const time = formatTime(snapshot.timeOfDay);
  const isNight = snapshot.timeOfDay >= 0.72 || snapshot.timeOfDay < 0.08;

  return (
    <div className="game-hud" aria-label="게임 상태" aria-hidden={inactive} inert={inactive ? true : undefined}>
      <button type="button" className="hud-pause-button" onClick={onPause} aria-label="게임 일시 정지">
        <span aria-hidden="true">Ⅱ</span>
      </button>

      <div className="hud-time" aria-label={`시간 ${time}`}>
        <span className="hud-time__disc" data-night={isNight} aria-hidden="true" />
        <span>TIME {time}</span>
      </div>

      <div className="hud-vitals">
        <Meter label="HEALTH" value={snapshot.health} tone="health" />
        <Meter label="HUNGER" value={snapshot.hunger} tone="hunger" />
      </div>

      <div className="crosshair" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </div>

      <div className="hud-message" role="status" aria-live="polite">
        {snapshot.message}
      </div>

      <div className="hotbar-rail">
        <ol className="hotbar" aria-label="단축 슬롯">
          {snapshot.hotbar.map((slot, index) => (
            <li key={index}>
              <button
                type="button"
                className="hotbar-slot"
                aria-label={slotLabel(slot, index)}
                aria-pressed={snapshot.selectedSlot === index}
                onClick={() => onSelectSlot(index)}
              >
                <span className="hotbar-slot__key" aria-hidden="true">{index + 1}</span>
                <span className="item-swatch" data-item={slot?.item ?? "empty"} aria-hidden="true" />
                {slot && slot.count > 1 ? (
                  <span className="hotbar-slot__count" aria-hidden="true">{slot.count}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ol>
      </div>

      <button type="button" className="hud-inventory-button" onClick={onOpenInventory}>
        인벤토리 <span aria-hidden="true">E</span>
      </button>
    </div>
  );
}
