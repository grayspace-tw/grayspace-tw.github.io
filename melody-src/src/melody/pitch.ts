export function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export type MelodyNote = {
  start: number;
  duration: number;
  midi: number;
  amplitude: number;
};
