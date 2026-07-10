import {
  BackSide,
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  Mesh,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  WebGLRenderer,
} from "three";
import { WORLD } from "../config";
import type { Vec3 } from "../types";

type Theme = {
  top: number;
  horizon: number;
  fog: number;
  skyLight: number;
  groundLight: number;
  sun: number;
  hemisphereIntensity: number;
  sunIntensity: number;
};

type Keyframe = Theme & { time: number };

const KEYFRAMES: readonly Keyframe[] = [
  { time: 0, top: 0x071119, horizon: 0x26303a, fog: 0x151d23, skyLight: 0x28384b, groundLight: 0x11150f, sun: 0x9aa8c2, hemisphereIntensity: 0.22, sunIntensity: 0.05 },
  { time: 0.08, top: 0x3a5260, horizon: 0xc1845f, fog: 0x786b59, skyLight: 0xb7a386, groundLight: 0x3a3b2c, sun: 0xffbd72, hemisphereIntensity: 0.7, sunIntensity: 0.65 },
  { time: 0.2, top: 0x7895a4, horizon: 0xd8c69b, fog: 0xa9b1a0, skyLight: 0xc9d6d2, groundLight: 0x556044, sun: 0xffe1a1, hemisphereIntensity: 1.05, sunIntensity: 1.15 },
  { time: 0.56, top: 0x7895a4, horizon: 0xd8c69b, fog: 0xa9b1a0, skyLight: 0xc9d6d2, groundLight: 0x556044, sun: 0xffe1a1, hemisphereIntensity: 1.05, sunIntensity: 1.15 },
  { time: 0.72, top: 0x3d465d, horizon: 0xb06c53, fog: 0x6f5d53, skyLight: 0x8f8791, groundLight: 0x302d27, sun: 0xff9c62, hemisphereIntensity: 0.58, sunIntensity: 0.48 },
  { time: 0.82, top: 0x09141e, horizon: 0x27303b, fog: 0x171e25, skyLight: 0x2d3c50, groundLight: 0x131711, sun: 0xa3afd0, hemisphereIntensity: 0.24, sunIntensity: 0.06 },
  { time: 1, top: 0x071119, horizon: 0x26303a, fog: 0x151d23, skyLight: 0x28384b, groundLight: 0x11150f, sun: 0x9aa8c2, hemisphereIntensity: 0.22, sunIntensity: 0.05 },
];

const scratchA = new Color();
const scratchB = new Color();

function colorBetween(from: number, to: number, amount: number): Color {
  return scratchA.setHex(from).lerp(scratchB.setHex(to), amount).clone();
}

function themeAt(timeOfDay: number): Theme {
  const time = Number.isFinite(timeOfDay) ? ((timeOfDay % 1) + 1) % 1 : 0;
  let from = KEYFRAMES[0];
  let to = KEYFRAMES[KEYFRAMES.length - 1];
  for (let index = 1; index < KEYFRAMES.length; index += 1) {
    if (time <= KEYFRAMES[index].time) {
      from = KEYFRAMES[index - 1];
      to = KEYFRAMES[index];
      break;
    }
  }
  const span = Math.max(Number.EPSILON, to.time - from.time);
  const amount = Math.max(0, Math.min(1, (time - from.time) / span));
  return {
    top: colorBetween(from.top, to.top, amount).getHex(),
    horizon: colorBetween(from.horizon, to.horizon, amount).getHex(),
    fog: colorBetween(from.fog, to.fog, amount).getHex(),
    skyLight: colorBetween(from.skyLight, to.skyLight, amount).getHex(),
    groundLight: colorBetween(from.groundLight, to.groundLight, amount).getHex(),
    sun: colorBetween(from.sun, to.sun, amount).getHex(),
    hemisphereIntensity: from.hemisphereIntensity + (to.hemisphereIntensity - from.hemisphereIntensity) * amount,
    sunIntensity: from.sunIntensity + (to.sunIntensity - from.sunIntensity) * amount,
  };
}

function sunAngle(timeOfDay: number): number {
  const time = ((timeOfDay % 1) + 1) % 1;
  if (time >= 0.08 && time < 0.72) return ((time - 0.08) / 0.64) * Math.PI;
  const nightProgress = time >= 0.72 ? time - 0.72 : time + 0.28;
  return Math.PI + (nightProgress / 0.36) * Math.PI;
}

export function centerSkyOnCamera(skyPosition: Vec3, cameraPosition: Vec3): void {
  skyPosition.x = cameraPosition.x;
  skyPosition.y = cameraPosition.y;
  skyPosition.z = cameraPosition.z;
}

export class WorldEnvironment {
  private readonly fog = new Fog(0xa9b1a0, 28, 112);
  private readonly hemisphere = new HemisphereLight(0xc9d6d2, 0x556044, 1.05);
  private readonly sun = new DirectionalLight(0xffe1a1, 1.15);
  private readonly skyGeometry = new SphereGeometry(160, 24, 12);
  private readonly skyMaterial = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
    uniforms: {
      topColor: { value: new Color(0x7895a4) },
      horizonColor: { value: new Color(0xd8c69b) },
    },
    vertexShader: `
      varying vec3 localPosition;
      void main() {
        localPosition = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      varying vec3 localPosition;
      void main() {
        float height = smoothstep(-0.15, 0.72, normalize(localPosition).y);
        gl_FragColor = vec4(mix(horizonColor, topColor, height), 1.0);
      }
    `,
  });
  private readonly sky = new Mesh(this.skyGeometry, this.skyMaterial);
  private disposed = false;

  constructor(
    private readonly scene: Scene,
    private readonly renderer: WebGLRenderer,
  ) {
    try {
      this.scene.fog = this.fog;
      this.hemisphere.name = "world-hemisphere";
      this.sun.name = "world-sun";
      this.sky.name = "world-sky";
      this.sky.position.set(WORLD.size / 2, 0, WORLD.size / 2);
      this.sky.frustumCulled = false;
      this.sun.target.position.set(WORLD.size / 2, 18, WORLD.size / 2);
      this.scene.add(this.sky, this.hemisphere, this.sun, this.sun.target);
      this.setPixelRatio(globalThis.devicePixelRatio ?? 1);
      this.update(0.25);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  setPixelRatio(devicePixelRatio: number): void {
    const finiteRatio = Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
    this.renderer.setPixelRatio(Math.min(1.5, Math.max(0.5, finiteRatio)));
  }

  update(timeOfDay: number, cameraPosition?: Vec3): void {
    if (this.disposed) return;
    if (cameraPosition) centerSkyOnCamera(this.sky.position, cameraPosition);
    const theme = themeAt(timeOfDay);
    this.fog.color.setHex(theme.fog);
    this.hemisphere.color.setHex(theme.skyLight);
    this.hemisphere.groundColor.setHex(theme.groundLight);
    this.hemisphere.intensity = theme.hemisphereIntensity;
    this.sun.color.setHex(theme.sun);
    this.sun.intensity = theme.sunIntensity;
    this.skyMaterial.uniforms.topColor.value.setHex(theme.top);
    this.skyMaterial.uniforms.horizonColor.value.setHex(theme.horizon);

    const angle = sunAngle(timeOfDay);
    this.sun.position.set(
      WORLD.size / 2 + Math.cos(angle) * 90,
      Math.sin(angle) * 90,
      WORLD.size / 2 + 32,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scene.remove(this.sky, this.hemisphere, this.sun, this.sun.target);
    if (this.scene.fog === this.fog) this.scene.fog = null;
    this.skyGeometry.dispose();
    this.skyMaterial.dispose();
  }
}
