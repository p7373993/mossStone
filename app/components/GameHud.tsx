"use client";

import { itemLabel } from "../game/itemLabels";
import { multiplayerStatusLabel } from "../game/multiplayer/MultiplayerClient";
import type { MultiplayerStatus } from "../game/multiplayer/contracts";
import type { InventorySlot, RuntimeSnapshot } from "../game/types";

type CombatFeedbackView = Readonly<{
  target: "none" | "gloam" | "pvp";
  hitPulse: number;
  missPulse: number;
  hurtPulse: number;
}>;

type GameHudProps = {
  inactive: boolean;
  multiplayerStatus: MultiplayerStatus;
  snapshot: RuntimeSnapshot;
  warning: string | null;
  onOpenInventory: () => void;
  onPause: () => void;
  onSelectSlot: (index: number) => void;
  pvpEnabled?: boolean;
  canPvp?: boolean;
  canRecoverCombat?: boolean;
  onTogglePvp?: () => void;
  onReturnToSpawnForCombat?: () => void;
  combatFeedback?: CombatFeedbackView;
};

const EMPTY_COMBAT_FEEDBACK: CombatFeedbackView = {
  target: "none",
  hitPulse: 0,
  missPulse: 0,
  hurtPulse: 0,
};

const ignoreTogglePvp = (): void => undefined;

function formatTime(timeOfDay: number): string {
  const totalMinutes = Math.floor((((timeOfDay % 1) + 1) % 1) * 24 * 60);
  const hours = Math.floor(totalMinutes / 60).toString().padStart(2, "0");
  const minutes = (totalMinutes % 60).toString().padStart(2, "0");
  return `${hours}:${minutes}`;
}

function slotLabel(slot: InventorySlot, index: number): string {
  if (!slot) return `${index + 1}번 슬롯, 비어 있음`;
  const durability = slot.durability === undefined ? "" : `, 내구도 ${Math.ceil(slot.durability)}`;
  return `${index + 1}번 슬롯, ${itemLabel(slot.item)} ${slot.count}개${durability}`;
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

export function GameHud({
  inactive,
  multiplayerStatus,
  snapshot,
  warning,
  onOpenInventory,
  onPause,
  onSelectSlot,
  pvpEnabled = false,
  canPvp = false,
  canRecoverCombat = false,
  onTogglePvp = ignoreTogglePvp,
  onReturnToSpawnForCombat = ignoreTogglePvp,
  combatFeedback = EMPTY_COMBAT_FEEDBACK,
}: GameHudProps) {
  const time = formatTime(snapshot.timeOfDay);
  const isNight = snapshot.timeOfDay >= 0.72 || snapshot.timeOfDay < 0.08;

  return (
    <div className="game-hud" aria-label="게임 상태" aria-hidden={inactive} inert={inactive ? true : undefined}>
      <button type="button" className="hud-pause-button" onClick={onPause} aria-label="게임 일시 정지">
        <span aria-hidden="true">Ⅱ</span>
      </button>

      <div className="hud-duel-control">
        <button
          type="button"
          className={`duel-toggle${pvpEnabled ? " is-on" : ""}`}
          aria-pressed={pvpEnabled}
          aria-keyshortcuts="P"
          aria-describedby="duel-consent-guidance"
          disabled={!canPvp}
          onClick={onTogglePvp}
        >
          <span>결투 {pvpEnabled ? "ON" : "OFF"}</span>
          <kbd aria-hidden="true">P</kbd>
        </button>
        <span id="duel-consent-guidance" className="duel-guidance">양쪽 모두 켜야 공격</span>
        {canRecoverCombat ? (
          <div className="duel-readiness" role="status">
            <span id="combat-readiness-guidance">결투를 준비하려면 시작 지점으로 이동하세요.</span>
            <button
              type="button"
              className="duel-recovery"
              aria-keyshortcuts="R"
              aria-describedby="combat-readiness-guidance"
              onClick={onReturnToSpawnForCombat}
            >시작 지점으로 이동 <kbd aria-hidden="true">R</kbd></button>
          </div>
        ) : null}
      </div>

      <div
        className="multiplayer-status hud-network-status"
        data-state={multiplayerStatus.state}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {multiplayerStatusLabel(multiplayerStatus)}
      </div>

      <div className="hud-time" aria-label={`시간 ${time}`}>
        <span className="hud-time__disc" data-night={isNight} aria-hidden="true" />
        <span>TIME {time}</span>
      </div>

      <div className="hud-vitals">
        <Meter label="HEALTH" value={snapshot.health} tone="health" />
        <Meter label="HUNGER" value={snapshot.hunger} tone="hunger" />
      </div>

      <div className="crosshair-feedback">
        <div className="crosshair" data-target={combatFeedback.target} aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
        <div
          className="break-progress"
          data-active={snapshot.breakProgress > 0}
          role="progressbar"
          aria-label="채굴 진행도"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(snapshot.breakProgress * 100)}
        >
          <span style={{ width: `${snapshot.breakProgress * 100}%` }} />
        </div>
        {snapshot.breakPulse > 0 ? (
          <span key={snapshot.breakPulse} className="break-debris" aria-hidden="true">
            {Array.from({ length: 6 }, (_, index) => (
              <span key={index} className="break-debris__piece" />
            ))}
          </span>
        ) : null}
        {combatFeedback.hitPulse > 0 ? (
          <span
            key={combatFeedback.hitPulse}
            className="combat-hit-marker"
            aria-hidden="true"
          />
        ) : null}
        {combatFeedback.missPulse > 0 ? (
          <span
            key={combatFeedback.missPulse}
            className="combat-miss-marker"
            aria-hidden="true"
          />
        ) : null}
      </div>

      {combatFeedback.hurtPulse > 0 ? (
        <span
          key={combatFeedback.hurtPulse}
          className="combat-hurt-edge"
          aria-hidden="true"
        />
      ) : null}

      <div className="hud-message" role="status" aria-live="polite">
        {snapshot.message}
      </div>

      {warning ? (
        <div className="hud-save-warning" role="status" aria-live="polite">
          {warning}
        </div>
      ) : null}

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
                {slot?.durability !== undefined ? (
                  <span className="item-durability" aria-hidden="true">
                    <span style={{ width: `${Math.max(0, Math.min(100, slot.durability))}%` }} />
                  </span>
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
