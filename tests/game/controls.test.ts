import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseRuntimeRetryLaunch,
  presentSaveWarning,
  resolveGameShellHotkey,
} from "../../app/components/GameShell";
import type { GameSaveV1 } from "../../app/game/persistence/saveSchema";
import { isInteractiveKeyboardTarget } from "../../app/game/GameRuntime";

test("Ready and modal views block global E and Escape game hotkeys", () => {
  for (const code of ["KeyE", "Escape"]) {
    assert.equal(resolveGameShellHotkey(code, {
      view: "ready",
      phase: "playing",
      hasError: false,
    }), null);
    assert.equal(resolveGameShellHotkey(code, {
      view: "inventory",
      phase: "paused",
      hasError: false,
    }), null);
    assert.equal(resolveGameShellHotkey(code, {
      view: "playing",
      phase: "playing",
      hasError: true,
    }), null);
  }
});

test("only an unobstructed playing view resolves shell game hotkeys", () => {
  const active = { view: "playing", phase: "playing", hasError: false } as const;
  assert.equal(resolveGameShellHotkey("KeyE", active), "inventory");
  assert.equal(resolveGameShellHotkey("Escape", active), "pause");
  assert.equal(resolveGameShellHotkey("Space", active), null);
  assert.equal(resolveGameShellHotkey("KeyE", { ...active, phase: "paused" }), null);
});

test("runtime gameplay keys ignore buttons and editable controls", () => {
  for (const tagName of ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]) {
    assert.equal(isInteractiveKeyboardTarget({ tagName }), true, tagName);
  }
  assert.equal(isInteractiveKeyboardTarget({
    tagName: "A",
    getAttribute: (name: string) => name === "href" ? "/controls" : null,
  }), true);
  assert.equal(isInteractiveKeyboardTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isInteractiveKeyboardTarget({
    tagName: "DIV",
    getAttribute: (name: string) => name === "role" ? "button" : null,
  }), true);
  assert.equal(isInteractiveKeyboardTarget({
    tagName: "SPAN",
    closest: () => ({ tagName: "BUTTON" }),
  }), true);
});

test("runtime gameplay keys still accept non-interactive world targets", () => {
  assert.equal(isInteractiveKeyboardTarget(null), false);
  assert.equal(isInteractiveKeyboardTarget({ tagName: "CANVAS", isContentEditable: false }), false);
  assert.equal(isInteractiveKeyboardTarget({
    tagName: "DIV",
    getAttribute: () => null,
    closest: () => null,
  }), false);
});

test("autosave failures deduplicate into a non-modal Korean warning", () => {
  const first = presentSaveWarning(null, "storage-full");
  const duplicate = presentSaveWarning(first.message, "save-failed");

  assert.deepEqual(first, {
    message: "로컬 저장 공간이 부족합니다. 공간을 확보한 뒤 계속해 주세요.",
    modal: false,
  });
  assert.deepEqual(duplicate, { message: first.message, modal: false });
  assert.doesNotMatch(first.message, /QuotaExceededError|IndexedDB|database/i);
});

test("runtime retry prefers the newest active save and only falls back when none exists", () => {
  const pending = { seed: 3, save: null };
  const newest = {
    schemaVersion: 1,
    seed: 7,
    edits: [],
    player: {
      position: { x: 1, y: 1, z: 1 },
      velocity: { x: 0, y: 0, z: 0 },
      health: 10,
      hunger: 10,
      selectedSlot: 0,
      inventory: Array.from({ length: 24 }, () => null),
    },
    timeOfDay: 0.25,
    savedAt: 10,
  } satisfies GameSaveV1;

  assert.deepEqual(chooseRuntimeRetryLaunch(newest, pending), { seed: 7, save: newest });
  assert.equal(chooseRuntimeRetryLaunch(null, pending), pending);
  assert.equal(chooseRuntimeRetryLaunch(null, null), null);
});
