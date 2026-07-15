# Server-Authoritative Survival Life Design

## Goal

Make shared-room health, death, and respawn durable and server-finalized without adding a separately hosted server or a runtime dependency. A client that ignores a PvP event, edits IndexedDB, disconnects past event cleanup, or retries a stale request must not keep or restore canonical health.

This release also routes fall, void, starvation, and local Gloam damage through self-only server intents. Those intents prevent replay and prevent one player from damaging another, but their causes are client-attested until Stage 2 moves each hazard simulation to the server.

## Research and architecture decision

### A. Existing D1 prepared statements and transactions — selected

At ten players and one sync per 1.25 seconds, the room produces roughly eight normal requests per second. D1 serializes work for one database, and `batch()` executes prepared statements sequentially as one transaction. The current project already deploys a D1 binding through Sites, so this option has the smallest operational surface and preserves the public URL.

All authority mutations use bound prepared statements. No JavaScript read-modify-write decides final health. Conditional zero-row results are inspected because a zero-row statement does not fail a D1 batch.

### B. Durable Object and hibernating WebSockets — deferred

A room Durable Object would be the stronger long-term coordinator for high-frequency shared creature state. Cloudflare requires a Durable Object namespace binding and migration, while the current Sites hosting contract exposes D1/R2 bindings only. Adding a separate Worker would violate the requirement that Sites contain the whole deployment. Re-evaluate this option only if Sites exposes the binding.

### C. Colyseus or another networking server — rejected for this stage

Colyseus is a maintained MIT Node server framework, but it requires a separate Node/WebSocket deployment and still does not implement this game's validation, replay, life-epoch, death, or respawn rules. PartyServer is the better Durable Object helper if option B becomes available, but it still requires an unsupported binding and does not supply game authority. No dependency is added.

Primary references:

- D1 batch transactions: https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
- D1 prepared statements: https://developers.cloudflare.com/d1/worker-api/prepared-statements/
- D1 limits and single-threaded database behavior: https://developers.cloudflare.com/d1/platform/limits/
- Durable Objects: https://developers.cloudflare.com/durable-objects/
- Hibernating WebSockets: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- SQLite trigger and `RETURNING` behavior: https://www.sqlite.org/lang_returning.html#limitations_and_caveats

## Canonical state

Migration `0007` extends `room_slots` with:

- `health INTEGER NOT NULL DEFAULT 10 CHECK (health BETWEEN 0 AND 10)`
- `life_seq INTEGER NOT NULL DEFAULT 0`: increments exactly once when an alive life becomes dead; the dead state and its following respawn share this value.
- `death_cause TEXT`: `fall | void | exhaustion | danger | pvp`, or null while alive.
- `self_damage_seq INTEGER NOT NULL DEFAULT 0`
- `last_self_damage_action_id TEXT`
- `last_respawn_action_id TEXT`
- `last_attack_target_player_id TEXT`
- `last_attack_target_life_seq INTEGER`

`combat_events` gains:

- `attack_seq`
- `attacker_life_seq`
- `target_life_seq`
- `health_before`
- `health_after`

New rows contain all five values. Legacy rows receive safe zero defaults and are not replayed into health.

An updated `AFTER INSERT` combat trigger performs two updates in the event transaction:

1. Apply `health_after` to the exact target player only when its `life_seq` and `health` still equal the values selected into the event. On a lethal hit, also increment `life_seq`, set `death_cause = 'pvp'`, disable PvP, clear combat pose trust, zero vertical combat velocity, and increment `hurt_seq` once.
2. Advance the exact attacker's attack high-water and store the action, target, target life, and timestamp only when its attack and life sequence still match the event.

The event insertion itself requires both leases active, both players alive, both PvP stances enabled, both poses trusted, the caller's expected life, the target's expected life, range/aim/line-of-sight/cooldown validity, and the next exact attack sequence. D1 serial ordering therefore gives these outcomes:

- Two hits at health four may both commit; the second creates the one lethal transition.
- Two hits at health two cannot both commit; the later insert sees a changed target life/health and is rejected.
- In simultaneous mutual lethal attacks, the first serialized transaction kills the other actor; the killed actor's transaction can no longer satisfy its alive/life predicate.
- A durable attacker high-water is an accepted-action receipt after the event TTL expires. The receipt is valid only for the same action ID, attack sequence, target ID, and target life.

## Protocol 3

Protocol 3 is the canonical client protocol. Protocol 2 is parsed separately for an old loaded tab: its response key sets remain unchanged, world synchronization continues, and PvP is forced off. Protocol 2 can neither submit nor receive authoritative combat.

```ts
type DeathCause = "fall" | "void" | "exhaustion" | "danger" | "pvp";

type RemotePlayerV3 = RemotePlayerV2 & {
  health: number;
  lifeSeq: number;
  deathCause: DeathCause | null;
  selfDamageSeq: number;
};

type CombatActionV3 = {
  actionId: string;
  targetPlayerId: string;
  targetLifeSeq: number;
  attackSeq: number;
};

type SelfDamageAction = {
  actionId: string;
  damageSeq: number;
  damage: number; // safe integer 1..10
  cause: Exclude<DeathCause, "pvp">;
};

type RespawnAction = {
  actionId: string;
  lifeSeq: number;
};

type SyncRequestV3 = {
  protocol: 3;
  seq: number;
  lifeSeq: number;
  ackRevision: number;
  combatAckRevision: number;
  pvpEnabled: boolean;
  pose?: PlayerPose;
  actions?: WorldAction[];
  combatActions?: CombatActionV3[];
  selfDamageActions?: SelfDamageAction[];
  respawn?: RespawnAction;
};
```

The response adds accepted/rejected self-damage results and an accepted/rejected respawn result. Combat events expose `targetLifeSeq` and `healthAfter`; they exist for ACK and presentation, never for client-side health subtraction.

Strict parsing rules:

- `lifeSeq` and every action sequence are non-negative safe integers.
- One self-damage action and one combat action are allowed per request.
- A respawn request is exclusive: it cannot bundle a pose, PvP opt-in, world edit, combat action, or self-damage action, and must send `pvpEnabled: false`.
- Clients cannot submit `health`, `deathCause`, `healthAfter`, or any target damage amount.
- All non-respawn mutations require top-level `lifeSeq` to equal the canonical row and `health > 0`. Lease renewal and bounded ACK advancement remain available while dead.

## Self damage and respawn

Self damage uses one conditional `UPDATE ... RETURNING` statement. It requires the current token, lease, alive health, matching top-level life, and `damageSeq === self_damage_seq + 1`. It clamps health to zero, stores the action high-water, and performs the same one-time lethal transition as PvP. An exact retry of the current action ID and sequence returns the original accepted result without applying damage again. Old and future-gap sequences are rejected.

Respawn uses an action ID and expected dead `lifeSeq`. It is accepted only when health is zero. The transaction restores health ten, clears death cause, moves to the canonical generated spawn, zeros motion, clears PvP and combat pose trust, and raises `state_seq` to at least the request sequence. It does not reset attack, damage, combat-delivery, or world ACK high-water marks. An exact retry matching `last_respawn_action_id` is accepted without another transition.

Because every ordinary request carries a life epoch, a delayed pre-death request cannot overwrite the respawn pose or act in the new life even if it carries a large state sequence.

## Client and runtime

`MultiplayerClient` owns the canonical self life snapshot plus one retry-stable self-damage action and one retry-stable respawn action. It adds the current self life to ordinary requests and the selected target life to combat actions. A fetch failure, adapter failure, or rejoin keeps the exact action ID and sequence. It clears an action only after a strictly parsed response is successfully delivered to the runtime.

`RuntimeCore` has two modes:

- Offline: existing local damage, death, immediate reset, and resume behavior remains unchanged.
- Shared room: local fall/void/starvation/Gloam calculations enqueue self damage. The displayed health is reconciled from the server self row. Combat events advance ACK and effects but do not subtract health.

When a new canonical `lifeSeq` arrives with health zero, the runtime performs the inventory penalty, pending-action rollback, death effect, and death message exactly once. It remains dead and does not move/reset locally. A confirmed respawn self row restores survival health, hunger, canonical pose, simulation, and camera once.

The optional save field below prevents a reload from applying the inventory penalty twice for a death already handled by this local identity:

```ts
multiplayerLife?: {
  playerId: string;
  appliedLifeSeq: number;
};
```

Legacy saves still parse. Saved health is used only before connection/offline; the server self row wins after a shared-room join. Inventory remains local and therefore cannot be made anti-cheat authoritative in this stage.

The dead overlay's continue action queues respawn instead of calling local `resume()`. Pointer lock and playing state return only after the server confirms the canonical alive snapshot.

## Failure behavior and compatibility

- If D1 or sync is unavailable, the shared client keeps the last canonical health and queues retry-stable intents; it does not invent a heal or respawn.
- A malformed protocol-3 response is rejected before any snapshot mutation or ACK advance.
- Same-token reconnect preserves health, death, life, and action high-water marks. A different token reusing an expired slot starts alive at full health with all private action receipts reset.
- Migration initializes legacy slots to full health, clears PvP/trust, preserves tokens, IDs, poses, world state, and replay high-water marks, and does not apply historical combat events.
- Protocol-2 tabs receive the exact v2 shape and cannot opt into PvP. The next normal reload upgrades them to v3.

## Verification

Use the real Miniflare D1 path already used by the Worker suite. Required concurrency tests include exact retry, post-TTL retry, two-hit lethal, overkill race, mutual lethal, dead actor/target rejection, disconnect through cleanup, idempotent respawn, stale pre-death pose/world/combat rejection, old-life attack rejection, slot reuse, and migration from 0000–0006.

Client/runtime tests prove canonical snapshot reconciliation, feedback-only combat events, retry-stable queues, one inventory penalty per life, dead overlay gating, legacy save compatibility, and unchanged offline survival. Full release verification and public Sites deployment follow the permanent roadmap gates.
