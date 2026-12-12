import { midiToHz } from '../melody/pitch';
import type { MelodyNote } from '../melody/pitch';
import { getAudioContext } from '../audio/context';

export type PlayMode = 'original' | 'guide' | 'mix';

function keepPitch(audio: HTMLAudioElement) {
  audio.preservesPitch = true;
  const webkit = audio as HTMLAudioElement & { webkitPreservesPitch?: boolean };
  webkit.webkitPreservesPitch = true;
}

export class PracticePlayer {
  readonly audio = new Audio();
  readonly backing = new Audio();
  notes: MelodyNote[] = [];
  transpose = 0;
  mode: PlayMode = 'mix';
  speed = 1;
  loop = false;
  pointA: number | null = null;
  pointB: number | null = null;
  duration = 0;
  library = false;
  hasBacking = false;
  vocalsLevel = 0.9;
  backingLevel = 0;
  guideLevel = 1;
  onTick: (() => void) | null = null;
  onEnded: (() => void) | null = null;
  onMediaError: ((which: 'vocals' | 'backing') => void) | null = null;
  /** User trim in seconds. Positive delays the picture so it catches up with the speakers. */
  syncOffsetSec = 0;

  private ctx: AudioContext | null = null;
  private mediaGain: GainNode | null = null;
  private backingGain: GainNode | null = null;
  private guideGain: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private oscGain: GainNode | null = null;
  private currentMidi: number | null = null;
  private url: string | null = null;
  private raf = 0;
  private connected = false;
  private holdTime: number | null = null;
  private holding = false;
  /**
   * Wall-clock extrapolation between coarse `currentTime` samples.
   * `media`/`wall` are the anchor, `sample` is the last published element time.
   */
  private clock: { media: number; wall: number; rate: number; sample: number } | null = null;
  /** Set when the user seeks while paused, so the pitch window can jump once. */
  private pitchSnap = false;

  constructor() {
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.backing.preload = 'auto';
    this.backing.setAttribute('playsinline', '');
    keepPitch(this.audio);
    keepPitch(this.backing);
    this.audio.addEventListener('ended', () => {
      this.backing.pause();
      this.stopOsc();
      cancelAnimationFrame(this.raf);
      this.resetClock();
      this.onEnded?.();
      this.onTick?.();
    });
    this.audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        this.duration = this.audio.duration;
      }
      this.setSpeed(this.speed);
      if (this.holdTime == null) this.onTick?.();
      else this.commitHold();
    });
    this.backing.addEventListener('loadedmetadata', () => {
      this.backing.playbackRate = this.speed;
      keepPitch(this.backing);
      this.commitHold();
    });
    for (const el of [this.audio, this.backing]) {
      el.addEventListener('loadeddata', () => this.commitHold());
      el.addEventListener('canplay', () => this.commitHold());
      el.addEventListener('seeked', () => this.commitHold());
    }
    this.audio.addEventListener('error', () => this.onMediaError?.('vocals'));
    this.backing.addEventListener('error', () => {
      if (this.hasBacking) this.onMediaError?.('backing');
    });
  }

  get preservesPitch(): boolean {
    return this.audio.preservesPitch !== false;
  }

  get backingPreservesPitch(): boolean {
    return this.backing.preservesPitch !== false;
  }

  get playing(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  get currentTime(): number {
    return this.audio.currentTime || 0;
  }

  /**
   * Time the piano roll, lyric highlight, playhead, and live pitch dots
   * should show. While paused this is the media clock. While playing it
   * lags by the Web Audio output delay plus the user's sync trim, because
   * currentTime reports the decode position ahead of the speakers.
   * The trim itself is not capped here; the slider stores ±2000 ms.
   * Between coarse currentTime ticks the value keeps moving with
   * performance.now() × playbackRate.
   */
  get visualTime(): number {
    const rate = this.audio.playbackRate || 1;
    if (!this.playing) return this.currentTime;
    let media = this.smoothedMediaTime();
    if (this.duration > 0) media = Math.min(this.duration, media);
    const trim = Number.isFinite(this.syncOffsetSec) ? this.syncOffsetSec : 0;
    return Math.max(0, media - (this.autoLatency() + trim) * rate);
  }

  private resetClock() {
    this.clock = null;
  }

  /**
   * Interpolate between HTMLAudioElement.currentTime updates.
   * A newly published sample eases the anchor forward so the picture does
   * not step. Seek, pause, and speed changes drop the anchor; the next read
   * grabs the element clock again.
   */
  private smoothedMediaTime(): number {
    const raw = this.audio.currentTime;
    const sample = Number.isFinite(raw) ? raw : 0;
    const rate = this.audio.playbackRate || this.speed || 1;
    const now = performance.now();
    const clock = this.clock;
    if (!clock || Math.abs(clock.rate - rate) > 0.0001) {
      this.clock = { media: sample, wall: now, rate, sample };
      return sample;
    }
    const predicted = clock.media + ((now - clock.wall) / 1000) * clock.rate;
    const seekBack = sample < clock.sample - 0.45;
    const seekForward = sample > predicted + 0.45;
    if (seekBack || seekForward) {
      this.clock = { media: sample, wall: now, rate, sample };
      return sample;
    }
    if (sample > clock.sample + 0.0004) {
      if (sample > predicted + 0.0005) {
        const corrected = predicted + (sample - predicted) * 0.35;
        this.clock = { media: corrected, wall: now, rate, sample };
        return corrected;
      }
      clock.sample = sample;
    }
    const published = clock.sample;
    const cap = published + 0.28 * rate;
    if (predicted > cap) {
      this.clock = { media: cap, wall: now, rate, sample: published };
      return cap;
    }
    return predicted;
  }

  private autoLatency(): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const output = ctx.outputLatency || 0;
    const base = ctx.baseLatency || 0;
    const raw = output + base;
    if (!Number.isFinite(raw)) return 0;
    return Math.min(0.5, Math.max(0, raw));
  }

  get backingTime(): number {
    return this.hasBacking ? this.backing.currentTime || 0 : 0;
  }

  get backingRate(): number {
    return this.backing.playbackRate;
  }

  get mediaReady(): boolean {
    return this.audio.readyState >= 1;
  }

  get backingReady(): boolean {
    return !this.hasBacking || this.backing.readyState >= 1;
  }

  load(blob: Blob, duration: number) {
    this.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.duration = duration;
    this.audio.src = this.url;
    keepPitch(this.audio);
    this.audio.load();
  }

  loadSource(src: string, duration: number) {
    this.pause();
    this.duration = duration;
    this.audio.src = src;
    keepPitch(this.audio);
    this.audio.load();
  }

  loadBacking(src: string) {
    this.hasBacking = true;
    this.backing.src = src;
    keepPitch(this.backing);
    this.backing.load();
  }

  clearBacking() {
    this.hasBacking = false;
    this.backing.pause();
    this.backing.removeAttribute('src');
  }

  setNotes(notes: MelodyNote[]) {
    this.notes = notes;
    this.stopOsc();
  }

  setTranspose(semitones: number) {
    this.transpose = semitones;
    this.stopOsc();
  }

  setMode(mode: PlayMode) {
    this.mode = mode;
    this.applyGains();
    if (!this.guideOn()) this.stopOsc();
  }

  setLibrary(on: boolean) {
    this.library = on;
    this.applyGains();
    if (!this.guideOn()) this.stopOsc();
  }

  setMix(vocals: number, backing: number, guide: number) {
    this.vocalsLevel = vocals;
    this.backingLevel = backing;
    this.guideLevel = guide;
    this.applyGains();
    if (guide <= 0.001) this.stopOsc();
  }

  setSpeed(speed: number) {
    const carried = this.playing && this.clock ? this.smoothedMediaTime() : null;
    this.speed = speed;
    for (const el of [this.audio, this.backing]) {
      el.playbackRate = speed;
      keepPitch(el);
    }
    if (carried != null) {
      const raw = this.audio.currentTime;
      this.clock = {
        media: carried,
        wall: performance.now(),
        rate: speed,
        sample: Number.isFinite(raw) ? raw : 0,
      };
      return;
    }
    this.resetClock();
  }

  setLoop(on: boolean) {
    this.loop = on;
  }

  seek(time: number) {
    const cap = this.duration > 0 ? this.duration : Math.max(0, time);
    this.holdTime = Math.min(cap, Math.max(0, time));
    if (!this.playing) this.pitchSnap = true;
    this.resetClock();
    this.commitHold();
  }

  /** True once after a paused seek, so the roll can snap the pitch window. */
  consumePitchSnap(): boolean {
    const snap = this.pitchSnap;
    this.pitchSnap = false;
    return snap;
  }

  private commitHold() {
    if (this.holding || this.holdTime == null) return;
    this.holding = true;
    try {
      const next = this.holdTime;
      const write = (audio: HTMLAudioElement) => {
        if (audio.readyState < 1) return;
        if (Math.abs((audio.currentTime || 0) - next) <= 0.03) return;
        try {
          audio.currentTime = next;
        } catch {
          /* not seekable until the element has metadata */
        }
      };
      write(this.audio);
      if (this.hasBacking) write(this.backing);
      const parked = this.audio.readyState >= 2
        && Math.abs((this.audio.currentTime || 0) - next) <= 0.05;
      if (parked) this.holdTime = null;
      this.stopOsc();
      this.onTick?.();
    } finally {
      this.holding = false;
    }
  }

  toggle() {
    if (this.playing) {
      this.pause();
      this.onTick?.();
      return;
    }
    this.start();
  }

  start() {
    this.ctx = getAudioContext();
    this.ensureGraph();
    void this.ctx.resume();
    this.setSpeed(this.speed);
    this.applyGains();
    if (this.hasBacking) {
      this.place(this.backing, this.audio.currentTime || 0);
      void this.backing.play().catch(() => undefined);
    }
    void this.audio.play().then(() => {
      this.holdTime = null;
      this.resetClock();
      this.tick();
    }).catch(() => {
      this.pause();
      this.onEnded?.();
    });
  }

  pause() {
    this.audio.pause();
    this.backing.pause();
    this.stopOsc();
    cancelAnimationFrame(this.raf);
    this.resetClock();
  }

  private place(audio: HTMLAudioElement, time: number) {
    const apply = () => {
      try {
        audio.currentTime = time;
      } catch {
        /* a seek can still be rejected right as metadata arrives */
      }
    };
    if (audio.readyState >= 1) {
      apply();
      return;
    }
    audio.addEventListener('loadedmetadata', apply, { once: true });
  }

  private ensureGraph() {
    if (this.connected || !this.ctx) return;
    const vocalSource = this.ctx.createMediaElementSource(this.audio);
    const backingSource = this.ctx.createMediaElementSource(this.backing);
    this.mediaGain = this.ctx.createGain();
    this.backingGain = this.ctx.createGain();
    this.guideGain = this.ctx.createGain();
    vocalSource.connect(this.mediaGain);
    backingSource.connect(this.backingGain);
    this.mediaGain.connect(this.ctx.destination);
    this.backingGain.connect(this.ctx.destination);
    this.guideGain.connect(this.ctx.destination);
    this.connected = true;
    this.applyGains();
  }

  private applyGains() {
    if (!this.ctx || !this.mediaGain || !this.backingGain || !this.guideGain) return;
    const now = this.ctx.currentTime;
    const media = this.library ? this.vocalsLevel : (this.mode === 'guide' ? 0 : 0.9);
    const backing = this.library ? this.backingLevel : 0;
    const guide = this.library
      ? this.guideLevel
      : (this.mode === 'original' ? 0 : 1);
    this.mediaGain.gain.setTargetAtTime(Math.max(0, media), now, 0.015);
    this.backingGain.gain.setTargetAtTime(Math.max(0, backing), now, 0.015);
    this.guideGain.gain.setTargetAtTime(Math.max(0, guide), now, 0.015);
  }

  private guideOn(): boolean {
    if (this.library) return this.guideLevel > 0.02;
    return this.mode !== 'original';
  }

  private noteAt(time: number): MelodyNote | null {
    for (let i = 0; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (time >= note.start && time < note.start + note.duration) return note;
    }
    return null;
  }

  private syncGuide(time: number) {
    if (!this.ctx || !this.guideGain || !this.guideOn() || !this.playing) {
      this.stopOsc();
      return;
    }
    const note = this.noteAt(time);
    const midi = note ? note.midi + this.transpose : null;
    if (midi === this.currentMidi) return;
    this.stopOsc();
    if (midi == null) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const real = new Float32Array([0, 1, 0.42, 0.18, 0.08, 0.03]);
    const imag = new Float32Array(real.length);
    osc.setPeriodicWave(this.ctx.createPeriodicWave(real, imag));
    osc.frequency.value = midiToHz(midi);
    gain.gain.value = 0.0001;
    osc.connect(gain);
    gain.connect(this.guideGain);
    osc.start();
    gain.gain.exponentialRampToValueAtTime(0.28, this.ctx.currentTime + 0.02);
    this.osc = osc;
    this.oscGain = gain;
    this.currentMidi = midi;
  }

  private stopOsc() {
    if (!this.osc || !this.oscGain || !this.ctx) {
      this.osc = null;
      this.oscGain = null;
      this.currentMidi = null;
      return;
    }
    const osc = this.osc;
    const gain = this.oscGain;
    const now = this.ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(Math.max(gain.gain.value, 0.0001), now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
    osc.stop(now + 0.04);
    this.osc = null;
    this.oscGain = null;
    this.currentMidi = null;
  }

  private alignBacking() {
    if (!this.hasBacking || this.backing.readyState < 1) return;
    const drift = this.backing.currentTime - this.audio.currentTime;
    if (Math.abs(drift) > 0.08) this.place(this.backing, this.audio.currentTime);
  }

  private tick = () => {
    if (this.audio.paused) return;
    const a = this.pointA;
    const b = this.pointB;
    if (this.loop && a != null && b != null && b > a + 0.05 && this.audio.currentTime >= b - 0.02) {
      this.place(this.audio, a);
      if (this.hasBacking) this.place(this.backing, a);
      this.stopOsc();
    } else {
      this.alignBacking();
    }
    this.syncGuide(this.audio.currentTime);
    this.onTick?.();
    this.raf = requestAnimationFrame(this.tick);
  };
}
