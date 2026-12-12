export type Mode = 'major' | 'minor';

export type KeyEstimate = {
  tonic: number;
  mode: Mode;
};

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
