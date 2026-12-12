import type { MelodyNote } from '../melody/pitch';

export type PitchMark = {
  time: number;
  midi: number;
  color: string;
};

export type RollView = {
  t0: number;
  t1: number;
  padL: number;
  width: number;
  height: number;
  minMidi: number;
  maxMidi: number;
};

function color(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function fitCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; width: number; height: number } | null {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 2 || height < 2) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pxW = Math.floor(width * dpr);
  const pxH = Math.floor(height * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

export function paintWaveform(canvas: HTMLCanvasElement, peaks: ArrayLike<number>) {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, width, height } = fitted;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = color('--plot', '#f7f1e6');
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = color('--note', '#0f6e6e');
  const mid = height / 2;
  const n = peaks.length;
  if (!n) return;
  const barW = width / n;
  for (let i = 0; i < n; i++) {
    const amp = Math.max(0, Math.min(1, peaks[i]));
    const h = Math.max(1, amp * (height - 8));
    ctx.globalAlpha = 0.9;
    ctx.fillRect(i * barW, mid - h / 2, Math.max(1, barW - 1), h);
  }
  ctx.globalAlpha = 1;
}

export function timeAt(x: number, view: RollView): number {
  const inner = Math.max(1, view.width - view.padL - 10);
  const rel = Math.min(1, Math.max(0, (x - view.padL) / inner));
  return view.t0 + rel * (view.t1 - view.t0);
}

export function drawRoll(
  canvas: HTMLCanvasElement,
  opts: {
    notes: MelodyNote[];
    duration: number;
    playhead: number;
    pointA: number | null;
    pointB: number | null;
    pitches: PitchMark[];
  },
): RollView | null {
  const fitted = fitCanvas(canvas);
  if (!fitted) return null;
  const { ctx, width, height } = fitted;
  const padL = 34;
  const padT = 12;
  const padB = 16;
  const duration = Math.max(0.5, opts.duration);
  let t0 = 0;
  let t1 = duration;
  if (duration > 16) {
    const windowSec = 12;
    const lead = windowSec * 0.28;
    let focus = opts.playhead;
    const showsNotes = opts.notes.some((note) => note.start < focus + (windowSec - lead) && note.start + note.duration > focus - lead);
    if (opts.notes.length && !showsNotes) {
      const upcoming = opts.notes.find((note) => note.start >= focus - 0.05);
      focus = (upcoming ?? opts.notes[opts.notes.length - 1]).start;
    }
    t0 = focus - lead;
    t1 = t0 + windowSec;
    if (t0 < 0) {
      t0 = 0;
      t1 = Math.min(duration, windowSec);
    }
    if (t1 > duration) {
      t1 = duration;
      t0 = Math.max(0, duration - windowSec);
    }
  }

  const midis = opts.notes.map((note) => note.midi);
  const minNote = midis.length ? Math.min(...midis) : 60;
  const maxNote = midis.length ? Math.max(...midis) : 72;
  const minMidi = minNote - 2;
  const maxMidi = Math.max(minMidi + 12, maxNote + 2);
  const view: RollView = { t0, t1, padL, width, height, minMidi, maxMidi };
  const innerW = width - padL - 10;
  const innerH = height - padT - padB;
  const xOf = (time: number) => padL + ((time - t0) / (t1 - t0)) * innerW;
  const yOf = (midi: number) => padT + ((maxMidi - midi) / (maxMidi - minMidi)) * innerH;
  const noteH = Math.min(22, Math.max(12, (innerH / (maxMidi - minMidi)) * 0.92));

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = color('--plot', '#f7f1e6');
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = color('--grid', '#e3d9cc');
  ctx.fillStyle = color('--muted', '#6e655c');
  ctx.font = '11px "WenQuanYi Micro Hei", sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const step = maxMidi - minMidi > 18 ? 2 : 1;
  for (let midi = Math.ceil(minMidi); midi <= maxMidi; midi += step) {
    const y = yOf(midi);
    ctx.globalAlpha = midi % 12 === 0 ? 0.9 : 0.35;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(width - 8, y);
    ctx.stroke();
    if (midi % 12 === 0) {
      ctx.globalAlpha = 1;
      const octave = Math.floor(midi / 12) - 1;
      ctx.fillText(`C${octave}`, padL - 4, y);
    }
  }
  ctx.globalAlpha = 1;

  if (opts.pointA != null && opts.pointB != null && opts.pointB > opts.pointA) {
    const x1 = xOf(opts.pointA);
    const x2 = xOf(opts.pointB);
    ctx.fillStyle = color('--mark', '#1d4e89');
    ctx.globalAlpha = 0.12;
    ctx.fillRect(Math.min(x1, x2), padT, Math.abs(x2 - x1), innerH);
    ctx.globalAlpha = 1;
  }

  const playhead = opts.playhead;
  opts.notes.forEach((note) => {
    const x = xOf(note.start);
    const w = Math.max(4, xOf(note.start + note.duration) - x);
    const y = yOf(note.midi) - noteH / 2;
    const active = playhead >= note.start && playhead < note.start + note.duration;
    ctx.fillStyle = active ? color('--note-on', '#c9842a') : color('--note', '#0f6e6e');
    ctx.globalAlpha = active ? 1 : 0.88;
    ctx.beginPath();
    ctx.roundRect(x, y, w, noteH, 4);
    ctx.fill();
  });
  ctx.globalAlpha = 1;

  for (const mark of [opts.pointA, opts.pointB]) {
    if (mark == null) continue;
    ctx.strokeStyle = color('--mark', '#1d4e89');
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(xOf(mark), padT);
    ctx.lineTo(xOf(mark), height - padB);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  for (const pitch of opts.pitches) {
    if (pitch.time < t0 || pitch.time > t1) continue;
    ctx.fillStyle = pitch.color;
    ctx.beginPath();
    ctx.arc(xOf(pitch.time), yOf(pitch.midi), 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  if (playhead >= t0 - 0.02 && playhead <= t1 + 0.02) {
    const px = xOf(Math.min(t1, Math.max(t0, playhead)));
    ctx.strokeStyle = color('--playhead', '#d4533b');
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 4);
    ctx.lineTo(px, height - 4);
    ctx.stroke();
    ctx.lineWidth = 1;
  }
  return view;
}
