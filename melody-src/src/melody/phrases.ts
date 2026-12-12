import { referenceTonicMidi, toJianpu } from './jianpu';
import type { Mode } from './key';
import type { MelodyNote } from './pitch';

export function jianpuPreview(notes: MelodyNote[], tonicPc: number, mode: Mode, limit = 8): string {
  if (!notes.length) return '';
  const ref = referenceTonicMidi(tonicPc, notes);
  const shown = notes.slice(0, limit).map((note) => {
    const token = toJianpu(note.midi, tonicPc, mode, ref);
    const octave = token.highDots > 0
      ? "'".repeat(Math.min(2, token.highDots))
      : ','.repeat(Math.min(2, token.lowDots));
    return `${token.accidental}${token.degree}${octave}`;
  });
  return shown.join(' ') + (notes.length > limit ? ' …' : '');
}
