import assert from "node:assert/strict";
import test from "node:test";
import { Group, Light, Mesh, Scene } from "three";
import { MULTIPLAYER, type RemotePlayer } from "../../app/game/multiplayer/contracts";
import { RemotePlayersRenderer } from "../../app/game/multiplayer/RemotePlayersRenderer";

type RemoteOverrides = Partial<Omit<RemotePlayer, "pose">> & {
  pose?: Partial<RemotePlayer["pose"]>;
};

function remotePlayer(id: string, slot: number, x: number, overrides: RemoteOverrides = {}): RemotePlayer {
  const { pose, ...metadata } = overrides;
  return {
    id,
    slot,
    name: `Explorer ${slot}`,
    color: "#d8a657",
    pose: {
      x,
      y: 4,
      z: 6,
      yaw: 0,
      pitch: 0,
      ...pose,
    },
    stateSeq: 1,
    pvpEnabled: false,
    attackSeq: 0,
    hurtSeq: 0,
    updatedAtMs: 1,
    ...metadata,
  };
}

function remoteRoot(scene: Scene): Group {
  return scene.getObjectByName("remote-players") as Group;
}

function remoteGroup(scene: Scene, id: string): Group {
  return remoteRoot(scene).getObjectByName(`remote-player-${id}`) as Group;
}

function namedGroup(root: Group, name: string): Group {
  const group = root.getObjectByName(name);
  assert.ok(group instanceof Group, `${name} group is missing`);
  return group;
}

function namedMesh(root: Group, name: string): Mesh {
  const mesh = root.getObjectByName(name);
  assert.ok(mesh instanceof Mesh, `${name} mesh is missing`);
  return mesh;
}

test("remote snapshots expose cloned metadata at the current interpolated pose", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([
    remotePlayer("self", 1, 2),
    remotePlayer("remote", 2, 0, { name: "Before" }),
  ], "self", 0);
  renderer.render(0);

  renderer.update([
    remotePlayer("remote", 2, 10, {
      name: "After",
      stateSeq: 2,
      pvpEnabled: false,
      attackSeq: 7,
      hurtSeq: 3,
      updatedAtMs: 1_000,
      pose: { yaw: Math.PI / 2, pitch: 0.25 },
    }),
  ], "self", 1_000);

  assert.equal(renderer.snapshots(1_000 - MULTIPLAYER.syncMs)[0]?.pose.x, 0);
  const halfway = renderer.snapshots(1_000 + MULTIPLAYER.syncMs / 2);
  assert.equal(halfway.length, 1);
  assert.equal(halfway[0]?.name, "After");
  assert.equal(halfway[0]?.pvpEnabled, false);
  assert.equal(halfway[0]?.attackSeq, 7);
  assert.equal(halfway[0]?.hurtSeq, 3);
  assert.equal(halfway[0]?.pose.x, 5);
  assert.ok(Math.abs((halfway[0]?.pose.yaw ?? 0) - Math.PI / 4) < 1e-12);
  assert.equal(halfway[0]?.pose.pitch, 0.125);
  assert.equal(renderer.snapshots(1_000 + MULTIPLAYER.syncMs * 2)[0]?.pose.x, 10);

  halfway[0]!.pose.x = 99;
  halfway[0]!.name = "Mutated";
  const fresh = renderer.snapshots(1_000 + MULTIPLAYER.syncMs / 2)[0];
  assert.equal(fresh?.pose.x, 10);
  assert.equal(fresh?.name, "After");
});

test("opted-in remote render and targeting snapshots use the latest authoritative pose", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([
    remotePlayer("remote", 2, 0, {
      pvpEnabled: true,
      pose: { yaw: 0, pitch: 0 },
    }),
  ], null, 0);
  renderer.render(0);

  renderer.update([
    remotePlayer("remote", 2, 10, {
      stateSeq: 2,
      pvpEnabled: true,
      pose: { y: 7, z: 8, yaw: Math.PI / 2, pitch: 0.25 },
      updatedAtMs: 1_000,
    }),
  ], null, 1_000);
  renderer.render(1_000);

  const rendered = remoteGroup(scene, "remote");
  assert.deepEqual(rendered.position.toArray(), [10, 7, 8]);
  assert.ok(Math.abs(rendered.rotation.y - Math.PI / 2) < 1e-12);

  const snapshot = renderer.snapshots(1_000)[0];
  assert.deepEqual(snapshot?.pose, {
    x: 10,
    y: 7,
    z: 8,
    yaw: Math.PI / 2,
    pitch: 0.25,
  });
  assert.equal(snapshot?.stateSeq, 2);
  assert.equal(snapshot?.pvpEnabled, true);
});

test("rewound and non-finite updates preserve the newest interpolation floor", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([remotePlayer("remote", 2, 0)], null, 0);
  renderer.render(0);

  renderer.update([
    remotePlayer("remote", 2, 10, {
      stateSeq: 2,
      pose: { yaw: Math.PI / 2 },
    }),
  ], null, 1_000);
  renderer.update([
    remotePlayer("remote", 2, 20, {
      stateSeq: 3,
      pose: { yaw: Math.PI },
    }),
  ], null, 500);
  renderer.update([
    remotePlayer("remote", 2, 30, {
      stateSeq: 4,
      pose: { yaw: -Math.PI / 2 },
    }),
  ], null, Number.NaN);

  const atNewestFloor = renderer.snapshots(1_000)[0];
  assert.equal(atNewestFloor?.stateSeq, 4);
  assert.equal(atNewestFloor?.pose.x, 0);
  assert.ok(Math.abs(atNewestFloor?.pose.yaw ?? Number.NaN) < 1e-12);
  const settled = renderer.snapshots(1_000 + MULTIPLAYER.syncMs)[0];
  assert.equal(settled?.pose.x, 30);
  assert.ok(Math.abs((settled?.pose.yaw ?? 0) + Math.PI / 2) < 1e-12);
});

test("rewound render and targeting snapshots never move an explorer backward", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([remotePlayer("remote", 2, 0)], null, 0);
  renderer.render(0);
  renderer.update([
    remotePlayer("remote", 2, 10, {
      stateSeq: 2,
      pose: { yaw: Math.PI / 2 },
    }),
  ], null, 1_000);
  renderer.render(1_000 + MULTIPLAYER.syncMs / 2);

  const remote = remoteGroup(scene, "remote");
  assert.equal(remote.position.x, 5);
  assert.ok(Math.abs(remote.rotation.y - Math.PI / 4) < 1e-12);

  renderer.render(1_200);
  assert.equal(remote.position.x, 5);
  assert.ok(Math.abs(remote.rotation.y - Math.PI / 4) < 1e-12);
  assert.equal(renderer.snapshots(1_200)[0]?.pose.x, 5);
  assert.ok(Math.abs((renderer.snapshots(1_200)[0]?.pose.yaw ?? 0) - Math.PI / 4) < 1e-12);

  renderer.render(Number.NaN);
  assert.equal(remote.position.x, 5);
  assert.ok(Math.abs(remote.rotation.y - Math.PI / 4) < 1e-12);
  assert.equal(renderer.snapshots(Number.NaN)[0]?.pose.x, 5);

  assert.equal(renderer.snapshots(1_000 + MULTIPLAYER.syncMs)[0]?.pose.x, 10);
  assert.equal(renderer.snapshots(1_200)[0]?.pose.x, 10);
});

test("remote yaw interpolation crosses the pi boundary by the shortest turn", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([
    remotePlayer("remote", 2, 0, { pose: { yaw: Math.PI - 0.1 } }),
  ], null, 0);
  renderer.render(0);

  renderer.update([
    remotePlayer("remote", 2, 0, { pose: { yaw: -Math.PI + 0.1 } }),
  ], null, 1_000);
  renderer.render(1_000 + MULTIPLAYER.syncMs / 2);

  assert.ok(Math.abs(Math.abs(remoteGroup(scene, "remote").rotation.y) - Math.PI) < 1e-12);
});

test("remote explorers animate only later combat sequences and guard non-monotonic frames", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([
    remotePlayer("remote", 2, 0, { attackSeq: 9, hurtSeq: 4 }),
  ], null, 0);
  renderer.render(0);
  renderer.render(100);

  const remote = remoteGroup(scene, "remote");
  const model = namedGroup(remote, "explorer-model");
  const rightArm = namedGroup(model, "explorer-right-arm");
  const leftLeg = namedGroup(model, "explorer-left-leg");
  const hurtGlow = namedMesh(model, "explorer-hurt-glow");
  const duelRing = namedMesh(model, "explorer-duel-ring");
  assert.ok(
    Math.abs(rightArm.rotation.x) < 1e-12,
    "initial attackSeq must be treated as a baseline",
  );
  assert.equal(hurtGlow.visible, false, "initial hurtSeq must be treated as a baseline");
  assert.equal(duelRing.visible, false);

  renderer.update([
    remotePlayer("remote", 2, 0, {
      stateSeq: 2,
      pvpEnabled: true,
      attackSeq: 10,
      hurtSeq: 5,
    }),
  ], null, 100);
  renderer.render(100);
  renderer.render(150);
  assert.ok(rightArm.rotation.x < -0.1);
  assert.equal(hurtGlow.visible, true);
  assert.equal(duelRing.visible, true);

  renderer.render(500);
  renderer.update([
    remotePlayer("remote", 2, 3, {
      stateSeq: 3,
      pvpEnabled: true,
      attackSeq: 10,
      hurtSeq: 5,
    }),
  ], null, 500);
  renderer.render(1_125);
  assert.notEqual(leftLeg.rotation.x, 0, "interpolated horizontal movement must drive walking");

  const walkBeforeRewind = leftLeg.rotation.x;
  renderer.render(1_000);
  assert.equal(leftLeg.rotation.x, walkBeforeRewind, "a rewound frame must not advance or reset animation");
});

test("remote renderer omits self, caps peers at nine, shares primitives, and creates no lights", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  const players = Array.from({ length: 12 }, (_, index) =>
    remotePlayer(index === 0 ? "self" : `remote-${index}`, index + 1, index));

  renderer.update(players, "self", 0);
  renderer.render(0);

  const root = remoteRoot(scene);
  assert.equal(root.children.length, MULTIPLAYER.maxPlayers - 1);
  const boxGeometries = new Set<Mesh["geometry"]>();
  const ringGeometries = new Set<Mesh["geometry"]>();
  const skinMaterials = new Set<Exclude<Mesh["material"], Mesh["material"][]>>();
  for (const remote of root.children) {
    assert.ok(remote.getObjectByName("explorer-head"));
    assert.ok(remote.getObjectByName("explorer-left-arm"));
    assert.ok(remote.getObjectByName("explorer-right-leg"));
    assert.ok(remote.getObjectByName("explorer-backpack"));
    const head = namedMesh(remote as Group, "explorer-head-shape");
    const torso = namedMesh(remote as Group, "explorer-torso");
    const ring = namedMesh(remote as Group, "explorer-duel-ring");
    boxGeometries.add(head.geometry);
    boxGeometries.add(torso.geometry);
    ringGeometries.add(ring.geometry);
    if (!Array.isArray(head.material)) skinMaterials.add(head.material);
  }
  assert.equal(boxGeometries.size, 1);
  assert.equal(ringGeometries.size, 1);
  assert.equal(skinMaterials.size, 1);

  let lights = 0;
  scene.traverse((object) => {
    if (object instanceof Light) lights += 1;
  });
  assert.equal(lights, 0);
});

test("removing peers preserves shared assets and renderer teardown disposes the factory once", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([
    remotePlayer("one", 1, 1),
    remotePlayer("two", 2, 2),
  ], null, 0);
  renderer.render(0);

  const geometries = new Set<Mesh["geometry"]>();
  const materials = new Set<Exclude<Mesh["material"], Mesh["material"][]>>();
  remoteRoot(scene).traverse((object) => {
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    if (!Array.isArray(object.material)) materials.add(object.material);
  });
  const disposedGeometries = new Map([...geometries].map((geometry) => [geometry, 0]));
  const disposedMaterials = new Map([...materials].map((material) => [material, 0]));
  for (const geometry of geometries) {
    geometry.addEventListener("dispose", () => {
      disposedGeometries.set(geometry, disposedGeometries.get(geometry)! + 1);
    });
  }
  for (const material of materials) {
    material.addEventListener("dispose", () => {
      disposedMaterials.set(material, disposedMaterials.get(material)! + 1);
    });
  }

  renderer.update([], null, 100);
  assert.equal(remoteRoot(scene).children.length, 0);
  assert.ok([...disposedGeometries.values()].every((count) => count === 0));
  assert.ok([...disposedMaterials.values()].every((count) => count === 0));
  assert.deepEqual(renderer.snapshots(100), []);

  renderer.dispose();
  renderer.dispose();
  assert.equal(scene.children.length, 0);
  assert.ok([...disposedGeometries.values()].every((count) => count === 1));
  assert.ok([...disposedMaterials.values()].every((count) => count === 1));
});
