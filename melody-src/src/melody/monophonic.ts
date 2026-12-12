import type { MelodyNote } from './pitch';

export type FilterSettings = {
  onsetThresh: number;
  frameThresh: number;
  minNoteLen: number;
  minDur: number;
  minAmpRatio: number;
  continuity: number;
  minFreq: number;
  maxFreq: number;
  energyTolerance: number;
};

export function filterSettings(amount: number): FilterSettings {
  const t = Math.min(1, Math.max(0, amount / 100));
  return {
    onsetThresh: 0.18 + t * 0.4,
    frameThresh: 0.05 + t * 0.3,
    minNoteLen: Math.round(3 + t * 9),
    minDur: 0.05 + t * 0.13,
    minAmpRatio: 0.1 + t * 0.45,
    continuity: 0.22 + t * 0.85,
    minFreq: 115 + t * 50,
    maxFreq: 1600 - t * 550,
    energyTolerance: Math.round(22 - t * 12),
  };
}

function fixIsolatedOctaves(notes: MelodyNote[]): MelodyNote[] {
  const out = notes.map((note) => ({ ...note }));
  for (let i = 1; i < out.length - 1; i++) {
    const prev = out[i - 1].midi;
    const next = out[i + 1].midi;
    const current = out[i].midi;
    if (Math.abs(prev - next) > 7) continue;
    if (Math.abs(current - prev) < 10 || Math.abs(current - next) < 10) continue;
    const center = (prev + next) / 2;
    let best = current;
    let bestDist = Math.abs(current - center);
    for (const shift of [-24, -12, 12, 24]) {
      const alt = current + shift;
      if (alt < 40 || alt > 96) continue;
      const dist = Math.abs(alt - center);
      if (dist + 1 < bestDist) {
        best = alt;
        bestDist = dist;
      }
    }
    out[i].midi = best;
  }
  return out;
}

function mergeLegato(notes: MelodyNote[], gapLimit: number): MelodyNote[] {
  const out: MelodyNote[] = [];
  for (const note of notes) {
    const prev = out[out.length - 1];
    const gap = prev ? note.start - (prev.start + prev.duration) : Infinity;
    const continuation = !!prev && (gap < gapLimit || (gap < 0.2 && note.amplitude < prev.amplitude * 0.75));
    if (prev && prev.midi === note.midi && continuation) {
      const end = Math.max(prev.start + prev.duration, note.start + note.duration);
      prev.duration = end - prev.start;
      prev.amplitude = Math.max(prev.amplitude, note.amplitude);
    } else {
      out.push({ ...note });
    }
  }
  return out;
}

/** Join a run of short, nearly-same pitches into one note. Basic Pitch often slices a wavering vocal note this way. */
function snapQuietDrift(notes: MelodyNote[]): MelodyNote[] {
  const out: MelodyNote[] = [];
  for (const note of notes) {
    const prev = out[out.length - 1];
    const gap = prev ? note.start - (prev.start + prev.duration) : Infinity;
    const interval = prev ? Math.abs(note.midi - prev.midi) : Infinity;
    if (prev && interval <= 1 && interval > 0 && gap < 0.2) {
      const louder = note.amplitude >= prev.amplitude ? note : prev;
      const quieter = louder === note ? prev : note;
      if (quieter.amplitude < louder.amplitude * 0.6) {
        const stop = Math.max(prev.start + prev.duration, note.start + note.duration);
        out[out.length - 1] = {
          start: prev.start,
          duration: stop - prev.start,
          midi: louder.midi,
          amplitude: louder.amplitude,
        };
        continue;
      }
    }
    out.push({ ...note });
  }
  return out;
}

function collapseWobble(notes: MelodyNote[]): MelodyNote[] {
  const out: MelodyNote[] = [];
  let index = 0;
  while (index < notes.length) {
    let end = index + 1;
    while (end < notes.length) {
      const prev = notes[end - 1];
      const next = notes[end];
      const gap = next.start - (prev.start + prev.duration);
      if (gap > 0.12 || Math.abs(next.midi - prev.midi) > 2) break;
      if (prev.duration > 0.28 && next.duration > 0.28) break;
      end += 1;
    }
    const run = notes.slice(index, end);
    const wobble = run.length >= 2 && run.every((note) => note.duration <= 0.3);
    if (wobble) {
      let weight = 0;
      let weightedMidi = 0;
      let amplitude = 0;
      for (const note of run) {
        const w = note.duration * Math.max(0.05, note.amplitude);
        weightedMidi += note.midi * w;
        weight += w;
        amplitude = Math.max(amplitude, note.amplitude);
      }
      const start = run[0].start;
      const stop = run[run.length - 1].start + run[run.length - 1].duration;
      out.push({
        start,
        duration: Math.max(0.05, stop - start),
        midi: Math.round(weightedMidi / Math.max(1e-6, weight)),
        amplitude,
      });
      index = end;
    } else {
      out.push({ ...notes[index] });
      index += 1;
    }
  }
  return out;
}

/** Fold short chromatic neighbors into the longer note. Pitch drift from vibrato shows up as these. */
function absorbOrnaments(notes: MelodyNote[], amount: number): MelodyNote[] {
  if (amount < 20 || notes.length < 2) return notes.map((note) => ({ ...note }));
  const out: MelodyNote[] = [{ ...notes[0] }];
  for (let i = 1; i < notes.length; i++) {
    const note = { ...notes[i] };
    const prev = out[out.length - 1];
    const gap = note.start - (prev.start + prev.duration);
    const interval = Math.abs(prev.midi - note.midi);
    const longer = Math.max(prev.duration, note.duration);
    const shorter = Math.min(prev.duration, note.duration);
    if (interval <= 1 && gap < 0.12 && shorter < longer * 0.7 && shorter < 0.26) {
      const end = Math.max(prev.start + prev.duration, note.start + note.duration);
      const winner = note.duration >= prev.duration ? note : prev;
      out[out.length - 1] = {
        start: prev.start,
        duration: end - prev.start,
        midi: winner.midi,
        amplitude: Math.max(prev.amplitude, note.amplitude),
      };
    } else {
      out.push(note);
    }
  }
  return out;
}

export function extractMonophonic(notes: MelodyNote[], amount: number): MelodyNote[] {
  const settings = filterSettings(amount);
  const ranged = notes.filter((note) => {
    if (!Number.isFinite(note.amplitude) || note.amplitude <= 0) return false;
    if (note.duration < settings.minDur) return false;
    const hz = 440 * 2 ** ((note.midi - 69) / 12);
    return hz >= settings.minFreq && hz <= settings.maxFreq;
  });
  if (!ranged.length) return [];

  const maxAmp = Math.max(...ranged.map((note) => note.amplitude));
  const floor = maxAmp * settings.minAmpRatio;
  const pool = ranged
    .filter((note) => note.amplitude >= floor)
    .sort((a, b) => a.start - b.start || b.amplitude - a.amplitude);
  if (!pool.length) return [];

  const score = new Array<number>(pool.length).fill(0);
  const prev = new Array<number>(pool.length).fill(-1);
  for (let i = 0; i < pool.length; i++) {
    const salience = pool[i].amplitude * Math.sqrt(Math.min(pool[i].duration, 1.2));
    score[i] = salience;
    for (let j = 0; j < i; j++) {
      const gap = pool[i].start - (pool[j].start + pool[j].duration);
      if (gap < -0.04) continue;
      const interval = Math.abs(pool[i].midi - pool[j].midi);
      let bonus = 0;
      if (interval === 0) bonus = 0.24;
      else if (interval <= 2) bonus = 0.18;
      else if (interval <= 5) bonus = 0.08;
      else if (interval <= 7) bonus = 0.01;
      else if (interval <= 12) bonus = -0.2;
      else bonus = -0.48;
      if (gap > 0.45) bonus -= Math.min(1.4, gap) * 0.14;
      else if (gap < 0.08) bonus += 0.05;
      const next = score[j] + salience + bonus * settings.continuity;
      if (next > score[i]) {
        score[i] = next;
        prev[i] = j;
      }
    }
  }

  let best = 0;
  for (let i = 1; i < score.length; i++) {
    if (score[i] > score[best]) best = i;
  }
  const path: MelodyNote[] = [];
  for (let i = best; i >= 0; i = prev[i]) path.push(pool[i]);
  path.reverse();
  const gapLimit = 0.05 + (Math.min(100, Math.max(0, amount)) / 100) * 0.12;
  const cleaned = fixIsolatedOctaves(path);
  const merged = mergeLegato(absorbOrnaments(mergeLegato(cleaned, gapLimit), amount), gapLimit);
  if (amount < 15) return merged;
  return mergeLegato(snapQuietDrift(collapseWobble(merged)), gapLimit);
}
