"use client";

import { useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { InputState } from "../game/GameRuntime";

type Direction = "forward" | "backward" | "left" | "right";
type HoldAction = "jump" | "primary" | "secondary";

type TouchControlsProps = {
  onInput: (input: Partial<InputState>) => void;
  pvpEnabled?: boolean;
  canPvp?: boolean;
  canRecoverCombat?: boolean;
  onTogglePvp?: () => void;
  onReturnToSpawnForCombat?: () => void;
};

type LookPointer = {
  id: number;
  x: number;
  y: number;
};

const LOOK_SENSITIVITY = 0.0042;
const MAX_PITCH = Math.PI * 0.42;
const ignoreTogglePvp = (): void => undefined;

export function TouchControls({
  onInput,
  pvpEnabled = false,
  canPvp = false,
  canRecoverCombat = false,
  onTogglePvp = ignoreTogglePvp,
  onReturnToSpawnForCombat = ignoreTogglePvp,
}: TouchControlsProps) {
  const directionsRef = useRef(new Map<number, Direction>());
  const actionPointersRef = useRef<Record<HoldAction, Set<number>>>({
    jump: new Set(),
    primary: new Set(),
    secondary: new Set(),
  });
  const lookPointerRef = useRef<LookPointer | null>(null);
  const yawRef = useRef(0);
  const pitchRef = useRef(0);

  useEffect(() => () => {
    onInput({
      forward: 0,
      right: 0,
      jump: false,
      primary: false,
      secondary: false,
    });
  }, [onInput]);

  function publishMovement(): void {
    let forward = 0;
    let right = 0;
    for (const direction of directionsRef.current.values()) {
      if (direction === "forward") forward += 1;
      if (direction === "backward") forward -= 1;
      if (direction === "right") right += 1;
      if (direction === "left") right -= 1;
    }
    const magnitude = Math.hypot(forward, right);
    if (magnitude > 1) {
      forward /= magnitude;
      right /= magnitude;
    }
    onInput({ forward, right });
  }

  function pressDirection(event: ReactPointerEvent<HTMLButtonElement>, direction: Direction): void {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    directionsRef.current.set(event.pointerId, direction);
    publishMovement();
  }

  function releaseDirection(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (directionsRef.current.delete(event.pointerId)) publishMovement();
  }

  function pressAction(event: ReactPointerEvent<HTMLButtonElement>, action: HoldAction): void {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pointers = actionPointersRef.current[action];
    pointers.add(event.pointerId);
    onInput({ [action]: true });
  }

  function releaseAction(event: ReactPointerEvent<HTMLButtonElement>, action: HoldAction): void {
    const pointers = actionPointersRef.current[action];
    pointers.delete(event.pointerId);
    if (pointers.size === 0) onInput({ [action]: false });
  }

  function startLook(event: ReactPointerEvent<HTMLDivElement>): void {
    if (lookPointerRef.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    lookPointerRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function moveLook(event: ReactPointerEvent<HTMLDivElement>): void {
    const pointer = lookPointerRef.current;
    if (!pointer || pointer.id !== event.pointerId) return;
    event.preventDefault();
    const deltaX = event.clientX - pointer.x;
    const deltaY = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    yawRef.current -= deltaX * LOOK_SENSITIVITY;
    pitchRef.current = Math.max(
      -MAX_PITCH,
      Math.min(MAX_PITCH, pitchRef.current - deltaY * LOOK_SENSITIVITY),
    );

    const horizontal = Math.cos(pitchRef.current);
    onInput({
      yaw: yawRef.current,
      lookDirection: {
        x: -Math.sin(yawRef.current) * horizontal,
        y: Math.sin(pitchRef.current),
        z: -Math.cos(yawRef.current) * horizontal,
      },
    });
  }

  function endLook(event: ReactPointerEvent<HTMLDivElement>): void {
    if (lookPointerRef.current?.id === event.pointerId) lookPointerRef.current = null;
  }

  return (
    <div className="touch-controls" role="group" aria-label="터치 조작">
      <div className="touch-move" role="group" aria-label="이동">
        <button
          type="button"
          className="touch-button touch-button--forward"
          aria-label="앞으로 이동"
          onPointerDown={(event) => pressDirection(event, "forward")}
          onPointerUp={releaseDirection}
          onPointerCancel={releaseDirection}
          onLostPointerCapture={releaseDirection}
        >
          앞
        </button>
        <button
          type="button"
          className="touch-button touch-button--left"
          aria-label="왼쪽으로 이동"
          onPointerDown={(event) => pressDirection(event, "left")}
          onPointerUp={releaseDirection}
          onPointerCancel={releaseDirection}
          onLostPointerCapture={releaseDirection}
        >
          왼
        </button>
        <button
          type="button"
          className="touch-button touch-button--backward"
          aria-label="뒤로 이동"
          onPointerDown={(event) => pressDirection(event, "backward")}
          onPointerUp={releaseDirection}
          onPointerCancel={releaseDirection}
          onLostPointerCapture={releaseDirection}
        >
          뒤
        </button>
        <button
          type="button"
          className="touch-button touch-button--right"
          aria-label="오른쪽으로 이동"
          onPointerDown={(event) => pressDirection(event, "right")}
          onPointerUp={releaseDirection}
          onPointerCancel={releaseDirection}
          onLostPointerCapture={releaseDirection}
        >
          오
        </button>
      </div>

      <div
        className="touch-look"
        role="group"
        aria-label="시점 이동 영역"
        onPointerDown={startLook}
        onPointerMove={moveLook}
        onPointerUp={endLook}
        onPointerCancel={endLook}
        onLostPointerCapture={endLook}
      >
        시점
      </div>

      {canRecoverCombat ? (
        <button
          type="button"
          className="touch-button touch-duel-recovery"
          aria-label="결투를 준비하려면 시작 지점으로 이동하세요."
          onClick={onReturnToSpawnForCombat}
        >
          시작 지점으로 이동
        </button>
      ) : (
        <button
          type="button"
          className={`touch-button touch-duel-toggle${pvpEnabled ? " is-on" : ""}`}
          aria-pressed={pvpEnabled}
          disabled={!canPvp}
          onClick={onTogglePvp}
        >
          결투 {pvpEnabled ? "ON" : "OFF"}
        </button>
      )}

      <div className="touch-actions" role="group" aria-label="행동">
        <button
          type="button"
          className="touch-button touch-button--action"
          onPointerDown={(event) => pressAction(event, "jump")}
          onPointerUp={(event) => releaseAction(event, "jump")}
          onPointerCancel={(event) => releaseAction(event, "jump")}
          onLostPointerCapture={(event) => releaseAction(event, "jump")}
        >
          점프
        </button>
        <button
          type="button"
          className="touch-button touch-button--action touch-button--primary"
          onPointerDown={(event) => pressAction(event, "primary")}
          onPointerUp={(event) => releaseAction(event, "primary")}
          onPointerCancel={(event) => releaseAction(event, "primary")}
          onLostPointerCapture={(event) => releaseAction(event, "primary")}
        >
          채집
        </button>
        <button
          type="button"
          className="touch-button touch-button--action"
          onPointerDown={(event) => pressAction(event, "secondary")}
          onPointerUp={(event) => releaseAction(event, "secondary")}
          onPointerCancel={(event) => releaseAction(event, "secondary")}
          onLostPointerCapture={(event) => releaseAction(event, "secondary")}
        >
          놓기
        </button>
      </div>
    </div>
  );
}
