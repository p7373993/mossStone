import {
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Scene,
} from "three";
import { MULTIPLAYER, type PlayerPose, type RemotePlayer } from "./contracts";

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

type RemoteVisual = {
  group: Group;
  head: Mesh;
  previous: PlayerPose;
  target: PlayerPose;
  startedAtMs: number;
};

function clonePose(pose: PlayerPose): PlayerPose {
  return {
    x: pose.x,
    y: pose.y,
    z: pose.z,
    yaw: pose.yaw,
    pitch: pose.pitch,
  };
}

function lerp(from: number, to: number, amount: number): number {
  return from + (to - from) * amount;
}

function normalizedAngle(angle: number): number {
  return ((angle + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}

function lerpAngle(from: number, to: number, amount: number): number {
  const delta = normalizedAngle(to - from);
  return normalizedAngle(from + delta * amount);
}

function interpolatedPose(visual: RemoteVisual, nowMs: number): PlayerPose {
  const elapsed = Number.isFinite(nowMs) ? nowMs - visual.startedAtMs : 0;
  const amount = Math.max(0, Math.min(1, elapsed / MULTIPLAYER.syncMs));
  return {
    x: lerp(visual.previous.x, visual.target.x, amount),
    y: lerp(visual.previous.y, visual.target.y, amount),
    z: lerp(visual.previous.z, visual.target.z, amount),
    yaw: lerpAngle(visual.previous.yaw, visual.target.yaw, amount),
    pitch: lerp(visual.previous.pitch, visual.target.pitch, amount),
  };
}

export class RemotePlayersRenderer {
  private readonly root = new Group();
  private readonly bodyGeometry = new BoxGeometry(0.62, 1.08, 0.34);
  private readonly headGeometry = new BoxGeometry(0.5, 0.5, 0.5);
  private readonly materials = new Map<number, MeshStandardMaterial>();
  private readonly visuals = new Map<string, RemoteVisual>();
  private disposed = false;

  constructor(private readonly scene: Scene) {
    this.root.name = "remote-players";
    this.scene.add(this.root);
  }

  update(players: readonly RemotePlayer[], selfId: string | null, nowMs: number): void {
    if (this.disposed) return;
    const selected = players
      .filter((player) => player.id !== selfId)
      .toSorted((left, right) => left.slot - right.slot)
      .slice(0, MULTIPLAYER.maxPlayers - 1);
    const activeIds = new Set(selected.map((player) => player.id));

    for (const [id, visual] of this.visuals) {
      if (activeIds.has(id)) continue;
      this.root.remove(visual.group);
      this.visuals.delete(id);
    }

    for (const player of selected) {
      const existing = this.visuals.get(player.id);
      if (existing) {
        existing.previous = interpolatedPose(existing, nowMs);
        existing.target = clonePose(player.pose);
        existing.startedAtMs = nowMs;
        continue;
      }

      const material = this.materialForSlot(player.slot);
      const group = new Group();
      group.name = `remote-player-${player.id}`;
      group.userData.playerId = player.id;
      const body = new Mesh(this.bodyGeometry, material);
      body.position.y = 0.64;
      const head = new Mesh(this.headGeometry, material);
      head.position.y = 1.45;
      group.add(body, head);
      this.root.add(group);
      const pose = clonePose(player.pose);
      this.visuals.set(player.id, {
        group,
        head,
        previous: pose,
        target: clonePose(pose),
        startedAtMs: nowMs,
      });
    }
  }

  render(nowMs: number): void {
    if (this.disposed) return;
    for (const visual of this.visuals.values()) {
      const pose = interpolatedPose(visual, nowMs);
      visual.group.position.set(pose.x, pose.y, pose.z);
      visual.group.rotation.y = pose.yaw;
      visual.head.rotation.x = pose.pitch;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scene.remove(this.root);
    this.visuals.clear();
    this.root.clear();
    this.bodyGeometry.dispose();
    this.headGeometry.dispose();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }

  private materialForSlot(slot: number): MeshStandardMaterial {
    const normalizedSlot = Number.isInteger(slot) && slot >= 1 && slot <= SLOT_COLORS.length ? slot : 1;
    const existing = this.materials.get(normalizedSlot);
    if (existing) return existing;
    const material = new MeshStandardMaterial({
      color: SLOT_COLORS[normalizedSlot - 1],
      roughness: 0.78,
      metalness: 0,
      flatShading: true,
    });
    this.materials.set(normalizedSlot, material);
    return material;
  }
}
