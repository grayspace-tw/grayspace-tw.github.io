import type { MelodyNote } from '../melody/pitch';
import { midiToHz } from '../melody/pitch';

export const DEMO_PITCHES = [60, 62, 64, 67, 72, 69, 67, 64, 60];

function addSine(data: Float32Array, sampleRate: number, start: number, dur: number, freq: number, amp: number) {
  const i0 = Math.max(0, Math.floor(start * sampleRate));
  const i1 = Math.min(data.length, Math.floor((start + dur) * sampleRate));
  for (let i = i0; i < i1; i++) {
    const t = (i - i0) / sampleRate;
    data[i] += amp * Math.sin(2 * Math.PI * freq * t);
  }
}

function addVocal(data: Float32Array, sampleRate: number, start: number, dur: number, midi: number, amp: number) {
  const freq = midiToHz(midi);
  const i0 = Math.max(0, Math.floor(start * sampleRate));
  const i1 = Math.min(data.length, Math.floor((start + dur) * sampleRate));
  const harmonics = [1, 0.32, 0.14, 0.05];
  for (let i = i0; i < i1; i++) {
    const t = (i - i0) / sampleRate;
    const env = Math.min(1, t / 0.03) * Math.min(1, Math.max(0, (dur - t) / 0.055));
    const vibrato = 1 + 0.003 * Math.sin(2 * Math.PI * 5 * t);
    let sample = 0;
    for (let h = 0; h < harmonics.length; h++) {
      sample += harmonics[h] * Math.sin(2 * Math.PI * freq * (h + 1) * vibrato * t);
    }
    data[i] += amp * env * sample;
  }
}

export function demoNotePlan(sampleRate = 22050): { notes: MelodyNote[]; duration: number; sampleRate: number } {
  const lead = 0.16;
  const step = 0.5;
  const dur = 0.4;
  const lastDur = 0.7;
  const duration = lead + (DEMO_PITCHES.length - 1) * step + lastDur + 0.4;
  const notes = DEMO_PITCHES.map((midi, index) => ({
    start: lead + index * step,
    duration: index === DEMO_PITCHES.length - 1 ? lastDur : dur,
    midi,
    amplitude: 0.8,
  }));
  return { notes, duration, sampleRate };
}

/** Vocal-range phrase plus low bass and high hiss, so the bandpass has something to remove. */
export function makeDemoBuffer(): AudioBuffer {
  const { notes, duration, sampleRate } = demoNotePlan();
  const length = Math.ceil(duration * sampleRate);
  const buffer = new AudioBuffer({ length, numberOfChannels: 1, sampleRate });
  const data = buffer.getChannelData(0);
  addSine(data, sampleRate, 0, duration, 70, 0.28);
  addSine(data, sampleRate, 0, duration, 7800, 0.12);
  for (const note of notes) addVocal(data, sampleRate, note.start, note.duration, note.midi, 0.5);
  const fade = Math.floor(0.012 * sampleRate);
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    data[i] *= g;
    data[data.length - 1 - i] *= g;
  }
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  if (peak > 0.95) {
    const gain = 0.95 / peak;
    for (let i = 0; i < data.length; i++) data[i] *= gain;
  }
  return buffer;
}
