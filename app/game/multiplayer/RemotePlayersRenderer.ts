import { Group, type Scene } from "three";
import {
  animateExplorer,
  ExplorerModelFactory,
  type ExplorerModel,
} from "../rendering/ExplorerModel";
import { MULTIPLAYER, type PlayerPose, type RemotePlayer } from "./contracts";

const INITIAL_ANIMATION_SETTLE_SECONDS = 1;

type RemoteVisual = {
  group: Group;
  model: ExplorerModel;
  latest: RemotePlayer;
  previous: PlayerPose;
  target: PlayerPose;
  startedAtMs: number;
  lastRenderedAtMs: number | null;
  lastObservedAtMs: number;
  lastRenderedPose: PlayerPose | null;
  animatedAttackSeq: number;
  animatedHurtSeq: number;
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

function clonePlayer(player: RemotePlayer, pose: PlayerPose = player.pose): RemotePlayer {
  return {
    id: player.id,
    slot: player.slot,
    name: player.name,
    color: player.color,
    pose: clonePose(pose),
    stateSeq: player.stateSeq,
    pvpEnabled: player.pvpEnabled,
    attackSeq: player.attackSeq,
    hurtSeq: player.hurtSeq,
    updatedAtMs: player.updatedAtMs,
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
  const elapsed = Number.isFinite(nowMs) && Number.isFinite(visual.startedAtMs)
    ? nowMs - visual.startedAtMs
    : 0;
  const amount = Math.max(0, Math.min(1, elapsed / MULTIPLAYER.syncMs));
  return {
    x: lerp(visual.previous.x, visual.target.x, amount),
    y: lerp(visual.previous.y, visual.target.y, amount),
    z: lerp(visual.previous.z, visual.target.z, amount),
    yaw: lerpAngle(visual.previous.yaw, visual.target.yaw, amount),
    pitch: lerp(visual.previous.pitch, visual.target.pitch, amount),
  };
}

function observedPose(visual: RemoteVisual, nowMs: number): PlayerPose {
  return visual.latest.pvpEnabled
    ? clonePose(visual.target)
    : interpolatedPose(visual, nowMs);
}

function monotonicTimestamp(visual: RemoteVisual, nowMs: number): number {
  const floor = Math.max(
    visual.startedAtMs,
    visual.lastRenderedAtMs ?? Number.NEGATIVE_INFINITY,
    visual.lastObservedAtMs,
  );
  return Number.isFinite(nowMs) ? Math.max(floor, nowMs) : floor;
}

export class RemotePlayersRenderer {
  private readonly root = new Group();
  private readonly modelFactory = new ExplorerModelFactory();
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
        const transitionAt = monotonicTimestamp(existing, nowMs);
        existing.previous = observedPose(existing, transitionAt);
        existing.target = clonePose(player.pose);
        existing.latest = clonePlayer(player);
        existing.startedAtMs = transitionAt;
        existing.lastObservedAtMs = transitionAt;
        continue;
      }

      const pose = clonePose(player.pose);
      const model = this.modelFactory.create(player.slot);
      animateExplorer(model, {
        dt: INITIAL_ANIMATION_SETTLE_SECONDS,
        speed: 0,
        pitch: pose.pitch,
        pvpEnabled: player.pvpEnabled,
        attackSeq: player.attackSeq,
        hurtSeq: player.hurtSeq,
      });
      const group = new Group();
      group.name = `remote-player-${player.id}`;
      group.userData.playerId = player.id;
      group.add(model.root);
      this.root.add(group);
      const startedAtMs = Number.isFinite(nowMs) ? nowMs : 0;
      this.visuals.set(player.id, {
        group,
        model,
        latest: clonePlayer(player),
        previous: pose,
        target: clonePose(pose),
        startedAtMs,
        lastRenderedAtMs: null,
        lastObservedAtMs: startedAtMs,
        lastRenderedPose: null,
        animatedAttackSeq: player.attackSeq,
        animatedHurtSeq: player.hurtSeq,
      });
    }
  }

  snapshots(nowMs: number): readonly RemotePlayer[] {
    if (this.disposed) return [];
    return [...this.visuals.values()]
      .toSorted((left, right) => left.latest.slot - right.latest.slot)
      .map((visual) => {
        const observedAt = monotonicTimestamp(visual, nowMs);
        visual.lastObservedAtMs = observedAt;
        return clonePlayer(visual.latest, observedPose(visual, observedAt));
      });
  }

  render(nowMs: number): void {
    if (this.disposed) return;
    for (const visual of this.visuals.values()) {
      const renderedAt = monotonicTimestamp(visual, nowMs);
      visual.lastObservedAtMs = renderedAt;
      const pose = observedPose(visual, renderedAt);
      visual.group.position.set(pose.x, pose.y, pose.z);
      visual.group.rotation.y = pose.yaw;

      const sequenceChanged =
        visual.latest.attackSeq !== visual.animatedAttackSeq ||
        visual.latest.hurtSeq !== visual.animatedHurtSeq;
      if (sequenceChanged) {
        animateExplorer(visual.model, {
          dt: 0,
          speed: 0,
          pitch: pose.pitch,
          pvpEnabled: visual.latest.pvpEnabled,
          attackSeq: visual.latest.attackSeq,
          hurtSeq: visual.latest.hurtSeq,
        });
        visual.animatedAttackSeq = visual.latest.attackSeq;
        visual.animatedHurtSeq = visual.latest.hurtSeq;
        visual.lastRenderedAtMs = renderedAt;
        visual.lastRenderedPose = clonePose(pose);
        continue;
      }

      if (
        visual.lastRenderedAtMs !== null &&
        renderedAt <= visual.lastRenderedAtMs
      ) {
        continue;
      }

      let dt = 0;
      let speed = 0;
      if (visual.lastRenderedAtMs !== null && visual.lastRenderedPose) {
        dt = (renderedAt - visual.lastRenderedAtMs) / 1_000;
        const distance = Math.hypot(
          pose.x - visual.lastRenderedPose.x,
          pose.z - visual.lastRenderedPose.z,
        );
        speed = dt > 0 && Number.isFinite(distance) ? distance / dt : 0;
      }
      animateExplorer(visual.model, {
        dt,
        speed,
        pitch: pose.pitch,
        pvpEnabled: visual.latest.pvpEnabled,
        attackSeq: visual.latest.attackSeq,
        hurtSeq: visual.latest.hurtSeq,
      });
      visual.lastRenderedAtMs = renderedAt;
      visual.lastRenderedPose = clonePose(pose);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scene.remove(this.root);
    this.visuals.clear();
    this.root.clear();
    this.modelFactory.dispose();
  }
}
