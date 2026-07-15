import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  chooseRuntimeRetryLaunch,
  presentSaveWarning,
  recoverCombatReadiness,
  resolveDeadPanelPresentation,
  resolveGameShellHotkey,
} from "../../app/components/GameShell";
import type { GameSaveV1 } from "../../app/game/persistence/saveSchema";
import {
  isInteractiveKeyboardTarget,
  requestPointerLockSafely,
} from "../../app/game/GameRuntime";

const nextTask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("dead panel keeps offline continue and explains canonical shared respawn states", () => {
  assert.deepEqual(resolveDeadPanelPresentation({
    shared: false,
    pending: false,
    connection: "connecting",
  }), {
    pending: false,
    disabled: false,
    buttonLabel: "안전하게 다시 시작",
    status: null,
  });
  assert.deepEqual(resolveDeadPanelPresentation({
    shared: true,
    pending: true,
    connection: "online",
  }), {
    pending: true,
    disabled: true,
    buttonLabel: "부활 확인 중",
    status: "서버의 부활 확인을 기다리는 중입니다.",
  });
  assert.deepEqual(resolveDeadPanelPresentation({
    shared: true,
    pending: true,
    connection: "reconnecting",
  }), {
    pending: true,
    disabled: true,
    buttonLabel: "재연결 후 부활 확인",
    status: "서버에 다시 연결하는 중입니다. 부활 요청을 유지하고 있습니다.",
  });
  assert.deepEqual(resolveDeadPanelPresentation({
    shared: true,
    pending: false,
    connection: "reconnecting",
  }), {
    pending: false,
    disabled: false,
    buttonLabel: "서버에 부활 요청",
    status: "서버에 다시 연결하는 중입니다. 요청하면 연결 후 처리됩니다.",
  });
});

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

test("KeyP toggles once only during active online gameplay", () => {
  const active = {
    view: "playing",
    phase: "playing",
    hasError: false,
    canPvp: true,
    repeat: false,
    target: null,
  } as const;

  assert.equal(resolveGameShellHotkey("KeyP", active), "toggle-pvp");
  assert.equal(resolveGameShellHotkey("KeyP", { ...active, repeat: true }), null);
  assert.equal(resolveGameShellHotkey("KeyP", { ...active, view: "inventory" }), null);
  assert.equal(resolveGameShellHotkey("KeyP", { ...active, phase: "paused" }), null);
  assert.equal(resolveGameShellHotkey("KeyP", { ...active, hasError: true }), null);
});

test("KeyP ignores offline clients and interactive or editable targets", () => {
  const active = {
    view: "playing",
    phase: "playing",
    hasError: false,
    canPvp: true,
    repeat: false,
    target: null,
  } as const;

  assert.equal(resolveGameShellHotkey("KeyP", { ...active, canPvp: false }), null);
  assert.equal(resolveGameShellHotkey("KeyP", {
    ...active,
    target: { tagName: "BUTTON" },
  }), null);
  assert.equal(resolveGameShellHotkey("KeyP", {
    ...active,
    target: { tagName: "DIV", isContentEditable: true },
  }), null);
  assert.equal(resolveGameShellHotkey("KeyP", {
    ...active,
    target: {
      tagName: "SPAN",
      closest: () => ({ tagName: "BUTTON" }),
    },
  }), null);
});

test("KeyP stays blocked until the authoritative combat readiness gate opens", () => {
  const active = {
    view: "playing",
    phase: "playing",
    hasError: false,
    repeat: false,
    target: null,
  } as const;

  assert.equal(resolveGameShellHotkey("KeyP", { ...active, canPvp: false }), null);
  assert.equal(resolveGameShellHotkey("KeyP", { ...active, canPvp: true }), "toggle-pvp");
});

test("KeyR recovers combat readiness while pointer lock keeps the game active", () => {
  const active = {
    view: "playing",
    phase: "playing",
    hasError: false,
    canRecoverCombat: true,
    repeat: false,
    target: null,
  } as const;

  assert.equal(resolveGameShellHotkey("KeyR", active), "recover-pvp");
  assert.equal(resolveGameShellHotkey("KeyR", { ...active, canRecoverCombat: false }), null);
  assert.equal(resolveGameShellHotkey("KeyR", { ...active, repeat: true }), null);
  assert.equal(resolveGameShellHotkey("KeyR", { ...active, phase: "paused" }), null);
  assert.equal(resolveGameShellHotkey("KeyR", {
    ...active,
    target: { tagName: "BUTTON" },
  }), null);
});

test("combat readiness recovery moves and synchronizes exactly once only while unready online", () => {
  let returns = 0;
  let syncs = 0;
  const runtime = {
    returnToSpawnForCombat: () => {
      returns += 1;
    },
  };
  const base = {
    status: { state: "online" },
    room: { id: "main" },
    self: { id: "self" },
    combatReady: false,
  };
  const client = {
    getSnapshot: () => base,
    syncPoseNow: () => {
      syncs += 1;
      return true;
    },
  };

  assert.equal(recoverCombatReadiness(runtime, client), true);
  assert.equal(returns, 1);
  assert.equal(syncs, 1);
  assert.equal(recoverCombatReadiness(null, client), false);
  assert.equal(recoverCombatReadiness(runtime, {
    ...client,
    getSnapshot: () => ({ ...base, combatReady: true }),
  }), false);
  assert.equal(recoverCombatReadiness(runtime, {
    ...client,
    getSnapshot: () => ({ ...base, status: { state: "offline" } }),
  }), false);
  assert.equal(returns, 1);
  assert.equal(syncs, 1);
});

test("GameShell wires one external-store duel state and callback into both control surfaces", async () => {
  const shell = await readFile(new URL("../../app/components/GameShell.tsx", import.meta.url), "utf8");

  assert.match(shell, /GameRuntimeSnapshot/);
  assert.match(shell, /getSnapshot: \(\) => GameRuntimeSnapshot/);
  assert.match(shell, /const EMPTY_SNAPSHOT: GameRuntimeSnapshot = \{[\s\S]{0,500}combatFeedback:/);
  assert.match(shell, /const pvpEnabled = multiplayerSnapshot\.pvpEnabled;/);
  assert.match(
    shell,
    /const hasOnlineSession = multiplayerSnapshot\.status\.state === "online"[\s\S]{0,180}multiplayerSnapshot\.room !== null[\s\S]{0,180}multiplayerSnapshot\.self !== null;/,
  );
  assert.match(shell, /const combatReady = multiplayerSnapshot\.combatReady;/);
  assert.match(shell, /const canPvp = hasOnlineSession && combatReady;/);
  assert.match(shell, /const canRecoverCombat = hasOnlineSession[\s\S]{0,220}!combatReady[\s\S]{0,220}snapshot\.phase === "playing"/);
  assert.match(shell, /canRecoverCombat,[\s\S]{0,160}repeat: event\.repeat/);
  assert.match(shell, /action === "recover-pvp"[\s\S]{0,120}returnToSpawnForCombat\(\)/);
  assert.doesNotMatch(shell, /useState[^\n]*pvp/i);

  const toggleStart = shell.indexOf("const togglePvp = useCallback");
  const toggleEnd = shell.indexOf("\n  }, [multiplayerClient]);", toggleStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart, "stable duel callback not found");
  const toggle = shell.slice(toggleStart, toggleEnd);
  assert.match(toggle, /status\.state !== "online"/);
  assert.match(toggle, /!current\.combatReady/);
  assert.match(toggle, /multiplayerClient\.setPvpEnabled\(!multiplayerClient\.isPvpEnabled\(\)\)/);

  const recoveryStart = shell.indexOf("const returnToSpawnForCombat = useCallback");
  const recoveryEnd = shell.indexOf("\n  }, [", recoveryStart);
  assert.ok(recoveryStart >= 0 && recoveryEnd > recoveryStart, "stable combat recovery callback not found");
  const recovery = shell.slice(recoveryStart, recoveryEnd);
  assert.match(recovery, /recoverCombatReadiness\(runtimeRef\.current, multiplayerClient\)/);

  const hudStart = shell.indexOf("<GameHud");
  const hudEnd = shell.indexOf("/>", hudStart);
  assert.ok(hudStart >= 0 && hudEnd > hudStart, "GameHud wiring not found");
  const hud = shell.slice(hudStart, hudEnd);
  assert.match(hud, /pvpEnabled=\{pvpEnabled\}/);
  assert.match(hud, /canPvp=\{canPvp\}/);
  assert.match(hud, /canRecoverCombat=\{canRecoverCombat\}/);
  assert.match(hud, /onTogglePvp=\{togglePvp\}/);
  assert.match(hud, /onReturnToSpawnForCombat=\{returnToSpawnForCombat\}/);
  assert.match(hud, /combatFeedback=\{snapshot\.combatFeedback\}/);

  const touchStart = shell.indexOf("<TouchControls");
  const touchEnd = shell.indexOf("/>", touchStart);
  assert.ok(touchStart >= 0 && touchEnd > touchStart, "TouchControls wiring not found");
  const touch = shell.slice(touchStart, touchEnd);
  assert.match(touch, /pvpEnabled=\{pvpEnabled\}/);
  assert.match(touch, /canPvp=\{canPvp\}/);
  assert.match(touch, /canRecoverCombat=\{canRecoverCombat\}/);
  assert.match(touch, /onTogglePvp=\{togglePvp\}/);
  assert.match(touch, /onReturnToSpawnForCombat=\{returnToSpawnForCombat\}/);
});

test("GameShell keeps GameRuntime behind its dynamic import", async () => {
  const [shell, runtime] = await Promise.all([
    readFile(new URL("../../app/components/GameShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../app/game/GameRuntime.ts", import.meta.url), "utf8"),
  ]);
  const importStatements = shell.match(/^import[\s\S]*?;\r?$/gm) ?? [];
  const staticRuntimeImports = importStatements.filter((statement) => (
    statement.includes('from "../game/GameRuntime"')
  ));

  assert.equal(staticRuntimeImports.length, 1, "GameShell must have one type-only GameRuntime import");
  assert.ok(
    staticRuntimeImports.every((statement) => statement.startsWith("import type ")),
    "GameShell must not statically import GameRuntime values",
  );
  assert.match(
    shell,
    /import \{ isInteractiveKeyboardTarget \} from "\.\.\/game\/input\/keyboardTarget";/,
  );
  assert.match(shell, /await import\("\.\.\/game\/GameRuntime"\)/);
  assert.match(
    runtime,
    /import \{ isInteractiveKeyboardTarget \} from "\.\/input\/keyboardTarget";/,
  );
  assert.match(runtime, /export \{ isInteractiveKeyboardTarget \};/);

  for (const declaration of [
    "INTERACTIVE_KEYBOARD_TAGS",
    "INTERACTIVE_KEYBOARD_ROLES",
    "INTERACTIVE_KEYBOARD_SELECTOR",
    "KeyboardTargetLike",
  ]) {
    assert.doesNotMatch(runtime, new RegExp(`(?:const|type) ${declaration}\\b`));
  }
  assert.doesNotMatch(runtime, /function isInteractiveKeyboardTarget\b/);

  const keyboardTarget = await readFile(
    new URL("../../app/game/input/keyboardTarget.ts", import.meta.url),
    "utf8",
  );
  assert.match(keyboardTarget, /const INTERACTIVE_KEYBOARD_TAGS/);
  assert.match(keyboardTarget, /const INTERACTIVE_KEYBOARD_ROLES/);
  assert.match(keyboardTarget, /const INTERACTIVE_KEYBOARD_SELECTOR/);
  assert.match(keyboardTarget, /type KeyboardTargetLike/);
  assert.match(keyboardTarget, /export function isInteractiveKeyboardTarget/);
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
