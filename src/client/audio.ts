/**
 * Procedural combat audio. Every sound is synthesised from oscillators and a
 * single white-noise buffer at runtime, so the project ships no audio files.
 * The context is created on a user gesture (pointer lock / play button).
 */
export class GameAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;

  get isMuted(): boolean {
    return this.muted;
  }

  ensure(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const Ctor = window.AudioContext;
    if (!Ctor) return;

    const ctx = new Ctor();
    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : 0.38;
    master.connect(ctx.destination);

    const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate), ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

    this.ctx = ctx;
    this.master = master;
    this.noiseBuffer = buffer;
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 0.38, this.ctx.currentTime, 0.02);
    }
    return this.muted;
  }

  shot(weaponId: string): void {
    if (weaponId === 'shotgun') {
      this.noise(0.24, 0.65, { type: 'lowpass', freq: 1900, sweepTo: 320 });
      this.tone('sine', 120, 42, 0.24, 0.5);
      this.noise(0.05, 0.3, { type: 'bandpass', freq: 900, q: 0.7 });
    } else if (weaponId === 'blade') {
      this.noise(0.2, 0.3, { type: 'bandpass', freq: 700, sweepTo: 2400, q: 1.8 });
      this.tone('triangle', 780, 240, 0.16, 0.12);
    } else if (weaponId === 'dmr') {
      // One heavy crack: a bigger round than the rifle, fired slowly.
      this.noise(0.2, 0.6, { type: 'lowpass', freq: 2500, sweepTo: 300 });
      this.tone('sine', 135, 48, 0.22, 0.46);
      this.noise(0.04, 0.28, { type: 'bandpass', freq: 1800, q: 1.1 });
    } else if (weaponId === 'minigun') {
      // Short, high and dry, because it fires again in a moment.
      this.noise(0.05, 0.3, { type: 'highpass', freq: 900 });
      this.tone('square', 210, 120, 0.05, 0.2);
    } else if (weaponId === 'medkit') {
      this.tone('sine', 620, 880, 0.12, 0.18);
      this.tone('sine', 880, 1240, 0.14, 0.14, 0.09);
    } else {
      this.noise(0.085, 0.42, { type: 'highpass', freq: 620 });
      this.tone('sine', 165, 58, 0.12, 0.36);
      this.noise(0.03, 0.18, { type: 'bandpass', freq: 2600, q: 1.3 });
    }
  }

  hit(killed: boolean): void {
    this.tone('square', 1450, 1450, 0.035, 0.13);
    if (killed) {
      this.tone('square', 240, 130, 0.2, 0.18, 0.03);
      this.tone('sine', 640, 960, 0.18, 0.14, 0.02);
    }
  }

  /** Rocket leaving the tube: a soft thump and a rising hiss. */
  rocket(): void {
    this.noise(0.42, 0.28, { type: 'lowpass', freq: 900, sweepTo: 3200 });
    this.tone('sine', 180, 90, 0.2, 0.24);
  }

  explosion(volume = 1): void {
    const v = Math.min(1, Math.max(0.08, volume));
    this.noise(0.9, 0.85 * v, { type: 'lowpass', freq: 1400, sweepTo: 110 });
    this.noise(0.5, 0.4 * v, { type: 'bandpass', freq: 420, sweepTo: 90, q: 0.7 });
    this.tone('sine', 78, 26, 0.7, 0.7 * v);
    this.tone('triangle', 140, 40, 0.42, 0.32 * v);
  }

  /** Dirt or a crate taking a round. */
  chip(): void {
    this.noise(0.09, 0.2, { type: 'bandpass', freq: 1500, sweepTo: 700, q: 1.4 });
    this.tone('square', 220, 110, 0.05, 0.05);
  }

  damage(): void {
    this.noise(0.16, 0.32, { type: 'lowpass', freq: 620, sweepTo: 180 });
    this.tone('sine', 95, 46, 0.2, 0.3);
  }

  jump(): void {
    this.tone('sine', 320, 540, 0.1, 0.1);
  }

  slide(): void {
    this.noise(0.38, 0.22, { type: 'bandpass', freq: 380, sweepTo: 1500, q: 0.7 });
  }

  reload(): void {
    this.noise(0.035, 0.2, { type: 'bandpass', freq: 1900, q: 2 });
    this.noise(0.045, 0.22, { type: 'bandpass', freq: 1200, q: 2, delay: 0.32 });
  }

  heal(): void {
    this.tone('sine', 520, 660, 0.16, 0.16);
    this.tone('sine', 780, 1040, 0.2, 0.13, 0.1);
  }

  respawn(): void {
    this.tone('sine', 420, 620, 0.22, 0.12);
    this.tone('sine', 620, 880, 0.26, 0.1, 0.1);
  }

  /** One beat of the start count: a bright kart-style blip, on every number. */
  countdown(): void {
    this.tone('square', 1568, 1568, 0.085, 0.16);
    this.tone('triangle', 784, 784, 0.14, 0.14, 0.004);
    this.noise(0.03, 0.06, { type: 'highpass', freq: 3600 });
  }

  /** The count resolves: the two-note lift that says the round is live. */
  countdownGo(): void {
    this.tone('square', 1046, 1046, 0.1, 0.17);
    this.tone('triangle', 523, 523, 0.13, 0.14);
    this.tone('square', 1568, 1568, 0.34, 0.19, 0.11);
    this.tone('triangle', 784, 784, 0.36, 0.14, 0.11);
  }

  switchSlot(): void {
    this.noise(0.03, 0.12, { type: 'highpass', freq: 2400 });
  }

  ui(): void {
    this.tone('square', 760, 760, 0.03, 0.07);
  }

  /**
   * Burial cues. `volume` comes from the grave's distance to the camera, so a
   * teammate's burial across the arena is a background scrape.
   */
  burial(cue: 'poof' | 'dig' | 'dump' | 'fill' | 'thud', volume = 1): void {
    const v = Math.min(1, Math.max(0.05, volume));
    if (cue === 'poof') {
      this.tone('sine', 900, 1500, 0.16, 0.1 * v);
      this.tone('sine', 1500, 2200, 0.22, 0.06 * v, 0.05);
      this.noise(0.18, 0.1 * v, { type: 'highpass', freq: 2600 });
    } else if (cue === 'dig') {
      this.noise(0.16, 0.5 * v, { type: 'lowpass', freq: 900, sweepTo: 220 });
      this.tone('sine', 150, 70, 0.14, 0.22 * v);
    } else if (cue === 'dump') {
      this.noise(0.2, 0.34 * v, { type: 'lowpass', freq: 620, sweepTo: 260 });
      this.tone('sine', 110, 62, 0.16, 0.14 * v, 0.03);
    } else if (cue === 'fill') {
      this.noise(0.24, 0.4 * v, { type: 'bandpass', freq: 520, sweepTo: 200, q: 0.8 });
      this.tone('sine', 130, 58, 0.2, 0.16 * v, 0.04);
    } else {
      this.tone('sine', 90, 44, 0.22, 0.26 * v);
      this.noise(0.12, 0.24 * v, { type: 'lowpass', freq: 420 });
    }
  }

  private tone(
    type: OscillatorType,
    fromHz: number,
    toHz: number,
    duration: number,
    gain: number,
    delay = 0,
  ): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    const start = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(fromHz, start);
    if (toHz !== fromHz) osc.frequency.exponentialRampToValueAtTime(Math.max(20, toHz), start + duration);
    env.gain.setValueAtTime(0.0001, start);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), start + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(env);
    env.connect(master);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  }

  private noise(
    duration: number,
    gain: number,
    opts: { type?: BiquadFilterType; freq?: number; sweepTo?: number; q?: number; delay?: number },
  ): void {
    const ctx = this.ctx;
    const master = this.master;
    const buffer = this.noiseBuffer;
    if (!ctx || !master || !buffer) return;

    const start = ctx.currentTime + (opts.delay ?? 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = opts.type ?? 'lowpass';
    filter.frequency.setValueAtTime(opts.freq ?? 1400, start);
    if (opts.sweepTo) filter.frequency.exponentialRampToValueAtTime(Math.max(40, opts.sweepTo), start + duration);
    filter.Q.value = opts.q ?? 1;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), start + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, start + duration);

    src.connect(filter);
    filter.connect(env);
    env.connect(master);
    src.start(start);
    src.stop(start + duration + 0.03);
  }
}
