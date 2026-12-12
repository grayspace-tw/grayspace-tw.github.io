/// <reference types="vite/client" />

import type { MelodyNote } from './melody/pitch';

export type MelodyDebug = {
  state: () => Record<string, unknown>;
  extract: (notes: MelodyNote[], amount: number) => MelodyNote[];
  yinHz: (freq: number) => number | null;
  demoPitches: number[];
  seek: (time: number) => void;
};

declare global {
  const __MELODY_BUILD_ID__: string;
  interface Window {
    __melody?: MelodyDebug;
  }
}
