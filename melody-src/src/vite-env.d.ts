/// <reference types="vite/client" />

import type { MelodyNote } from './melody/pitch';

export type RollTraceRow = {
  t: number;
  t0: number;
  span: number;
  playheadX: number;
  minMidi: number;
  maxMidi: number;
  glyphs: { text: string; start: number; lane: number }[];
};

export type MelodyDebug = {
  state: () => Record<string, unknown>;
  extract: (notes: MelodyNote[], amount: number) => MelodyNote[];
  yinHz: (freq: number) => number | null;
  demoPitches: number[];
  seek: (time: number) => void;
  armRollTrace: () => void;
  takeRollTrace: () => RollTraceRow[];
};

declare global {
  const __MELODY_BUILD_ID__: string;
  interface Window {
    __melody?: MelodyDebug;
  }
}
