# Server-Authoritative Survival Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Every production change starts with a focused failing test.

**Goal:** Make D1 the final source of multiplayer health, death, life epoch, and respawn while preserving offline play and protocol-2 world compatibility.

**Architecture:** Extend the existing room slot and combat ledger. Protocol 3 binds every mutation to a life epoch; D1 transactions and a combat trigger serialize damage. The client queues intents and reconciles canonical self state. No new dependency or separate service is introduced.

---

### Task 1: Protocol-3 contracts and exact protocol-2 compatibility

**Files:**
- Modify: `app/game/multiplayer/contracts.ts`
- Modify: `tests/game/multiplayer-contracts.test.ts`

- [ ] Write RED tests for strict v3 join/sync/response parsing, life fields, creation-life-bound world/combat/self-damage actions, exclusive self damage, exclusive respawn, forged health fields, bounds, duplicate IDs, exact result unions, and unchanged v2 parsing.
- [ ] Run `tsx --test tests/game/multiplayer-contracts.test.ts` and confirm the new tests fail for missing contracts.
- [ ] Implement the v2/v3 discriminated contracts and parsers with exact key sets.
- [ ] Rerun the focused suite and commit `feat: define authoritative life protocol`.

### Task 2: D1 schema and migration

**Files:**
- Modify: `db/schema.ts`
- Create: `drizzle/0007_*.sql`
- Modify: `drizzle/meta/_journal.json`
- Create/modify migration-focused tests under `tests/game/`

- [ ] Write RED migration tests that apply 0000–0006, seed active/expired/empty slots and legacy events, apply 0007, and assert safe defaults, checks, trigger shape, preserved identity/world/high-water state, and PvP/trust disabled.
- [ ] Run the focused migration test and confirm RED.
- [ ] Generate the migration with the existing Drizzle tooling, then review and harden the SQL. Replace the old combat trigger with the life-aware trigger.
- [ ] Verify both a fresh database and an upgraded database; commit `feat: store canonical multiplayer life`.

### Task 3: Worker authority and concurrency

**Files:**
- Modify: `worker/multiplayer.ts`
- Refactor/create: `tests/game/multiplayer-worker-harness.ts`
- Modify: `tests/game/multiplayer-worker.test.ts`
- Create: `tests/game/multiplayer-authority-worker.test.ts`
- Create: `tests/game/multiplayer-compatibility.test.ts`

- [ ] Extract the existing Miniflare join/sync/database/barrier helpers without changing behavior; run the existing Worker suite green.
- [ ] Write RED P0 tests for canonical hit damage, exact and post-TTL retries, two-hit lethal, overkill race, mutual lethal, dead/inactive restrictions, ACK independence, same-token reconnect, slot reuse, self-damage sequencing/exclusivity, idempotent respawn, stale pre-death sync, old-life world/combat/self-damage actions, shared canonical spawn, and v2 fail-closed mutation/read-only sync.
- [ ] Confirm the focused authority suites fail.
- [ ] Implement shared terrain-derived allocation/respawn spawn, life-aware renewal and action predicates, self damage, respawn, event-first combat insertion, final post-trigger snapshot reads, and exact read-only v2 response shaping.
- [ ] Run all Worker/contract/migration suites and commit `feat: enforce survival authority in d1`.

### Task 4: Multiplayer client intent queues and canonical parsing

**Files:**
- Modify: `app/game/multiplayer/MultiplayerClient.ts`
- Modify: `tests/game/multiplayer-client.test.ts`

- [ ] Write RED tests for v3 player/event/result parsing, immutable creation-life capture for every queue, target life capture, old-life rollback instead of rebinding, retry-stable same-life self-damage and respawn queues, one in-flight request, adapter-failure retention, exact resolution clearing, malformed-response atomicity, and identity reset.
- [ ] Confirm focused RED.
- [ ] Implement life-bound world enqueue, `enqueueSelfDamage`, `requestRespawn`, life-aware combat enqueue, v3 response parsing, and immediate follow-up scheduling without concurrent fetches.
- [ ] Rerun client, contract, and Worker suites; commit `feat: sync canonical survival intents`.

### Task 5: Runtime reconciliation, death exactly once, and save compatibility

**Files:**
- Modify: `app/game/GameRuntime.ts`
- Modify: `app/game/systems/SurvivalSystem.ts`
- Modify: `app/game/persistence/saveSchema.ts`
- Modify: `tests/game/runtime.test.ts`
- Modify: `tests/game/survival.test.ts`
- Modify: `tests/game/save.test.ts`

- [ ] Write RED tests proving combat events never subtract health, canonical self health wins, a new dead life drops inventory/effects once, reconnect/reload does not repeat the penalty, confirmed respawn restores once, local shared hazards enqueue damage rather than finalize it, and offline behavior is unchanged.
- [ ] Confirm focused RED.
- [ ] Add shared-room intent mode, canonical-life reconciliation, pending respawn gating, optional `multiplayerLife` save parsing/serialization, and immediate save after a handled death/life transition.
- [ ] Rerun focused and multiplayer suites; commit `feat: reconcile authoritative survival state`.

### Task 6: Dead overlay and respawn UX

**Files:**
- Modify: `app/components/GameShell.tsx`
- Modify supporting HUD/styles only if required.
- Modify: `tests/rendered-html.test.mjs`
- Modify runtime/UI tests.

- [ ] Write RED tests that shared-room continue queues exactly one respawn, cannot locally resume, shows reconnect/pending state, and only re-locks controls after confirmed server respawn. Preserve offline continue.
- [ ] Confirm RED, implement the shared respawn path, and rerun UI/runtime tests.
- [ ] Commit `feat: gate respawn on server confirmation`.

### Task 7: Full regression and independent review

- [ ] Run all game tests, rendered HTML tests, ESLint, production build, Drizzle generation/check, and `git diff --check`.
- [ ] Confirm no dependency or lockfile delta.
- [ ] Dispatch separate specification-compliance and code-quality/concurrency reviews over the full phase diff.
- [ ] For each validated finding, add a focused RED regression, implement the smallest fix, and rerun the full matrix.
- [ ] Update ignored `.superpowers/sdd/progress.md` with evidence.

### Task 8: Browser QA and existing-project Sites deployment

- [ ] Start the local app and inspect the rendered game in the in-app browser with no console errors.
- [ ] Use two isolated sessions to verify mutual PvP, canonical health, lethal death, pending respawn, confirmed respawn, and no duplicate damage after reconnect.
- [ ] Verify a protocol-2 request can still join/sync world state but cannot use PvP.
- [ ] Push the exact verified commit to the existing Sites source remote, package the workspace, save a new version, deploy publicly, and poll to success.
- [ ] Reload `https://moss-and-stone-voxel-survival.p7373993.chatgpt.site`, repeat a minimal multiplayer smoke test, and confirm the deployed SHA and a clean worktree.
