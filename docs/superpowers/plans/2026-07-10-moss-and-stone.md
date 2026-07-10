# MOSS & STONE Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 브라우저에서 채집, 제작, 건축, 낮/밤 생존, 저장까지 완결되는 독창적인 1인칭 복셀 생존 게임을 제작하고 Sites에 비공개 배포한다.

**Architecture:** vinext/React는 시작 화면과 HUD를 담당하고, client-only `GameRuntime`이 Three.js 렌더링과 고정 시간 게임 루프를 소유한다. 월드, 물리, 상호작용, 생존, 인벤토리, 생물, 저장을 순수 TypeScript 모듈로 분리해 Node 테스트가 WebGL 없이 핵심 규칙을 검증하게 한다.

**Tech Stack:** React 19.2.6, vinext 0.0.50, TypeScript 5.9.3, Three.js 0.185.1, simplex-noise 4.0.3, Node test runner, tsx 4.23.0, IndexedDB, Cloudflare Sites

## Global Constraints

- 제품명은 `MOSS & STONE`이며 Minecraft, Mojang, Microsoft의 이름·로고·코드·그래픽·텍스처·모델·음향·스크린샷을 포함하지 않는다.
- 첫 월드는 96×96 블록, 16×16 청크, 최대 높이 48이다.
- 블록마다 개별 Three.js `Mesh`를 만들지 않고 노출된 면만 청크 `BufferGeometry`로 만든다.
- WebGL과 IndexedDB 접근은 client-only 경계 안에서 수행한다.
- React 상태는 메뉴와 저빈도 HUD 스냅샷에만 사용한다.
- 첫 배포는 서버 데이터베이스, 계정, 멀티플레이, 무한 청크를 포함하지 않는다.
- 데스크톱 마우스/키보드와 모바일 터치 입력을 모두 제공한다.
- 모든 게임 규칙은 먼저 실패하는 Node 테스트를 추가한 뒤 구현한다.

---

## File Map

- `app/game/config.ts`: 월드 크기, 시간, 물리, 생존 상수
- `app/game/types.ts`: 시스템 간 공유 타입과 런타임 스냅샷
- `app/game/world/blocks.ts`: 블록·아이템 정의와 텍스처 타일 정보
- `app/game/world/World.ts`: 결정적 블록 조회, 편집, 청크 경계
- `app/game/world/terrain.ts`: simplex-noise 기반 지형·식생 생성
- `app/game/world/meshChunk.ts`: 노출 면 청크 메시 데이터 생성
- `app/game/math/collision.ts`: AABB 충돌과 축별 이동
- `app/game/systems/InventorySystem.ts`: 슬롯, 단축바, 제작, 내구도
- `app/game/systems/SurvivalSystem.ts`: 체력, 배고픔, 피해, 부활
- `app/game/systems/PlayerController.ts`: 입력, 중력, 점프, 이동
- `app/game/systems/InteractionSystem.ts`: DDA 블록 선택, 채집, 설치, 공격
- `app/game/systems/CreatureSystem.ts`: Gloam 생성·추적·공격·소멸
- `app/game/persistence/saveSchema.ts`: 저장 직렬화와 버전 검증
- `app/game/persistence/SaveStore.ts`: IndexedDB 저장소와 손상 데이터 격리
- `app/game/rendering/textureAtlas.ts`: 독창적인 32×32 패턴 아틀라스
- `app/game/rendering/ChunkRenderer.ts`: 청크 지오메트리와 재메시 큐
- `app/game/rendering/WorldEnvironment.ts`: 조명, 하늘, 안개, 낮/밤 표현
- `app/game/AudioSystem.ts`: Web Audio 기반 절차 생성 효과음
- `app/game/GameRuntime.ts`: 시스템 수명주기, 고정 시간 루프, HUD 발행
- `app/components/GameShell.tsx`: 런타임 생성·정리와 화면 상태 조율
- `app/components/StartScreen.tsx`: 새 월드·이어하기·조작 안내
- `app/components/GameHud.tsx`: 체력·배고픔·시간·단축바
- `app/components/InventoryPanel.tsx`: 인벤토리와 제작 UI
- `app/components/TouchControls.tsx`: 모바일 입력 표면
- `app/page.tsx`: 완성된 한 페이지 게임 진입점
- `app/layout.tsx`: 한국어 문서, 메타데이터, 공유 카드
- `app/globals.css`: 전체 게임 UI와 반응형·접근성 스타일
- `tests/game/*.test.ts`: 렌더 독립 게임 규칙 테스트
- `tests/rendered-html.test.mjs`: 완성 사이트 서버 렌더 테스트
- `public/og.png`: 실제 제품 방향을 반영한 공유 카드

---

### Task 1: Test Harness and Domain Contracts

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Create: `app/game/config.ts`
- Create: `app/game/types.ts`
- Create: `tests/game/contracts.test.ts`

**Interfaces:**
- Produces: `Vec3`, `BlockId`, `ItemId`, `PlayerState`, `RuntimeSnapshot`, `WORLD`, `PHYSICS`, `SURVIVAL`

- [ ] **Step 1: Add a failing domain contract test**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { WORLD, SURVIVAL } from "../../app/game/config";
import { BLOCK } from "../../app/game/types";

test("locks the first-release world and survival contract", () => {
  assert.deepEqual(WORLD, { size: 96, height: 48, chunkSize: 16, daySeconds: 480 });
  assert.equal(SURVIVAL.maxHealth, 10);
  assert.equal(SURVIVAL.maxHunger, 10);
  assert.equal(BLOCK.AMBER_ORE, 6);
  assert.equal(BLOCK.WORKBENCH, 8);
});
```

- [ ] **Step 2: Install researched dependencies and run the failing test**

Run:

```bash
npm install three@0.185.1 simplex-noise@4.0.3
npm install --save-dev @types/three@0.185.1 tsx@4.23.0
npx tsx --test tests/game/contracts.test.ts
```

Expected: FAIL because `app/game/config.ts` and `app/game/types.ts` do not exist.

- [ ] **Step 3: Define exact constants and shared types**

```ts
// app/game/config.ts
export const WORLD = { size: 96, height: 48, chunkSize: 16, daySeconds: 480 } as const;
export const PHYSICS = { gravity: 24, jumpSpeed: 8.2, walkSpeed: 4.4, sprintSpeed: 6.4, reach: 6 } as const;
export const SURVIVAL = { maxHealth: 10, maxHunger: 10, hungerSeconds: 45, starveSeconds: 6, hurtCooldown: 0.65 } as const;
```

```ts
// app/game/types.ts
export const BLOCK = { AIR: 0, GRASS: 1, DIRT: 2, STONE: 3, LOG: 4, LEAVES: 5, AMBER_ORE: 6, SAND: 7, WORKBENCH: 8 } as const;
export type BlockId = (typeof BLOCK)[keyof typeof BLOCK];
export type Vec3 = { x: number; y: number; z: number };
export type ItemId = "grass" | "dirt" | "stone" | "log" | "leaves" | "amber" | "sand" | "workbench" | "wood_pick" | "stone_pick" | "stone_axe" | "amber_lamp" | "redberry";
export type InventorySlot = { item: ItemId; count: number; durability?: number } | null;
export type PlayerState = { position: Vec3; velocity: Vec3; health: number; hunger: number; selectedSlot: number; inventory: InventorySlot[] };
export type RuntimeSnapshot = { phase: "menu" | "playing" | "paused" | "dead" | "error"; health: number; hunger: number; selectedSlot: number; hotbar: InventorySlot[]; timeOfDay: number; message: string | null };
```

- [ ] **Step 4: Add scripts and verify green**

Add `"test:unit": "tsx --test tests/game/*.test.ts"` and change `test` to `npm run test:unit && npm run build && node --test tests/rendered-html.test.mjs`.

Run: `npm run test:unit`

Expected: PASS, 1 test.

- [ ] **Step 5: Commit**

```bash
git add --all
git restore --staged public/og.png
git commit -m "feat: establish voxel game contracts"
```

---

### Task 2: Deterministic World and Chunk Meshes

**Files:**
- Create: `app/game/world/blocks.ts`
- Create: `app/game/world/terrain.ts`
- Create: `app/game/world/World.ts`
- Create: `app/game/world/meshChunk.ts`
- Create: `tests/game/world.test.ts`

**Interfaces:**
- Consumes: `BlockId`, `Vec3`, `WORLD`
- Produces: `World`, `WorldEdit`, `Decoration`, `MeshData`, `meshChunk(world, chunkX, chunkZ)`

- [ ] **Step 1: Write failing deterministic world tests**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { World } from "../../app/game/world/World";
import { meshChunk } from "../../app/game/world/meshChunk";
import { BLOCK } from "../../app/game/types";

test("same seed produces the same terrain and edits override it", () => {
  const a = new World(4137);
  const b = new World(4137);
  for (const [x, z] of [[3, 3], [19, 44], [70, 9]]) assert.equal(a.surfaceY(x, z), b.surfaceY(x, z));
  const y = a.surfaceY(3, 3);
  a.setBlock(3, y, 3, BLOCK.AIR);
  assert.equal(a.getBlock(3, y, 3), BLOCK.AIR);
  assert.deepEqual(a.exportEdits(), [{ x: 3, y, z: 3, block: BLOCK.AIR }]);
});

test("chunk meshing removes the shared face between adjacent blocks", () => {
  const world = World.empty(2, 2, 2);
  world.setBlock(0, 0, 0, BLOCK.STONE);
  world.setBlock(1, 0, 0, BLOCK.STONE);
  const mesh = meshChunk(world, 0, 0);
  assert.equal(mesh.indices.length / 6, 10);
});
```

- [ ] **Step 2: Run tests and confirm missing modules**

Run: `npx tsx --test tests/game/world.test.ts`

Expected: FAIL with module-not-found for `World`.

- [ ] **Step 3: Implement terrain, block registry, and edit overlay**

`World` stores edits in `Map<string, BlockId>`, exposes bounds-safe `getBlock`, `setBlock`, `surfaceY`, `exportEdits`, and `applyEdits`. `terrain.ts` creates seeded `createNoise2D` functions using a deterministic `mulberry32(seed)` random source. Surface height is `18 + round(largeNoise * 6 + detailNoise * 2)`, with grass, three dirt layers, stone, amber veins below y=12, sand in heights below 17, trees above grass, and deterministic redberry decorations reported separately for rendering and food interaction.

```ts
export type WorldEdit = { x: number; y: number; z: number; block: BlockId };
export type Decoration = { kind: "redberry"; position: Vec3; key: string };
export class World {
  constructor(readonly seed: number, edits: WorldEdit[] = []);
  static empty(width: number, height: number, depth: number): World;
  getBlock(x: number, y: number, z: number): BlockId;
  setBlock(x: number, y: number, z: number, block: BlockId): void;
  surfaceY(x: number, z: number): number;
  decorations(): Decoration[];
  exportEdits(): WorldEdit[];
}
```

- [ ] **Step 4: Implement exposed-face mesh data**

`meshChunk` checks all six neighbor cells, emits four vertices and six indices only for air-facing faces, records normals, UVs from an 8-tile atlas, and vertex shade values per face. Return typed arrays suitable for `BufferGeometry`.

```ts
export type MeshData = { positions: Float32Array; normals: Float32Array; uvs: Float32Array; shades: Float32Array; indices: Uint32Array };
export function meshChunk(world: World, chunkX: number, chunkZ: number): MeshData;
```

- [ ] **Step 5: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 3 tests.

```bash
git add app/game/world tests/game/world.test.ts
git commit -m "feat: generate and mesh deterministic voxel worlds"
```

---

### Task 3: Inventory, Crafting, and Survival Rules

**Files:**
- Create: `app/game/systems/InventorySystem.ts`
- Create: `app/game/systems/SurvivalSystem.ts`
- Create: `tests/game/survival.test.ts`

**Interfaces:**
- Produces: `InventorySystem`, `RECIPES`, `SurvivalSystem`, `SurvivalEvent`

- [ ] **Step 1: Write failing rule tests**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { InventorySystem } from "../../app/game/systems/InventorySystem";
import { SurvivalSystem } from "../../app/game/systems/SurvivalSystem";

test("crafting consumes inputs and creates a stone pick", () => {
  const inventory = new InventorySystem();
  inventory.add("log", 2);
  inventory.add("stone", 3);
  assert.equal(inventory.craft("stone_pick"), true);
  assert.equal(inventory.count("stone"), 0);
  assert.equal(inventory.count("stone_pick"), 1);
});

test("starvation damages and redberries restore hunger", () => {
  const survival = new SurvivalSystem({ health: 10, hunger: 1 });
  survival.tick(50, { sprinting: false });
  assert.equal(survival.hunger, 0);
  survival.tick(6, { sprinting: false });
  assert.equal(survival.health, 9);
  survival.eat("redberry");
  assert.equal(survival.hunger, 3);
});

test("death removes half of stackable supplies but preserves tools", () => {
  const inventory = new InventorySystem();
  inventory.add("stone", 9);
  inventory.add("stone_pick", 1, 80);
  const dropped = inventory.dropOnDeath();
  assert.equal(inventory.count("stone"), 4);
  assert.equal(inventory.count("stone_pick"), 1);
  assert.deepEqual(dropped, [{ item: "stone", count: 5 }]);
});
```

- [ ] **Step 2: Run and verify red**

Run: `npx tsx --test tests/game/survival.test.ts`

Expected: FAIL because systems do not exist.

- [ ] **Step 3: Implement exact recipes and stack behavior**

Use 24 slots, max stack 64 for blocks/berries and 1 for tools. Recipes are workbench `4 log`, wood pick `3 log`, stone pick `3 stone + 2 log`, stone axe `3 stone + 2 log`, amber lamp `1 amber + 1 log`. `craft` is atomic: it returns false without modifying inventory when inputs or space are missing.

```ts
export class InventorySystem {
  readonly slots: InventorySlot[];
  add(item: ItemId, count?: number, durability?: number): boolean;
  remove(item: ItemId, count: number): boolean;
  count(item: ItemId): number;
  craft(output: ItemId): boolean;
  damageTool(slot: number, amount?: number): InventorySlot;
  dropOnDeath(): Array<{ item: ItemId; count: number }>;
  snapshot(): InventorySlot[];
}
```

- [ ] **Step 4: Implement survival state and events**

```ts
export type SurvivalEvent = "hurt" | "starving" | "died" | "ate" | null;
export class SurvivalSystem {
  health: number;
  hunger: number;
  tick(dt: number, state: { sprinting: boolean }): SurvivalEvent;
  damage(amount: number, nowSeconds?: number): SurvivalEvent;
  eat(item: ItemId): SurvivalEvent;
  reset(): void;
}
```

- [ ] **Step 5: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 6 tests.

```bash
git add app/game/systems tests/game/survival.test.ts
git commit -m "feat: add survival inventory and crafting rules"
```

---

### Task 4: Player Physics and Voxel Interaction

**Files:**
- Create: `app/game/math/collision.ts`
- Create: `app/game/systems/PlayerController.ts`
- Create: `app/game/systems/InteractionSystem.ts`
- Create: `tests/game/player.test.ts`

**Interfaces:**
- Consumes: `World`, `InventorySystem`, `PHYSICS`
- Produces: `moveAabb`, `PlayerController.step`, `raycastVoxel`, `InteractionSystem.breakBlock`, `placeBlock`

- [ ] **Step 1: Write failing physics and DDA tests**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { World } from "../../app/game/world/World";
import { raycastVoxel } from "../../app/game/systems/InteractionSystem";
import { PlayerController } from "../../app/game/systems/PlayerController";
import { BLOCK } from "../../app/game/types";

test("player falls onto a solid floor without tunneling", () => {
  const world = World.empty(8, 8, 8);
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) world.setBlock(x, 0, z, BLOCK.STONE);
  const player = new PlayerController({ x: 4, y: 4, z: 4 });
  for (let i = 0; i < 120; i++) player.step(1 / 60, world, { forward: 0, right: 0, jump: false, sprint: false });
  assert.equal(player.grounded, true);
  assert.ok(player.position.y >= 1);
});

test("voxel DDA returns hit block and placement normal", () => {
  const world = World.empty(8, 8, 8);
  world.setBlock(4, 2, 4, BLOCK.STONE);
  assert.deepEqual(raycastVoxel(world, { x: 4.5, y: 2.5, z: 1 }, { x: 0, y: 0, z: 1 }, 6), { block: { x: 4, y: 2, z: 4 }, normal: { x: 0, y: 0, z: -1 }, distance: 3 });
});
```

- [ ] **Step 2: Run and verify red**

Run: `npx tsx --test tests/game/player.test.ts`

Expected: FAIL with missing `PlayerController`.

- [ ] **Step 3: Implement deterministic axis-separated collision**

Player dimensions are width 0.62, height 1.78, eye height 1.62. Apply gravity before Y collision, then X and Z. Query only integer blocks overlapping the swept AABB. Clear the velocity component on collision and report grounded only for downward Y collision.

```ts
export type MoveResult = { position: Vec3; velocity: Vec3; grounded: boolean; fallDistance: number };
export function moveAabb(world: World, position: Vec3, velocity: Vec3, dt: number): MoveResult;
```

- [ ] **Step 4: Implement player input and voxel DDA interaction**

`PlayerController.step` converts camera-relative forward/right input to velocity and caps frame dt at `1/20`. `raycastVoxel` uses grid DDA with a 6-block maximum. Breaking awards the block item only after hardness time, respects pick/axe speed, and marks neighboring chunks dirty. Placement consumes one selected block and rejects cells intersecting the player AABB. `harvestDecoration` selects a redberry decoration within reach, awards two redberries, and marks it harvested for the current session so repeated clicks cannot duplicate food.

- [ ] **Step 5: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 8 tests.

```bash
git add app/game/math app/game/systems/PlayerController.ts app/game/systems/InteractionSystem.ts tests/game/player.test.ts
git commit -m "feat: add first-person voxel physics and interaction"
```

---

### Task 5: Gloam Creature and Day/Night Simulation

**Files:**
- Create: `app/game/systems/CreatureSystem.ts`
- Create: `tests/game/creature.test.ts`

**Interfaces:**
- Consumes: `World`, `PlayerController`, `SurvivalSystem`
- Produces: `CreatureSystem.tick`, `CreatureSnapshot[]`

- [ ] **Step 1: Write failing creature lifecycle tests**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { CreatureSystem } from "../../app/game/systems/CreatureSystem";
import { World } from "../../app/game/world/World";

test("Gloams spawn at night, approach the player, and leave at dawn", () => {
  const world = new World(4);
  const creatures = new CreatureSystem(4);
  creatures.tick(1, { timeOfDay: 0.8, player: { x: 48, y: 24, z: 48 }, world });
  assert.ok(creatures.snapshot().length > 0);
  const before = creatures.snapshot()[0].position;
  creatures.tick(1, { timeOfDay: 0.8, player: { x: 48, y: 24, z: 48 }, world });
  const after = creatures.snapshot()[0].position;
  assert.ok(Math.hypot(48 - after.x, 48 - after.z) < Math.hypot(48 - before.x, 48 - before.z));
  creatures.tick(1, { timeOfDay: 0.2, player: { x: 48, y: 24, z: 48 }, world });
  assert.equal(creatures.snapshot().length, 0);
});
```

- [ ] **Step 2: Run and verify red**

Run: `npx tsx --test tests/game/creature.test.ts`

Expected: FAIL with missing `CreatureSystem`.

- [ ] **Step 3: Implement a bounded original enemy**

At night (`timeOfDay >= 0.72 || < 0.08`), maintain at most four Gloams 14–24 blocks from the player on valid surface cells. Each Gloam is a glowing low-poly orb with 6 health, 1.8 blocks/second pursuit, 1 damage contact attack every 1.1 seconds, 5-block detection loss, and no pathfinding through solid cells. Dawn removes all Gloams. A killed Gloam drops one amber with 40% probability from the system seed.

```ts
export type CreatureSnapshot = { id: number; position: Vec3; health: number; flash: number };
export class CreatureSystem {
  constructor(seed: number);
  tick(dt: number, context: { timeOfDay: number; player: Vec3; world: World }): { playerDamage: number; drops: Array<{ item: ItemId; position: Vec3 }> };
  attack(id: number, damage: number): boolean;
  snapshot(): CreatureSnapshot[];
}
```

- [ ] **Step 4: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 9 tests.

```bash
git add app/game/systems/CreatureSystem.ts tests/game/creature.test.ts
git commit -m "feat: add original Gloam night encounters"
```

---

### Task 6: Versioned IndexedDB Persistence

**Files:**
- Create: `app/game/persistence/saveSchema.ts`
- Create: `app/game/persistence/SaveStore.ts`
- Create: `tests/game/save.test.ts`

**Interfaces:**
- Consumes: `WorldEdit[]`, `PlayerState`
- Produces: `GameSaveV1`, `parseGameSave`, `SaveStore.load`, `save`, `quarantine`

- [ ] **Step 1: Write failing save validation tests**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { parseGameSave } from "../../app/game/persistence/saveSchema";

test("accepts schema v1 and rejects corrupt inventory data", () => {
  const valid = { schemaVersion: 1, seed: 7, edits: [], player: { position: { x: 1, y: 2, z: 3 }, velocity: { x: 0, y: 0, z: 0 }, health: 10, hunger: 10, selectedSlot: 0, inventory: Array(24).fill(null) }, timeOfDay: 0.25, savedAt: 1 };
  assert.equal(parseGameSave(valid).seed, 7);
  assert.throws(() => parseGameSave({ ...valid, player: { ...valid.player, inventory: "broken" } }));
});
```

- [ ] **Step 2: Run and verify red**

Run: `npx tsx --test tests/game/save.test.ts`

Expected: FAIL with missing `saveSchema`.

- [ ] **Step 3: Implement strict schema parsing**

Validate numeric ranges, integer block coordinates, known block/item IDs, exactly 24 inventory slots, selected slot 0–7, finite positions, health/hunger 0–10, and `timeOfDay` 0–1. Return a cloned object so callers cannot mutate parsed input.

```ts
export type GameSaveV1 = { schemaVersion: 1; seed: number; edits: WorldEdit[]; player: PlayerState; timeOfDay: number; savedAt: number };
export function parseGameSave(input: unknown): GameSaveV1;
```

- [ ] **Step 4: Implement IndexedDB and quarantine behavior**

Database name `moss-and-stone`, store `saves`, keys `active` and `corrupt-<timestamp>`. `load` parses the active save; on error it copies the raw value to the corrupt key, deletes `active`, and returns `{ save: null, recoveredFromCorruption: true }`. `save` writes one transaction and surfaces quota errors with code `storage-full`.

- [ ] **Step 5: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 10 tests.

```bash
git add app/game/persistence tests/game/save.test.ts
git commit -m "feat: persist versioned local game saves"
```

---

### Task 7: Three.js Rendering and Runtime Orchestration

**Files:**
- Create: `app/game/rendering/textureAtlas.ts`
- Create: `app/game/rendering/ChunkRenderer.ts`
- Create: `app/game/rendering/WorldEnvironment.ts`
- Create: `app/game/AudioSystem.ts`
- Create: `app/game/GameRuntime.ts`
- Create: `tests/game/runtime.test.ts`

**Interfaces:**
- Consumes: all domain systems
- Produces: `GameRuntime.start`, `pause`, `resume`, `dispose`, `subscribe`, `getSnapshot`, `InputState`

- [ ] **Step 1: Write a failing render-independent runtime test**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeCore } from "../../app/game/GameRuntime";

test("runtime advances fixed simulation time and publishes bounded HUD snapshots", () => {
  const core = createRuntimeCore({ seed: 9 });
  let updates = 0;
  core.subscribe(() => updates++);
  for (let i = 0; i < 120; i++) core.step(1 / 60);
  assert.ok(core.getSnapshot().timeOfDay > 0);
  assert.ok(updates >= 1 && updates <= 12);
  core.pause();
  const stopped = core.getSnapshot().timeOfDay;
  core.step(1);
  assert.equal(core.getSnapshot().timeOfDay, stopped);
});
```

- [ ] **Step 2: Run and verify red**

Run: `npx tsx --test tests/game/runtime.test.ts`

Expected: FAIL with missing `GameRuntime`.

- [ ] **Step 3: Implement procedural visuals**

`textureAtlas.ts` builds a 256×32 canvas with eight 32×32 tiles using seeded dots, short strokes, and color variation unique to the MOSS & STONE palette. `ChunkRenderer` converts `MeshData` to `BufferGeometry`, shares one nearest-filtered atlas material, queues dirty chunks, and rebuilds at most one per frame. Deterministic redberry decorations render as original crossed-plane shrubs with red points and disappear after harvest. `WorldEnvironment` uses hemisphere plus directional light, linear fog, a color-gradient sky dome, sun angle from `timeOfDay`, and pixel ratio capped at 1.5.

- [ ] **Step 4: Implement runtime lifecycle**

The pure `createRuntimeCore` owns fixed-step domain state. Browser `GameRuntime` owns renderer, canvas, camera, `PointerLockControls`, RAF, resize/visibility/input listeners, chunk renderer, creature and decoration meshes, Web Audio effects, a 15-second autosave timer, and snapshot listeners. Death calls `InventorySystem.dropOnDeath`, resets survival, and respawns at the seeded start position. `dispose` cancels RAF, removes every listener, closes audio, disposes geometries/materials/textures, and flushes a final save.

```ts
export type RuntimeListener = () => void;
export class GameRuntime {
  constructor(canvas: HTMLCanvasElement, options: { seed: number; save: GameSaveV1 | null; onSaveError: (message: string) => void });
  start(): void;
  pause(): void;
  resume(): void;
  subscribe(listener: RuntimeListener): () => void;
  getSnapshot(): RuntimeSnapshot;
  setInput(input: Partial<InputState>): void;
  selectSlot(index: number): void;
  craft(item: ItemId): boolean;
  dispose(): Promise<void>;
}
```

- [ ] **Step 5: Verify and commit**

Run: `npm run test:unit`

Expected: PASS, 11 tests.

```bash
git add app/game tests/game/runtime.test.ts
git commit -m "feat: render and orchestrate the survival world"
```

---

### Task 8: Responsive Game Shell and Original HUD

**Files:**
- Create: `app/components/StartScreen.tsx`
- Create: `app/components/GameHud.tsx`
- Create: `app/components/InventoryPanel.tsx`
- Create: `app/components/TouchControls.tsx`
- Create: `app/components/GameShell.tsx`
- Modify: `app/page.tsx`
- Modify: `app/layout.tsx`
- Modify: `app/globals.css`
- Delete: `app/_sites-preview/SkeletonPreview.tsx`
- Delete: `app/_sites-preview/preview.css`
- Modify: `tests/rendered-html.test.mjs`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: `GameRuntime`, `RuntimeSnapshot`, `SaveStore`
- Produces: accessible menu/HUD/touch controls and a server-rendered game shell

- [ ] **Step 1: Replace starter expectations with failing product expectations**

```js
test("server-renders the Moss and Stone launch shell", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>MOSS &amp; STONE/);
  assert.match(html, /새 월드/);
  assert.match(html, /이어하기/);
  assert.match(html, /채집하고, 만들고, 첫 밤을 견디세요/);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton|Your site is taking shape/);
});
```

- [ ] **Step 2: Run rendered test and verify red**

Run: `npm run build && node --test tests/rendered-html.test.mjs`

Expected: FAIL because the starter skeleton still renders.

- [ ] **Step 3: Build the client game shell**

`GameShell` renders the canvas at all times and overlays one of start, pause, inventory, dead, or error panels. On `새 월드`, create a crypto-random seed and discard only the active save after the click. On `이어하기`, load the save and disable the button when absent. Use `useSyncExternalStore` for HUD snapshots. Pointer lock starts only from an explicit play button. WebGL construction errors map to the supported-browser panel.

`GameHud` exposes labelled meters, eight keyboard-accessible hotbar buttons, crosshair, time label, and transient message. `InventoryPanel` shows 24 slots and five recipe buttons with disabled states. `TouchControls` is present only under `(pointer: coarse)` and sends normalized input to `GameRuntime`.

Set the basic document language to Korean and the title to `MOSS & STONE — 브라우저 복셀 생존` here so the rendered product test is self-contained. Task 9 adds the full Open Graph and X metadata without changing that visible title.

- [ ] **Step 4: Apply the complete visual system**

Replace starter CSS with a full-viewport charcoal/moss/sand/amber interface. Use a layered CSS dawn gradient behind the canvas while loading, thin cream borders, compact uppercase labels, square but slightly softened panels, responsive 44px minimum touch targets, `100dvh`, safe-area insets, visible keyboard focus, and `prefers-reduced-motion` rules. Do not use gradients inside buttons, glassmorphism, model-authored SVG illustrations, or Minecraft-like logo typography.

- [ ] **Step 5: Remove starter infrastructure and verify**

Remove `react-loading-skeleton`, delete `app/_sites-preview`, and refresh the lockfile.

Run: `npm test`

Expected: all unit tests, build, and rendered HTML test PASS.

- [ ] **Step 6: Commit**

```bash
git add app package.json package-lock.json tests/rendered-html.test.mjs
git commit -m "feat: deliver the playable Moss and Stone interface"
```

---

### Task 9: Site Metadata and Bespoke Social Card

**Files:**
- Modify: `app/layout.tsx`
- Create: `public/og.png`
- Replace or remove: `public/favicon.svg`

**Interfaces:**
- Produces: Korean document metadata, request-host-based Open Graph URL, cohesive social preview

- [ ] **Step 1: Generate exactly one product-matched social card**

Use image generation once with a 1200×630 landscape prompt: MOSS & STONE dawn voxel valley, moss green and amber palette, small original glowing Gloam silhouette, exact title `MOSS & STONE`, exact subtitle `채집하고, 만들고, 첫 밤을 견디세요`, no Minecraft assets, no browser chrome, no watermark. Inspect spelling; retry once only if unusable.

- [ ] **Step 2: Wire metadata and favicon**

Set `<html lang="ko">`, title `MOSS & STONE — 브라우저 복셀 생존`, description `채집하고, 만들고, 첫 밤을 견디는 오리지널 브라우저 복셀 생존 게임.`, theme color `#18221b`, Open Graph type `website`, image `/og.png`, and X large card metadata. Use an absolute image URL derived from the incoming request host where the framework metadata API permits it. Replace the starter favicon with a CSS-independent original moss-and-amber mark or omit the icon rather than shipping the starter mark.

- [ ] **Step 3: Build and commit**

Run: `npm run build`

Expected: successful vinext production build with `public/og.png` emitted.

```bash
git add -A app/layout.tsx public/og.png public/favicon.svg
git commit -m "feat: add Moss and Stone sharing identity"
```

---

### Task 10: Final Verification and Sites Packaging

**Files:**
- Modify when created by hosting: `.openai/hosting.json`
- No product code changes unless verification exposes a defect

**Interfaces:**
- Consumes: exact tested repository state
- Produces: successful build artifact and private Sites deployment

- [ ] **Step 1: Run the complete verification suite**

Run:

```bash
npm test
npm run lint
git diff --check
git status --short
```

Expected: unit tests PASS, build PASS, rendered HTML test PASS, lint exits 0, no whitespace errors, only intentional uncommitted hosting metadata if present.

- [ ] **Step 2: Perform focused code review**

Review runtime cleanup, world bounds, inventory atomicity, save corruption handling, pointer-lock recovery, touch target labelling, brand-asset boundary, and absence of starter metadata. Fix only verified issues and rerun Step 1.

- [ ] **Step 3: Save exact source state**

Commit any verification fixes with a focused message, then use the branch-head SHA as the Sites version source. Keep source credentials out of Git config and remotes.

- [ ] **Step 4: Package and deploy privately**

Use the Sites packaging helper on the successful `dist/`, save one version from the exact commit, deploy privately, poll until succeeded, and open the returned production URL in Codex.

- [ ] **Step 5: Report the outcome**

Return the private production URL first, followed by a concise list of the playable survival features and any intentionally deferred long-term systems.
