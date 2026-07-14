import {
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  TorusGeometry,
  type Material,
} from "three";

const SLOT_COLORS = [
  "#d8a657",
  "#7fb069",
  "#6daedb",
  "#c77dff",
  "#e76f51",
  "#2a9d8f",
  "#f4a261",
  "#8ecae6",
  "#b8c0ff",
  "#e9c46a",
] as const;

const ATTACK_SECONDS = 0.28;
const HURT_SECONDS = 0.2;
const WALK_RATE = 4;

export type ExplorerAnimationState = {
  dt: number;
  speed: number;
  pitch: number;
  pvpEnabled: boolean;
  attackSeq: number;
  hurtSeq: number;
};

export type ExplorerParts = {
  head: Group;
  torso: Mesh;
  leftArm: Group;
  rightArm: Group;
  leftForearm: Group;
  rightForearm: Group;
  leftLeg: Group;
  rightLeg: Group;
  leftShin: Group;
  rightShin: Group;
  backpack: Mesh;
  lamp: Mesh;
  duelRing: Mesh;
  hurtGlow: Mesh;
};

export type ExplorerModel = {
  root: Group;
  parts: ExplorerParts;
};

type ExplorerAnimation = {
  walkPhase: number;
  lastAttackSeq: number;
  lastHurtSeq: number;
  attackRemaining: number;
  hurtRemaining: number;
};

type Limb = {
  upper: Group;
  lower: Group;
};

const animations = new WeakMap<ExplorerModel, ExplorerAnimation>();

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function animationArc(remaining: number, duration: number): number {
  if (remaining <= 0) return 0;
  return Math.sin((1 - remaining / duration) * Math.PI);
}

export class ExplorerModelFactory {
  private readonly boxGeometry = new BoxGeometry(1, 1, 1);
  private readonly ringGeometry = new TorusGeometry(0.48, 0.035, 4, 16);
  private readonly skinMaterial = new MeshStandardMaterial({
    color: "#d6a77a",
    roughness: 0.88,
    metalness: 0,
    flatShading: true,
  });
  private readonly gloveMaterial = new MeshStandardMaterial({
    color: "#28332d",
    roughness: 0.92,
    metalness: 0,
    flatShading: true,
  });
  private readonly packMaterial = new MeshStandardMaterial({
    color: "#5a4632",
    roughness: 0.94,
    metalness: 0,
    flatShading: true,
  });
  private readonly lampMaterial = new MeshStandardMaterial({
    color: "#ffb547",
    emissive: "#d87020",
    emissiveIntensity: 1.4,
    roughness: 0.58,
    metalness: 0.05,
    flatShading: true,
  });
  private readonly hurtMaterial = new MeshStandardMaterial({
    color: "#ff796d",
    emissive: "#ff2f24",
    emissiveIntensity: 1.8,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    roughness: 0.7,
    metalness: 0,
    flatShading: true,
  });
  private readonly outfitMaterials = new Map<number, MeshStandardMaterial>();
  private disposed = false;

  create(slot: number): ExplorerModel {
    if (this.disposed) throw new Error("ExplorerModelFactory is disposed");

    const normalizedSlot = this.normalizeSlot(slot);
    const outfitMaterial = this.materialForSlot(normalizedSlot);
    const root = new Group();
    root.name = "explorer-model";
    root.userData.slot = normalizedSlot;

    const torso = this.box(
      "explorer-torso",
      outfitMaterial,
      [0.62, 0.82, 0.34],
      [0, 1.2, 0],
    );
    const hurtGlow = this.box(
      "explorer-hurt-glow",
      this.hurtMaterial,
      [0.66, 0.86, 0.38],
      [0, 1.2, 0],
    );
    hurtGlow.visible = false;

    const head = new Group();
    head.name = "explorer-head";
    head.position.y = 1.87;
    head.add(this.box("explorer-head-shape", this.skinMaterial, [0.5, 0.5, 0.48]));

    const leftArm = this.arm("left", -1, outfitMaterial);
    const rightArm = this.arm("right", 1, outfitMaterial);
    const leftLeg = this.leg("left", -1, outfitMaterial);
    const rightLeg = this.leg("right", 1, outfitMaterial);

    const backpack = this.box(
      "explorer-backpack",
      this.packMaterial,
      [0.52, 0.62, 0.22],
      [0, 1.2, 0.26],
    );
    const lamp = this.box(
      "explorer-lamp",
      this.lampMaterial,
      [0.14, 0.16, 0.08],
      [0.18, 1.35, -0.2],
    );
    const duelRing = new Mesh(this.ringGeometry, this.lampMaterial);
    duelRing.name = "explorer-duel-ring";
    duelRing.position.y = 0.04;
    duelRing.rotation.x = Math.PI / 2;
    duelRing.visible = false;

    root.add(
      torso,
      hurtGlow,
      head,
      leftArm.upper,
      rightArm.upper,
      leftLeg.upper,
      rightLeg.upper,
      backpack,
      lamp,
      duelRing,
    );

    const model: ExplorerModel = {
      root,
      parts: {
        head,
        torso,
        leftArm: leftArm.upper,
        rightArm: rightArm.upper,
        leftForearm: leftArm.lower,
        rightForearm: rightArm.lower,
        leftLeg: leftLeg.upper,
        rightLeg: rightLeg.upper,
        leftShin: leftLeg.lower,
        rightShin: rightLeg.lower,
        backpack,
        lamp,
        duelRing,
        hurtGlow,
      },
    };
    animations.set(model, {
      walkPhase: 0,
      lastAttackSeq: 0,
      lastHurtSeq: 0,
      attackRemaining: 0,
      hurtRemaining: 0,
    });
    return model;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.boxGeometry.dispose();
    this.ringGeometry.dispose();
    const sharedMaterials: readonly Material[] = [
      this.skinMaterial,
      this.gloveMaterial,
      this.packMaterial,
      this.lampMaterial,
      this.hurtMaterial,
    ];
    for (const material of sharedMaterials) material.dispose();
    for (const material of this.outfitMaterials.values()) material.dispose();
    this.outfitMaterials.clear();
  }

  private arm(side: "left" | "right", direction: -1 | 1, outfit: Material): Limb {
    const upper = new Group();
    upper.name = `explorer-${side}-arm`;
    upper.position.set(direction * 0.42, 1.56, 0);
    const upperShape = this.box(
      `explorer-${side}-upper-arm`,
      outfit,
      [0.2, 0.44, 0.22],
      [0, -0.22, 0],
    );
    const lower = new Group();
    lower.name = `explorer-${side}-forearm`;
    lower.position.y = -0.43;
    const lowerShape = this.box(
      `explorer-${side}-lower-arm`,
      outfit,
      [0.18, 0.34, 0.2],
      [0, -0.17, 0],
    );
    const hand = this.box(
      `explorer-${side}-glove`,
      this.gloveMaterial,
      [0.2, 0.18, 0.22],
      [0, -0.41, 0],
    );
    lower.add(lowerShape, hand);
    upper.add(upperShape, lower);
    return { upper, lower };
  }

  private leg(side: "left" | "right", direction: -1 | 1, outfit: Material): Limb {
    const upper = new Group();
    upper.name = `explorer-${side}-leg`;
    upper.position.set(direction * 0.18, 0.8, 0);
    const upperShape = this.box(
      `explorer-${side}-upper-leg`,
      outfit,
      [0.25, 0.5, 0.28],
      [0, -0.25, 0],
    );
    const lower = new Group();
    lower.name = `explorer-${side}-shin`;
    lower.position.y = -0.49;
    const lowerShape = this.box(
      `explorer-${side}-lower-leg`,
      outfit,
      [0.23, 0.42, 0.26],
      [0, -0.21, 0],
    );
    const boot = this.box(
      `explorer-${side}-boot`,
      this.gloveMaterial,
      [0.25, 0.18, 0.34],
      [0, -0.49, -0.04],
    );
    lower.add(lowerShape, boot);
    upper.add(upperShape, lower);
    return { upper, lower };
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

  private normalizeSlot(slot: number): number {
    return Number.isInteger(slot) && slot >= 1 && slot <= SLOT_COLORS.length ? slot : 1;
  }

  private materialForSlot(slot: number): MeshStandardMaterial {
    const existing = this.outfitMaterials.get(slot);
    if (existing) return existing;
    const material = new MeshStandardMaterial({
      color: SLOT_COLORS[slot - 1],
      roughness: 0.82,
      metalness: 0,
      flatShading: true,
    });
    this.outfitMaterials.set(slot, material);
    return material;
  }
}

export function animateExplorer(model: ExplorerModel, state: ExplorerAnimationState): void {
  const animation = animations.get(model);
  if (!animation) return;

  const dt = finiteNonNegative(state.dt);
  const speed = finiteNonNegative(state.speed);
  animation.walkPhase += dt * speed * WALK_RATE;
  if (state.attackSeq !== animation.lastAttackSeq) {
    animation.lastAttackSeq = state.attackSeq;
    animation.attackRemaining = ATTACK_SECONDS;
  }
  if (state.hurtSeq !== animation.lastHurtSeq) {
    animation.lastHurtSeq = state.hurtSeq;
    animation.hurtRemaining = HURT_SECONDS;
  }
  animation.attackRemaining = Math.max(0, animation.attackRemaining - dt);
  animation.hurtRemaining = Math.max(0, animation.hurtRemaining - dt);

  const strideStrength = Math.min(1, speed / 3);
  const stride = Math.sin(animation.walkPhase) * strideStrength * 0.68;
  const attack = animationArc(animation.attackRemaining, ATTACK_SECONDS);
  const hurt = animationArc(animation.hurtRemaining, HURT_SECONDS);
  const pitch = Number.isFinite(state.pitch)
    ? Math.max(-Math.PI / 2, Math.min(Math.PI / 2, state.pitch))
    : 0;

  model.parts.head.rotation.x = pitch;
  model.parts.leftArm.rotation.x = stride * 0.72;
  model.parts.rightArm.rotation.x = -stride * 0.72 - attack * 1.4;
  model.parts.leftForearm.rotation.x = Math.max(0, -stride) * 0.35;
  model.parts.rightForearm.rotation.x = Math.max(0, stride) * 0.35 - attack * 0.5;
  model.parts.leftLeg.rotation.x = -stride;
  model.parts.rightLeg.rotation.x = stride;
  model.parts.leftShin.rotation.x = Math.max(0, stride) * 0.42;
  model.parts.rightShin.rotation.x = Math.max(0, -stride) * 0.42;
  model.root.rotation.x = -hurt * 0.18;
  model.parts.hurtGlow.visible = animation.hurtRemaining > 0;
  model.parts.duelRing.visible = state.pvpEnabled;
}
