import type { RuntimeEffect } from "./GameRuntime";

type Tone = {
  wave: OscillatorType;
  from: number;
  to: number;
  seconds: number;
  gain: number;
};

const TONES: Readonly<Partial<Record<RuntimeEffect, Tone>>> = Object.freeze({
  place: { wave: "square", from: 170, to: 105, seconds: 0.09, gain: 0.12 },
  pickup: { wave: "sine", from: 520, to: 880, seconds: 0.13, gain: 0.14 },
  hurt: { wave: "sawtooth", from: 125, to: 62, seconds: 0.18, gain: 0.18 },
  craft: { wave: "triangle", from: 340, to: 690, seconds: 0.22, gain: 0.13 },
  death: { wave: "sawtooth", from: 165, to: 42, seconds: 0.55, gain: 0.2 },
  eat: { wave: "triangle", from: 230, to: 320, seconds: 0.12, gain: 0.1 },
  attack: { wave: "square", from: 135, to: 72, seconds: 0.08, gain: 0.1 },
});

export class AudioSystem {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseState = 0x4d4f5353;
  private disposed = false;

  async resume(): Promise<void> {
    const context = this.ensureContext();
    if (!context || context.state !== "suspended") return;
    try {
      await context.resume();
    } catch {
      // Audio is optional; a blocked autoplay policy must not stop the game.
    }
  }

  play(effect: RuntimeEffect): void {
    const context = this.ensureContext();
    if (!context || !this.master || context.state === "closed") return;
    if (effect === "break") {
      this.playNoise(context, 0.11, 0.16);
      return;
    }
    const tone = TONES[effect];
    if (!tone) return;
    this.playTone(context, tone);
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const context = this.context;
    this.context = null;
    this.master?.disconnect();
    this.master = null;
    if (!context || context.state === "closed") return;
    try {
      await context.close();
    } catch {
      // Closing a context can race browser teardown; resources are already detached.
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.context) return this.context;
    if (typeof AudioContext === "undefined") return null;
    try {
      this.context = new AudioContext({ latencyHint: "interactive" });
      this.master = this.context.createGain();
      this.master.gain.value = 0.2;
      this.master.connect(this.context.destination);
      return this.context;
    } catch {
      this.context = null;
      this.master = null;
      return null;
    }
  }

  private playTone(context: AudioContext, tone: Tone): void {
    if (!this.master) return;
    const start = context.currentTime;
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.type = tone.wave;
    oscillator.frequency.setValueAtTime(tone.from, start);
    oscillator.frequency.exponentialRampToValueAtTime(tone.to, start + tone.seconds);
    envelope.gain.setValueAtTime(0.0001, start);
    envelope.gain.exponentialRampToValueAtTime(tone.gain, start + 0.008);
    envelope.gain.exponentialRampToValueAtTime(0.0001, start + tone.seconds);
    oscillator.connect(envelope).connect(this.master);
    oscillator.start(start);
    oscillator.stop(start + tone.seconds + 0.01);
  }

  private playNoise(context: AudioContext, seconds: number, gain: number): void {
    if (!this.master) return;
    const length = Math.max(1, Math.floor(context.sampleRate * seconds));
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      this.noiseState = (Math.imul(this.noiseState, 1_664_525) + 1_013_904_223) >>> 0;
      samples[index] = (this.noiseState / 2_147_483_648 - 1) * (1 - index / samples.length);
    }

    const start = context.currentTime;
    const source = context.createBufferSource();
    const envelope = context.createGain();
    source.buffer = buffer;
    envelope.gain.setValueAtTime(gain, start);
    envelope.gain.exponentialRampToValueAtTime(0.0001, start + seconds);
    source.connect(envelope).connect(this.master);
    source.start(start);
  }
}
