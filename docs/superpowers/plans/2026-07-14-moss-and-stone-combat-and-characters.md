# MOSS & STONE Combat and Characters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add consensual D1-validated PvP, terrain-aware attacking Gloams, and animated original low-poly explorer/Gloam/first-person models to the existing 10-player Sites game.

**Architecture:** Keep health and monsters in the existing local survival runtime, while D1 validates opt-in player attacks and delivers idempotent damage events. Split deterministic combat logic, network contracts, Worker validation, client delivery, render rigs, and React controls into testable units; integrate them at `GameRuntime`/`GameShell` only after their focused tests pass.

**Post-review hardening:** The deployed implementation must also serialize pose-trust transitions with a D1 compare-and-set, validate directional vertical motion without using lease-only time, clamp combat ACKs to delivered revisions, include pitch and exact voxel LOS, enforce the nearest valid player capsule on the server, align opted-in render/target poses with the server pose, and expose a fail-closed `combatReady` recovery flow for non-canonical saved positions. These are release blockers discovered by independent review, not optional follow-ups.

**Tech Stack:** TypeScript 5.9, React 19, Three.js 0.185, vinext/Cloudflare Workers, D1/SQLite, Drizzle, Node test runner, ESLint. No new runtime dependency.

## Global Constraints

- Keep the existing single public room `main`, maximum `10` active players, `20_000ms` lease, normal `1_250ms` sync, and existing public Sites URL/project.
- Raise the multiplayer protocol from `1` to `2`; v1 bodies must fail with `PROTOCOL_MISMATCH`.
- PvP defaults to off and requires both players to opt in; `P` and an accessible HUD/touch button toggle it.
- Server-owned PvP constants are range `3.2`, damage `2`, cooldown `750ms`, and combat event TTL `300_000ms`.
- Every combat action carries an authenticated-player-scoped monotonic `attackSeq`; the slot high-water mark survives event TTL cleanup and prevents replay without an unbounded receipt table.
- Damage bookkeeping is atomic: an `AFTER INSERT` D1 trigger increments the target `hurt_seq` exactly once in the same transaction as a newly inserted combat event.
- Never trust client damage, coordinates for another player, colors, names, cooldowns, or health.
- Keep Gloams local, night-only, and capped at `4`; do not add per-frame D1 monster writes.
- Reuse Three.js primitives and shared geometry/material; do not add Yuka, three-pathfinding, glTF assets, or per-entity lights.
- Preserve original MOSS & STONE naming, proportions, textures, sounds, and UI; do not use Minecraft assets or code.
- Every feature and fix starts with a failing focused test, then minimal implementation, focused pass, and an explicit commit.
- Existing unrelated behavior and all current tests must remain green.

## File Structure

- `app/game/systems/CreatureSystem.ts`: deterministic Gloam state machine, terrain-step resolution, damage/knockback state.
- `app/game/rendering/ExplorerModel.ts`: shared explorer resources, model construction, walk/attack/hurt/duel animation.
- `app/game/rendering/GloamModel.ts`: shared Gloam resources, model construction, state animation.
- `app/game/rendering/FirstPersonRig.ts`: camera-attached gloved hand and selected-item silhouette.
- `app/game/multiplayer/contracts.ts`: protocol 2 wire types and strict parsers.
- `app/game/multiplayer/combatTargeting.ts`: pure ray/capsule player targeting and block occlusion comparison.
- `app/game/multiplayer/MultiplayerClient.ts`: PvP stance, attack queue, immediate sync reservation, combat revision ack.
- `app/game/multiplayer/RemotePlayersRenderer.ts`: interpolation plus explorer model animation and target lookup.
- `worker/multiplayer.ts`: D1 combat claim, validation, event delivery, cleanup, and response mapping.
- `db/schema.ts` and `drizzle/0003_combat_stance.sql`: D1 combat persistence.
- `app/game/GameRuntime.ts`: apply PvP damage to survival, route primary input, render combat effects/models.
- `app/components/GameHud.tsx`, `TouchControls.tsx`, `GameShell.tsx`, `app/globals.css`: duel controls and visual feedback.

---

### Task 1: Terrain-aware Gloam state machine

**Files:**
- Modify: `app/game/systems/CreatureSystem.ts`
- Modify: `tests/game/creature.test.ts`
- Modify: `tests/game/runtime.test.ts` (only the existing lethal-Gloam contact case)

**Interfaces:**
- Produces: `CreatureState = "roam" | "chase" | "windup" | "recover" | "stagger"`.
- Produces: `resolveCreatureSurfaceStep(world: World, from: Vec3, x: number, z: number): Vec3 | null`.
- Produces: `CreatureSnapshot` fields `state`, `yaw`, and `animationPhase` in addition to the existing fields.
- Preserves: `tick(dt, context): { playerDamage: number; drops: Drop[] }`, `attack(id, damage): boolean`, and four-creature cap.

- [ ] **Step 1: Write failing terrain and state tests**

Add explicit assertions like:

```ts
const up = resolveCreatureSurfaceStep(world, { x: 8.5, y: 1, z: 8.5 }, 9.5, 8.5);
assert.deepEqual(up, { x: 9.5, y: 2, z: 8.5 });
assert.equal(resolveCreatureSurfaceStep(world, { x: 8.5, y: 1, z: 8.5 }, 10.5, 8.5), null);

const contact = creatures.snapshot()[0]!.position;
creatures.tick(0.01, { timeOfDay: NIGHT, player: contact, world });
assert.equal(creatures.snapshot()[0]!.state, "windup");
assert.equal(creatures.tick(0.44, { timeOfDay: NIGHT, player: contact, world }).playerDamage, 0);
assert.equal(creatures.tick(0.02, { timeOfDay: NIGHT, player: contact, world }).playerDamage, 1);
assert.equal(creatures.snapshot()[0]!.state, "recover");
```

Also assert that moving out to `1.86` blocks during windup causes zero damage, one-block descent updates Y, a two-block wall is not crossed, and `attack()` enters `stagger` for at least `0.18s`.

Update the existing runtime lethal-contact test before production code so it first proves no death during the `0.45s` windup, then advances just beyond the windup and proves the existing Korean danger death flow still occurs. No other runtime test or production runtime behavior changes in this task.

- [ ] **Step 2: Run the focused test and record RED**

Run: `pnpm exec tsx --test tests/game/creature.test.ts`

Expected: FAIL because `resolveCreatureSurfaceStep`, state fields, and windup/recover behavior do not exist.

- [ ] **Step 3: Implement the minimal state machine**

Use exact exported shapes:

```ts
export type CreatureState = "roam" | "chase" | "windup" | "recover" | "stagger";

export type CreatureSnapshot = {
  id: number;
  position: Vec3;
  health: number;
  flash: number;
  state: CreatureState;
  yaw: number;
  animationPhase: number;
};
```

Resolve candidate foot heights in `[floor(from.y), floor(from.y) + 1, floor(from.y) - 1]`, require solid ground plus two non-solid body cells, and try direct, axis-separated, then left/right perpendicular candidates. Use `18` detection range, `2.2` chase speed, `1.65` windup entry, `0.45s` windup, `1.85` hit confirmation, `0.9s` recover, and `0.18s` stagger.

- [ ] **Step 4: Run focused and runtime regression tests**

Run: `pnpm exec tsx --test tests/game/creature.test.ts tests/game/runtime.test.ts`

Expected: all selected tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add -- app/game/systems/CreatureSystem.ts tests/game/creature.test.ts tests/game/runtime.test.ts
git commit -m "feat: make gloams pursue and attack"
```

---

### Task 2: Original animated entity rigs

**Files:**
- Create: `app/game/rendering/ExplorerModel.ts`
- Create: `app/game/rendering/GloamModel.ts`
- Create: `app/game/rendering/FirstPersonRig.ts`
- Create: `tests/game/entity-models.test.ts`

**Interfaces:**
- Produces: `ExplorerModelFactory.create(slot: number): ExplorerModel`, `animateExplorer(model, state)`, `dispose()`.
- Produces: `GloamModelFactory.create(): GloamModel`, `animateGloam(model, state)`, `dispose()`.
- Produces: `FirstPersonRig.setItem(item: ItemId | null)`, `swing()`, `update(dt)`, `dispose()`.
- Consumers later pass normalized animation state; these files do not import multiplayer or runtime classes.

- [ ] **Step 1: Write failing model ownership and animation tests**

Use representative checks:

```ts
const factory = new ExplorerModelFactory();
const first = factory.create(1);
const second = factory.create(2);
assert.equal(first.root.name, "explorer-model");
assert.ok(first.parts.leftArm.parent);
assert.equal(first.parts.duelRing.visible, false);
animateExplorer(first, { dt: 0.1, speed: 2, pitch: 0.2, pvpEnabled: true, attackSeq: 1, hurtSeq: 0 });
assert.equal(first.parts.duelRing.visible, true);
assert.notEqual(first.parts.leftLeg.rotation.x, 0);
assert.equal(ownedGeometryCount(factory), ownedDisposedGeometryCountAfterDispose(factory));
```

Assert Gloam windup changes body scale/eye emissive intensity without creating a `Light`, and `FirstPersonRig` changes held silhouette and returns its swing to rest.

- [ ] **Step 2: Run the focused test and record RED**

Run: `pnpm exec tsx --test tests/game/entity-models.test.ts`

Expected: FAIL with missing module errors.

- [ ] **Step 3: Implement shared-resource model factories**

Expose exact state types:

```ts
export type ExplorerAnimationState = {
  dt: number;
  speed: number;
  pitch: number;
  pvpEnabled: boolean;
  attackSeq: number;
  hurtSeq: number;
};

export type GloamAnimationState = {
  dt: number;
  state: CreatureState;
  animationPhase: number;
  flash: number;
};
```

Build explorer head/torso/upper and lower limbs/backpack/lamp from shared `BoxGeometry`; use one cached outfit material per slot plus shared skin/glove/pack/lamp materials. Build Gloam body/eye/claws/tendrils from one low-detail polyhedron, small boxes/cones, and emissive material. Factories own and dispose geometry/material exactly once; model instances only own Groups.

- [ ] **Step 4: Run model tests**

Run: `pnpm exec tsx --test tests/game/entity-models.test.ts`

Expected: PASS with zero Three.js `Light` objects under either model.

- [ ] **Step 5: Commit**

```powershell
git add -- app/game/rendering/ExplorerModel.ts app/game/rendering/GloamModel.ts app/game/rendering/FirstPersonRig.ts tests/game/entity-models.test.ts
git commit -m "feat: add original animated entity rigs"
```

---

### Task 3: Protocol 2 combat contracts and D1 schema

**Files:**
- Modify: `app/game/multiplayer/contracts.ts`
- Modify: `db/schema.ts`
- Create: `drizzle/0003_combat_stance.sql`
- Modify: `drizzle/meta/_journal.json`
- Create: `drizzle/meta/0003_snapshot.json`
- Modify: `tests/game/multiplayer-contracts.test.ts`

**Interfaces:**
- Produces: `CombatAction`, `CombatEvent`, `RejectedCombatAction`, protocol 2 `SyncRequest`/`SyncResponse`.
- Produces constants: `combatRange: 3.2`, `combatDamage: 2`, `combatCooldownMs: 750`, `combatEventTtlMs: 300_000`, `maxCombatActions: 1`.
- Produces D1 columns and `combat_events` table described by the design spec.

- [ ] **Step 1: Write failing strict-parser tests**

Add cases equivalent to:

```ts
assert.deepEqual(parseSyncRequest({
  protocol: 2,
  seq: 4,
  ackRevision: 3,
  combatAckRevision: 7,
  pvpEnabled: true,
  combatActions: [{ actionId: VALID_UUID, targetPlayerId: TARGET_UUID, attackSeq: 1 }],
}), {
  ok: true,
  value: {
    protocol: 2,
    seq: 4,
    ackRevision: 3,
    combatAckRevision: 7,
    pvpEnabled: true,
    combatActions: [{ actionId: VALID_UUID, targetPlayerId: TARGET_UUID, attackSeq: 1 }],
  },
});
assert.equal(parseSyncRequest({ protocol: 1 }).ok, false);
```

Assert negative/fractional ack, non-boolean stance, malformed target IDs, missing/zero/fractional `attackSeq`, duplicate IDs, more than one combat action, and unknown keys fail. Self-target rejection belongs to the authenticated client/Worker tests because the wire parser does not know the caller ID.

- [ ] **Step 2: Run contract tests and record RED**

Run: `pnpm exec tsx --test tests/game/multiplayer-contracts.test.ts`

Expected: FAIL because protocol 2 combat fields and constants are absent.

- [ ] **Step 3: Implement contracts and schema**

Use exact wire types:

```ts
export type CombatAction = { actionId: string; targetPlayerId: string; attackSeq: number };
export type CombatEvent = {
  revision: number;
  actionId: string;
  attackerPlayerId: string;
  damage: 2;
  createdAtMs: number;
};
export type RejectedCombatAction = {
  actionId: string;
  reason: "NOT_READY" | "OUT_OF_RANGE" | "NOT_AIMED" | "COOLDOWN" | "TARGET_GONE";
};
```

Add `pvpEnabled`, `attackSeq`, `hurtSeq` to `RemotePlayer`; require `combatAckRevision` and `pvpEnabled` on every sync. In Drizzle add `pvp_enabled`, `combat_ack_revision`, `last_attack_at_ms`, nullable `last_attack_action_id`, `attack_seq`, `hurt_seq`, and the indexed `combat_events` table.

- [ ] **Step 4: Generate and inspect migration metadata**

Run: `pnpm db:generate -- --name combat_stance`

Expected: `drizzle/0003_combat_stance.sql` and matching snapshot/journal entries contain the six slot columns, combat table, foreign key, and two indexes. Add and inspect an explicit `AFTER INSERT` trigger that increments the active target slot's `hurt_seq`; Drizzle metadata does not model this trigger. If Drizzle emits a different numeric prefix because the journal advanced, rename neither file; update this plan checkbox with the generated exact name before commit.

- [ ] **Step 5: Run contract tests and TypeScript build**

Run: `pnpm exec tsx --test tests/game/multiplayer-contracts.test.ts && pnpm build`

Expected: contract tests PASS; build may still fail only at Worker/client fixtures that must now supply protocol 2 fields. Update those fixtures in Tasks 4 and 5, not by weakening types.

- [ ] **Step 6: Commit**

```powershell
git add -- app/game/multiplayer/contracts.ts db/schema.ts drizzle tests/game/multiplayer-contracts.test.ts
git commit -m "feat: define multiplayer combat protocol"
```

---

### Task 4: D1-authoritative PvP validation and event delivery

**Files:**
- Modify: `worker/multiplayer.ts`
- Modify: `tests/game/multiplayer-worker.test.ts`
- Modify: `app/game/multiplayer/contracts.ts`
- Modify: `tests/game/multiplayer-contracts.test.ts`
- Modify: `drizzle/0003_combat_stance.sql`

**Interfaces:**
- Consumes: Task 3 protocol and schema.
- Produces: Worker sync responses with active duel metadata, accepted/rejected attack IDs, and ordered target combat events.
- Preserves: token-hash ownership, lease semantics, world-action atomicity, edit cap, and no-store JSON responses.

- [ ] **Step 1: Write failing Miniflare integration tests**

Create two joined sessions and assert:

```ts
const rejected = await sync(attacker, {
  pvpEnabled: true,
  combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
});
assert.deepEqual(rejected.rejectedCombatActions, [{ actionId, reason: "NOT_READY" }]);

await sync(target, { pvpEnabled: true });
const accepted = await sync(attacker, {
  pvpEnabled: true,
  combatActions: [{ actionId, targetPlayerId: target.self.id, attackSeq: 1 }],
});
assert.deepEqual(accepted.acceptedCombatActionIds, [actionId]);
const damage = await sync(target, { pvpEnabled: true, combatAckRevision: 0 });
assert.equal(damage.combatEvents[0]!.damage, 2);
```

Add independent cases for exact 3.2-block acceptance, 3.21-block rejection, behind-the-attacker rejection, 749ms cooldown rejection, self/nonexistent/inactive targets, same-owner retry success, other-owner action ID collision rejection, stale consent sync rejection, sequential and future-gap `attackSeq` handling, simultaneous claim isolation, atomic one-time `hurt_seq`, ordered multiple events, monotonic/clamped ack, 5-minute cleanup, and retry after cleanup without a second damage event.

- [ ] **Step 2: Run Worker tests and record RED**

Run: `pnpm exec tsx --test tests/game/multiplayer-worker.test.ts`

Expected: FAIL because slots and responses lack combat data.

- [ ] **Step 3: Implement Worker validation**

Map the extended slot row and use forward direction:

```ts
const dx = target.x - attacker.x;
const dz = target.z - attacker.z;
const distance = Math.hypot(dx, target.y - attacker.y, dz);
const aimed = distance > 0 && ((-Math.sin(attacker.yaw) * dx) + (-Math.cos(attacker.yaw) * dz))
  / Math.hypot(dx, dz) >= Math.SQRT1_2;
```

Renew pose/stance/acks first, sequence-gating pose and stance together so stale syncs cannot roll consent back. For a new valid attack require `attackSeq === stored attack_seq + 1`, then conditionally set `last_attack_at_ms`, `last_attack_action_id`, and the supplied `attack_seq`; insert only when the row still owns that exact action and sequence. Treat only the same attacker's current sequence plus matching action id as an idempotent retry; reject old and future-gap sequences. Let the `combat_events` insert trigger increment target `hurt_seq` atomically and exactly once. Select only events for the authenticated target above its stored ack, ordered by revision. Delete events older than `MULTIPLAYER.combatEventTtlMs` only from an authenticated lease; the slot sequence high-water mark continues to reject replay after cleanup.

- [ ] **Step 4: Run Worker and contract suites**

Run: `pnpm exec tsx --test tests/game/multiplayer-worker.test.ts tests/game/multiplayer-contracts.test.ts`

Expected: all selected tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add -- worker/multiplayer.ts tests/game/multiplayer-worker.test.ts
git commit -m "feat: validate pvp attacks in d1"
```

---

### Task 5: Multiplayer client combat queue and idempotent delivery

**Files:**
- Modify: `app/game/multiplayer/MultiplayerClient.ts`
- Modify: `tests/game/multiplayer-client.test.ts`
- Modify: `app/game/GameRuntime.ts` (adapter return-shape compatibility only; combat application remains Task 6)

**Interfaces:**
- Consumes: Task 3 contracts.
- Produces: `setPvpEnabled(enabled: boolean): void`, `enqueueCombatAction(targetPlayerId: string): string | null`, `isPvpEnabled(): boolean`.
- Changes adapter to `applySync(response: SyncResponse): { handledWorldActionIds: readonly string[]; combatRevision: number }`.
- Guarantees: one in-flight request, an immediate follow-up sync after stance/attack change, retry-safe attack queue, and ack advance only after runtime applies events.
- Adds reactive `MultiplayerSnapshot.pvpEnabled`; delayed server self metadata never overwrites a newer local desired stance.

- [ ] **Step 1: Write failing scheduler and retry tests**

Use the fake clock/fetch harness to assert:

```ts
client.setPvpEnabled(true);
assert.deepEqual(clock.delays(), [0]);
await clock.runNext();
assert.equal(requests.length, 1);
client.enqueueCombatAction(TARGET_UUID);
resolveCurrentSync(successWithNoCombat());
assert.deepEqual(clock.delays(), [0]);
await clock.runNext();
assert.equal(requests.length, 2);
assert.equal(parsedBody(requests[1]).combatActions.length, 1);
```

Assert enqueue rejects local-off/self/offline/non-opted/second-pending targets; a rejected fetch or rejoin retains the exact action ID, target and `attackSeq`; an intent arriving during a request reserves exactly one 0ms follow-up without concurrent fetch; one world and one combat action can coexist; accepted/rejected results clear only the action submitted by that flight and only after successful adapter delivery; `combatAckRevision` remains unchanged when adapter application throws; duplicate combat revisions apply once; malformed combat metadata leaves the prior snapshot intact; and `stop()` cancels reserved immediate timers.

- [ ] **Step 2: Run client tests and record RED**

Run: `pnpm exec tsx --test tests/game/multiplayer-client.test.ts`

Expected: FAIL with missing combat methods and v2 response parser fields.

- [ ] **Step 3: Implement queue and response parsing**

Store desired stance and one pending action separately from world actions and expose stance in the immutable snapshot so external-store subscribers rerender. Use `crypto.randomUUID()` only inside `enqueueCombatAction`; snapshot the pending action's `attackSeq` as `self.attackSeq + 1` and preserve the entire object across retries/rejoin. Reject local-off, self, offline, non-opted-in, and second pending targets by returning `null`. A change during an active request sets an immediate-reservation flag consumed by `finally`; never recurse or start a second fetch. Parse every protocol-2 field, nested key set, ordered event revision, and resolution ID relationship strictly before mutating state. Deliver only revisions above the local ack. After adapter success, validate and advance its returned combat revision, then clear only IDs explicitly accepted/rejected for that flight. A delayed response never overwrites the newer local desired stance.

- [ ] **Step 4: Run client, contract, and Worker tests**

Run: `pnpm exec tsx --test tests/game/multiplayer-client.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-worker.test.ts`

Expected: all selected tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add -- app/game/multiplayer/MultiplayerClient.ts tests/game/multiplayer-client.test.ts app/game/GameRuntime.ts
git commit -m "feat: sync duel stance and combat events"
```

---

### Task 6: Pure PvP target selection and survival integration

**Files:**
- Create: `app/game/multiplayer/combatTargeting.ts`
- Create: `tests/game/combat-targeting.test.ts`
- Modify: `app/game/multiplayer/RemotePlayersRenderer.ts`
- Modify: `tests/game/remote-players.test.ts`
- Modify: `app/game/systems/SurvivalSystem.ts`
- Modify: `tests/game/survival.test.ts`
- Modify: `app/game/GameRuntime.ts`
- Modify: `tests/game/runtime.test.ts`

**Interfaces:**
- Produces: `findPvpRayCandidate(players, selfId, origin, direction, blockDistance): { playerId: string; distance: number } | null`.
- Produces on `RuntimeCore`: `applyCombatEvents(events: readonly CombatEvent[]): number` returning highest applied revision.
- Produces on renderer: minimal `snapshots(nowMs): readonly RemotePlayer[]` using the existing interpolated poses; Task 7 preserves it while replacing visuals.
- Produces `SurvivalSystem.applyAuthoritativeDamage()` so separately approved PvP revisions bypass only the local 650ms hurt gate.
- Defines cached `CombatFeedback { target: "none" | "gloam" | "pvp"; hitPulse: number; missPulse: number; hurtPulse: number }` owned by the runtime.
- GameRuntime consumes Task 5 client methods and suppresses the same primary press from mining when it becomes a PvP attack.

- [ ] **Step 1: Write failing targeting tests**

Assert nearest capsule selection, non-opted players ignored, self ignored, target behind ray ignored, maximum 3.2 range, block/Gloam/decoration at a tied or smaller distance occludes, and invalid vectors return null. The capsule's total height is 1.8: center `y + 0.9`, radius `0.42`, vertical segment half-height `0.48`.

```ts
assert.deepEqual(findPvpRayCandidate(players, "self", eye, forward, 10), {
  playerId: TARGET_UUID,
  distance: 2.4,
});
assert.equal(findPvpRayCandidate(players, "self", eye, forward, 2.3), null);
```

- [ ] **Step 2: Write failing runtime damage tests**

Apply revisions `[4, 4, 5]` in one poll and assert health drops exactly `4` despite the normal local hurt gate, returned revision is `5`, hurt effects are emitted, stale revisions do nothing, lethal damage uses death cause `pvp`, later events in that batch are acknowledged without damaging the reset player, and respawn restores the existing survival values.

- [ ] **Step 3: Run focused tests and record RED**

Run: `pnpm exec tsx --test tests/game/combat-targeting.test.ts tests/game/runtime.test.ts`

Expected: FAIL with missing targeting module and combat application method.

- [ ] **Step 4: Implement pure targeting and runtime application**

Approximate each explorer as a vertical capsule centered at pose `(x, y + 0.9, z)` with radius `0.42` and vertical segment half-height `0.48`. Compare the ray candidate with all nearer/tied local interaction distances. Track `lastCombatRevision` in `RuntimeCore`; sort/dedupe fresh events, process them through `SurvivalSystem.applyAuthoritativeDamage(event.damage)`, emit `hurt`, and invoke `handleDeath("pvp")` once when health reaches zero. A lethal event ends damage application for the batch but the returned ack still advances through the later validated revisions.

At the `GameRuntime.setInput` primary rising edge, compute existing block/Gloam/decoration interaction distances, ask the remote renderer for interpolated snapshots, enqueue the candidate only if it is strictly nearer, and pass `primary: false` to the core for that held press. Mouse input must route through this same method instead of bypassing it. Release, pause, or clear-input resets raw/consumed primary refs. Enqueue failure preserves normal local play.

- [ ] **Step 5: Run runtime and targeting suites**

Run: `pnpm exec tsx --test tests/game/combat-targeting.test.ts tests/game/runtime.test.ts`

Expected: all selected tests PASS.

- [ ] **Step 6: Commit**

```powershell
git add -- app/game/multiplayer/combatTargeting.ts tests/game/combat-targeting.test.ts app/game/multiplayer/RemotePlayersRenderer.ts tests/game/remote-players.test.ts app/game/systems/SurvivalSystem.ts tests/game/survival.test.ts app/game/GameRuntime.ts tests/game/runtime.test.ts
git commit -m "feat: connect pvp hits to survival"
```

---

### Task 7: Render explorer, Gloam, first-person, and combat feedback

**Files:**
- Modify: `app/game/multiplayer/RemotePlayersRenderer.ts`
- Modify: `tests/game/remote-players.test.ts`
- Modify: `app/game/GameRuntime.ts`
- Modify: `tests/game/runtime.test.ts`

**Interfaces:**
- Consumes: Task 1 snapshots, Task 2 factories, Task 3 remote metadata, Task 6 targeting.
- Preserves Task 6 renderer `snapshots(nowMs)` while adding animated model interpolation, shortest-yaw rotation, and full disposal.
- GameRuntime owns one `GloamModelFactory` and one `FirstPersonRig` and updates them per frame.

- [ ] **Step 1: Write failing renderer integration tests**

Replace the old two-mesh assumptions with assertions that a remote model contains named head/limbs/backpack/ring, nine peers still share geometry, movement advances walk animation, `attackSeq` and `hurtSeq` trigger different transforms, shortest yaw remains correct, no lights exist, and factory disposal fires once per owned resource.

- [ ] **Step 2: Write failing Gloam/first-person runtime tests**

Construct runtime-owned visuals with test scenes and assert Gloam state maps to model animation, dead Gloams remove Groups, selected inventory changes the first-person silhouette, primary use calls `swing()`, and teardown disposes every new resource.

- [ ] **Step 3: Run focused tests and record RED**

Run: `pnpm exec tsx --test tests/game/remote-players.test.ts tests/game/runtime.test.ts tests/game/entity-models.test.ts`

Expected: FAIL while the old head/body and orb renderers remain.

- [ ] **Step 4: Integrate model factories**

Replace per-player head/body construction with `ExplorerModelFactory`; seed initial combat counters without false first-frame animation, compute speed from interpolated position delta with first/non-monotonic-time guards, and call `animateExplorer` each render. Replace Gloam orb/PointLight code with one `GloamModelFactory`, using snapshot state/phase/flash/yaw and removing dead groups without disposing shared resources. Attach `FirstPersonRig.root` to the camera, update its selected item only when the item changes, and route every primary rising edge through one swing path. Remove all legacy creature geometry/material/light ownership. Constructor rollback and normal teardown each dispose owned factories/rig exactly once; never call `forceContextLoss()` during normal teardown.

- [ ] **Step 5: Run render-focused tests**

Run: `pnpm exec tsx --test tests/game/entity-models.test.ts tests/game/remote-players.test.ts tests/game/runtime.test.ts`

Expected: all selected tests PASS and scene traversal finds no per-entity lights.

- [ ] **Step 6: Commit**

```powershell
git add -- app/game/multiplayer/RemotePlayersRenderer.ts tests/game/remote-players.test.ts app/game/GameRuntime.ts tests/game/runtime.test.ts
git commit -m "feat: render animated explorers and gloams"
```

---

### Task 8: Duel controls, target reticle, hit feedback, and Korean guidance

**Files:**
- Modify: `app/components/GameHud.tsx`
- Modify: `app/components/TouchControls.tsx`
- Modify: `app/components/GameShell.tsx`
- Modify: `app/globals.css`
- Modify: `tests/rendered-html.test.mjs`
- Modify: `tests/game/controls.test.ts`

**Interfaces:**
- `GameHud` consumes `pvpEnabled`, `canPvp`, `onTogglePvp`, `combatFeedback`.
- `TouchControls` consumes the same toggle callback and exposes an `aria-pressed` button.
- `GameShell` owns no duplicate PvP state; it subscribes to `MultiplayerClient` and calls `setPvpEnabled`.
- `GameShell` derives stance/connectivity from the multiplayer external-store snapshot and consumes cached runtime `CombatFeedback`; no per-frame React state is added.

- [ ] **Step 1: Write failing rendered/accessibility tests**

Assert the playing shell contains Korean labels `결투 OFF`, `양쪽 모두 켜야 공격`, keyboard hint `P`, `aria-pressed`, and a hit-marker element that is `aria-hidden`. Add controls tests that `KeyP` toggles exactly once per non-repeat keydown and interactive input targets are ignored.

- [ ] **Step 2: Run UI tests and record RED**

Run: `pnpm exec tsx --test tests/game/controls.test.ts && pnpm build && node --test tests/rendered-html.test.mjs`

Expected: FAIL because duel UI and P-key behavior are missing.

- [ ] **Step 3: Implement UI state and CSS feedback**

Render:

```tsx
<button
  type="button"
  className={`duel-toggle ${pvpEnabled ? "is-on" : ""}`}
  aria-pressed={pvpEnabled}
  disabled={!canPvp}
  onClick={onTogglePvp}
>
  결투 {pvpEnabled ? "ON" : "OFF"} <kbd>P</kbd>
</button>
```

Use a `160ms` CSS hit-marker animation, `220ms` hurt-edge animation, amber target reticle state, reduced-motion handling, and a compact touch placement proven not to overlap jump/attack/hotbar/look regions. Key pulse counters so repeated events restart CSS without timers. Fold `P` into the existing global key listener, ignore repeats and interactive targets, call the same stable client callback as both buttons, and do not toggle while reconnecting. Derive UI state from existing external stores rather than mirroring props in React state.

- [ ] **Step 4: Run UI and runtime suites**

Run: `pnpm exec tsx --test tests/game/controls.test.ts tests/game/runtime.test.ts && pnpm build && node --test tests/rendered-html.test.mjs`

Expected: all selected tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add -- app/components/GameHud.tsx app/components/TouchControls.tsx app/components/GameShell.tsx app/globals.css tests/rendered-html.test.mjs tests/game/controls.test.ts
git commit -m "feat: add consensual duel controls and feedback"
```

---

### Task 9: Full regression, performance guardrails, and independent review

**Files:**
- Modify only files identified by failing checks or reviewer findings.
- Record reports under ignored `.superpowers/sdd/`.

**Interfaces:**
- Verifies every prior task as one deployable build.

- [ ] **Step 1: Run all automated checks**

Run:

```powershell
pnpm test:unit
pnpm lint
pnpm build
node --test tests/rendered-html.test.mjs
git diff --check
```

Expected: every command exits `0`; no skipped or pending-marked tests; production build emits `dist/server/index.js` and `dist/.openai/hosting.json`.

- [ ] **Step 2: Audit dependency and bundle deltas**

Run: `git diff f7de0c0..HEAD -- package.json pnpm-lock.yaml; pnpm audit --prod`

Expected: no new runtime dependency and no production vulnerability introduced by this update.

- [ ] **Step 3: Dispatch independent specification and quality reviews**

Give reviewers the design doc, this plan, and `git diff f7de0c0..HEAD`. Require exact file/line evidence for Critical/Important findings and explicit checks for D1 concurrency, event idempotency, disposal, stale sync ordering, and existing block-action regression.

- [ ] **Step 4: Fix validated findings with focused RED tests**

For every accepted finding, add a test that fails on the current commit, run it to record RED, implement the smallest fix, rerun the focused suite, and commit as `fix: <specific invariant>`.

- [ ] **Step 5: Re-run the full check matrix**

Run the exact commands from Step 1 again.

Expected: all exit `0` after review fixes.

---

### Task 10: Browser QA and same-project Sites deployment

**Files:**
- Modify only deployment metadata if Sites returns a required version update.
- Reuse: `.openai/hosting.json` project `appgprj_6a509b68f7448191bd3704895031d9b2`.

**Interfaces:**
- Produces: a new public Sites version at the existing MOSS & STONE URL.

- [ ] **Step 1: Run local browser QA**

Start `pnpm dev`, open the in-app browser, and verify one session reaches ready state. Force/advance night through a controlled test hook or saved shared epoch, then observe a Gloam climb a one-block step, show at least `0.45s` windup, land damage, and animate. Verify first-person hand/tool, no console errors, and bounded frame behavior.

- [ ] **Step 2: Run two-session PvP QA**

Use one browser session and one API-backed/session-isolated browser context. Verify `온라인 2/10`, one-sided duel rejects, both-sided duel accepts, a nearer block occludes, hit marker appears, target loses exactly `2` health, repeated held input respects `750ms`, lethal damage reaches the PvP death/respawn flow, and reconnect does not duplicate the last event.

- [ ] **Step 3: Push exact HEAD to the existing Sites remote**

Obtain a short-lived Sites source credential through the hosting skill, use it only as a per-command HTTP header, push `HEAD:main`, and confirm the remote SHA equals local `git rev-parse HEAD`. Never print or persist the credential.

- [ ] **Step 4: Package and save a new Sites version**

Normalize the bundled `package-site.sh` CRLF stream before Bash execution, package the current workspace, save the version against the existing project, and remove the temporary archive after upload.

- [ ] **Step 5: Publicly deploy and poll**

Deploy the saved version publicly, poll until status is `succeeded`, and confirm the URL remains `https://moss-and-stone-voxel-survival.p7373993.chatgpt.site`.

- [ ] **Step 6: Verify the deployed build**

Reload the public URL in the in-app browser, confirm the start screen and `온라인 1/10`, then repeat a minimal night-monster and two-session PvP smoke test. Check console errors/unhandled rejections and leave the deliverable tab visible.

- [ ] **Step 7: Final repository state**

Run: `git status --short; git log -5 --oneline`

Expected: clean worktree; latest commits include combat, models, UI, review fixes if any, and the deployed SHA.
