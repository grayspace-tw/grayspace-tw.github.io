/// <reference types="vite/client" />

import type { MelodyNote } from './melody/pitch';

export type MelodyDebug = {
  state: () => Record<string, unknown>;
  extract: (notes: MelodyNote[], amount: number) => MelodyNote[];
  yinHz: (freq: number) => number | null;
  demoPitches: number[];
};

declare global {
  interface Window {
    __melody?: MelodyDebug;
  }
}
