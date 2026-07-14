import {
  BoxGeometry,
  ConeGeometry,
  Group,
  IcosahedronGeometry,
  Mesh,
  MeshStandardMaterial,
  type Material,
} from "three";
import type { CreatureState } from "../systems/CreatureSystem";

const BODY_SCALE = { x: 0.58, y: 0.72, z: 0.5 } as const;

export type GloamAnimationState = {
  dt: number;
  state: CreatureState;
  animationPhase: number;
  flash: number;
};

export type GloamParts = {
  body: Mesh;
  eye: Mesh;
  leftClaw: Group;
  rightClaw: Group;
  tendrils: readonly [Group, Group, Group];
  hurtGlow: Mesh;
};

export type GloamModel = {
  root: Group;
  parts: GloamParts;
};

type GloamMotion = {
  motion: Group;
  idleEyeMaterial: MeshStandardMaterial;
  chargedEyeMaterial: MeshStandardMaterial;
};

const motions = new WeakMap<GloamModel, GloamMotion>();

export class GloamModelFactory {
  private readonly bodyGeometry = new IcosahedronGeometry(1, 0);
  private readonly boxGeometry = new BoxGeometry(1, 1, 1);
  private readonly coneGeometry = new ConeGeometry(1, 1, 4);
  private readonly bodyMaterial = new MeshStandardMaterial({
    color: "#27332f",
    roughness: 0.93,
    metalness: 0,
    flatShading: true,
  });
  private readonly clawMaterial = new MeshStandardMaterial({
    color: "#4d5d50",
    roughness: 0.86,
    metalness: 0.04,
    flatShading: true,
  });
  private readonly idleEyeMaterial = new MeshStandardMaterial({
    color: "#ffbd4a",
    emissive: "#de6f20",
    emissiveIntensity: 1.25,
    roughness: 0.42,
    metalness: 0.02,
    flatShading: true,
  });
  private readonly chargedEyeMaterial = new MeshStandardMaterial({
    color: "#fff0a8",
    emissive: "#ff6a1a",
    emissiveIntensity: 3.1,
    roughness: 0.34,
    metalness: 0.02,
    flatShading: true,
  });
  private readonly hurtMaterial = new MeshStandardMaterial({
    color: "#ff7167",
    emissive: "#ff2b24",
    emissiveIntensity: 2,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
    roughness: 0.7,
    metalness: 0,
    flatShading: true,
  });
  private disposed = false;

  create(): GloamModel {
    if (this.disposed) throw new Error("GloamModelFactory is disposed");

    const root = new Group();
    root.name = "gloam-model";
    const motion = new Group();
    motion.name = "gloam-motion";
    root.add(motion);

    const body = new Mesh(this.bodyGeometry, this.bodyMaterial);
    body.name = "gloam-body";
    body.position.y = 0.92;
    body.scale.set(BODY_SCALE.x, BODY_SCALE.y, BODY_SCALE.z);
    const hurtGlow = new Mesh(this.bodyGeometry, this.hurtMaterial);
    hurtGlow.name = "gloam-hurt-glow";
    hurtGlow.position.copy(body.position);
    hurtGlow.scale.set(BODY_SCALE.x * 1.06, BODY_SCALE.y * 1.06, BODY_SCALE.z * 1.06);
    hurtGlow.visible = false;

    const eye = new Mesh(this.boxGeometry, this.idleEyeMaterial);
    eye.name = "gloam-eye";
    eye.position.set(0, 1.02, -0.47);
    eye.scale.set(0.25, 0.15, 0.08);

    const leftClaw = this.claw("left", -1);
    const rightClaw = this.claw("right", 1);
    const tendrils = [
      this.tendril("left", -0.28, -0.18),
      this.tendril("middle", 0, 0),
      this.tendril("right", 0.28, 0.18),
    ] as const;
    motion.add(body, hurtGlow, eye, leftClaw, rightClaw, ...tendrils);

    const model: GloamModel = {
      root,
      parts: { body, eye, leftClaw, rightClaw, tendrils, hurtGlow },
    };
    motions.set(model, {
      motion,
      idleEyeMaterial: this.idleEyeMaterial,
      chargedEyeMaterial: this.chargedEyeMaterial,
    });
    return model;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bodyGeometry.dispose();
    this.boxGeometry.dispose();
    this.coneGeometry.dispose();
    const materials: readonly Material[] = [
      this.bodyMaterial,
      this.clawMaterial,
      this.idleEyeMaterial,
      this.chargedEyeMaterial,
      this.hurtMaterial,
    ];
    for (const material of materials) material.dispose();
  }

  private claw(side: "left" | "right", direction: -1 | 1): Group {
    const group = new Group();
    group.name = `gloam-${side}-claw`;
    group.position.set(direction * 0.58, 0.86, -0.05);
    const claw = new Mesh(this.coneGeometry, this.clawMaterial);
    claw.name = `gloam-${side}-claw-shape`;
    claw.scale.set(0.14, 0.42, 0.14);
    claw.rotation.z = direction * 0.65;
    group.add(claw);
    return group;
  }

  private tendril(name: string, x: number, rotationZ: number): Group {
    const group = new Group();
    group.name = `gloam-${name}-tendril`;
    group.position.set(x, 0.46, 0.08);
    group.rotation.z = rotationZ;
    const tendril = new Mesh(this.coneGeometry, this.bodyMaterial);
    tendril.name = `gloam-${name}-tendril-shape`;
    tendril.position.y = -0.3;
    tendril.scale.set(0.1, 0.6, 0.1);
    tendril.rotation.x = Math.PI;
    group.add(tendril);
    return group;
  }
}

export function animateGloam(model: GloamModel, state: GloamAnimationState): void {
  const owned = motions.get(model);
  if (!owned) return;
  const phase = Number.isFinite(state.animationPhase) ? state.animationPhase : 0;
  const pulse = Math.sin(phase * 3);
  const bob = Math.sin(phase * 2.2) * 0.045;
  let scaleX = BODY_SCALE.x;
  let scaleY = BODY_SCALE.y;
  let scaleZ = BODY_SCALE.z;
  let lean = 0;
  let clawSpread = 0.18;
  let charged = false;

  switch (state.state) {
    case "roam":
      scaleX *= 1 + pulse * 0.025;
      scaleY *= 1 - pulse * 0.02;
      break;
    case "chase":
      lean = 0.14;
      scaleX *= 1 + pulse * 0.04;
      scaleZ *= 1 - pulse * 0.03;
      clawSpread = 0.34;
      break;
    case "windup":
      lean = -0.08;
      scaleX *= 0.82;
      scaleY *= 1.14;
      scaleZ *= 0.82;
      clawSpread = -0.16;
      charged = true;
      break;
    case "recover":
      lean = 0.2;
      scaleX *= 1.16;
      scaleY *= 0.86;
      scaleZ *= 1.13;
      clawSpread = 0.58;
      charged = true;
      break;
    case "stagger":
      scaleX *= 1.08;
      scaleY *= 0.9;
      break;
  }

  owned.motion.position.y = bob;
  model.root.rotation.x = lean;
  model.root.rotation.z = state.state === "stagger" ? Math.sin(phase * 35) * 0.18 : 0;
  model.parts.body.scale.set(scaleX, scaleY, scaleZ);
  model.parts.eye.material = charged ? owned.chargedEyeMaterial : owned.idleEyeMaterial;
  const eyePulse = 1 + Math.abs(pulse) * (charged ? 0.22 : 0.08);
  model.parts.eye.scale.set(0.25 * eyePulse, 0.15 * eyePulse, 0.08);
  model.parts.leftClaw.rotation.z = -clawSpread;
  model.parts.rightClaw.rotation.z = clawSpread;
  for (let index = 0; index < model.parts.tendrils.length; index += 1) {
    const direction = index - 1;
    model.parts.tendrils[index].rotation.z = direction * 0.18 + Math.sin(phase * 4 + index) * 0.08;
  }
  model.parts.hurtGlow.visible = Number.isFinite(state.flash) && state.flash > 0;
}
