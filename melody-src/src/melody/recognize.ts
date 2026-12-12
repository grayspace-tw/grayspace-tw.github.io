import { BasicPitch, noteFramesToTime, outputToNotesPoly } from '@spotify/basic-pitch';
import * as tf from '@tensorflow/tfjs';
import { applyVocalBandpass, resampleMono } from '../audio/buffer';
import { extractMonophonic, filterSettings } from './monophonic';
import type { MelodyNote } from './pitch';

export const MODEL_SAMPLE_RATE = 22050;

export type Activations = {
  frames: number[][];
  onsets: number[][];
  duration: number;
  lowDropDb: number;
  highDropDb: number | null;
};

let modelPromise: Promise<{ bp: BasicPitch; backend: string }> | null = null;

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

async function chooseBackend(): Promise<string> {
  const order = webglAvailable() ? ['webgl', 'cpu'] : ['cpu'];
  let last: unknown;
  for (const backend of order) {
    try {
      const ok = await tf.setBackend(backend);
      await tf.ready();
      if (ok && tf.getBackend() === backend) return backend;
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error('無法初始化辨識引擎');
}

export function loadRecognizer(onProgress: (ratio: number) => void): Promise<{ bp: BasicPitch; backend: string }> {
  if (!modelPromise) {
    modelPromise = (async () => {
      const backend = await chooseBackend();
      onProgress(0.02);
      const url = new URL('model/model.json', document.baseURI).href;
      const model = await tf.loadGraphModel(
        tf.io.browserHTTPRequest(url, {
          onProgress: (fraction) => onProgress(Math.max(0.02, Math.min(0.99, fraction))),
        }),
      );
      onProgress(1);
      return { bp: new BasicPitch(Promise.resolve(model)), backend };
    })().catch((error: unknown) => {
      modelPromise = null;
      throw error;
    });
  }
  return modelPromise;
}

function cloneMatrix(matrix: number[][]): number[][] {
  const copy = new Array<number[]>(matrix.length);
  for (let i = 0; i < matrix.length; i++) copy[i] = matrix[i].slice();
  return copy;
}

function clampNotes(notes: MelodyNote[], duration: number): MelodyNote[] {
  const out: MelodyNote[] = [];
  for (const note of notes) {
    let start = note.start;
    let dur = note.duration;
    if (start < 0) {
      dur += start;
      start = 0;
    }
    if (dur <= 0 || start >= duration) continue;
    if (start + dur > duration) dur = duration - start;
    if (dur < 0.04) continue;
    if (!Number.isFinite(note.midi) || !Number.isFinite(note.amplitude)) continue;
    out.push({
      start,
      duration: dur,
      midi: Math.round(note.midi),
      amplitude: note.amplitude,
    });
  }
  return out;
}

export function notesFromActivations(activations: Activations, amount: number): { melody: MelodyNote[]; polyCount: number } {
  if (!activations.frames.length || !activations.onsets.length) {
    return { melody: [], polyCount: 0 };
  }
  const settings = filterSettings(amount);
  const decode = (melodia: boolean) =>
    outputToNotesPoly(
      cloneMatrix(activations.frames),
      cloneMatrix(activations.onsets),
      settings.onsetThresh,
      settings.frameThresh,
      settings.minNoteLen,
      true,
      settings.maxFreq,
      settings.minFreq,
      melodia,
      settings.energyTolerance,
    );
  let poly;
  try {
    poly = decode(true);
  } catch {
    poly = decode(false);
  }
  const timed: MelodyNote[] = noteFramesToTime(poly).map((note) => ({
    start: note.startTimeSeconds,
    duration: note.durationSeconds,
    midi: note.pitchMidi,
    amplitude: note.amplitude,
  }));
  const clamped = clampNotes(timed, activations.duration);
  return { melody: extractMonophonic(clamped, amount), polyCount: clamped.length };
}

export async function transcribe(
  recognizer: BasicPitch,
  buffer: AudioBuffer,
  onProgress: (ratio: number) => void,
): Promise<Activations> {
  const filtered = await applyVocalBandpass(buffer);
  const modelBuffer = await resampleMono(filtered.buffer, MODEL_SAMPLE_RATE);
  const frames: number[][] = [];
  const onsets: number[][] = [];
  await recognizer.evaluateModel(
    modelBuffer,
    (frameChunk, onsetChunk) => {
      for (let i = 0; i < frameChunk.length; i++) frames.push(frameChunk[i]);
      for (let i = 0; i < onsetChunk.length; i++) onsets.push(onsetChunk[i]);
    },
    (ratio) => onProgress(Math.max(0, Math.min(1, ratio))),
  );
  return {
    frames,
    onsets,
    duration: buffer.duration,
    lowDropDb: filtered.lowDropDb,
    highDropDb: filtered.highDropDb,
  };
}
