import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseRuntimeRetryLaunch,
  presentSaveWarning,
  resolveGameShellHotkey,
} from "../../app/components/GameShell";
import type { GameSaveV1 } from "../../app/game/persistence/saveSchema";
import {
  isInteractiveKeyboardTarget,
  requestPointerLockSafely,
} from "../../app/game/GameRuntime";

const nextTask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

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

test("safe pointer lock handles synchronous throws and legacy void returns exactly once", () => {
  let errors = 0;
  let options: unknown;
  const synchronous = requestPointerLockSafely({
    requestPointerLock: () => {
      throw new Error("denied synchronously");
    },
  }, () => {
    errors += 1;
  });

  synchronous.reportError();
  assert.equal(errors, 1);

  const legacy = requestPointerLockSafely({
    requestPointerLock: (received) => {
      options = received;
      return undefined;
    },
  }, () => {
    errors += 1;
  });
  assert.deepEqual(options, { unadjustedMovement: false });
  legacy.reportError();
  legacy.reportError();
  assert.equal(errors, 2);
});

test("safe pointer lock consumes Promise and generic thenable rejections without unhandled errors", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    let promiseErrors = 0;
    let rejectPromise!: (reason?: unknown) => void;
    const rejected = new Promise<void>((_resolve, reject) => {
      rejectPromise = reject;
    });
    const promiseAttempt = requestPointerLockSafely({
      requestPointerLock: () => rejected,
    }, () => {
      promiseErrors += 1;
    });
    rejectPromise(new Error("promise denial"));
    await nextTask();
    promiseAttempt.reportError();
    assert.equal(promiseErrors, 1);

    let thenableErrors = 0;
    const thenableAttempt = requestPointerLockSafely({
      requestPointerLock: () => ({
        then: (_resolve: (value?: unknown) => void, reject: (reason?: unknown) => void) => {
          reject(new Error("thenable denial"));
          reject(new Error("duplicate denial"));
        },
      }),
    }, () => {
      thenableErrors += 1;
    });
    await nextTask();
    thenableAttempt.reportError();
    assert.equal(thenableErrors, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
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
