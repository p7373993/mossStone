import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", {
      headers: {
        accept: "text/html",
        "user-agent": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
        "x-forwarded-host": "play.moss-stone.example",
        "x-forwarded-proto": "https",
      },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );
}

function attributes(tag) {
  return Object.fromEntries(
    [...tag.matchAll(/([:\w-]+)="([^"]*)"/g)].map((match) => [
      match[1],
      match[2],
    ]),
  );
}

function metaContent(html, key, value) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (attrs[key] === value) return attrs.content;
  }

  return undefined;
}

function linkHref(html, rel) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (attrs.rel === rel) return attrs.href;
  }

  return undefined;
}

test("server-renders the Moss and Stone launch shell", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<html[^>]*lang="ko"/i);
  assert.match(html, /<title>MOSS &amp; STONE/);
  assert.equal(
    metaContent(html, "name", "description"),
    "채집하고, 만들고, 첫 밤을 견디는 오리지널 브라우저 복셀 생존 게임.",
  );
  assert.equal(metaContent(html, "name", "theme-color"), "#18221b");
  assert.equal(metaContent(html, "property", "og:type"), "website");
  assert.equal(metaContent(html, "property", "og:locale"), "ko_KR");
  assert.equal(
    linkHref(html, "canonical"),
    "https://play.moss-stone.example/",
  );
  assert.equal(
    metaContent(html, "property", "og:url"),
    "https://play.moss-stone.example/",
  );
  assert.equal(
    metaContent(html, "property", "og:image"),
    "https://play.moss-stone.example/og.png",
  );
  assert.equal(
    metaContent(html, "name", "twitter:card"),
    "summary_large_image",
  );
  assert.match(html, /새 월드/);
  assert.match(html, /이어하기/);
  assert.match(html, /조작법/);
  assert.match(html, /채집하고, 만들고, 첫 밤을 견디세요/);
  assert.doesNotMatch(
    html,
    /codex-preview|react-loading-skeleton|Your site is taking shape|\/favicon\.svg|\/file\.svg|\/globe\.svg|\/window\.svg/,
  );
});

test("mining HUD exposes accessible progress and code-native reduced-motion debris", async () => {
  const [hud, css] = await Promise.all([
    readFile(new URL("../app/components/GameHud.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(hud, /role="progressbar"/);
  assert.match(hud, /aria-label="채굴 진행도"/);
  assert.match(hud, /key=\{snapshot\.breakPulse\}/);
  assert.match(hud, /break-debris__piece/);
  assert.match(css, /\.break-progress/);
  assert.match(css, /\.break-debris__piece/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.break-debris/);
});

test("duel HUD exposes consent, target, and keyed combat feedback accessibly", async () => {
  const [hud, touch, css] = await Promise.all([
    readFile(new URL("../app/components/GameHud.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/TouchControls.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(hud, /pvpEnabled\?: boolean/);
  assert.match(hud, /canPvp\?: boolean/);
  assert.match(hud, /canRecoverCombat\?: boolean/);
  assert.match(hud, /onTogglePvp\?: \(\) => void/);
  assert.match(hud, /onReturnToSpawnForCombat\?: \(\) => void/);
  assert.match(hud, /combatFeedback\?:/);
  assert.match(hud, /target: "none" \| "gloam" \| "pvp"/);
  assert.match(hud, /pvpEnabled = false/);
  assert.match(hud, /canPvp = false/);
  assert.match(hud, /aria-pressed=\{pvpEnabled\}/);
  assert.match(hud, /disabled=\{!canPvp\}/);
  assert.match(hud, /aria-keyshortcuts="P"/);
  assert.match(hud, /aria-describedby="duel-consent-guidance"/);
  assert.match(hud, /결투 \{pvpEnabled \? "ON" : "OFF"\}/);
  assert.match(hud, /<kbd[^>]*>P<\/kbd>/);
  assert.match(hud, /id="duel-consent-guidance"[^>]*>양쪽 모두 켜야 공격/);
  assert.match(hud, /결투를 준비하려면 시작 지점으로 이동하세요\./);
  assert.match(hud, /className="duel-recovery"/);
  assert.match(hud, /aria-keyshortcuts="R"/);
  assert.match(hud, /onClick=\{onReturnToSpawnForCombat\}/);
  assert.match(hud, />시작 지점으로 이동 <kbd[^>]*>R<\/kbd><\/button>/);
  assert.match(hud, /data-target=\{combatFeedback\.target\}/);

  for (const [pulse, className] of [
    ["hitPulse", "combat-hit-marker"],
    ["missPulse", "combat-miss-marker"],
    ["hurtPulse", "combat-hurt-edge"],
  ]) {
    const pulsePattern = new RegExp(
      `key=\\{combatFeedback\\.${pulse}\\}[\\s\\S]{0,100}className="${className}"[\\s\\S]{0,100}aria-hidden="true"`,
    );
    assert.match(hud, pulsePattern);
  }

  assert.match(touch, /pvpEnabled\?: boolean/);
  assert.match(touch, /canPvp\?: boolean/);
  assert.match(touch, /canRecoverCombat\?: boolean/);
  assert.match(touch, /onTogglePvp\?: \(\) => void/);
  assert.match(touch, /onReturnToSpawnForCombat\?: \(\) => void/);
  assert.match(touch, /pvpEnabled = false/);
  assert.match(touch, /canPvp = false/);
  assert.match(touch, /onTogglePvp = ignoreTogglePvp/);
  const touchToggleStart = touch.indexOf('className={`touch-button touch-duel-toggle');
  const touchToggleEnd = touch.indexOf("</button>", touchToggleStart);
  assert.ok(touchToggleStart >= 0 && touchToggleEnd > touchToggleStart, "touch duel button not found");
  const touchToggle = touch.slice(touchToggleStart, touchToggleEnd);
  assert.match(touchToggle, /aria-pressed=\{pvpEnabled\}/);
  assert.match(touchToggle, /disabled=\{!canPvp\}/);
  assert.match(touchToggle, /onClick=\{onTogglePvp\}/);
  assert.match(touchToggle, /결투 \{pvpEnabled \? "ON" : "OFF"\}/);
  assert.doesNotMatch(touchToggle, /onPointer(?:Down|Up|Cancel)|onLostPointerCapture/);
  assert.match(touch, /className="touch-button touch-duel-recovery"/);
  assert.match(touch, /aria-label="결투를 준비하려면 시작 지점으로 이동하세요\."/);
  assert.match(touch, /onClick=\{onReturnToSpawnForCombat\}/);

  assert.match(css, /\.crosshair\[data-target="gloam"\][\s\S]{0,100}var\(--health\)/);
  assert.match(css, /\.crosshair\[data-target="pvp"\][\s\S]{0,100}var\(--amber\)/);
  assert.match(css, /\.combat-hit-marker \{[\s\S]*?animation: combat-hit-marker 160ms\b/);
  assert.match(css, /\.combat-hit-marker::before,[\s\S]*?\.combat-hit-marker::after/);
  assert.match(css, /\.combat-miss-marker \{[\s\S]*?animation: combat-miss-marker/);
  assert.match(css, /\.combat-hurt-edge \{[\s\S]*?animation: combat-hurt-edge 220ms\b/);
  assert.match(css, /\.duel-toggle\[aria-pressed="true"\]/);
  assert.match(css, /\.duel-toggle:disabled/);
  assert.match(css, /\.touch-duel-toggle\[aria-pressed="true"\]/);
  assert.match(css, /\.touch-duel-toggle:disabled/);
  assert.match(css, /\.duel-recovery/);
  assert.match(css, /\.touch-duel-recovery/);

  const reducedMotionStart = css.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(reducedMotionStart >= 0, "reduced-motion media query not found");
  const reducedMotion = css.slice(reducedMotionStart);
  for (const selector of [".combat-hit-marker", ".combat-miss-marker", ".combat-hurt-edge"]) {
    assert.match(reducedMotion, new RegExp(selector.replace(".", "\\.")));
  }
});

test("coarse-pointer duel control stays above actions, hotbar, and look regions", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const coarseHeader = "@media (pointer: coarse) {";
  const coarseStart = css.indexOf(coarseHeader);
  const coarseEnd = css.indexOf("@media", coarseStart + coarseHeader.length);
  assert.ok(coarseStart >= 0 && coarseEnd > coarseStart, "coarse-pointer media query not found");
  const coarseRule = css.slice(coarseStart, coarseEnd);

  const duelBottom = Number(/\.touch-duel-toggle \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(coarseRule)?.[1]);
  const duelHeight = Number(/\.touch-duel-toggle \{[\s\S]*?height: (\d+)px;/.exec(coarseRule)?.[1]);
  const lookBottom = Number(/\.touch-look \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(coarseRule)?.[1]);
  const lookHeight = Number(/\.touch-look \{[\s\S]*?height: (\d+)px;/.exec(coarseRule)?.[1]);
  const hotbarBottom = Number(/\.hotbar-rail \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(coarseRule)?.[1]);
  const actionHeight = 2 * 48 + 4;
  const hotbarHeight = 44;

  assert.equal(duelHeight, 44);
  assert.ok(duelBottom - actionHeight >= 8, "touch actions overlap duel control");
  assert.ok(duelBottom - (hotbarBottom + hotbarHeight) >= 8, "hotbar overlaps duel control");
  assert.ok(duelBottom - (lookBottom + lookHeight) >= 8, "look region overlaps duel control");

  const landscapeHeader = "@media (pointer: coarse) and (max-height: 620px) and (orientation: landscape)";
  const landscapeStart = css.indexOf(landscapeHeader);
  assert.ok(landscapeStart >= 0, "coarse landscape media query not found");
  const landscapeRule = css.slice(landscapeStart);
  const landscapeDuelBottom = Number(/\.touch-duel-toggle \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(landscapeRule)?.[1]);
  const landscapeLookBottom = Number(/\.touch-look \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(landscapeRule)?.[1]);
  const landscapeLookHeight = Number(/\.touch-look \{[\s\S]*?height: (\d+)px;/.exec(landscapeRule)?.[1]);
  assert.ok(
    landscapeDuelBottom - (landscapeLookBottom + landscapeLookHeight) >= 8,
    "landscape look region overlaps duel control",
  );
});

test("inventory and crafting UI expose all slot moves, station state, recipe counts, and durability", async () => {
  const [panel, hud, shell, css] = await Promise.all([
    readFile(new URL("../app/components/InventoryPanel.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/GameHud.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(panel, /<button[\s\S]{0,180}className="inventory-slot"/);
  assert.doesNotMatch(panel, /aria-pressed=\{selectedSlot === index\}/);
  assert.match(panel, /aria-current=\{selectedSlot === index \? "true" : undefined\}/);
  assert.match(panel, /data-selected=\{selectedSlot === index\}/);
  assert.match(panel, /aria-label=\{itemLabel\(slot, index, selectedSlot\)\}/);
  assert.match(panel, /현재 선택된 핫바 칸/);
  assert.match(panel, /\$\{selectedSlot \+ 1\}번 핫바 칸과 교환/);
  assert.match(panel, /onClick=\{\(\) => onMoveSlot\(index\)\}/);
  assert.match(panel, /\{RECIPE_IDS\.length\} RECIPES/);
  assert.doesNotMatch(panel, /5 RECIPES/);
  assert.match(panel, /\.outputCount/);
  assert.match(panel, /workbenchNearby/);
  assert.match(panel, /손 제작/);
  assert.match(panel, /작업대 필요/);
  assert.match(panel, /item-durability/);
  assert.match(hud, /item-durability/);
  assert.match(shell, /selectedSlot=\{snapshot\.selectedSlot\}/);
  assert.match(shell, /workbenchNearby=\{snapshot\.workbenchNearby\}/);
  assert.match(shell, /onMoveSlot=\{\(index\) => runtimeRef\.current\?\.moveInventorySlot\(index\)\}/);
  assert.match(css, /\.item-durability/);
  assert.match(css, /\.inventory-slot\[data-selected="true"\]/);
  assert.doesNotMatch(css, /\.inventory-slot\[aria-pressed="true"\]/);
  for (const item of ["planks", "stick", "wood_pick", "stone_pick", "stone_axe", "amber_lamp"]) {
    assert.match(css, new RegExp(`\\.item-swatch\\[data-item="${item}"\\]\\s*\\{`));
  }
});

test("save failures use a persistent non-modal HUD warning", async () => {
  const [shell, hud] = await Promise.all([
    readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/GameHud.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(shell, /const \[saveWarning, setSaveWarning\]/);
  assert.match(shell, /warning=\{overlayActive \? null : saveWarning\}/);
  assert.match(hud, /className="hud-save-warning"/);
  assert.match(hud, /role="status"/);
  assert.doesNotMatch(shell, /onSaveError:[\s\S]{0,500}runtimeRef\.current\?\.pause\(\)/);
});

test("crash-time save warnings survive HUD detach and runtime replacement", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const prepareStart = shell.indexOf("async function prepareRuntime(");
  const prepareEnd = shell.indexOf("\n  async function startNewWorld", prepareStart);
  assert.ok(prepareStart >= 0 && prepareEnd > prepareStart, "prepareRuntime function not found");
  const prepareBody = shell.slice(prepareStart, prepareEnd);

  assert.doesNotMatch(prepareBody, /setSaveWarning\(null\)/);
  assert.match(shell, /warning=\{overlayActive \? null : saveWarning\}/);
  assert.match(
    shell,
    /saveWarning && overlayActive[\s\S]{0,250}className="hud-save-warning shell-save-warning"[\s\S]{0,120}role="status"[\s\S]{0,120}aria-live="polite"/,
  );
});

test("runtime failures expose a retry overlay and begin teardown", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");

  assert.match(shell, /onRuntimeError:/);
  assert.match(shell, /kind: "runtime"/);
  assert.match(shell, /action: "retry-runtime"/);
  assert.match(shell, /beginDisposeActiveRuntime/);
  assert.match(shell, /chooseRuntimeRetryLaunch/);
});

test("runtime teardown preserves the reusable canvas WebGL context", async () => {
  const [shell, runtime] = await Promise.all([
    readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/game/GameRuntime.ts", import.meta.url), "utf8"),
  ]);

  assert.match(shell, /const canvasRef = useRef<HTMLCanvasElement>\(null\)/);
  assert.match(shell, /const canvas = canvasRef\.current;[\s\S]*?new RuntimeConstructor\(canvas,/);

  for (const release of [
    "chunks.dispose()",
    "environment.dispose()",
    "remotePlayers.dispose()",
    "firstPersonRig.dispose()",
    "gloamFactory.dispose()",
    "renderer.dispose()",
  ]) {
    assert.ok(runtime.includes(release), `missing resource release: ${release}`);
  }
  assert.doesNotMatch(runtime, /forceContextLoss\(\)/);
});

test("constructor failure replaces the canvas before the next WebGL retry", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const prepareStart = shell.indexOf("async function prepareRuntime(");
  const prepareEnd = shell.indexOf("\n  async function startNewWorld", prepareStart);
  assert.ok(prepareStart >= 0 && prepareEnd > prepareStart, "prepareRuntime function not found");
  const prepareBody = shell.slice(prepareStart, prepareEnd);

  assert.match(shell, /const \[canvasEpoch, setCanvasEpoch\] = useState\(0\)/);
  assert.match(shell, /<canvas key=\{canvasEpoch\} ref=\{canvasRef\}/);
  assert.match(prepareBody, /let constructorPending = false;/);
  assert.match(
    prepareBody,
    /constructorPending = true;\s*runtime = new RuntimeConstructor\(canvas,[\s\S]*?\);\s*constructorPending = false;/,
  );
  assert.match(
    prepareBody,
    /if \(constructorPending\) setCanvasEpoch\(\(current\) => current \+ 1\);[\s\S]*?setGameError\(\{/,
  );
  assert.equal(shell.match(/setCanvasEpoch\(/g)?.length, 1, "only constructor failure may rotate the canvas");

  const retryStart = shell.indexOf("async function retryLaunch()");
  const retryEnd = shell.indexOf("\n  async function retryRuntime", retryStart);
  const retryBody = shell.slice(retryStart, retryEnd);
  assert.doesNotMatch(retryBody, /setCanvasEpoch/);
  assert.match(retryBody, /await prepareRuntime\(launch, generation\)/);
});

test("runtime retry keeps the error overlay until replacement succeeds", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const retryStart = shell.indexOf("async function retryRuntime()");
  const retryEnd = shell.indexOf("\n  function retryError", retryStart);
  assert.ok(retryStart >= 0 && retryEnd > retryStart, "retryRuntime function not found");
  const retryBody = shell.slice(retryStart, retryEnd);
  const prepareIndex = retryBody.indexOf("await prepareRuntime");
  const noLaunchIndex = retryBody.indexOf("if (!launch)");
  assert.ok(prepareIndex > 0, "replacement prepare call not found");
  assert.ok(noLaunchIndex > 0, "explicit return-to-start path not found");

  assert.doesNotMatch(retryBody.slice(0, noLaunchIndex), /setGameError\(null\)/);
  assert.match(retryBody, /if \(!launch\) \{[\s\S]*?setGameError\(null\);[\s\S]*?setView\("start"\);/);
  assert.match(retryBody, /setBusy\(true\);[\s\S]*?await failedRuntimeDisposalRef\.current;/);
});

test("runtime retry reports Korean cleanup and loading progress from the error panel", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const panelStart = shell.indexOf("function ErrorPanel(");
  const panelEnd = shell.indexOf("\nexport function GameShell", panelStart);
  assert.ok(panelStart >= 0 && panelEnd > panelStart, "ErrorPanel function not found");
  const panel = shell.slice(panelStart, panelEnd);

  assert.match(panel, /status: string \| null/);
  const panelOpeningTag = /<section[\s\S]*?>/.exec(panel)?.[0] ?? "";
  assert.doesNotMatch(panelOpeningTag, /aria-busy/, "live status must not have a busy ancestor");
  assert.match(
    panel,
    /<div className="game-panel__actions" aria-busy=\{busy\}>[\s\S]*?disabled=\{busy\}[\s\S]*?<\/div>\s*<div className="panel-status"/,
  );
  assert.match(panel, /role="status"/);
  assert.match(panel, /aria-live="polite"/);
  assert.match(panel, /\{busy \? status : null\}/);

  const retryStart = shell.indexOf("async function retryRuntime()");
  const retryEnd = shell.indexOf("\n  function retryError", retryStart);
  const retryBody = shell.slice(retryStart, retryEnd);
  assert.match(
    retryBody,
    /setRetryStatus\("게임을 정리하는 중입니다\."\);[\s\S]*?await failedRuntimeDisposalRef\.current;[\s\S]*?setRetryStatus\("저장된 월드를 불러오는 중입니다\."\);/,
  );
  assert.match(retryBody, /finally \{[\s\S]*?setRetryStatus\(null\);[\s\S]*?setBusy\(false\);/);
  assert.match(shell, /<ErrorPanel[\s\S]{0,180}status=\{retryStatus\}/);
});

test("awaited runtime disposal never removes the active overlay early", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const exitStart = shell.indexOf("async function saveAndExit()");
  const exitEnd = shell.indexOf("\n  async function retryLaunch", exitStart);
  const exitBody = shell.slice(exitStart, exitEnd);
  assert.match(exitBody, /setBusy\(true\);[\s\S]*?await disposeActiveRuntime\(\{ preserveStoreUntilSettled: true \}\);[\s\S]*?setView\("start"\);/);

  const startFailureStart = shell.indexOf("async function handleRuntimeStartFailure()");
  const startFailureEnd = shell.indexOf("\n  function playRuntime", startFailureStart);
  const startFailureBody = shell.slice(startFailureStart, startFailureEnd);
  assert.ok(startFailureBody.indexOf("setGameError(") < startFailureBody.indexOf("await disposeActiveRuntime()"));
  assert.match(startFailureBody, /setBusy\(true\);[\s\S]*?setGameError\([\s\S]*?await disposeActiveRuntime\(\);[\s\S]*?finally \{[\s\S]*?setBusy\(false\);/);
});

test("coarse-pointer landscape keeps touch look above the 44px hotbar", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const scopedHeader = "@media (pointer: coarse) and (max-height: 620px) and (orientation: landscape)";
  const scopedStart = css.indexOf(scopedHeader);
  assert.ok(scopedStart >= 0, "missing coarse-pointer landscape media query");
  const scopedEnd = css.indexOf("@media", scopedStart + scopedHeader.length);
  const scopedRule = css.slice(scopedStart, scopedEnd < 0 ? css.length : scopedEnd);

  const lookBottom = Number(/\.touch-look \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(scopedRule)?.[1]);
  const hotbarBottom = Number(/\.hotbar-rail \{[\s\S]*?bottom: calc\(var\(--safe-bottom\) \+ (\d+)px\);/.exec(scopedRule)?.[1]);
  const movePadHeight = 3 * 44 + 2 * 2;
  const hotbarHeight = 44;

  assert.equal(hotbarBottom, 148);
  assert.equal(lookBottom, 200);
  assert.ok(hotbarBottom - movePadHeight >= 8, "move pad overlaps hotbar");
  assert.ok(lookBottom - (hotbarBottom + hotbarHeight) >= 8, "hotbar overlaps look control");
  assert.match(scopedRule, /\.touch-look \{[\s\S]*?height: 72px;/);
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?\.hotbar-slot \{[\s\S]*?height: 44px;/);
});

test("repository identity and handoff docs describe Moss and Stone", async () => {
  const [packageText, lockText, readme] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);
  const packageJson = JSON.parse(packageText);
  const packageLock = JSON.parse(lockText);

  assert.equal(packageJson.name, "moss-and-stone");
  assert.equal(packageLock.name, "moss-and-stone");
  assert.equal(packageLock.packages[""].name, "moss-and-stone");
  assert.match(readme, /^# MOSS & STONE/m);
  assert.match(readme, /## 조작법/);
  assert.match(readme, /## 주요 기능/);
  assert.match(readme, /일곱 가지 제작법/);
  assert.doesNotMatch(readme, /다섯 가지 제작법/);
  assert.match(readme, /npm run dev/);
  assert.match(readme, /기기.*로컬|로컬.*기기/);
  assert.match(readme, /오리지널 프로젝트/);
  assert.match(readme, /Mojang.*관련이 없습니다/);
  assert.doesNotMatch(readme, /starter|loading[- ]skeleton/i);
});

test("runtime panels preserve their descriptive hierarchy and Korean copy", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");

  for (const kicker of ["WORLD READY", "PAUSED", "DAWN WAITS", "NOTICE"]) {
    assert.match(shell, new RegExp(`panel-kicker[^>]*>${kicker}<`));
  }
  assert.match(shell, /<h2[^>]*>첫 발걸음<\/h2>/);
  assert.match(shell, /<h2[^>]*>일시 정지<\/h2>/);
  assert.match(shell, /<h2[^>]*>쓰러졌습니다<\/h2>/);
  assert.match(shell, /물자의 절반/);
});

test("shared death overlay exposes pending and reconnecting respawn states accessibly", async () => {
  const shell = await readFile(new URL("../app/components/GameShell.tsx", import.meta.url), "utf8");
  const panelStart = shell.indexOf("function DeadPanel(");
  const panelEnd = shell.indexOf("\nfunction ErrorPanel", panelStart);
  assert.ok(panelStart >= 0 && panelEnd > panelStart, "DeadPanel function not found");
  const panel = shell.slice(panelStart, panelEnd);

  assert.match(panel, /role="alertdialog"/);
  assert.match(panel, /aria-describedby="dead-description dead-status"/);
  assert.match(panel, /id="dead-description"/);
  assert.match(panel, /disabled=\{presentation\.disabled\}/);
  assert.match(panel, /aria-busy=\{presentation\.pending\}/);
  assert.match(panel, /id="dead-status"/);
  assert.match(panel, /role="status"/);
  assert.match(panel, /aria-live="polite"/);
  assert.match(panel, /aria-atomic="true"/);
  assert.match(shell, /서버의 부활 확인을 기다리는 중입니다\./);
  assert.match(shell, /서버에 다시 연결하는 중입니다\./);
  assert.match(shell, /\{inventoryOpen && !dead && !gameError \? \(/);
  assert.match(
    shell,
    /<DeadPanel[\s\S]{0,260}shared=\{sharedDeath\}[\s\S]{0,260}respawnPending=\{multiplayerSnapshot\.respawnPending\}[\s\S]{0,260}connection=\{multiplayerSnapshot\.status\.state\}/,
  );
});
