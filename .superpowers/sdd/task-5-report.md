# Task 5 Report: Runtime Reconciliation, Exactly-Once Death, and Save Compatibility

## Status

COMPLETE

Commit subject: `feat: reconcile authoritative survival state`

## Scope

- `app/game/GameRuntime.ts`
- `app/game/systems/SurvivalSystem.ts`
- `app/game/persistence/saveSchema.ts`
- `tests/game/runtime.test.ts`
- `tests/game/survival.test.ts`
- `tests/game/save.test.ts`
- This report

No UI, Worker, multiplayer-client, contract, migration, or dependency file was edited for this task. The unrelated untracked `pnpm-lock.yaml` and `pnpm-workspace.yaml` files were left untouched and are excluded from the commit.

## Research and reuse decision

The Task 5 brief, the design's self-damage/respawn, client/runtime, and failure/compatibility sections, the existing `MultiplayerClient` public intent APIs, strict protocol-3 delivery behavior, canonical spawn helper, save chain, and runtime tests were reviewed before production edits.

The current [`xstate` package](https://www.npmjs.com/package/xstate) was considered as a maintained MIT state-machine library with zero dependencies. It was rejected here because this task is a narrow reconciliation high-water inside an existing runtime and client scheduler. Introducing an actor runtime would enlarge the dependency and integration surface without owning the essential server receipts, local inventory rollback, or existing save chain. The implementation therefore reuses the repository's `MultiplayerClient`, `SurvivalSystem`, `SaveStore`, and `canonicalSpawn` primitives and adds no dependency.

## RED evidence

Codex's bundled Node directory was placed first on `PATH`, and every TypeScript test used the repository-local `tsx.cmd`. `tsc` was never run.

After the initial Task 5 tests were written, the focused command exited 1:

```powershell
.\node_modules\.bin\tsx.cmd --test `
  tests/game/runtime.test.ts `
  tests/game/survival.test.ts `
  tests/game/save.test.ts
```

Observed result:

```text
tests 137
pass 124
fail 13
```

The expected failures showed the missing `reconcileMultiplayerSelf`, `tickShared`, `damageShared`, strict `multiplayerLife` parser, shared hazard callback, canonical health override, immediate life save, shared resume gate, and presentation-only combat behavior. One optimistic-break fixture initially failed before reaching the missing reconciliation assertion because it used an airborne saved pose; the fixture was corrected and rerun to the intended missing-method RED before production code was added.

Additional focused RED/GREEN cycles found and locked four boundary behaviors:

- Same-position confirmed respawn initially skipped camera refresh (`0`, expected `1`).
- Starting from a persisted canonical-dead state initially resumed audio/pointer control (`1`, expected `0`).
- A replacement player identity initially inherited an unaccepted old-identity hazard and failed to abandon its optimistic world action.
- A persistent below-void player with an unavailable client accumulated one pending object per fixed tick. After 300 unavailable ticks, one accepted retry still exposed a second queued attempt (`2`, expected `1`).

Each boundary test failed for the missing behavior before its minimal production correction and then passed.

## GREEN implementation

### Shared runtime and hazard intents

- `GameRuntime` enables shared survival behavior only when it receives a `MultiplayerClient`; ordinary `RuntimeCore` construction keeps the existing offline branches.
- Offline starvation, fall, Gloam, void, local death, immediate survival reset, local spawn, and resume behavior remain on their original paths.
- Shared starvation and normal damage advance the existing hunger/cooldown clocks while restoring canonical health before returning an integer damage intent.
- Shared fall, void, starvation, and Gloam hazards call `enqueueSelfDamage` and never finalize local health or death.
- A rejected/busy enqueue remains locally pending. Pending hazards are serialized by cause and coalesced up to maximum health, bounding unavailable-client memory to the finite cause set while preserving lethal equivalence.
- A replacement multiplayer identity clears old pending hazards and rolls back/abandons its optimistic world action rather than rebinding old identity state.

### Canonical health, life, death, and respawn

- The self `RemotePlayer` row is located from the stable local player ID on every adapter delivery and is reconciled before combat presentation.
- Shared combat events only advance the runtime combat revision and hurt presentation; they never subtract health or trigger local death.
- Canonical health replaces saved/local health after join. Canonical pose is adopted on first self snapshot, death, identity replacement, and confirmed respawn.
- A newly observed dead life rolls back the pending optimistic world action, clears deferred drops, applies the local inventory penalty, emits one death effect/message, stores the applied life, remains at the server pose with health zero, and does not reset or teleport locally.
- Duplicate sync, same-token reconnect, adapter redelivery, and reload from a save carrying the same applied life enter/remain dead without repeating inventory loss, effects, or message creation.
- A higher alive life after a missed dead snapshot applies the inventory penalty once before restoring the alive state.
- Confirmed same-life respawn resets health/hunger clocks, adopts canonical server pose, resumes simulation, refreshes camera, and restores runtime control once. Duplicate alive snapshots do not reset hunger or repeat camera/audio/pointer gates.
- Shared `resume()` calls `requestRespawn` and cannot locally revive. A runtime starting already canonical-dead schedules rendering/autosave but does not restore pointer control before server confirmation.
- Runtime initial/offline/recovery spawn uses the shared `canonicalSpawn` helper.

### Save compatibility and failure behavior

- Schema v1 gains an optional strict field:

  ```ts
  multiplayerLife?: {
    playerId: string;
    appliedLifeSeq: number;
  };
  ```

- Player IDs must be UUIDs, the applied life must be a non-negative safe integer, and unknown nested fields are rejected. Legacy saves without the field retain their exact optional shape.
- The marker is cloned on parse/create and is written through the existing serialized save chain immediately when a player identity/life high-water is adopted or a death is handled.
- Reconciliation mutates the marker before later adapter presentation work. If later adapter work fails and the same response is redelivered, the in-memory high-water prevents repeated penalties; the immediate save already owns the same inventory/marker snapshot.
- Inventory remains explicitly local-trust state. The applied-life marker makes this client's penalty idempotent but does not claim server-authoritative inventory or anti-cheat guarantees.

## Final verification evidence

Fresh focused runtime/survival/save run on the final code:

```text
tests 141
pass 141
fail 0
duration_ms 1308.4325
```

Fresh focused multiplayer-client run:

```text
tests 55
pass 55
fail 0
duration_ms 493.3834
```

Fresh complete multiplayer regression run (`tests/game/multiplayer*.test.ts`):

```text
tests 138
pass 138
fail 0
duration_ms 71577.6438
```

The complete multiplayer run covers client retry/adapter delivery, strict contracts, protocol-2 compatibility, D1 migrations, Worker authority, self damage, lethal transitions, respawn, canonical spawn, identity replacement, and world/combat regressions.

Scoped ESLint over the three production and three test files exited 0 with no warnings or errors. Scoped `git diff --check` exited 0; Git emitted only the repository's LF-to-CRLF checkout notices and no whitespace errors.

## Exactly-once and compatibility self-review

- The persisted marker is keyed by player ID and monotonically advances only to the observed canonical life; it is never derived from combat events or saved health.
- Inventory penalty precedes adopting a missed alive state and is never repeated for the same identity/life.
- Dead duplicate delivery may reassert canonical pose/health but cannot enqueue a second death effect or message.
- Confirmed respawn is detected from the dead phase/dead health and becomes false after the first alive adoption, so hunger, camera, simulation, audio, and pointer gates are not repeated.
- Pending hazards remain local only until the client public enqueue accepts ownership; the client then owns retry-stable action ID, sequence, life, fetch retry, rejoin, and adapter delivery.
- Persistent hazards cannot grow the local queue without bound, and an identity replacement cannot inherit an old hazard or optimistic action.
- Adapter failure after canonical mutation cannot repeat the inventory penalty because the runtime high-water is already updated; `MultiplayerClient` retains its exact receipt until a successful adapter return.
- The shared branch is selected only by the callback installed from `GameRuntime`'s multiplayer option. Existing offline runtime tests continue exercising the original byte-for-behavior paths.
- Save parsing remains strict and backward compatible; saved health is visible only before connection and is overwritten by the joined server self row.

## Review disposition and concerns

The read-only child review found one Important issue: unbounded pending void hazards during a prolonged unavailable-client interval. The issue was reproduced with a 300-tick RED, fixed by bounded per-cause coalescing, and verified GREEN before final suites.

No Critical finding remains. No design or public-interface conflict blocked Task 5. The only intentional limitation is the approved local inventory trust boundary; this task does not make inventory server-authoritative.
