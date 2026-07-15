# MOSS & STONE Development Roadmap

## Product direction

MOSS & STONE remains an original, browser-first voxel survival game rather than a copy of Minecraft assets, names, sounds, textures, or code. The public Sites project stays a single always-joinable room capped at ten players.

The order below prioritizes integrity before content: shared rules must be reliable before more systems depend on them.

## Stage 1 — Canonical survival life state

Move multiplayer health, PvP death, life epochs, and respawn authority into D1. Environmental damage is submitted as a self-only intent and finalized by the server; its cause remains client-attested until the corresponding hazard is simulated by the server. Bind pose, world edits, PvP actions, and respawn to the life epoch captured when each action is created. Preserve protocol-2 lease/ACK/read-only world observation while disabling all protocol-2 mutations.

Done when concurrent lethal attacks, retry after lost responses, event cleanup, reconnect, stale pre-death requests, and duplicate respawn cannot corrupt health or create a second death.

## Stage 2 — Shared Gloams and authoritative hazard damage

Store deterministic Gloam identities, positions, health, target, and attack windups as shared room state. Elect one short-lived D1 simulation lease holder so only one request advances a bounded monster tick. Validate monster hits from canonical state and convert the current client-attested `danger` damage into server-produced damage.

If Sites later exposes Durable Object bindings, re-evaluate a room Durable Object with hibernating WebSockets before implementing the tick lease. Do not add a separately hosted server without explicit user authorization.

Done when two clients see the same Gloam state and damage, reconnect does not resurrect a killed Gloam, and no client can directly choose a victim or damage amount.

## Stage 3 — Scalable world persistence and recovery

Replace the single 4,096-row room ceiling with bounded spatial chunks and compact chunk checkpoints. Keep a monotonic event tail for live updates, add recovery-safe compaction, indexes, rate limits, and an operator-readable backup/export path. Add spawn protection and per-player edit budgets before raising the world limit.

Done when compaction under concurrent edits preserves the newest block, a fresh client can load nearby chunks without downloading the whole world, and a recovery test reconstructs the exact canonical world.

## Stage 4 — Survival progression

Add generated caves and ore distribution, a furnace/smelting loop, equipment slots, armor/tool tiers, recipes with one source of truth, more original creatures, and loot progression. Every content system gets deterministic unit tests and remains keyboard, mouse, and touch usable.

Done when a new player can complete a coherent gather → craft → explore → fight → upgrade loop without invalid recipes or missing resources.

## Stage 5 — Multiplayer experience

Add nearby-player status, death/respawn feedback, reconnect explanations, latency indicators, non-invasive combat feedback, and a compact help panel. Keep the no-code global-room entry flow and the ten-player cap.

Done when a first-time player can understand connection, PvP consent, death, and recovery without external instructions.

## Stage 6 — Performance and operations

Profile chunk meshing, draw calls, creature updates, polling payloads, D1 query duration, and error rates. Add budgets for frame time, response size, and database work. Use current Sites/D1 observability before changing architecture.

Done when the full ten-player target has measured headroom and each public deployment has automated regression, browser smoke, migration, and rollback evidence.

## Permanent release gates

- Original assets and identity only.
- Focused RED test before every behavior change.
- Full game, rendered HTML, lint, production build, migration, and `git diff --check` pass.
- Independent specification and quality review for security- or concurrency-sensitive work.
- Deploy the exact verified commit to the existing Sites project and verify the public URL.
- State remaining trust boundaries honestly; never label client-attested PvE causes as anti-cheat authority.
