# MOSS & STONE Global Room Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 기존 Sites 게임을 초대 코드 없는 단일 공용 방의 최대 10인 협동 게임으로 만들고, 제작 진행·인벤토리·등불·텍스처·초기 렌더링 문제를 함께 수정한다.

**Architecture:** Cloudflare D1의 `main` 방, 10개 고정 슬롯, lease 기반 세션, revision 기반 월드 편집을 Worker API로 제공한다. 브라우저는 1.25초 polling과 Three.js 보간을 사용하고, 블록 변경은 action ID와 expected block으로 멱등 승인한 뒤 충돌 시 로컬 인벤토리/블록을 롤백한다. 개인 생존 상태는 IndexedDB에 남기고 공용 시드·시각·블록·원격 pose만 D1이 권위 상태가 된다.

**Tech Stack:** TypeScript, React 19, Three.js, vinext/Cloudflare Workers, D1, Drizzle SQLite schema/migrations, Node test runner, ESLint.

## Global Constraints

- 방 ID는 서버 상수 `main` 하나뿐이며 방 ID나 초대 코드를 클라이언트에서 받지 않는다.
- 최대 활성 플레이어는 정확히 `10`, lease는 `20_000ms`, 기본 sync는 `1_250ms`, 만원 재시도는 `5_000ms`, protocol은 `1`이다.
- 별도 서버·외부 데이터베이스·외부 WebSocket 서비스를 추가하지 않는다.
- 새 런타임 의존성을 추가하지 않는다. Drizzle은 schema/migration, 원자적 쿼리는 native D1 prepared statement와 `batch()`에 사용한다.
- D1에는 세션 토큰 원문을 저장하지 않고 SHA-256 해시만 저장한다.
- 공유 상태는 시드, 낮/밤 기준, 플레이어 pose, 블록 편집뿐이다. 인벤토리·체력·허기·글룸은 개인 상태다.
- 네트워크 오류는 RAF/WebGL 오류 경계로 throw하지 않고 비차단 `재연결 중` 상태로 처리한다.
- 기존 MOSS & STONE 이름과 오리지널 procedural/CSS 자산을 유지한다.
- 모든 기능/버그 수정은 실패하는 테스트를 먼저 실행해 RED를 관찰한 뒤 production code를 변경한다.
- 사이트는 기존 Sites project `appgprj_6a509b68f7448191bd3704895031d9b2`와 기존 주소에 새 version으로 배포한다.

---

### Task 1: D1 공용 방 스키마와 Worker API

**Files:**
- Create: `app/game/multiplayer/contracts.ts`
- Create: `worker/multiplayer.ts`
- Create: `tests/game/multiplayer-contracts.test.ts`
- Modify: `db/schema.ts`
- Modify: `worker/index.ts`
- Modify: `.openai/hosting.json`
- Create via command: `drizzle/*.sql`, `drizzle/meta/*`

**Interfaces:**
- Produces: `JoinResponse`, `SyncRequest`, `SyncResponse`, `WorldAction`, `RemotePlayer`, `MultiplayerStatus` types.
- Produces: `handleMultiplayerRequest(request: Request, db: D1Database): Promise<Response>`.
- API routes are exactly `/api/multiplayer/join` and `/api/multiplayer/sync`.

- [ ] **Step 1: Write failing contract tests**

Add tests that assert constants and strict validation:

```ts
assert.equal(MULTIPLAYER.roomId, "main");
assert.equal(MULTIPLAYER.maxPlayers, 10);
assert.equal(MULTIPLAYER.leaseMs, 20_000);
assert.equal(MULTIPLAYER.syncMs, 1_250);
assert.equal(MULTIPLAYER.retryMs, 5_000);
assert.deepEqual(parseSyncRequest({ protocol: 1, seq: 2, ackRevision: 0, actions: [] }).ok, true);
assert.deepEqual(parseSyncRequest({ protocol: 2, seq: 2, ackRevision: 0 }).ok, false);
assert.deepEqual(parseSyncRequest({ protocol: 1, seq: 0, ackRevision: 0, actions: [action, anotherAction] }).ok, false);
assert.deepEqual(parsePose({ x: NaN, y: 2, z: 3, yaw: 0, pitch: 0 }).ok, false);
```

- [ ] **Step 2: Run the test and verify RED**

Run: `node_modules\.bin\tsx.CMD --test tests/game/multiplayer-contracts.test.ts`

Expected: FAIL because `app/game/multiplayer/contracts.ts` does not exist.

- [ ] **Step 3: Implement shared contracts and validation**

Define these exact core shapes:

```ts
export const MULTIPLAYER = Object.freeze({
  protocol: 1,
  roomId: "main",
  maxPlayers: 10,
  leaseMs: 20_000,
  syncMs: 1_250,
  retryMs: 5_000,
  maxActions: 1,
  actionDedupeMs: 300_000,
  maxWorldEdits: 4_096,
});

export type WorldAction = {
  actionId: string;
  kind: "break" | "place";
  x: number; y: number; z: number;
  expectedBlock: BlockId;
  block: BlockId;
};

export type MultiplayerStatus =
  | { state: "connecting"; active: 0; maxPlayers: 10 }
  | { state: "online"; active: number; maxPlayers: 10 }
  | { state: "reconnecting"; active: number; maxPlayers: 10 }
  | { state: "full"; active: 10; maxPlayers: 10 };
```

Validation must reject non-object bodies, protocol mismatch, non-integer/negative sequences and revisions, non-finite/out-of-world pose, invalid BlockId, invalid break/place shapes, invalid UUID action IDs, and more than one action.

- [ ] **Step 4: Define Drizzle schema and migration**

Create `rooms`, `roomSlots`, `worldEvents`, and `worldBlocks` with the exact columns from the design spec. Seed `rooms` with `id='main'`, `seed=1836020595`, `epoch_ms=0`, `max_players=10` and seed slots 1 through 10 in the generated SQL migration.

Set `.openai/hosting.json` to:

```json
{
  "project_id": "appgprj_6a509b68f7448191bd3704895031d9b2",
  "d1": "DB",
  "r2": null
}
```

Run: `node_modules\.bin\drizzle-kit.CMD generate`

Expected: migrations containing all four tables, `room_slots.ack_revision`, the unique token/action indexes, the `(room_id, revision)` and event TTL indexes, and the 10 slot seed rows. Inspect the SQL before proceeding.

- [ ] **Step 5: Implement Worker join/sync**

`join` must:

1. parse at most a small JSON body and require protocol 1;
2. initialize `epoch_ms` once;
3. hash a supplied valid token or generate 32 random bytes and hash the new token;
4. atomically update the matching token slot or the lowest expired/free slot;
5. return 409 `ROOM_FULL` when no slot is available;
6. return the canonical room, self token, active players, all world blocks and latest revision.

`sync` must:

1. authenticate the Bearer token hash and active lease;
2. update pose only when `state_seq < request.seq`;
3. process at most one shape-valid action, using the canonical procedural block when no materialized row exists;
4. keep action IDs idempotent for five minutes, garbage-collect older events, and cap distinct edited positions at 4,096;
5. materialize accepted events into `world_blocks` in the same ordered D1 batch;
6. clamp each slot's monotonic ack high-water and return newer edits, accepted IDs, rejected actions, server time and renewed lease;
7. derive canonical revision from `world_blocks` so event GC cannot rewind it.

All responses use `application/json; charset=utf-8` and `Cache-Control: no-store`. `worker/index.ts` routes the two API paths before image and vinext handlers.

- [ ] **Step 6: Run focused and baseline tests**

Run:

```powershell
node_modules\.bin\tsx.CMD --test tests/game/multiplayer-contracts.test.ts
node_modules\.bin\tsx.CMD --test 'tests/game/*.test.ts'
```

Expected: all tests PASS.

- [ ] **Step 7: Commit**

```powershell
git add .openai/hosting.json app/game/multiplayer/contracts.ts worker/multiplayer.ts worker/index.ts db/schema.ts drizzle tests/game/multiplayer-contracts.test.ts
git commit -m "feat: add D1 global multiplayer room"
```

### Task 2: 브라우저 멀티 클라이언트와 자동 참가 UI

**Files:**
- Create: `app/game/multiplayer/MultiplayerClient.ts`
- Create: `tests/game/multiplayer-client.test.ts`
- Modify: `app/components/StartScreen.tsx`
- Modify: `app/components/GameHud.tsx`
- Modify: `app/components/GameShell.tsx`
- Modify: `app/globals.css`
- Modify: `tests/game/runtime.test.ts`

**Interfaces:**
- Consumes: Task 1 contracts and `/api/multiplayer/join|sync`.
- Produces: `MultiplayerClient.join()`, `start(adapter)`, `stop()`, `subscribe(listener)`, `getSnapshot()`, `enqueueAction(action)`.
- Produces adapter: `getPose(): PlayerPose`, `applySync(response: SyncResponse): void`.

- [ ] **Step 1: Write failing client/state tests**

Use an injected `fetch`, clock and token store. Assert:

```ts
assert.equal(client.getSnapshot().status.state, "connecting");
await client.join();
assert.equal(client.getSnapshot().status.state, "online");
assert.equal(client.getSnapshot().room?.id, "main");
assert.equal(tokenStore.value, "server-token");
```

Also assert a 409 becomes `full`, a rejected/throwing fetch becomes `reconnecting` without throwing, `stop()` cancels scheduling, and join/sync never sends a room ID supplied by the caller.

- [ ] **Step 2: Run focused test and verify RED**

Run: `node_modules\.bin\tsx.CMD --test tests/game/multiplayer-client.test.ts`

Expected: FAIL because `MultiplayerClient` does not exist.

- [ ] **Step 3: Implement MultiplayerClient**

Use constructor dependency injection for tests but default to browser `fetch`, `localStorage`, `setTimeout`, `clearTimeout`, and `Date.now`. Persist only the opaque token at key `moss-and-stone.multiplayer-token.v1`. Catch every network/parse callback error and publish `reconnecting`; never throw from timer callbacks. Poll every 1,250ms while online and retry a full room every 5,000ms.

- [ ] **Step 4: Add automatic join and shared launch semantics**

`GameShell` creates one client on mount, joins immediately, subscribes to status, and stops it on unmount. The New/Continue buttons are disabled until online. `startNewWorld()` uses `snapshot.room.seed`; `continueWorld()` uses this pure helper before launch:

```ts
export function prepareSharedSave(save: GameSaveV1, seed: number, timeOfDay: number): GameSaveV1 {
  return { ...save, seed, edits: [], timeOfDay };
}
```

Task 2 only establishes the shared seed and UI state so it remains independently buildable. Passing the client and initial shared edits into GameRuntime is performed in Task 3. A full room shows `방이 가득 찼습니다 (10/10)` and no modal/code field.

- [ ] **Step 5: Render network status**

Start screen and HUD display exactly one of `연결 중`, `온라인 n/10`, `재연결 중`, `방이 가득 찼습니다 (10/10)`. Add compact CSS that does not obscure health, hunger, hotbar, or touch controls.

- [ ] **Step 6: Run focused and baseline tests**

Run:

```powershell
node_modules\.bin\tsx.CMD --test tests/game/multiplayer-client.test.ts tests/game/runtime.test.ts
node_modules\.bin\tsx.CMD --test 'tests/game/*.test.ts'
```

Expected: PASS.

- [ ] **Step 7: Commit**

```powershell
git add app/game/multiplayer/MultiplayerClient.ts app/components/StartScreen.tsx app/components/GameHud.tsx app/components/GameShell.tsx app/globals.css tests/game/multiplayer-client.test.ts tests/game/runtime.test.ts
git commit -m "feat: auto join the shared ten player room"
```

### Task 3: 공용 월드 동기화와 원격 플레이어 렌더링

**Files:**
- Create: `app/game/multiplayer/RemotePlayersRenderer.ts`
- Create: `tests/game/remote-players.test.ts`
- Modify: `app/components/GameShell.tsx`
- Modify: `app/game/multiplayer/MultiplayerClient.ts`
- Modify: `app/game/GameRuntime.ts`
- Modify: `app/game/types.ts`
- Modify: `app/game/world/World.ts`
- Modify: `app/game/systems/InteractionSystem.ts`
- Modify: `tests/game/runtime.test.ts`
- Modify: `tests/game/player.test.ts`
- Modify: `tests/game/multiplayer-client.test.ts`

**Interfaces:**
- Consumes: `MultiplayerClient.start(adapter)` and sync contracts.
- Produces: `MultiplayerClient.detach(adapter)`, which clears only the matching runtime adapter while keeping room lease polling active.
- Produces: `RuntimeCore.applySharedEdits(edits)`, `setSharedTime(timeOfDay)`, `getPose()`, `resolveWorldAction(result)`.
- Produces: `RemotePlayersRenderer.update(players, selfId, nowMs)`, `render(nowMs)`, `dispose()`.

- [ ] **Step 1: Write failing runtime and interpolation tests**

Assert that applying two remote edits changes the world and queues each affected chunk once; setting shared time updates paused snapshots; a rejected optimistic break restores the previous block and full pre-action inventory; an accepted action keeps the reward; and interpolation clamps between previous/next pose rather than extrapolating.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node_modules\.bin\tsx.CMD --test tests/game/runtime.test.ts tests/game/remote-players.test.ts`

Expected: FAIL on missing shared-sync APIs and renderer.

- [ ] **Step 3: Add optimistic world-action journal**

When a local break/place succeeds, store one pending action with UUID, coordinate, expected block, next block, and a full inventory snapshot from immediately before the mutation. While an action is pending, ignore additional block break/place completions. Enqueue the action in `MultiplayerClient` immediately.

On accepted action, clear the pending journal. On rejection, restore the inventory snapshot, set the canonical block from the response, mark neighboring chunks dirty, and clear the journal. Remote edits are applied only when their revision is newer than the local cursor.

- [ ] **Step 4: Synchronize pose and time**

Expose finite pose `{x,y,z,yaw,pitch}` from GameRuntime. `GameShell.prepareRuntime()` passes its existing `MultiplayerClient` instance to the `GameRuntimeOptions.multiplayerClient` field. GameRuntime calls `start(adapter)` while alive and `detach(adapter)` during disposal; detach must leave the shared-room lease polling active. Only the whole-shell unmount calls `stop()`. Each sync callback applies `serverTimeMs` to compute the existing 480-second day phase even while paused, applies remote edits in one batch, resolves local actions, and queues dirty chunks once. Local autosave calls `createSave(savedAt, false)` so `edits` is `[]` during multiplayer.

- [ ] **Step 5: Render remote players**

Create one shared head/body geometry and one material per fixed slot color. Maintain previous and target transforms per player and lerp over `MULTIPLAYER.syncMs`. Render at most nine remote players, omit self, do not create lights, and dispose all owned geometries/materials/groups.

- [ ] **Step 6: Run focused and baseline tests**

Run:

```powershell
node_modules\.bin\tsx.CMD --test tests/game/runtime.test.ts tests/game/player.test.ts tests/game/remote-players.test.ts
node_modules\.bin\tsx.CMD --test 'tests/game/*.test.ts'
```

Expected: PASS.

- [ ] **Step 7: Commit**

```powershell
git add app/components/GameShell.tsx app/game/multiplayer/MultiplayerClient.ts app/game/multiplayer/RemotePlayersRenderer.ts app/game/GameRuntime.ts app/game/types.ts app/game/world/World.ts app/game/systems/InteractionSystem.ts tests/game/runtime.test.ts tests/game/player.test.ts tests/game/multiplayer-client.test.ts tests/game/remote-players.test.ts
git commit -m "feat: synchronize world edits and remote explorers"
```

### Task 4: 제작 진행, 인벤토리 접근, 등불, 자원 저장 수정

**Files:**
- Modify: `app/game/types.ts`
- Modify: `app/game/itemLabels.ts`
- Modify: `app/game/systems/InventorySystem.ts`
- Modify: `app/game/systems/InteractionSystem.ts`
- Modify: `app/game/world/blocks.ts`
- Modify: `app/game/GameRuntime.ts`
- Modify: `app/game/persistence/saveSchema.ts`
- Modify: `app/components/InventoryPanel.tsx`
- Modify: `app/components/GameShell.tsx`
- Modify: `app/components/GameHud.tsx`
- Modify: `app/globals.css`
- Modify: `tests/game/survival.test.ts`
- Modify: `tests/game/player.test.ts`
- Modify: `tests/game/runtime.test.ts`
- Modify: `tests/game/save.test.ts`
- Modify: `tests/game/contracts.test.ts`
- Modify: `tests/game/multiplayer-contracts.test.ts`
- Modify: `tests/game/world.test.ts`
- Modify: `tests/rendered-html.test.mjs`

**Interfaces:**
- Produces: `Recipe` metadata with `ingredients`, `outputCount`, `station`.
- Produces: `InventorySystem.craft(output, stationAvailable)`, `swapSlots(a,b)`.
- Produces: `RuntimeSnapshot.workbenchNearby` and `RuntimeCore.moveInventorySlot(index)`.

- [ ] **Step 1: Write failing progression tests**

Cover exact recipe outputs, station gating, inventory rollback when output does not fit, slot swap preserving count/durability, pending-action slot-move gating, stone drop requiring a pick, amber requiring a stone pick, lamp placement/break, shared workbench edits publishing proximity changes, and harvested berry keys surviving save validation/roundtrip.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node_modules\.bin\tsx.CMD --test tests/game/survival.test.ts tests/game/player.test.ts tests/game/runtime.test.ts tests/game/save.test.ts tests/game/contracts.test.ts tests/game/multiplayer-contracts.test.ts tests/game/world.test.ts`

Expected: FAIL on missing `planks`, `stick`, recipe metadata, swap, lamp block and harvested save field.

- [ ] **Step 3: Implement exact recipes and workbench proximity**

Add `planks` and `stick` ItemIds. Define:

```ts
planks:     { ingredients: { log: 1 }, outputCount: 4, station: "hand" }
stick:      { ingredients: { planks: 2 }, outputCount: 4, station: "hand" }
workbench:  { ingredients: { planks: 4 }, outputCount: 1, station: "hand" }
wood_pick:  { ingredients: { planks: 3, stick: 2 }, outputCount: 1, station: "workbench" }
stone_pick: { ingredients: { stone: 3, stick: 2 }, outputCount: 1, station: "workbench" }
stone_axe:  { ingredients: { stone: 3, stick: 2 }, outputCount: 1, station: "workbench" }
amber_lamp: { ingredients: { amber: 1, planks: 2 }, outputCount: 1, station: "workbench" }
```

Workbench proximity scans integer blocks within ±3 on x/y/z around the player's feet. The UI shows `손 제작` or `작업대 필요` and uses the same InventorySystem simulation as runtime.

- [ ] **Step 4: Fix mining, lamp and inventory access**

Add `BLOCK.AMBER_LAMP = 9`, make it solid/placeable/drop itself, and add it to block definitions. Stone only drops for wood/stone pick; amber only for stone pick. Breaking still completes with a wrong tool but grants no item.

Render all 24 inventory slots as buttons. Clicking slot `index` calls `moveInventorySlot(index)`, which swaps it with the currently selected hotbar slot unless they are equal. Preserve cloned slot data exactly.

Reject `moveInventorySlot(index)` while an optimistic multiplayer world action is pending so a later rejection cannot overwrite a user slot move.

- [ ] **Step 5: Persist harvested berries and improve swatches**

Add optional `harvestedDecorations: string[]` to schema version 1 validation and saves, restore it into InteractionSystem, and reject non-string/oversized invalid arrays. Add distinct CSS swatches for planks, stick, wood pick, stone pick, stone axe and lamp, including a durability bar for tools.

- [ ] **Step 6: Run focused and baseline tests**

Run:

```powershell
node_modules\.bin\tsx.CMD --test tests/game/player.test.ts tests/game/runtime.test.ts tests/game/save.test.ts
node_modules\.bin\tsx.CMD --test 'tests/game/*.test.ts'
& 'C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' --test tests\rendered-html.test.mjs
```

Expected: PASS.

- [ ] **Step 7: Commit**

```powershell
git add app/game app/components/InventoryPanel.tsx app/components/GameShell.tsx app/components/GameHud.tsx app/globals.css tests/game tests/rendered-html.test.mjs
git commit -m "feat: repair crafting and resource progression"
```

### Task 5: 텍스처 경계, 초기 청크, 월드 캐시, 포인터 잠금 안정화

**Files:**
- Modify: `app/game/rendering/textureAtlas.ts`
- Modify: `app/game/world/meshChunk.ts`
- Modify: `app/game/world/World.ts`
- Modify: `app/game/rendering/ChunkRenderer.ts`
- Modify: `app/game/GameRuntime.ts`
- Modify: `tests/game/world.test.ts`
- Modify: `tests/game/controls.test.ts`
- Modify: `tests/game/runtime.test.ts`

**Interfaces:**
- Produces: `atlasUvBounds(tile)` using `ATLAS_TILE_SIZE`, `ATLAS_TILE_COUNT`.
- Produces: `prioritizeChunks(chunks, origin)` deterministic ordering.
- Produces: `requestPointerLockSafely(element, onError)`.

`atlasUvBounds(tile)` accepts only integer tiles in `[0, ATLAS_TILE_COUNT)` and throws `RangeError` otherwise. `prioritizeChunks(chunks, origin)` treats `origin` as chunk coordinates, returns a new array without mutating its input, and sorts by squared distance then `z` then `x`. `requestPointerLockSafely` handles synchronous throws, legacy `void`, and Promise/thenable returns. Runtime notification deduplicates Promise rejection plus `pointerlockerror` for one attempt, while allowing a later attempt to report again.

- [ ] **Step 1: Write failing rendering/input tests**

Lock the already-established nine-tile lamp atlas, then assert every emitted UV is strictly inside its tile's mathematical boundaries through `atlasUvBounds`; tile 8 produces inset UVs; the current player/spawn chunk sorts first; duplicate dirty chunks coalesce; cached repeated `getBlock()` calls, including AIR, do not re-run the terrain reader; `World.empty()` does not allocate/use procedural cache; and a rejected Promise returned by `requestPointerLock()` invokes `onError` without an unhandled rejection or duplicate event notification.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node_modules\.bin\tsx.CMD --test tests/game/world.test.ts tests/game/controls.test.ts`

Expected: FAIL on the missing inset helper/exact-boundary UVs, queue order, no cache and ignored pointer-lock Promise. The nine-tile atlas count itself is an existing Task 4 characterization and must remain green.

- [ ] **Step 3: Fix atlas and lamp tile**

Keep `ATLAS_TILE_COUNT = 9` and its bright amber/charcoal lamp palette from Task 4, add `atlasUvBounds(tile)` validation, and calculate UVs as:

```ts
const atlasPixels = ATLAS_TILE_SIZE * ATLAS_TILE_COUNT;
const u0 = (tile * ATLAS_TILE_SIZE + 0.5) / atlasPixels;
const u1 = ((tile + 1) * ATLAS_TILE_SIZE - 0.5) / atlasPixels;
const v0 = 0.5 / ATLAS_TILE_SIZE;
const v1 = (ATLAS_TILE_SIZE - 0.5) / ATLAS_TILE_SIZE;
```

- [ ] **Step 4: Prioritize chunks and cache terrain**

Queue all chunks sorted by squared distance from the current player's chunk so a saved-position resume also renders locally first. Keep Map-based dirty coalescing and deterministic `z` then `x` ties. Add a lazy `Uint8Array` block cache plus generated mask for procedural base blocks; edits remain in the existing Map and always override the cache. Cache AIR as a generated value, and make `World.empty()` bypass procedural cache allocation entirely.

- [ ] **Step 5: Catch pointer lock promise rejection**

Replace the ignored `PointerLockControls.lock()` Promise path with a helper that calls `canvas.requestPointerLock({ unadjustedMovement: false })`, handles synchronous throws, detects a thenable return, and attaches rejection handling. Do not also call `controls.lock()`. Keep the existing `pointerlockerror` listener as a second browser compatibility signal and deduplicate Promise/event notifications per attempt.

- [ ] **Step 6: Run all verification commands**

Run:

```powershell
node_modules\.bin\tsx.CMD --test 'tests/game/*.test.ts'
node_modules\.bin\eslint.CMD . --ignore-pattern dist --ignore-pattern .next
node_modules\.bin\vinext.CMD build
& 'C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' --test tests\rendered-html.test.mjs
```

Expected: all unit tests PASS, ESLint exits 0, production build succeeds, rendered HTML tests PASS.

- [ ] **Step 7: Browser QA**

On local `http://localhost:3000/`, verify start status, automatic join, world load, no console unhandled rejection, inventory slot buttons, recipe station labels, distinct item swatches, nearby terrain present at start, and no visible atlas bleed. Open two tabs and verify both report the same world seed/state, online count increments, a block edit appears in the other tab, and the eleventh simulated session receives `ROOM_FULL` through API-level tests.

- [ ] **Step 8: Commit**

```powershell
git add app/game/rendering app/game/world app/game/GameRuntime.ts tests/game/world.test.ts tests/game/controls.test.ts tests/game/runtime.test.ts
git commit -m "fix: stabilize voxel resources and startup rendering"
```

### Task 6: Sites 배포와 배포본 검증

**Files:**
- Modify if needed: `README.md`
- Verify: `.openai/hosting.json`, `dist/.openai/hosting.json`, `dist/.openai/drizzle/**`

**Interfaces:**
- Consumes: existing Sites project and source repository credential.
- Produces: a new deployed version at the existing Sites URL.

- [ ] **Step 1: Final diff and migration inspection**

Run `git status --short`, inspect the generated migration, and confirm no generated local D1 state, logs, secrets, or `.env` files are staged.

- [ ] **Step 2: Run final full verification again**

Run the four commands from Task 5 Step 6 on the exact commit to deploy. Any failure blocks deployment.

- [ ] **Step 3: Package and save the Sites version**

Use the Sites packaging script from the hosting skill so `dist/_worker.js`, `dist/_routes.json`, `dist/.openai/hosting.json`, and `dist/.openai/drizzle/**` are present. Save a new site version against project `appgprj_6a509b68f7448191bd3704895031d9b2` using the exact source commit.

- [ ] **Step 4: Deploy to the existing site**

Deploy the saved version to the existing site address. The requested no-code public friend room authorizes public link access; keep the game capped at 10 active D1 leases.

- [ ] **Step 5: Verify deployed behavior**

Open the deployed URL, verify status becomes `온라인 1/10`, start the world, inspect console errors, open inventory/crafting, and confirm the D1 API returns the `main` room with max 10. Keep the deployed game tab open as the deliverable.

### Task 6B: Multiplayer server authority and bounded D1 state

- [x] Restrict requests to one action and validate authoritative break/place shapes.
- [x] Validate positions absent from `world_blocks` against `createTerrain(rooms.seed, WORLD.size, WORLD.height, WORLD.size)` instead of trusting `expectedBlock`.
- [x] Add `room_slots.ack_revision`, keep it monotonic and clamp it to the current canonical revision.
- [x] Keep action IDs idempotent for five minutes, index and garbage-collect expired events, and derive revision from `world_blocks` so GC cannot rewind it.
- [x] Bind event ownership to the SHA-256 token hash so a lost response remains idempotent after lease loss, slot takeover and same-token reassignment; backfill compatible existing events where possible.
- [x] Cap distinct `world_blocks` positions at 4,096 while allowing updates to positions already materialized.
- [x] Keep lease renewal, GC, conditional event insertion, materialization and response queries in one ordered D1 batch.
- [x] Cover valid break/place, forged transmutation, procedural solid-cell placement, retry, GC revision, ack rewind, edit cap and the normal ten-seat contract with Miniflare tests.
