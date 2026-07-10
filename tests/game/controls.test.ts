import assert from "node:assert/strict";
import test from "node:test";
import { resolveGameShellHotkey } from "../../app/components/GameShell";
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
