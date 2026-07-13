"use client";

import { multiplayerStatusLabel } from "../game/multiplayer/MultiplayerClient";
import type { MultiplayerStatus } from "../game/multiplayer/contracts";

type StartScreenProps = {
  busy: boolean;
  checkingSave: boolean;
  hasSave: boolean;
  multiplayerStatus: MultiplayerStatus;
  notice: string | null;
  onContinue: () => void;
  onNewWorld: () => void;
};

export function StartScreen({
  busy,
  checkingSave,
  hasSave,
  multiplayerStatus,
  notice,
  onContinue,
  onNewWorld,
}: StartScreenProps) {
  const online = multiplayerStatus.state === "online";

  return (
    <section className="start-screen" aria-labelledby="game-title">
      <div className="start-screen__content">
        <div className="start-screen__brand">
          <h1 id="game-title">MOSS &amp; STONE</h1>
          <p>채집하고, 만들고, 첫 밤을 견디세요</p>
        </div>

        <div
          className="multiplayer-status start-screen__network"
          data-state={multiplayerStatus.state}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {multiplayerStatusLabel(multiplayerStatus)}
        </div>

        <div className="start-screen__actions" aria-busy={busy}>
          <button
            type="button"
            className="game-button game-button--primary"
            onClick={onNewWorld}
            disabled={busy || !online}
          >
            새 월드
          </button>
          <button
            type="button"
            className="game-button"
            onClick={onContinue}
            disabled={busy || checkingSave || !hasSave || !online}
          >
            이어하기
          </button>
        </div>

        <details className="controls-guide">
          <summary>조작법</summary>
          <dl>
            <div>
              <dt>이동</dt>
              <dd>W A S D · 터치 방향키</dd>
            </div>
            <div>
              <dt>점프 / 달리기</dt>
              <dd>Space · Shift</dd>
            </div>
            <div>
              <dt>채집 / 놓기</dt>
              <dd>왼쪽 클릭 · 오른쪽 클릭</dd>
            </div>
            <div>
              <dt>슬롯 / 인벤토리</dt>
              <dd>1–8 · E</dd>
            </div>
          </dl>
        </details>

        <div className="start-screen__status" role="status" aria-live="polite">
          {busy ? "월드를 준비하고 있습니다." : notice}
        </div>
      </div>
    </section>
  );
}
