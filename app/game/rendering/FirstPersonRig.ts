import {
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Material,
} from "three";
import type { ItemId } from "../types";

const SWING_SECONDS = 0.28;
const REST_ROTATION_X = -0.12;
const REST_ROTATION_Z = -0.04;

const ITEM_COLORS: Record<ItemId, string> = {
  grass: "#6f984b",
  dirt: "#76543b",
  stone: "#777d78",
  log: "#79563a",
  planks: "#a77b4f",
  stick: "#8b6543",
  leaves: "#527b45",
  amber: "#e89a32",
  sand: "#c9b574",
  workbench: "#8e643f",
  wood_pick: "#936a42",
  stone_pick: "#737a76",
  stone_axe: "#686f6c",
  amber_lamp: "#f0a13c",
  redberry: "#b94b4f",
};

export type FirstPersonRigParts = {
  swingPivot: Group;
  hand: Mesh;
  heldItem: Group;
};

export class FirstPersonRig {
  readonly root = new Group();
  readonly parts: FirstPersonRigParts;

  private readonly boxGeometry = new BoxGeometry(1, 1, 1);
  private readonly gloveMaterial = new MeshStandardMaterial({
    color: "#28332d",
    roughness: 0.9,
    metalness: 0,
    flatShading: true,
  });
  private readonly itemMaterial = new MeshStandardMaterial({
    color: ITEM_COLORS.stone,
    emissive: "#000000",
    emissiveIntensity: 0,
    roughness: 0.82,
    metalness: 0,
    flatShading: true,
  });
  private swingRemaining = 0;
  private disposed = false;

  constructor() {
    this.root.name = "first-person-rig";
    this.root.position.set(0.43, -0.35, -0.68);

    const swingPivot = new Group();
    swingPivot.name = "first-person-swing";
    swingPivot.rotation.set(REST_ROTATION_X, 0.08, REST_ROTATION_Z);
    const hand = this.box(
      "first-person-glove",
      this.gloveMaterial,
      [0.18, 0.26, 0.2],
      [0.02, -0.02, 0.02],
    );
    const heldItem = new Group();
    heldItem.name = "first-person-held-item";
    heldItem.position.set(-0.03, 0.09, -0.12);
    heldItem.rotation.set(-0.18, 0, 0.12);
    heldItem.visible = false;
    heldItem.userData.item = null;
    swingPivot.add(hand, heldItem);
    this.root.add(swingPivot);
    this.parts = { swingPivot, hand, heldItem };
  }

  setItem(item: ItemId | null): void {
    if (this.disposed) return;
    const held = this.parts.heldItem;
    held.clear();
    held.userData.item = item;
    held.visible = item !== null;
    if (item === null) return;

    this.itemMaterial.color.set(ITEM_COLORS[item]);
    this.itemMaterial.emissive.set(item === "amber_lamp" || item === "amber" ? "#c85e18" : "#000000");
    this.itemMaterial.emissiveIntensity = item === "amber_lamp" ? 1.5 : item === "amber" ? 0.65 : 0;

    if (item === "wood_pick" || item === "stone_pick" || item === "stone_axe") {
      const handle = this.box(
        "first-person-tool-handle",
        this.itemMaterial,
        [0.07, 0.48, 0.07],
        [0, 0.16, 0],
      );
      handle.rotation.z = -0.2;
      const axe = item === "stone_axe";
      const head = this.box(
        "first-person-tool-head",
        this.itemMaterial,
        axe ? [0.24, 0.18, 0.09] : [0.34, 0.1, 0.09],
        axe ? [0.08, 0.39, 0] : [0, 0.4, 0],
      );
      head.rotation.z = axe ? -0.14 : 0;
      held.add(handle, head);
      return;
    }

    if (item === "stick") {
      held.add(this.box("first-person-stick", this.itemMaterial, [0.08, 0.48, 0.08], [0, 0.2, 0]));
      return;
    }

    if (item === "amber_lamp") {
      held.add(
        this.box("first-person-lamp-post", this.itemMaterial, [0.08, 0.32, 0.08], [0, 0.12, 0]),
        this.box("first-person-lamp-glow", this.itemMaterial, [0.22, 0.22, 0.18], [0, 0.36, 0]),
      );
      return;
    }

    const scale: readonly [number, number, number] = item === "log"
      ? [0.2, 0.38, 0.2]
      : item === "redberry"
        ? [0.16, 0.16, 0.16]
        : [0.25, 0.25, 0.25];
    held.add(this.box("first-person-item", this.itemMaterial, scale, [0, 0.16, 0]));
  }

  swing(): void {
    if (this.disposed) return;
    this.swingRemaining = SWING_SECONDS;
  }

  update(dt: number): void {
    if (this.disposed) return;
    const elapsed = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this.swingRemaining = Math.max(0, this.swingRemaining - elapsed);
    const arc = this.swingRemaining > 0
      ? Math.sin((1 - this.swingRemaining / SWING_SECONDS) * Math.PI)
      : 0;
    this.parts.swingPivot.rotation.x = REST_ROTATION_X - arc * 1.05;
    this.parts.swingPivot.rotation.z = REST_ROTATION_Z - arc * 0.2;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.removeFromParent();
    this.root.clear();
    this.boxGeometry.dispose();
    const materials: readonly Material[] = [this.gloveMaterial, this.itemMaterial];
    for (const material of materials) material.dispose();
  }

  private box(
    name: string,
    material: Material,
    scale: readonly [number, number, number],
    position: readonly [number, number, number] = [0, 0, 0],
  ): Mesh {
    const mesh = new Mesh(this.boxGeometry, material);
    mesh.name = name;
    mesh.scale.set(...scale);
    mesh.position.set(...position);
    return mesh;
  }
}
