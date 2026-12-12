import { midiToHz } from '../melody/pitch';
import type { MelodyNote } from '../melody/pitch';
import { getAudioContext } from '../audio/context';

export type PlayMode = 'original' | 'guide' | 'mix';

export class PracticePlayer {
  readonly audio = new Audio();
  notes: MelodyNote[] = [];
  transpose = 0;
  mode: PlayMode = 'mix';
  speed = 1;
  loop = false;
  pointA: number | null = null;
  pointB: number | null = null;
  duration = 0;
  onTick: (() => void) | null = null;
  onEnded: (() => void) | null = null;

  private ctx: AudioContext | null = null;
  private mediaGain: GainNode | null = null;
  private guideGain: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private oscGain: GainNode | null = null;
  private currentMidi: number | null = null;
  private url: string | null = null;
  private raf = 0;
  private connected = false;

  constructor() {
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.audio.preservesPitch = true;
    const webkit = this.audio as HTMLAudioElement & { webkitPreservesPitch?: boolean };
    webkit.webkitPreservesPitch = true;
    this.audio.addEventListener('ended', () => {
      this.stopOsc();
      cancelAnimationFrame(this.raf);
      this.onEnded?.();
      this.onTick?.();
    });
  }

  get preservesPitch(): boolean {
    return this.audio.preservesPitch !== false;
  }

  get playing(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  get currentTime(): number {
    return this.audio.currentTime || 0;
  }

  load(blob: Blob, duration: number) {
    this.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.duration = duration;
    this.audio.src = this.url;
    this.audio.load();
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
    if (mode === 'original') this.stopOsc();
  }

  setSpeed(speed: number) {
    this.speed = speed;
    this.audio.playbackRate = speed;
    this.audio.preservesPitch = true;
    const webkit = this.audio as HTMLAudioElement & { webkitPreservesPitch?: boolean };
    webkit.webkitPreservesPitch = true;
  }

  setLoop(on: boolean) {
    this.loop = on;
  }

  seek(time: number) {
    const next = Math.min(this.duration || 0, Math.max(0, time));
    try {
      this.audio.currentTime = next;
    } catch {
      this.audio.addEventListener('loadedmetadata', () => {
        this.audio.currentTime = next;
      }, { once: true });
    }
    this.stopOsc();
    this.onTick?.();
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
    const started = this.audio.play();
    void started.then(() => {
      this.tick();
    }).catch(() => {
      this.onEnded?.();
    });
  }

  pause() {
    this.audio.pause();
    this.stopOsc();
    cancelAnimationFrame(this.raf);
  }

  private ensureGraph() {
    if (this.connected || !this.ctx) return;
    const source = this.ctx.createMediaElementSource(this.audio);
    this.mediaGain = this.ctx.createGain();
    this.guideGain = this.ctx.createGain();
    source.connect(this.mediaGain);
    this.mediaGain.connect(this.ctx.destination);
    this.guideGain.connect(this.ctx.destination);
    this.connected = true;
    this.applyGains();
  }

  private applyGains() {
    if (!this.ctx || !this.mediaGain || !this.guideGain) return;
    const now = this.ctx.currentTime;
    const media = this.mode === 'guide' ? 0.0001 : 0.9;
    const guide = this.mode === 'original' ? 0.0001 : 1;
    this.mediaGain.gain.setTargetAtTime(media, now, 0.015);
    this.guideGain.gain.setTargetAtTime(guide, now, 0.015);
  }

  private noteAt(time: number): MelodyNote | null {
    for (let i = 0; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (time >= note.start && time < note.start + note.duration) return note;
    }
    return null;
  }

  private syncGuide(time: number) {
    if (!this.ctx || !this.guideGain || this.mode === 'original' || !this.playing) {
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

  private tick = () => {
    if (this.audio.paused) return;
    const a = this.pointA;
    const b = this.pointB;
    if (this.loop && a != null && b != null && b > a + 0.05 && this.audio.currentTime >= b - 0.02) {
      this.audio.currentTime = a;
      this.stopOsc();
    }
    this.syncGuide(this.audio.currentTime);
    this.onTick?.();
    this.raf = requestAnimationFrame(this.tick);
  };
}
