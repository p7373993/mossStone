import assert from "node:assert/strict";
import test from "node:test";
import { Group, Light, Mesh, Scene } from "three";
import { MULTIPLAYER, type RemotePlayer } from "../../app/game/multiplayer/contracts";
import { RemotePlayersRenderer } from "../../app/game/multiplayer/RemotePlayersRenderer";

function remotePlayer(id: string, slot: number, x: number, yaw = 0): RemotePlayer {
  return {
    id,
    slot,
    name: `Explorer ${slot}`,
    color: "#d8a657",
    pose: { x, y: 4, z: 6, yaw, pitch: 0 },
    stateSeq: 1,
    updatedAtMs: 1,
  };
}

test("remote player interpolation clamps at both poses instead of extrapolating", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([remotePlayer("self", 1, 2), remotePlayer("remote", 2, 0)], "self", 0);
  renderer.render(0);
  const root = scene.children[0] as Group;
  const remote = root.children[0] as Group;
  assert.equal(remote.position.x, 0);

  renderer.update([remotePlayer("remote", 2, 10, Math.PI / 2)], "self", 1_000);
  renderer.render(1_000 - MULTIPLAYER.syncMs);
  assert.equal(remote.position.x, 0);
  renderer.render(1_000 + MULTIPLAYER.syncMs / 2);
  assert.equal(remote.position.x, 5);
  assert.ok(Math.abs(remote.rotation.y - Math.PI / 4) < 1e-12);
  renderer.render(1_000 + MULTIPLAYER.syncMs * 2);
  assert.equal(remote.position.x, 10);
  renderer.render(1_000 + MULTIPLAYER.syncMs * 8);
  assert.equal(remote.position.x, 10);
});

test("remote yaw interpolation crosses the pi boundary by the shortest turn", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([remotePlayer("remote", 2, 0, Math.PI - 0.1)], null, 0);
  renderer.render(0);
  const remote = (scene.children[0] as Group).children[0] as Group;

  renderer.update([remotePlayer("remote", 2, 0, -Math.PI + 0.1)], null, 1_000);
  renderer.render(1_000 + MULTIPLAYER.syncMs / 2);

  assert.ok(Math.abs(Math.abs(remote.rotation.y) - Math.PI) < 1e-12);
});

test("remote renderer omits self, caps peers at nine, and creates no lights", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  const players = Array.from({ length: 12 }, (_, index) =>
    remotePlayer(index === 0 ? "self" : `remote-${index}`, index + 1, index));

  renderer.update(players, "self", 0);
  renderer.render(0);

  const root = scene.children[0] as Group;
  assert.equal(root.children.length, MULTIPLAYER.maxPlayers - 1);
  let lights = 0;
  scene.traverse((object) => {
    if (object instanceof Light) lights += 1;
  });
  assert.equal(lights, 0);
});

test("remote renderer shares mesh resources and disposes everything it owns", () => {
  const scene = new Scene();
  const renderer = new RemotePlayersRenderer(scene);
  renderer.update([remotePlayer("one", 1, 1), remotePlayer("two", 2, 2)], null, 0);
  renderer.render(0);

  const geometries = new Set<Mesh["geometry"]>();
  const materials = new Set<Exclude<Mesh["material"], Mesh["material"][]>>();
  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    if (!Array.isArray(object.material)) materials.add(object.material);
  });
  assert.equal(geometries.size, 2);
  assert.equal(materials.size, 2);

  let disposedGeometries = 0;
  let disposedMaterials = 0;
  for (const geometry of geometries) geometry.addEventListener("dispose", () => disposedGeometries += 1);
  for (const material of materials) material.addEventListener("dispose", () => disposedMaterials += 1);

  renderer.dispose();

  assert.equal(scene.children.length, 0);
  assert.equal(disposedGeometries, geometries.size);
  assert.equal(disposedMaterials, materials.size);
});
