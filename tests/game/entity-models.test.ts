import assert from "node:assert/strict";
import test from "node:test";
import {
  BufferGeometry,
  Group,
  Light,
  Material,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
} from "three";
import {
  animateExplorer,
  ExplorerModelFactory,
  type ExplorerAnimationState,
} from "../../app/game/rendering/ExplorerModel";
import {
  animateGloam,
  GloamModelFactory,
} from "../../app/game/rendering/GloamModel";
import { FirstPersonRig } from "../../app/game/rendering/FirstPersonRig";

type MeshResources = {
  geometries: Set<BufferGeometry>;
  materials: Set<Material>;
};

function collectResources(...roots: Object3D[]): MeshResources {
  const resources: MeshResources = {
    geometries: new Set<BufferGeometry>(),
    materials: new Set<Material>(),
  };
  for (const root of roots) {
    root.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      resources.geometries.add(object.geometry);
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) resources.materials.add(material);
    });
  }
  return resources;
}

function countLights(...roots: Object3D[]): number {
  let lights = 0;
  for (const root of roots) {
    root.traverse((object) => {
      if (object instanceof Light) lights += 1;
    });
  }
  return lights;
}

function watchDisposal(resources: MeshResources): {
  geometryCount(): number;
  materialCount(): number;
} {
  let geometryCount = 0;
  let materialCount = 0;
  for (const geometry of resources.geometries) {
    geometry.addEventListener("dispose", () => {
      geometryCount += 1;
    });
  }
  for (const material of resources.materials) {
    material.addEventListener("dispose", () => {
      materialCount += 1;
    });
  }
  return {
    geometryCount: () => geometryCount,
    materialCount: () => materialCount,
  };
}

test("explorer models share primitive resources and animate from normalized state", () => {
  const factory = new ExplorerModelFactory();
  const first = factory.create(1);
  const second = factory.create(2);

  assert.equal(first.root.name, "explorer-model");
  assert.ok(first.parts.leftArm.parent);
  assert.ok(first.parts.backpack.parent);
  assert.equal(first.parts.duelRing.visible, false);
  assert.equal(countLights(first.root, second.root), 0);

  const firstHeadMesh = first.parts.head.children[0];
  const firstArmMesh = first.parts.leftArm.children[0];
  assert.ok(firstHeadMesh instanceof Mesh);
  assert.ok(firstArmMesh instanceof Mesh);
  assert.equal(firstHeadMesh.geometry, first.parts.torso.geometry);
  assert.equal(firstArmMesh.geometry, first.parts.torso.geometry);
  assert.equal(first.parts.torso.geometry, second.parts.torso.geometry);
  assert.notEqual(first.parts.torso.material, second.parts.torso.material);

  const state: ExplorerAnimationState = {
    dt: 0.1,
    speed: 2,
    pitch: 0.2,
    pvpEnabled: true,
    attackSeq: 1,
    hurtSeq: 0,
  };
  animateExplorer(first, state);
  animateExplorer(second, state);

  assert.equal(first.parts.duelRing.visible, true);
  assert.equal(first.parts.head.rotation.x, 0.2);
  assert.notEqual(first.parts.leftLeg.rotation.x, 0);
  assert.notEqual(first.parts.rightArm.rotation.x, first.parts.leftArm.rotation.x);
  assert.equal(first.parts.leftLeg.rotation.x, second.parts.leftLeg.rotation.x);
  assert.equal(first.parts.rightArm.rotation.x, second.parts.rightArm.rotation.x);

  animateExplorer(first, { ...state, attackSeq: 1, hurtSeq: 1 });
  assert.notEqual(first.root.rotation.x, 0);
  assert.equal(first.parts.hurtGlow.visible, true);
});

test("explorer groups never dispose the factory's resources and the factory disposes once", () => {
  const factory = new ExplorerModelFactory();
  const first = factory.create(1);
  const second = factory.create(2);
  const resources = collectResources(first.root, second.root);
  const disposal = watchDisposal(resources);

  first.root.clear();
  assert.equal(disposal.geometryCount(), 0);
  assert.equal(disposal.materialCount(), 0);

  factory.dispose();
  factory.dispose();
  assert.equal(disposal.geometryCount(), resources.geometries.size);
  assert.equal(disposal.materialCount(), resources.materials.size);
});

test("gloam windup is isolated, deterministic, emissive, and light-free", () => {
  const factory = new GloamModelFactory();
  const first = factory.create();
  const second = factory.create();

  assert.equal(first.root.name, "gloam-model");
  assert.equal(countLights(first.root, second.root), 0);
  assert.equal(first.parts.body.geometry, second.parts.body.geometry);
  assert.equal(first.parts.eye.geometry, second.parts.eye.geometry);
  assert.equal(first.parts.body.material, second.parts.body.material);
  assert.ok(first.parts.eye.material instanceof MeshStandardMaterial);
  assert.ok(second.parts.eye.material instanceof MeshStandardMaterial);
  const idleEyeIntensity = first.parts.eye.material.emissiveIntensity;

  const windup = {
    dt: 0.1,
    state: "windup" as const,
    animationPhase: 0.4,
    flash: 0,
  };
  animateGloam(first, windup);
  assert.notEqual(first.parts.body.scale.x, 1);
  assert.notEqual(first.parts.body.scale.y, 1);
  assert.ok(first.parts.eye.material instanceof MeshStandardMaterial);
  assert.ok(first.parts.eye.material.emissiveIntensity > idleEyeIntensity);
  assert.ok(second.parts.eye.material instanceof MeshStandardMaterial);
  assert.equal(second.parts.eye.material.emissiveIntensity, idleEyeIntensity);

  animateGloam(second, windup);
  assert.equal(second.parts.body.scale.x, first.parts.body.scale.x);
  assert.equal(second.parts.body.scale.y, first.parts.body.scale.y);
  assert.ok(second.parts.eye.material instanceof MeshStandardMaterial);
  assert.equal(
    second.parts.eye.material.emissiveIntensity,
    first.parts.eye.material.emissiveIntensity,
  );

  animateGloam(first, {
    dt: 0.05,
    state: "stagger",
    animationPhase: 0.25,
    flash: 0.1,
  });
  assert.notEqual(first.root.rotation.z, 0);
  assert.equal(first.parts.hurtGlow.visible, true);

  const resources = collectResources(first.root, second.root);
  const disposal = watchDisposal(resources);
  first.root.clear();
  assert.equal(disposal.geometryCount(), 0);
  assert.equal(disposal.materialCount(), 0);
  factory.dispose();
  factory.dispose();
  assert.equal(disposal.geometryCount(), resources.geometries.size);
  assert.equal(disposal.materialCount(), resources.materials.size);
});

test("first-person rig changes silhouettes, completes its swing, and disposes once", () => {
  const camera = new Group();
  const rig = new FirstPersonRig();
  camera.add(rig.root);

  assert.equal(rig.root.name, "first-person-rig");
  assert.equal(rig.parts.heldItem.visible, false);
  assert.equal(countLights(rig.root), 0);

  rig.setItem("stone");
  assert.equal(rig.parts.heldItem.visible, true);
  assert.equal(rig.parts.heldItem.userData.item, "stone");
  assert.equal(rig.parts.heldItem.children.length, 1);
  const blockScale = rig.parts.heldItem.children[0]?.scale.clone();

  rig.setItem("stone_pick");
  assert.equal(rig.parts.heldItem.userData.item, "stone_pick");
  assert.equal(rig.parts.heldItem.children.length, 2);
  assert.notDeepEqual(rig.parts.heldItem.children[0]?.scale, blockScale);

  const restRotation = rig.parts.swingPivot.rotation.x;
  rig.swing();
  rig.update(0.07);
  assert.notEqual(rig.parts.swingPivot.rotation.x, restRotation);
  rig.update(1);
  assert.equal(rig.parts.swingPivot.rotation.x, restRotation);

  rig.setItem(null);
  assert.equal(rig.parts.heldItem.visible, false);
  rig.setItem("stone_pick");
  const resources = collectResources(rig.root);
  const disposal = watchDisposal(resources);

  rig.dispose();
  rig.dispose();
  assert.equal(rig.root.parent, null);
  assert.equal(rig.root.children.length, 0);
  assert.equal(disposal.geometryCount(), resources.geometries.size);
  assert.equal(disposal.materialCount(), resources.materials.size);
});
