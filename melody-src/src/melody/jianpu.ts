import { noteName, prefersFlats, type Mode } from './key';
import type { MelodyNote } from './pitch';

const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];

export type JianpuToken = {
  degree: number;
  accidental: '' | '♯' | '♭';
  highDots: number;
  lowDots: number;
  name: string;
};

export function referenceTonicMidi(tonicPc: number, notes: MelodyNote[]): number {
  const pc = ((tonicPc % 12) + 12) % 12;
  if (!notes.length) return 60 + pc;
  const midis = notes.map((note) => note.midi).sort((a, b) => a - b);
  const median = midis[Math.floor((midis.length - 1) / 2)];
  let best = pc;
  let bestDist = Infinity;
  for (let octave = 0; octave <= 10; octave++) {
    const candidate = pc + octave * 12;
    const dist = Math.abs(candidate - median);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

export function toJianpu(midi: number, tonicPc: number, mode: Mode, refMidi: number): JianpuToken {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  const tonic = ((tonicPc % 12) + 12) % 12;
  const rel = (pc - tonic + 12) % 12;
  const scale = mode === 'major' ? MAJOR_SCALE : MINOR_SCALE;
  const flat = prefersFlats(tonic, mode);
  const exact = scale.indexOf(rel);
  let degree = 1;
  let accidental: JianpuToken['accidental'] = '';
  if (exact >= 0) {
    degree = exact + 1;
  } else {
    // Spelling depends only on the scale degree, not on whether the key uses
    // sharps or flats, so transposing keeps the same 簡譜 numbers.
    const sharpOf = scale.indexOf((rel + 11) % 12);
    const flatOf = scale.indexOf((rel + 1) % 12);
    const flatDegrees = new Set([2, 3, 6, 7]);
    if (flatOf >= 0 && flatDegrees.has(flatOf + 1)) {
      degree = flatOf + 1;
      accidental = '♭';
    } else if (sharpOf >= 0) {
      degree = sharpOf + 1;
      accidental = '♯';
    } else if (flatOf >= 0) {
      degree = flatOf + 1;
      accidental = '♭';
    }
  }
  const octaves = Math.floor((Math.round(midi) - refMidi) / 12);
  return {
    degree,
    accidental,
    highDots: Math.max(0, octaves),
    lowDots: Math.max(0, -octaves),
    name: noteName(midi, flat),
  };
}
