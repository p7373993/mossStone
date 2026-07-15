"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  GameRuntime,
  GameRuntimeSnapshot,
  InputState,
  RuntimeSaveWarning,
} from "../game/GameRuntime";
import { isInteractiveKeyboardTarget } from "../game/input/keyboardTarget";
import {
  MultiplayerClient,
  type MultiplayerSnapshot,
} from "../game/multiplayer/MultiplayerClient";
import { SaveStore } from "../game/persistence/SaveStore";
import type { GameSaveV1 } from "../game/persistence/saveSchema";
import type { ItemId, RuntimeSnapshot } from "../game/types";
import { GameHud } from "./GameHud";
import { InventoryPanel } from "./InventoryPanel";
import { StartScreen } from "./StartScreen";
import { TouchControls } from "./TouchControls";

export type ShellView = "start" | "ready" | "playing" | "inventory";

export type GameShellHotkeyAction = "inventory" | "pause" | "toggle-pvp" | "recover-pvp" | null;

type CombatReadinessRuntime = {
  returnToSpawnForCombat(): void;
};

type CombatReadinessClient = {
  getSnapshot(): {
    status: { state: string };
    room: unknown | null;
    self: unknown | null;
    combatReady: boolean;
  };
  syncPoseNow(): unknown;
};

export function recoverCombatReadiness(
  runtime: CombatReadinessRuntime | null,
  client: CombatReadinessClient,
): boolean {
  if (!runtime) return false;
  const current = client.getSnapshot();
  if (
    current.status.state !== "online" ||
    !current.room ||
    !current.self ||
    current.combatReady
  ) {
    return false;
  }
  runtime.returnToSpawnForCombat();
  client.syncPoseNow();
  return true;
}

export function resolveGameShellHotkey(
  code: string,
  state: {
    view: ShellView;
    phase: RuntimeSnapshot["phase"];
    hasError: boolean;
    canPvp?: boolean;
    canRecoverCombat?: boolean;
    repeat?: boolean;
    target?: unknown;
  },
): GameShellHotkeyAction {
  if (state.repeat || isInteractiveKeyboardTarget(state.target)) return null;
  if (state.view !== "playing" || state.phase !== "playing" || state.hasError) return null;
  if (code === "KeyE") return "inventory";
  if (code === "Escape") return "pause";
  if (code === "KeyP" && state.canPvp) return "toggle-pvp";
  if (code === "KeyR" && state.canRecoverCombat) return "recover-pvp";
  return null;
}

type RuntimeStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => GameRuntimeSnapshot;
};

export type PendingLaunch = {
  seed: number;
  save: GameSaveV1 | null;
};

type GameError = {
  kind: "control" | "save" | "webgl" | "runtime";
  message: string;
  action: "resume" | "reload-save" | "retry-launch" | "retry-runtime";
};

const EMPTY_SNAPSHOT: GameRuntimeSnapshot = {
  phase: "menu",
  health: 10,
  hunger: 10,
  selectedSlot: 0,
  hotbar: Array.from({ length: 8 }, () => null),
  inventory: Array.from({ length: 24 }, () => null),
  workbenchNearby: false,
  timeOfDay: 0.25,
  message: null,
  breakProgress: 0,
  breakPulse: 0,
  combatFeedback: {
    target: "none",
    hitPulse: 0,
    missPulse: 0,
    hurtPulse: 0,
  },
};

const subscribeEmpty = () => () => undefined;
const getEmptySnapshot = () => EMPTY_SNAPSHOT;

function storageMessage(): string {
  return "로컬 저장 데이터를 사용할 수 없습니다.";
}

export function presentSaveWarning(
  current: string | null,
  warning: RuntimeSaveWarning,
): { message: string; modal: false } {
  const message = current ?? (warning === "storage-full"
    ? "로컬 저장 공간이 부족합니다. 공간을 확보한 뒤 계속해 주세요."
    : "월드를 로컬에 저장하지 못했습니다. 계속 플레이할 수 있지만 진행 상황이 남지 않을 수 있습니다.");
  return { message, modal: false };
}

export function chooseRuntimeRetryLaunch(
  activeSave: GameSaveV1 | null,
  pending: PendingLaunch | null,
): PendingLaunch | null {
  return activeSave ? { seed: activeSave.seed, save: activeSave } : pending;
}

export function prepareSharedSave(save: GameSaveV1, seed: number, timeOfDay: number): GameSaveV1 {
  return {
    ...save,
    seed,
    edits: [],
    timeOfDay,
    ...(save.harvestedDecorations === undefined
      ? {}
      : {
          harvestedDecorations: seed === save.seed
            ? [...save.harvestedDecorations]
            : [],
        }),
  };
}

export async function prepareNewSharedLaunch(
  seed: number,
  clearActive: () => Promise<void>,
): Promise<PendingLaunch> {
  await clearActive();
  return { seed, save: null };
}

export function chooseSharedRuntimeRetryLaunch(
  activeSave: GameSaveV1 | null,
  pending: PendingLaunch | null,
  seed: number,
  timeOfDay: number,
): PendingLaunch | null {
  return chooseRuntimeRetryLaunch(
    activeSave ? prepareSharedSave(activeSave, seed, timeOfDay) : null,
    pending,
  );
}

export function scheduleGameShellMount(
  task: () => void,
  schedule: (callback: () => void) => void = queueMicrotask,
): () => void {
  let cancelled = false;
  schedule(() => {
    if (!cancelled) task();
  });
  return () => {
    cancelled = true;
  };
}

type DeadPanelPresentation = {
  pending: boolean;
  disabled: boolean;
  buttonLabel: string;
  status: string | null;
};

export function resolveDeadPanelPresentation({
  shared,
  pending,
  connection,
}: {
  shared: boolean;
  pending: boolean;
  connection: MultiplayerSnapshot["status"]["state"];
}): DeadPanelPresentation {
  if (!shared) {
    return {
      pending: false,
      disabled: false,
      buttonLabel: "안전하게 다시 시작",
      status: null,
    };
  }
  if (connection === "reconnecting") {
    return pending
      ? {
          pending: true,
          disabled: true,
          buttonLabel: "재연결 후 부활 확인",
          status: "서버에 다시 연결하는 중입니다. 부활 요청을 유지하고 있습니다.",
        }
      : {
          pending: false,
          disabled: false,
          buttonLabel: "서버에 부활 요청",
          status: "서버에 다시 연결하는 중입니다. 요청하면 연결 후 처리됩니다.",
        };
  }
  if (pending) {
    return {
      pending: true,
      disabled: true,
      buttonLabel: "부활 확인 중",
      status: "서버의 부활 확인을 기다리는 중입니다.",
    };
  }
  return {
    pending: false,
    disabled: false,
    buttonLabel: "서버에 부활 요청",
    status: null,
  };
}

function ReadyPanel({ onPlay }: { onPlay: () => void }) {
  return (
    <section className="game-panel game-panel--compact" role="dialog" aria-modal="true" aria-labelledby="ready-title">
      <span className="panel-kicker">WORLD READY</span>
      <h2 id="ready-title">첫 발걸음</h2>
      <p>월드가 준비되었습니다. 시작하면 화면을 잠그고 탐험을 시작합니다.</p>
      <button type="button" className="game-button game-button--primary" onClick={onPlay} autoFocus>
        시작
      </button>
    </section>
  );
}

function PausePanel({
  busy,
  onContinue,
  onInventory,
  onSaveAndExit,
}: {
  busy: boolean;
  onContinue: () => void;
  onInventory: () => void;
  onSaveAndExit: () => void;
}) {
  return (
    <section className="game-panel" role="dialog" aria-modal="true" aria-labelledby="pause-title">
      <span className="panel-kicker">PAUSED</span>
      <h2 id="pause-title">일시 정지</h2>
      <p>월드는 멈춰 있습니다. 준비가 되면 다시 이어가세요.</p>
      <div className="game-panel__actions" aria-busy={busy}>
        <button type="button" className="game-button game-button--primary" onClick={onContinue} disabled={busy} autoFocus>
          계속하기
        </button>
        <button type="button" className="game-button" onClick={onInventory} disabled={busy}>
          인벤토리
        </button>
        <button type="button" className="game-button" onClick={onSaveAndExit} disabled={busy}>
          저장하고 나가기
        </button>
      </div>
      <div className="panel-status" role="status" aria-live="polite">
        {busy ? "저장 중입니다." : null}
      </div>
    </section>
  );
}

function DeadPanel({
  shared,
  respawnPending,
  connection,
  onRestart,
}: {
  shared: boolean;
  respawnPending: boolean;
  connection: MultiplayerSnapshot["status"]["state"];
  onRestart: () => void;
}) {
  const presentation = resolveDeadPanelPresentation({
    shared,
    pending: respawnPending,
    connection,
  });
  return (
    <section
      className="game-panel"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="dead-title"
      aria-describedby="dead-description dead-status"
    >
      <span className="panel-kicker">DAWN WAITS</span>
      <h2 id="dead-title">쓰러졌습니다</h2>
      <p id="dead-description">물자의 절반을 잃었지만 안전한 시작 지점에서 다시 일어날 수 있습니다.</p>
      <div className="game-panel__actions" aria-busy={presentation.pending}>
        <button
          type="button"
          className="game-button game-button--primary"
          onClick={onRestart}
          disabled={presentation.disabled}
          aria-busy={presentation.pending}
          autoFocus={!presentation.disabled}
        >
          {presentation.buttonLabel}
        </button>
      </div>
      <div id="dead-status" className="panel-status" role="status" aria-live="polite" aria-atomic="true">
        {presentation.status}
      </div>
    </section>
  );
}

function ErrorPanel({
  error,
  busy,
  status,
  onRetry,
}: {
  error: GameError;
  busy: boolean;
  status: string | null;
  onRetry: () => void;
}) {
  const title = error.kind === "webgl"
    ? "지원되는 브라우저가 필요합니다"
    : error.kind === "runtime"
      ? "게임을 다시 시작하세요"
    : error.kind === "control"
      ? "조작을 다시 연결하세요"
      : "저장 오류";
  const actionLabel = error.action === "resume" ? "계속하기" : "다시 시도";

  return (
    <section
      className="game-panel game-panel--error"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="error-title"
    >
      <span className="panel-kicker">NOTICE</span>
      <h2 id="error-title">{title}</h2>
      <p>{error.message}</p>
      <div className="game-panel__actions" aria-busy={busy}>
        <button
          type="button"
          className="game-button game-button--primary"
          onClick={onRetry}
          disabled={busy}
          autoFocus
        >
          {actionLabel}
        </button>
      </div>
      <div className="panel-status" role="status" aria-live="polite" aria-atomic="true">
        {busy ? status : null}
      </div>
    </section>
  );
}

export function GameShell() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const runtimeRef = useRef<GameRuntime | null>(null);
  const pendingLaunchRef = useRef<PendingLaunch | null>(null);
  const mountedRef = useRef(false);
  const disposingRef = useRef(false);
  const lastSaveErrorRef = useRef<string | null>(null);
  const failedRuntimeDisposalRef = useRef<Promise<void> | null>(null);
  const launchGenerationRef = useRef(0);
  const saveCheckGenerationRef = useRef(0);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const [saveStore] = useState(() => new SaveStore());
  const [multiplayerClient] = useState(() => new MultiplayerClient());
  const [runtimeStore, setRuntimeStore] = useState<RuntimeStore | null>(null);
  const [view, setView] = useState<ShellView>("start");
  const [hasSave, setHasSave] = useState(false);
  const [checkingSave, setCheckingSave] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [gameError, setGameError] = useState<GameError | null>(null);
  const [retryStatus, setRetryStatus] = useState<string | null>(null);

  const snapshot = useSyncExternalStore(
    runtimeStore?.subscribe ?? subscribeEmpty,
    runtimeStore?.getSnapshot ?? getEmptySnapshot,
    getEmptySnapshot,
  );
  const multiplayerSnapshot = useSyncExternalStore(
    multiplayerClient.subscribe,
    multiplayerClient.getSnapshot,
    multiplayerClient.getSnapshot,
  );
  const pvpEnabled = multiplayerSnapshot.pvpEnabled;
  const hasOnlineSession = multiplayerSnapshot.status.state === "online"
    && multiplayerSnapshot.room !== null
    && multiplayerSnapshot.self !== null;
  const combatReady = multiplayerSnapshot.combatReady;
  const canPvp = hasOnlineSession && combatReady;
  const canRecoverCombat = hasOnlineSession
    && !combatReady
    && runtimeStore !== null
    && view === "playing"
    && snapshot.phase === "playing"
    && gameError === null;

  const togglePvp = useCallback((): void => {
    const current = multiplayerClient.getSnapshot();
    if (
      current.status.state !== "online" ||
      !current.room ||
      !current.self ||
      !current.combatReady
    ) {
      return;
    }
    multiplayerClient.setPvpEnabled(!multiplayerClient.isPvpEnabled());
  }, [multiplayerClient]);

  const returnToSpawnForCombat = useCallback((): void => {
    if (!canRecoverCombat) return;
    recoverCombatReadiness(runtimeRef.current, multiplayerClient);
  }, [canRecoverCombat, multiplayerClient]);

  const refreshAvailableSave = useCallback(async (): Promise<void> => {
    const request = ++saveCheckGenerationRef.current;
    try {
      const result = await saveStore.load();
      if (!mountedRef.current || request !== saveCheckGenerationRef.current) return;
      setHasSave(Boolean(result.save));
      setNotice(result.recoveredFromCorruption
        ? "손상된 저장 데이터는 별도로 보관했습니다. 새 월드를 시작해 주세요."
        : null);
    } catch {
      if (!mountedRef.current || request !== saveCheckGenerationRef.current) return;
      setHasSave(false);
      setGameError({ kind: "save", message: storageMessage(), action: "reload-save" });
    } finally {
      if (mountedRef.current && request === saveCheckGenerationRef.current) setCheckingSave(false);
    }
  }, [saveStore]);

  useEffect(() => {
    mountedRef.current = true;
    const cancelMount = scheduleGameShellMount(() => {
      void multiplayerClient.join();
      void refreshAvailableSave();
    });
    return () => {
      cancelMount();
      mountedRef.current = false;
      multiplayerClient.stop();
      launchGenerationRef.current += 1;
      saveCheckGenerationRef.current += 1;
      const runtime = runtimeRef.current;
      runtimeRef.current = null;
      if (runtime) {
        void (async () => {
          try {
            await runtime.dispose();
          } catch {
            // React cannot await teardown; the runtime already unwinds its owned resources.
          }
        })();
      }
    };
  }, [multiplayerClient, refreshAvailableSave]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const runtime = runtimeRef.current;
      if (!runtime) return;
      const action = resolveGameShellHotkey(event.code, {
        view,
        phase: runtime.getSnapshot().phase,
        hasError: gameError !== null,
        canPvp,
        canRecoverCombat,
        repeat: event.repeat,
        target: event.target,
      });
      if (!action) return;
      event.preventDefault();
      if (action === "toggle-pvp") {
        togglePvp();
        return;
      }
      if (action === "recover-pvp") {
        returnToSpawnForCombat();
        return;
      }
      if (action === "inventory") {
        runtime.pause();
        setView("inventory");
        return;
      }
      runtime.pause();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canPvp, canRecoverCombat, gameError, returnToSpawnForCombat, togglePvp, view]);

  const onTouchInput = useCallback((input: Partial<InputState>): void => {
    runtimeRef.current?.setInput(input);
  }, []);

  function detachActiveRuntime(runtime: GameRuntime): void {
    if (runtimeRef.current === runtime) runtimeRef.current = null;
    if (mountedRef.current) setRuntimeStore(null);
  }

  function beginDisposeActiveRuntime(): Promise<void> | null {
    const runtime = runtimeRef.current;
    if (!runtime) return null;
    detachActiveRuntime(runtime);
    return runtime.dispose();
  }

  async function disposeActiveRuntime(
    options: { preserveStoreUntilSettled?: boolean } = {},
  ): Promise<void> {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    if (!options.preserveStoreUntilSettled) detachActiveRuntime(runtime);
    try {
      await runtime.dispose();
    } finally {
      if (options.preserveStoreUntilSettled) detachActiveRuntime(runtime);
    }
  }

  async function prepareRuntime(launch: PendingLaunch, generation: number): Promise<void> {
    pendingLaunchRef.current = launch;
    let runtime: GameRuntime | null = null;
    let constructorPending = false;
    try {
      const { GameRuntime: RuntimeConstructor } = await import("../game/GameRuntime");
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      const canvas = canvasRef.current;
      if (!canvas) throw new Error("Game canvas is unavailable.");

      constructorPending = true;
      runtime = new RuntimeConstructor(canvas, {
        seed: launch.seed,
        save: launch.save,
        multiplayerClient,
        onControlError: () => {
          if (!mountedRef.current) return;
          setGameError({
            kind: "control",
            message: "포인터 잠금이 거부되었습니다. 계속하기를 눌러 다시 시도하세요.",
            action: "resume",
          });
        },
        onSaveError: (warning) => {
          const presentation = presentSaveWarning(lastSaveErrorRef.current, warning);
          lastSaveErrorRef.current = presentation.message;
          if (!mountedRef.current || disposingRef.current) return;
          setSaveWarning((current) => presentSaveWarning(current, warning).message);
        },
        onRuntimeError: () => {
          if (!mountedRef.current) return;
          setGameError({
            kind: "runtime",
            message: "게임 실행 중 문제가 발생했습니다. 저장된 월드에서 다시 시작해 주세요.",
            action: "retry-runtime",
          });
          failedRuntimeDisposalRef.current = beginDisposeActiveRuntime();
        },
      });
      constructorPending = false;

      if (!mountedRef.current || generation !== launchGenerationRef.current) {
        try {
          await runtime.dispose();
        } catch {
          // A superseded launch has no UI boundary left to report through.
        }
        return;
      }
      runtimeRef.current = runtime;
      setRuntimeStore({
        subscribe: (listener) => runtime?.subscribe(listener) ?? (() => undefined),
        getSnapshot: () => runtime?.getSnapshot() ?? EMPTY_SNAPSHOT,
      });
      setGameError(null);
      setView("ready");
    } catch {
      if (runtime) {
        try {
          await runtime.dispose();
        } catch {
          // Preserve the original construction error for the supported-browser panel.
        }
      }
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      runtimeRef.current = null;
      setRuntimeStore(null);
      // The keyed canvas and retry panel commit together, so the next click sees the replacement ref.
      if (constructorPending) setCanvasEpoch((current) => current + 1);
      setGameError({
        kind: "webgl",
        message: "WebGL 2를 사용할 수 있는 최신 브라우저에서 다시 시도하세요.",
        action: "retry-launch",
      });
    }
  }

  async function startNewWorld(): Promise<void> {
    if (busy || multiplayerSnapshot.status.state !== "online" || !multiplayerSnapshot.room) return;
    const sharedSeed = multiplayerSnapshot.room.seed;
    const generation = ++launchGenerationRef.current;
    setBusy(true);
    setNotice(null);
    try {
      const launch = await prepareNewSharedLaunch(sharedSeed, () => saveStore.clearActive());
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setHasSave(false);
      await prepareRuntime(launch, generation);
    } catch {
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setGameError({ kind: "save", message: storageMessage(), action: "reload-save" });
    } finally {
      if (mountedRef.current && generation === launchGenerationRef.current) setBusy(false);
    }
  }

  async function continueWorld(): Promise<void> {
    if (busy || multiplayerSnapshot.status.state !== "online" || !multiplayerSnapshot.room) return;
    const generation = ++launchGenerationRef.current;
    setBusy(true);
    setNotice(null);
    try {
      const result = await saveStore.load();
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setHasSave(Boolean(result.save));
      if (!result.save) {
        setNotice(result.recoveredFromCorruption
          ? "손상된 저장 데이터는 별도로 보관했습니다. 새 월드를 시작해 주세요."
          : "이어갈 월드가 없습니다.");
        return;
      }
      const shared = multiplayerClient.getSnapshot();
      if (shared.status.state !== "online" || !shared.room) return;
      const save = prepareSharedSave(result.save, shared.room.seed, multiplayerClient.getSharedTimeOfDay());
      await prepareRuntime({ seed: shared.room.seed, save }, generation);
    } catch {
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setGameError({ kind: "save", message: storageMessage(), action: "reload-save" });
    } finally {
      if (mountedRef.current && generation === launchGenerationRef.current) setBusy(false);
    }
  }

  async function handleRuntimeStartFailure(): Promise<void> {
    if (mountedRef.current) {
      setBusy(true);
      setGameError({
        kind: "webgl",
        message: "게임 입력을 시작할 수 없습니다. 최신 브라우저에서 다시 시도하세요.",
        action: "retry-launch",
      });
    }
    try {
      await disposeActiveRuntime();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  function playRuntime(): void {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    setGameError(null);
    setView("playing");
    try {
      runtime.start();
    } catch {
      void handleRuntimeStartFailure();
    }
  }

  function resumeRuntime(): void {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    setGameError(null);
    setView("playing");
    try {
      runtime.resume();
    } catch {
      setGameError({
        kind: "control",
        message: "조작을 다시 시작하지 못했습니다. 계속하기를 눌러 다시 시도하세요.",
        action: "resume",
      });
    }
  }

  function openInventory(): void {
    const runtime = runtimeRef.current;
    if (!runtime || runtime.getSnapshot().phase !== "playing") return;
    runtime.pause();
    setView("inventory");
  }

  async function saveAndExit(): Promise<void> {
    if (busy) return;
    const runtime = runtimeRef.current;
    if (!runtime) return;
    setBusy(true);
    disposingRef.current = true;
    lastSaveErrorRef.current = null;
    runtime.pause();
    try {
      await disposeActiveRuntime({ preserveStoreUntilSettled: true });
      if (!mountedRef.current) return;
      setView("start");
      await refreshAvailableSave();
      if (lastSaveErrorRef.current) setNotice(lastSaveErrorRef.current);
    } catch {
      if (!mountedRef.current) return;
      setView("start");
      setNotice(storageMessage());
    } finally {
      disposingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  async function retryLaunch(): Promise<void> {
    const launch = pendingLaunchRef.current;
    if (!launch || busy) return;
    const generation = ++launchGenerationRef.current;
    setBusy(true);
    setGameError(null);
    try {
      await prepareRuntime(launch, generation);
    } finally {
      if (mountedRef.current && generation === launchGenerationRef.current) setBusy(false);
    }
  }

  async function retryRuntime(): Promise<void> {
    if (busy) return;
    const generation = ++launchGenerationRef.current;
    setBusy(true);
    setRetryStatus("게임을 정리하는 중입니다.");
    try {
      await failedRuntimeDisposalRef.current;
      failedRuntimeDisposalRef.current = null;
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setRetryStatus("저장된 월드를 불러오는 중입니다.");
      const result = await saveStore.load();
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      const shared = multiplayerClient.getSnapshot();
      const launch = shared.room
        ? chooseSharedRuntimeRetryLaunch(
            result.save,
            pendingLaunchRef.current,
            shared.room.seed,
            multiplayerClient.getSharedTimeOfDay(),
          )
        : chooseRuntimeRetryLaunch(result.save, pendingLaunchRef.current);
      if (!launch) {
        setGameError(null);
        setView("start");
        setNotice("다시 시작할 월드가 없습니다. 새 월드를 시작해 주세요.");
        return;
      }
      await prepareRuntime(launch, generation);
    } catch {
      if (!mountedRef.current || generation !== launchGenerationRef.current) return;
      setGameError({
        kind: "runtime",
        message: "저장된 월드를 다시 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.",
        action: "retry-runtime",
      });
    } finally {
      if (mountedRef.current && generation === launchGenerationRef.current) {
        setRetryStatus(null);
        setBusy(false);
      }
    }
  }

  function retryError(): void {
    if (!gameError) return;
    if (gameError.action === "resume") {
      resumeRuntime();
      return;
    }
    if (gameError.action === "retry-launch") {
      void retryLaunch();
      return;
    }
    if (gameError.action === "retry-runtime") {
      void retryRuntime();
      return;
    }
    setGameError(null);
    setView("start");
    setCheckingSave(true);
    void refreshAvailableSave();
  }

  const ready = view === "ready" && runtimeStore !== null;
  const inventoryOpen = view === "inventory" && runtimeStore !== null;
  const dead = runtimeStore !== null && snapshot.phase === "dead";
  const sharedDeath = multiplayerSnapshot.room !== null && multiplayerSnapshot.self !== null;
  const paused = view === "playing" && runtimeStore !== null && snapshot.phase === "paused";
  const overlayActive = view === "start" || ready || inventoryOpen || dead || paused || Boolean(gameError);

  return (
    <main className="game-shell" data-overlay={overlayActive} data-phase={snapshot.phase}>
      <canvas key={canvasEpoch} ref={canvasRef} className="game-canvas" aria-label="MOSS & STONE 3D 월드">
        WebGL을 지원하는 브라우저가 필요합니다.
      </canvas>

      {runtimeStore ? (
        <GameHud
          inactive={overlayActive}
          multiplayerStatus={multiplayerSnapshot.status}
          snapshot={snapshot}
          warning={overlayActive ? null : saveWarning}
          pvpEnabled={pvpEnabled}
          canPvp={canPvp}
          canRecoverCombat={canRecoverCombat}
          onTogglePvp={togglePvp}
          onReturnToSpawnForCombat={returnToSpawnForCombat}
          combatFeedback={snapshot.combatFeedback}
          onOpenInventory={openInventory}
          onPause={() => runtimeRef.current?.pause()}
          onSelectSlot={(index) => runtimeRef.current?.selectSlot(index)}
        />
      ) : null}
      {runtimeStore ? (
        <TouchControls
          onInput={onTouchInput}
          pvpEnabled={pvpEnabled}
          canPvp={canPvp}
          canRecoverCombat={canRecoverCombat}
          onTogglePvp={togglePvp}
          onReturnToSpawnForCombat={returnToSpawnForCombat}
        />
      ) : null}

      {saveWarning && overlayActive ? (
        <div className="hud-save-warning shell-save-warning" role="status" aria-live="polite">
          {saveWarning}
        </div>
      ) : null}

      {view === "start" && !gameError ? (
        <StartScreen
          busy={busy}
          checkingSave={checkingSave}
          hasSave={hasSave}
          multiplayerStatus={multiplayerSnapshot.status}
          notice={notice}
          onContinue={() => void continueWorld()}
          onNewWorld={() => void startNewWorld()}
        />
      ) : null}
      {ready && !gameError ? <ReadyPanel onPlay={playRuntime} /> : null}
      {inventoryOpen && !dead && !gameError ? (
        <InventoryPanel
          inventory={snapshot.inventory}
          selectedSlot={snapshot.selectedSlot}
          workbenchNearby={snapshot.workbenchNearby}
          onContinue={resumeRuntime}
          onCraft={(item) => runtimeRef.current?.craft(item as ItemId)}
          onMoveSlot={(index) => runtimeRef.current?.moveInventorySlot(index)}
        />
      ) : null}
      {dead && !gameError ? (
        <DeadPanel
          shared={sharedDeath}
          respawnPending={multiplayerSnapshot.respawnPending}
          connection={multiplayerSnapshot.status.state}
          onRestart={resumeRuntime}
        />
      ) : null}
      {paused && !dead && !gameError ? (
        <PausePanel
          busy={busy}
          onContinue={resumeRuntime}
          onInventory={() => setView("inventory")}
          onSaveAndExit={() => void saveAndExit()}
        />
      ) : null}
      {gameError ? (
        <ErrorPanel
          error={gameError}
          busy={busy}
          status={retryStatus}
          onRetry={retryError}
        />
      ) : null}
    </main>
  );
}
