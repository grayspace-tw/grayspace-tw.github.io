import type { MelodyNote } from './pitch';

export type Mode = 'major' | 'minor';

export type KeyEstimate = {
  tonic: number;
  mode: Mode;
};

const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];

const FLAT_MAJOR = new Set([1, 3, 5, 8, 10]);
const FLAT_MINOR = new Set([0, 2, 3, 5, 7, 10]);

export function prefersFlats(tonic: number, mode: Mode): boolean {
  return mode === 'major' ? FLAT_MAJOR.has(tonic) : FLAT_MINOR.has(tonic);
}

export function pitchClassName(pc: number, flat: boolean): string {
  const i = ((pc % 12) + 12) % 12;
  return (flat ? FLAT : SHARP)[i];
}

export function keyName(tonic: number, mode: Mode): string {
  return `${pitchClassName(tonic, prefersFlats(tonic, mode))} ${mode === 'major' ? '大調' : '小調'}`;
}

export function noteName(midi: number, flat: boolean): string {
  const rounded = Math.round(midi);
  const pc = ((rounded % 12) + 12) % 12;
  const octave = Math.floor(rounded / 12) - 1;
  return `${(flat ? FLAT : SHARP)[pc]}${octave}`;
}

function correlate(hist: number[], profile: number[]): number {
  const n = 12;
  let meanH = 0;
  let meanP = 0;
  for (let i = 0; i < n; i++) {
    meanH += hist[i];
    meanP += profile[i];
  }
  meanH /= n;
  meanP /= n;
  let num = 0;
  let dh = 0;
  let dp = 0;
  for (let i = 0; i < n; i++) {
    const h = hist[i] - meanH;
    const p = profile[i] - meanP;
    num += h * p;
    dh += h * h;
    dp += p * p;
  }
  return num / Math.sqrt(dh * dp + 1e-9);
}

export function estimateKey(notes: MelodyNote[]): KeyEstimate {
  const hist = new Array<number>(12).fill(0);
  for (const note of notes) {
    const pc = ((note.midi % 12) + 12) % 12;
    hist[pc] += Math.max(0.05, note.duration) * Math.max(0.05, note.amplitude);
  }
  const total = hist.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return { tonic: 0, mode: 'major' };

  let best: KeyEstimate = { tonic: 0, mode: 'major' };
  let bestScore = -Infinity;
  for (let tonic = 0; tonic < 12; tonic++) {
    const rotated = hist.map((_, index) => hist[(index + tonic) % 12]);
    const majorScore = correlate(rotated, MAJOR);
    const minorScore = correlate(rotated, MINOR);
    if (majorScore > bestScore) {
      bestScore = majorScore;
      best = { tonic, mode: 'major' };
    }
    if (minorScore > bestScore) {
      bestScore = minorScore;
      best = { tonic, mode: 'minor' };
    }
  }
  return best;
}
