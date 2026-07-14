import assert from "node:assert/strict";
import test from "node:test";
import {
  findPvpRayCandidate as findPvpRayCandidateWithFeet,
} from "../../app/game/multiplayer/combatTargeting";
import {
  MULTIPLAYER,
  type RemotePlayer,
} from "../../app/game/multiplayer/contracts";
import type { Vec3 } from "../../app/game/types";

const SELF_ID = "00000000-0000-4000-8000-000000000001";
const LOWER_ID = "00000000-0000-4000-8000-000000000002";
const HIGHER_ID = "00000000-0000-4000-8000-000000000003";
const SELF_FEET = { x: 0, y: 0, z: 0 };

function findPvpRayCandidate(
  players: readonly RemotePlayer[],
  selfId: string,
  origin: Vec3,
  direction: Vec3,
  occlusionDistance: number | null,
  selfFeet: Vec3 = SELF_FEET,
) {
  return findPvpRayCandidateWithFeet(
    players,
    selfId,
    origin,
    direction,
    occlusionDistance,
    selfFeet,
  );
}

function remotePlayer(
  id: string,
  x: number,
  y = 0,
  z = 0,
  pvpEnabled = true,
): RemotePlayer {
  return {
    id,
    slot: 2,
    name: "Explorer",
    color: "#ffffff",
    pose: { x, y, z, yaw: 0, pitch: 0 },
    stateSeq: 1,
    pvpEnabled,
    attackSeq: 0,
    hurtSeq: 0,
    updatedAtMs: 1,
  };
}

function assertNear(actual: number, expected: number, epsilon = 1e-10): void {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

test("selects the nearest opted-in remote capsule with a normalized ray", () => {
  const candidate = findPvpRayCandidate(
    [remotePlayer(HIGHER_ID, 3), remotePlayer(LOWER_ID, 2)],
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: 10, y: 0, z: 0 },
    10,
  );

  assert.equal(candidate?.playerId, LOWER_ID);
  assertNear(candidate?.distance ?? Number.NaN, 1.58);
});

test("breaks equal-distance player ties by id regardless of input order", () => {
  const origin = { x: 0, y: 0.9, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };
  const higher = remotePlayer(HIGHER_ID, 2);
  const lower = remotePlayer(LOWER_ID, 2);

  assert.equal(
    findPvpRayCandidate([higher, lower], SELF_ID, origin, direction, 10)?.playerId,
    LOWER_ID,
  );
  assert.equal(
    findPvpRayCandidate([lower, higher], SELF_ID, origin, direction, 10)?.playerId,
    LOWER_ID,
  );
});

test("returns a fresh candidate value on every selection", () => {
  const players = [remotePlayer(LOWER_ID, 2)];
  const first = findPvpRayCandidate(
    players,
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );
  assert.ok(first);
  first.playerId = HIGHER_ID;
  first.distance = 99;

  const second = findPvpRayCandidate(
    players,
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );
  assert.notStrictEqual(second, first);
  assert.equal(second?.playerId, LOWER_ID);
  assertNear(second?.distance ?? Number.NaN, 1.58);
});

test("intersects the cylindrical body and spherical end caps instead of a box or single sphere", () => {
  const player = remotePlayer(LOWER_ID, 3);
  const body = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );
  const upperCap = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 0, y: 1.65, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );
  const lowerCap = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 0, y: 0.15, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );

  assertNear(body?.distance ?? Number.NaN, 2.58);
  const capDistance = 3 - Math.sqrt(0.42 ** 2 - 0.27 ** 2);
  assertNear(upperCap?.distance ?? Number.NaN, capDistance);
  assertNear(lowerCap?.distance ?? Number.NaN, capDistance);
});

test("handles vertical rays and origins inside the capsule", () => {
  const player = remotePlayer(LOWER_ID, 3);
  const downward = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 3, y: 3, z: 0 },
    { x: 0, y: -8, z: 0 },
    10,
  );
  const outsideVertical = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 3.421, y: 3, z: 0 },
    { x: 0, y: -1, z: 0 },
    10,
  );
  const inside = findPvpRayCandidate(
    [player],
    SELF_ID,
    { x: 3, y: 0.9, z: 0 },
    { x: 0, y: 1, z: 0 },
    10,
  );

  assertNear(downward?.distance ?? Number.NaN, 1.2);
  assert.equal(outsideVertical, null);
  assert.deepEqual(inside, { playerId: LOWER_ID, distance: 0 });
});

test("ignores self, non-opted, behind-ray, and non-finite remote players", () => {
  const invalid = remotePlayer("00000000-0000-4000-8000-000000000004", 1);
  invalid.pose.x = Number.NaN;
  const candidate = findPvpRayCandidate(
    [
      remotePlayer(SELF_ID, 1),
      remotePlayer("00000000-0000-4000-8000-000000000005", 1.2, 0, 0, false),
      remotePlayer("00000000-0000-4000-8000-000000000006", -1),
      invalid,
      remotePlayer(LOWER_ID, 2),
    ],
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: 1, y: 0, z: 0 },
    10,
  );

  assert.equal(candidate?.playerId, LOWER_ID);
});

test("uses feet-to-feet range while preserving capsule-hit distance", () => {
  const atBoundary = remotePlayer(LOWER_ID, MULTIPLAYER.combatRange);
  const beyondBoundary = remotePlayer(HIGHER_ID, MULTIPLAYER.combatRange + 0.000_001);
  const origin = { x: 0, y: 0.9, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };

  const boundary = findPvpRayCandidate([atBoundary], SELF_ID, origin, direction, 10);
  assert.equal(boundary?.playerId, LOWER_ID);
  assertNear(boundary?.distance ?? Number.NaN, MULTIPLAYER.combatRange - 0.42);
  assert.equal(
    findPvpRayCandidate([beyondBoundary], SELF_ID, origin, direction, 10),
    null,
  );
});

test("matches the Worker's full 3D feet range across vertical separation", () => {
  const horizontal = MULTIPLAYER.combatRange * 0.6;
  const vertical = MULTIPLAYER.combatRange * 0.8;
  const origin = { x: 0, y: 1.62, z: 0 };
  const exact = remotePlayer(LOWER_ID, horizontal, vertical);
  const beyond = remotePlayer(HIGHER_ID, horizontal, vertical + 0.000_001);
  const directionTo = (player: RemotePlayer): Vec3 => ({
    x: player.pose.x - origin.x,
    y: player.pose.y + 0.9 - origin.y,
    z: player.pose.z - origin.z,
  });

  const exactCandidate = findPvpRayCandidate(
    [exact],
    SELF_ID,
    origin,
    directionTo(exact),
    10,
  );
  assert.equal(exactCandidate?.playerId, LOWER_ID);
  assert.ok((exactCandidate?.distance ?? Number.POSITIVE_INFINITY) < MULTIPLAYER.combatRange);
  assert.equal(
    findPvpRayCandidate([beyond], SELF_ID, origin, directionTo(beyond), 10),
    null,
  );
});

test("lets tied or nearer occlusion block and selects only when the player is strictly nearer", () => {
  const player = remotePlayer(LOWER_ID, 3);
  const origin = { x: 0, y: 0.9, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };

  assert.equal(findPvpRayCandidate([player], SELF_ID, origin, direction, 2.5), null);
  assert.equal(findPvpRayCandidate([player], SELF_ID, origin, direction, 2.58), null);
  assert.equal(findPvpRayCandidate([player], SELF_ID, origin, direction, Number.NaN), null);
  assert.equal(
    findPvpRayCandidate(
      [player],
      SELF_ID,
      origin,
      direction,
      undefined as unknown as number,
    ),
    null,
  );
  assert.equal(
    findPvpRayCandidate(
      [player],
      SELF_ID,
      origin,
      direction,
      "far" as unknown as number,
    ),
    null,
  );
  assert.equal(
    findPvpRayCandidate([player], SELF_ID, origin, direction, 2.581)?.playerId,
    LOWER_ID,
  );
  assert.equal(
    findPvpRayCandidate([player], SELF_ID, origin, direction, Number.POSITIVE_INFINITY)?.playerId,
    LOWER_ID,
  );
});

test("rejects non-finite and zero-length ray vectors", () => {
  const players = [remotePlayer(LOWER_ID, 2)];
  const origin = { x: 0, y: 0.9, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };

  assert.equal(
    findPvpRayCandidate(players, SELF_ID, { ...origin, x: Number.NaN }, direction, 10),
    null,
  );
  assert.equal(
    findPvpRayCandidate(players, SELF_ID, origin, { ...direction, z: Number.POSITIVE_INFINITY }, 10),
    null,
  );
  assert.equal(
    findPvpRayCandidate(players, SELF_ID, origin, { x: 0, y: 0, z: 0 }, 10),
    null,
  );
  assert.equal(
    findPvpRayCandidate(
      players,
      SELF_ID,
      null as unknown as { x: number; y: number; z: number },
      direction,
      10,
    ),
    null,
  );
  assert.equal(
    findPvpRayCandidate(
      players,
      SELF_ID,
      origin,
      direction,
      10,
      { x: Number.NaN, y: 0, z: 0 },
    ),
    null,
  );
  assert.equal(
    findPvpRayCandidate(
      [remotePlayer(LOWER_ID, -Number.MAX_VALUE)],
      SELF_ID,
      origin,
      { x: -1, y: 0, z: 0 },
      10,
      { x: Number.MAX_VALUE, y: 0, z: 0 },
    ),
    null,
  );
});

test("normalizes finite direction components without overflowing", () => {
  const candidate = findPvpRayCandidate(
    [remotePlayer(LOWER_ID, 2, 0, 2)],
    SELF_ID,
    { x: 0, y: 0.9, z: 0 },
    { x: Number.MAX_VALUE, y: 0, z: Number.MAX_VALUE },
    10,
  );

  assert.equal(candidate?.playerId, LOWER_ID);
  assertNear(candidate?.distance ?? Number.NaN, 2 * Math.SQRT2 - 0.42);
});
