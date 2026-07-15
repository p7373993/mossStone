# Task 3 Report: Worker Authority and Concurrency

## Outcome

Implemented protocol-3 server-authoritative health, death, self damage, combat, and respawn on the existing Miniflare/D1 Worker path. Protocol 2 now renews leases, advances bounded ACKs, and observes snapshots using its exact historical response shape, while every protocol-2 mutation fails closed. No dependency was added.

Planned commit: `feat: enforce survival authority in d1` (this report is included in that commit).

## Research and implementation choice

- Reconfirmed in current Cloudflare D1 documentation that `batch()` executes prepared statements sequentially as one transaction and returns results in statement order.
- Reconfirmed that D1 prepared statements expose result rows/metadata, so conditional zero-row mutations must be inspected explicitly.
- Reconfirmed SQLite `RETURNING` reports the top-level mutation values and not later trigger rewrites. Combat therefore inserts the authoritative event first, lets migration `0007` apply both target damage and attacker receipt in the trigger transaction, and performs a final snapshot read after the trigger.
- Reused the existing D1, Miniflare, terrain, and combat-validation code. A Durable Object or networking dependency was not introduced.

Primary references:

- https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
- https://developers.cloudflare.com/d1/worker-api/prepared-statements/
- https://www.sqlite.org/lang_returning.html

## RED evidence

1. Before the harness migration, the transitional tree (v3 contracts/migration with the v2-era Worker helper) ran the existing Worker file at `5 pass / 37 fail`. The failures were the expected missing `lifeSeq`/v3-authority transition, not harness extraction defects.
2. Extracted Miniflare database creation, migrations, request builders, join/sync helpers, fake time, trust setup, and interleaving barrier into `tests/game/multiplayer-worker-harness.ts`. Unchanged join/endpoint/router smoke coverage then passed `3/3`.
3. Added authority and compatibility integration tests before production changes. The first focused run was `1 pass / 13 fail`; expected failures showed:
   - accepted combat events did not change health;
   - overkill and mutual-lethal races double-accepted;
   - self damage and respawn response fields were absent;
   - dead/stale-life world mutations still committed;
   - join used fixed `(48, 24, 48)` instead of terrain spawn;
   - protocol 2 returned protocol 3 and accepted mutations.
4. Added the terrain helper test before the helper. It first failed because `canonicalSpawn` was undefined, then passed after the minimal helper implementation.
5. Independent review found that an exact delayed respawn retry could restore a player from post-respawn damage back to full health. The added regression failed with health `10` instead of `7`; the respawn SQL was tightened so only the original dead-row transition restores health/cause, and the same retry now remains accepted without healing.

## GREEN implementation

### D1 authority

- Allocation derives spawn from the canonical room seed and resets all private life/action receipts only for a genuinely fresh slot; same-token reconnect preserves canonical life and receipts.
- Every ordinary protocol-3 pose, PvP, world, and combat mutation is gated by active lease, matching `life_seq`, and `health > 0`. Lease renewal and bounded world/combat ACK advancement remain available while dead or stale.
- World action insertion/materialization carries the request life predicate. Old-life events cannot be reported accepted merely because an older dedupe row exists.
- Self damage is one predicate-coupled `UPDATE ... RETURNING` mutation inside the request batch. It enforces exact next sequence, exact retry ownership, clamped SQL health, one lethal life increment, cause, and lethal PvP/trust reset. Zero-row results are classified as `DEAD`, `STALE_LIFE`, or `SEQUENCE` from the final canonical row.
- Respawn is one predicate-coupled `UPDATE ... RETURNING` mutation. It accepts only a dead matching life or the exact already-accepted retry, restores canonical spawn and health once, and preserves attack/damage/ACK high-water marks.
- Combat is event-first. One `INSERT ... SELECT ... RETURNING` statement checks both active leases, both life/health states, PvP/trust, frozen poses/state sequences, cooldown, action sequence, target life, and action-ID uniqueness. Migration `0007` then applies damage and attacker receipt in the same transaction. Acceptance is based only on the inserted event or the exact durable attacker receipt; a final post-trigger snapshot supplies response health.
- Atomic insert predicates serialize two-hit lethal, overkill, and mutual-lethal races without JavaScript read-modify-write health.

### Compatibility and shared spawn

- Added exported `canonicalSpawn(terrain, width, depth)` and reused it for Worker allocation, explicit respawn, combat recovery validation, and test harness expectations.
- Protocol-2 join/sync responses contain only v2 keys. Read-only sync renews and ACKs; supplied pose, PvP opt-in, world, or combat mutation fields return `LEGACY_MUTATION_DISABLED` without state changes.
- Existing pose trust, LOS, cooldown, world-edit, ACK, event-delivery, cleanup, and slot regressions remain covered.

## Verification evidence

Commands used the requested Node runtime on `PATH` and `./node_modules/.bin/tsx.cmd` (never `tsc`).

```powershell
$env:PATH='C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;' + $env:PATH
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-compatibility.test.ts
```

- RED: `1 pass / 13 fail` for expected missing authority behavior.
- GREEN: `14 pass / 0 fail`.

```powershell
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-worker.test.ts
```

- Final existing Worker regression: `42 pass / 0 fail`.

```powershell
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-compatibility.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts tests/game/world.test.ts
```

- Final combined authority/compatibility/contracts/migration/Worker/world run: `96 pass / 0 fail`.
- Final authority rerun after the respawn replay and concurrent-clock regressions: `11 pass / 0 fail`.

```powershell
.\node_modules\.bin\eslint.cmd worker/multiplayer.ts app/game/world/terrain.ts tests/game/multiplayer-worker-harness.ts tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-compatibility.test.ts tests/game/world.test.ts
git diff --check
```

- ESLint: exit `0`, no findings.
- Diff check: exit `0`.

## Files

- `worker/multiplayer.ts` — protocol branching, life-aware renewals/world predicates, SQL self damage/respawn, event-first combat, final snapshots, v2 shaping.
- `app/game/world/terrain.ts` — shared `canonicalSpawn` helper.
- `tests/game/multiplayer-worker-harness.ts` — extracted real Miniflare/D1 harness and protocol helpers.
- `tests/game/multiplayer-authority-worker.test.ts` — health, replay, lethal races, dead/stale gates, reconnect/reuse, self damage, respawn, and spawn coverage.
- `tests/game/multiplayer-compatibility.test.ts` — exact protocol-2 shapes, read/renew/ACK behavior, and fail-closed mutations.
- `tests/game/multiplayer-worker.test.ts` — harness adoption and canonical v3/trigger fixture updates while preserving prior regression intent.
- `tests/game/world.test.ts` — focused canonical spawn derivation test.

## Concurrency/replay/life-gate self-review

- No accepted combat path precedes target damage. Insert/trigger receipt order makes an accepted-without-damage claim unavailable.
- No final health is calculated in JavaScript; SQL reads and mutates the guarded canonical row.
- Every conditional mutation inspects returned rows; a successful D1 batch containing a zero-row statement is not treated as acceptance.
- Combat receipts bind action ID, attack sequence, attacker life, target ID, and target life and survive event TTL cleanup.
- Lethal transitions increment `life_seq` once; respawn does not increment it; delayed pre-death high-sequence sync cannot overwrite the respawn pose.
- Dead/stale requests can renew/ACK but cannot update pose, stance, world, combat, health, or respawn a different life.
- Fresh slot reuse clears life, health, causes, self-damage/respawn receipts, and all attack target receipts; same-token reconnect preserves them.
- Concurrent overkill and mutual-lethal tests share one fake-time scope per interleaving, so neither branch can restore the global clock while its peer request is still running.

## Remaining concerns / boundaries

- Stage 1 self-damage causes remain client-attested as specified; moving hazard simulation server-side is a later stage.
- Runtime/client adoption of `canonicalSpawn`, canonical health snapshots, queue behavior, overlay gating, and save semantics belongs to later tasks and is intentionally not implemented here.
- Protocol-2 mutation fields intentionally produce HTTP 400 rather than being silently ignored.

## Review fix wave: authority races and durable identity

The formal and targeted reviews produced six concrete findings. This fix wave remains inside Task 3: no client/runtime code and no dependency changes.

### Focused RED

The six Miniflare/D1 regressions were written before the schema or Worker fixes:

```powershell
$env:PATH='C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;' + $env:PATH
.\node_modules\.bin\tsx.cmd --test --test-name-pattern "review regression" tests/game/multiplayer-authority-worker.test.ts
```

- Result: `0 pass / 6 fail`.
- Exact failures: the post-TTL reconnect retry returned no accepted ID; the LOS race accepted through the newly committed blocker; one simultaneous identical combat retry was rejected; a lethal self-damage retry advanced `state_seq` from `2` to `999`; a conflicting same-ID self-damage payload was accepted; an old world-event ID was accepted after rebinding its request to the new life.

### Minimal fixes

- LOS now reads the relevant block cells and canonical maximum world revision in one D1 batch. The combat `INSERT ... SELECT` requires that revision to remain unchanged; any intervening world edit conservatively rejects the hit.
- Combat processing resolves an exact durable event or exact canonical attacker receipt before current PvP/pose readiness. Lookups use the canonical post-renewal attacker row, so simultaneous stale-pre-read retries both acknowledge the one inserted event without applying damage twice.
- Exact self-damage retries preserve `state_seq` and all canonical survival/pose/stance state. Only bounded ACKs, lease, and update time may advance.
- `world_events.life_seq` records creation life for new events. Acceptance/materialization now match player ID, token hash, and life; migrated legacy events use the safe nullable sentinel.
- Room slots persist the self-damage receipt's original life, amount, and cause. Exact retry predicates match the full payload, while slot reuse clears and same-token reconnect preserves those fields.
- Existing regressions were reconciled with the new durable semantics: an exact older combat event is acknowledged without new damage, while a world action owned by a replaced player is rejected even if the same token later occupies another slot.

### Focused GREEN and schema verification

```powershell
$env:PATH='C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;' + $env:PATH
.\node_modules\.bin\tsx.cmd --test --test-name-pattern "review regression" tests/game/multiplayer-authority-worker.test.ts
```

- Result: `6 pass / 0 fail`.

```powershell
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts
```

- Result: `21 pass / 0 fail`.
- This covers the Drizzle schema column contract, amended `0007` SQL, `0007_snapshot.json`, nullable legacy world-event life, and fresh/migrated NULL receipt fields.

```powershell
.\node_modules\.bin\drizzle-kit.cmd check
```

- Result: exit `0`, `Everything's fine`.

### Final regression gates

```powershell
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-compatibility.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts tests/game/world.test.ts
```

- Result: `101 pass / 0 fail`.

```powershell
.\node_modules\.bin\eslint.cmd worker/multiplayer.ts db/schema.ts tests/game/multiplayer-worker-harness.ts tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts
git diff --check
```

- ESLint: exit `0`, no errors or warnings.
- Diff check: exit `0`.

### Fix-wave self-review

- The LOS revision is captured in the same transaction as the cell read and compared in the damage-producing insert predicate.
- Durable combat event matching binds action ID lookup, attacker, target, fixed damage, attack sequence, attacker life, and target life; receipt matching binds the same client-owned identity fields.
- Neither durable event retry nor canonical receipt retry inserts another event or runs the damage trigger again.
- Self-damage exact retry matching binds action ID, damage sequence, original life, amount, and cause; conflicting sequential and barrier-controlled concurrent payloads produce exactly one acceptance.
- World-event dedupe/materialization binds event player, token, and creation life; legacy NULL life can never impersonate a current-life action.
- Allocation preserves all receipts only for the same token and clears them for actual slot reuse.

Independent re-review verdict: no findings in the six requested areas; Task quality `Approved`.

Fix-wave commit: `fix: close multiplayer authority races` (this report is included in that commit).

## Final review fix: bind durable combat receipts to the original attacker life

The final concurrency audit found that the post-TTL slot receipt compared an action against the attacker's current life instead of the life that originally produced the receipt. The focused Miniflare/D1 regression covers an attack in life 0, attacker death and respawn to life 1, combat-event TTL cleanup, same-token reconnect, a forged life-1 replay, and the exact raw life-0 retry.

### Focused RED and GREEN

```powershell
$env:PATH='C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;' + $env:PATH
.\node_modules\.bin\tsx.cmd --test --test-name-pattern "original attacker life" tests/game/multiplayer-authority-worker.test.ts
```

- RED: `0 pass / 1 fail`; the forged action and top-level life 1 replay was accepted after TTL cleanup and reconnect.
- GREEN: `1 pass / 0 fail`; the forged life-1 replay is rejected without damage, while the exact original life-0 receipt is acknowledged idempotently without applying damage again.

### Minimal fix

- `room_slots.last_attack_attacker_life_seq` is a nullable, nonnegative durable receipt field in the Drizzle schema, amended `0007` migration, and `0007_snapshot.json`.
- The authoritative combat trigger captures `NEW.attacker_life_seq` when it records the attack receipt.
- Same-token reconnect preserves the field; actual slot reuse clears it; every Worker slot projection includes it.
- Receipt matching compares the action life against the stored original attacker life instead of the slot's current life.
- Migration tests cover legacy/fresh NULL values, the nonnegative constraint, and nonlethal/lethal trigger values.

### Final verification

```powershell
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts
.\node_modules\.bin\tsx.cmd --test tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-compatibility.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts tests/game/world.test.ts
.\node_modules\.bin\drizzle-kit.cmd check
.\node_modules\.bin\eslint.cmd worker/multiplayer.ts db/schema.ts tests/game/multiplayer-worker-harness.ts tests/game/multiplayer-worker.test.ts tests/game/multiplayer-authority-worker.test.ts tests/game/multiplayer-contracts.test.ts tests/game/multiplayer-migration.test.ts
git diff --check
```

- Migration/contracts: `21 pass / 0 fail`.
- Full Task 3 regression: `102 pass / 0 fail`.
- Drizzle check: exit `0`, `Everything's fine`.
- Scoped ESLint: exit `0`, no errors or warnings.
- Diff check: exit `0` (line-ending notices only).

Controller package re-review: delegated after this commit.

Planned commit: `fix: bind combat receipts to attacker life`.
