import type { MelodyNote } from '../melody/pitch';

export type PitchMark = {
  time: number;
  midi: number;
  color: string;
};

export type RollLyric = {
  text: string;
  start: number;
  end: number;
  midi: number;
};

export type RollZoom = 'roomy' | 'standard';

export type RollGlyph = {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  midi: number;
  active: boolean;
};

export type RollView = {
  t0: number;
  t1: number;
  padL: number;
  plot: number;
  width: number;
  height: number;
  minMidi: number;
  maxMidi: number;
  glyphs: RollGlyph[];
  emptyHint: string | null;
};

type Box = { x: number; y: number; w: number; h: number };

const LYRIC_FONT = '700 15px "WenQuanYi Micro Hei", "Droid Sans Fallback", sans-serif';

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

function bounds(values: number[]): { lo: number; hi: number } | null {
  if (!values.length) return null;
  let lo = values[0];
  let hi = values[0];
  for (const value of values) {
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }
  return { lo, hi };
}

function overlapsTime(start: number, end: number, t0: number, t1: number): boolean {
  return start < t1 - 0.04 && end > t0 + 0.04;
}

function gapHint(
  playhead: number,
  notes: MelodyNote[],
  lyrics: RollLyric[] | undefined,
  cues: { text: string; start: number }[] | undefined,
  t0: number,
  t1: number,
): string | null {
  if (!cues?.length) return null;
  const noteHit = notes.some((note) => overlapsTime(note.start, note.start + note.duration, t0, t1));
  const lyricHit = (lyrics ?? []).some((glyph) => overlapsTime(glyph.start, glyph.end, t0, t1));
  if (noteHit || lyricHit) return null;
  const next = cues.find((cue) => cue.start >= t1 - 0.05)
    ?? cues.find((cue) => cue.start >= playhead - 0.05);
  if (!next) return '尾奏…';
  const lead = next === cues[0] || playhead < cues[0].start ? '前奏…' : '間奏…';
  return `${lead} 即將進入「${next.text}」`;
}

function wrapCue(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (ctx.measureText(text).width <= maxWidth) return [text];
  const cut = text.indexOf('「');
  if (cut > 0) {
    const head = text.slice(0, cut).trim();
    const tail = text.slice(cut);
    if (ctx.measureText(head).width <= maxWidth && ctx.measureText(tail).width <= maxWidth) return [head, tail];
  }
  const lines: string[] = [];
  let current = '';
  for (const ch of text) {
    const next = current + ch;
    if (current && ctx.measureText(next).width > maxWidth) {
      lines.push(current);
      current = ch;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [text];
}

function paintGapHint(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  maxWidth: number,
) {
  ctx.save();
  ctx.font = '600 13px "WenQuanYi Micro Hei", "Droid Sans Fallback", "PingFang TC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = wrapCue(ctx, text, maxWidth);
  const lineH = 18;
  const textW = Math.max(...lines.map((line) => ctx.measureText(line).width));
  const boxW = Math.min(maxWidth, Math.ceil(textW) + 22);
  const boxH = lines.length * lineH + 12;
  const x = cx - boxW / 2;
  const y = cy - boxH / 2;
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, 999);
  ctx.fillStyle = color('--plot', '#FFFFFF');
  ctx.globalAlpha = 0.94;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  ctx.strokeStyle = color('--line', '#E5E7EB');
  ctx.stroke();
  ctx.fillStyle = color('--muted', '#6B7280');
  lines.forEach((line, index) => {
    ctx.fillText(line, cx, y + 6 + lineH / 2 + index * lineH);
  });
  ctx.restore();
}

function hits(a: Box, b: Box, gap = 4): boolean {
  return a.x < b.x + b.w + gap
    && a.x + a.w + gap > b.x
    && a.y < b.y + b.h + gap
    && a.y + a.h + gap > b.y;
}

function lyricWindow(
  zoom: RollZoom,
  plot: number,
  duration: number,
  playhead: number,
  line: { start: number; end: number } | null | undefined,
): { t0: number; t1: number } {
  const roomy = zoom === 'roomy';
  const density = roomy ? 118 : 74;
  let windowSec = plot / Math.max(1, density);
  windowSec = roomy
    ? Math.min(3.45, Math.max(2.6, windowSec))
    : Math.min(6.2, Math.max(4.1, windowSec));
  windowSec = Math.min(windowSec, Math.max(0.5, duration));
  const lineNear = !!line && playhead >= line.start - 0.25 && playhead < line.end + 0.08;
  let t0 = playhead - windowSec * 0.32;
  if (line && lineNear) {
    const origin = line.start - Math.min(0.12, windowSec * 0.04);
    // Keep the sung character left of center, but scroll once the line runs past the window
    // so fast syllables are not crushed against the right edge.
    t0 = Math.max(origin, playhead - windowSec * 0.4);
  }
  let t1 = t0 + windowSec;
  if (t0 < 0) {
    t0 = 0;
    t1 = Math.min(duration, windowSec);
  }
  if (t1 > duration) {
    t1 = duration;
    t0 = Math.max(0, duration - windowSec);
  }
  return { t0, t1 };
}

function placeLyrics(
  ctx: CanvasRenderingContext2D,
  lyrics: RollLyric[],
  playhead: number,
  xOf: (time: number) => number,
  yOf: (midi: number) => number,
  noteH: number,
  t0: number,
  t1: number,
  padL: number,
  width: number,
  height: number,
): RollGlyph[] {
  const boxH = 20;
  const padX = 3;
  ctx.font = LYRIC_FONT;
  const items = lyrics
    .filter((glyph) => glyph.start < t1 + 0.08 && glyph.end > t0 - 0.45)
    .sort((a, b) => a.start - b.start || a.midi - b.midi);
  const placed: Box[] = [];
  const drawn: RollGlyph[] = [];
  for (const glyph of items) {
    const w = Math.ceil(ctx.measureText(glyph.text).width) + padX * 2;
    let x = xOf(glyph.start);
    const barY = yOf(glyph.midi);
    const above = barY - noteH / 2 - boxH - 2;
    const below = barY + noteH / 2 + 2;
    const step = boxH + 3;
    const candidates = [above, below, above - step, below + step, above - step * 2, below + step * 2]
      .filter((y) => y >= 2 && y + boxH <= height - 2);
    let chosenY = candidates[0] ?? Math.max(2, Math.min(height - boxH - 2, above));
    let found = false;
    for (const nudge of [0, 4, 8, 12]) {
      const nx = x + nudge;
      for (const y of candidates) {
        const box = { x: nx, y, w, h: boxH };
        if (!placed.some((prev) => hits(box, prev))) {
          x = nx;
          chosenY = y;
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      let bestScore = Number.POSITIVE_INFINITY;
      for (const y of candidates) {
        const box = { x, y, w, h: boxH };
        let score = 0;
        for (const prev of placed) {
          if (!hits(box, prev, 0)) continue;
          const overlapW = Math.min(box.x + box.w, prev.x + prev.w) - Math.max(box.x, prev.x);
          const overlapH = Math.min(box.y + box.h, prev.y + prev.h) - Math.max(box.y, prev.y);
          score += Math.max(0, overlapW) * Math.max(0, overlapH);
        }
        if (score < bestScore) {
          bestScore = score;
          chosenY = y;
        }
      }
    }
    placed.push({ x, y: chosenY, w, h: boxH });
    if (x + w < padL || x > width - 4) continue;
    drawn.push({
      text: glyph.text,
      x,
      y: chosenY,
      w,
      h: boxH,
      midi: glyph.midi,
      active: playhead >= glyph.start && playhead < glyph.end,
    });
  }
  return drawn;
}

function paintLyrics(
  ctx: CanvasRenderingContext2D,
  glyphs: RollGlyph[],
  yOf: (midi: number) => number,
  noteH: number,
  padL: number,
  width: number,
  height: number,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL - 1, 1, Math.max(1, width - padL - 2), Math.max(1, height - 2));
  ctx.clip();
  ctx.lineWidth = 1.5;
  ctx.font = LYRIC_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const glyph of glyphs) {
    const barY = yOf(glyph.midi);
    const barTop = barY - noteH / 2;
    const barBot = barY + noteH / 2;
    const anchorX = glyph.x + 9;
    ctx.strokeStyle = glyph.active ? color('--accent', '#2563EB') : color('--note-soft', '#93C5FD');
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    if (glyph.y + glyph.h <= barTop + 1) {
      ctx.moveTo(anchorX, glyph.y + glyph.h);
      ctx.lineTo(anchorX, barTop);
      ctx.stroke();
    } else if (glyph.y >= barBot - 1) {
      ctx.moveTo(anchorX, glyph.y);
      ctx.lineTo(anchorX, barBot);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  for (const glyph of glyphs) {
    ctx.save();
    if (glyph.active) {
      ctx.shadowColor = 'rgba(37, 99, 235, 0.25)';
      ctx.shadowBlur = 10;
    }
    ctx.beginPath();
    ctx.roundRect(glyph.x, glyph.y, glyph.w, glyph.h, 6);
    ctx.fillStyle = glyph.active ? color('--accent', '#2563EB') : color('--chip', '#1F2937');
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1;
    ctx.strokeStyle = glyph.active ? 'rgba(37, 99, 235, 0.25)' : 'rgba(255, 255, 255, 0.16)';
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(glyph.text, glyph.x + 3, glyph.y + glyph.h / 2);
    ctx.restore();
  }
  ctx.restore();
}

export function paintWaveform(canvas: HTMLCanvasElement, peaks: ArrayLike<number>) {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, width, height } = fitted;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = color('--plot', '#FFFFFF');
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = color('--note', '#60A5FA');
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
  const inner = Math.max(1, view.plot);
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
    lyrics?: RollLyric[];
    zoom?: RollZoom;
    transpose?: number;
    sectionMidis?: number[];
    line?: { start: number; end: number } | null;
    frame?: { min: number; max: number } | null;
    cues?: { text: string; start: number }[];
  },
): RollView | null {
  const fitted = fitCanvas(canvas);
  if (!fitted) return null;
  const { ctx, width, height } = fitted;
  const padL = 34;
  const padT = opts.zoom ? 6 : 12;
  const padB = opts.zoom ? 8 : 16;
  const labelBand = opts.zoom ? 30 : 0;
  const bottomBand = opts.zoom ? 28 : 0;
  const duration = Math.max(0.5, opts.duration);
  const plot = Math.max(1, width - padL - (opts.zoom ? 22 : 10));
  let t0 = 0;
  let t1 = duration;
  if (opts.zoom) {
    const windowed = lyricWindow(opts.zoom, plot, duration, opts.playhead, opts.line);
    t0 = windowed.t0;
    t1 = windowed.t1;
  } else if (duration > 16) {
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

  let minMidi = 58;
  let maxMidi = 74;
  if (opts.zoom) {
    const shift = opts.transpose ?? 0;
    const bases = opts.sectionMidis?.length
      ? opts.sectionMidis
      : opts.notes.map((note) => note.midi - shift);
    const range = bounds(bases) ?? { lo: 60, hi: 72 };
    const head = 8.2;
    let targetMin = range.lo - head;
    let targetMax = range.hi + head;
    if (targetMax - targetMin < 16) {
      const mid = (range.lo + range.hi) / 2;
      targetMin = mid - 8;
      targetMax = mid + 8;
    }
    const prev = opts.frame;
    if (!prev) {
      minMidi = targetMin;
      maxMidi = targetMax;
    } else {
      const glide = 0.22;
      minMidi = prev.min + (targetMin - prev.min) * glide;
      maxMidi = prev.max + (targetMax - prev.max) * glide;
      if (Math.abs(minMidi - targetMin) < 0.04) minMidi = targetMin;
      if (Math.abs(maxMidi - targetMax) < 0.04) maxMidi = targetMax;
    }
  } else {
    const span = bounds(opts.notes.map((note) => note.midi));
    const minNote = span ? span.lo : 60;
    const maxNote = span ? span.hi : 72;
    minMidi = minNote - 2;
    maxMidi = Math.max(minMidi + 12, maxNote + 2);
  }
  if (maxMidi - minMidi < 8) {
    const mid = (minMidi + maxMidi) / 2;
    minMidi = mid - 4;
    maxMidi = mid + 4;
  }

  const glyphs: RollGlyph[] = [];
  const emptyHint = opts.zoom
    ? gapHint(opts.playhead, opts.notes, opts.lyrics, opts.cues, t0, t1)
    : null;
  const view: RollView = { t0, t1, padL, plot, width, height, minMidi, maxMidi, glyphs, emptyHint };
  const innerTop = padT + labelBand;
  const innerH = Math.max(48, height - innerTop - padB - bottomBand);
  const xOf = (time: number) => padL + ((time - t0) / (t1 - t0)) * plot;
  const yOf = (midi: number) => innerTop + ((maxMidi - midi) / (maxMidi - minMidi)) * innerH;
  const noteH = opts.zoom
    ? Math.min(14, Math.max(8, (innerH / (maxMidi - minMidi)) * 0.55))
    : Math.min(22, Math.max(12, (innerH / (maxMidi - minMidi)) * 0.92));

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = color('--plot', '#FFFFFF');
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = color('--muted', '#6B7280');
  ctx.font = '11px "WenQuanYi Micro Hei", sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const step = !opts.zoom && maxMidi - minMidi > 18 ? 2 : 1;
  for (let midi = Math.ceil(minMidi); midi <= maxMidi; midi += step) {
    const y = yOf(midi);
    const octave = midi % 12 === 0;
    ctx.strokeStyle = octave ? color('--grid-strong', '#D1D5DB') : color('--grid', '#E5E7EB');
    ctx.globalAlpha = 1;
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
    ctx.fillStyle = color('--mark', '#2563EB');
    ctx.globalAlpha = 0.12;
    ctx.fillRect(Math.min(x1, x2), padT, Math.abs(x2 - x1), Math.max(1, height - padT - padB));
    ctx.globalAlpha = 1;
  }

  const playhead = opts.playhead;
  opts.notes.forEach((note) => {
    const x = xOf(note.start);
    const w = Math.max(3, xOf(note.start + note.duration) - x);
    const y = yOf(note.midi) - noteH / 2;
    const active = playhead >= note.start && playhead < note.start + note.duration;
    ctx.fillStyle = active ? color('--accent', '#2563EB') : color('--note', '#60A5FA');
    ctx.globalAlpha = active ? 1 : 0.95;
    if (active) {
      ctx.shadowColor = 'rgba(37, 99, 235, 0.25)';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.roundRect(x, y, w, noteH, 4);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
  });
  ctx.globalAlpha = 1;

  if (opts.zoom && opts.lyrics?.length) {
    const placed = placeLyrics(ctx, opts.lyrics, playhead, xOf, yOf, noteH, t0, t1, padL, width, height);
    glyphs.push(...placed);
    paintLyrics(ctx, placed, yOf, noteH, padL, width, height);
  }

  for (const mark of [opts.pointA, opts.pointB]) {
    if (mark == null) continue;
    ctx.strokeStyle = color('--mark', '#2563EB');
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
    ctx.strokeStyle = color('--playhead', '#2563EB');
    ctx.shadowColor = 'rgba(37, 99, 235, 0.25)';
    ctx.shadowBlur = 6;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 4);
    ctx.lineTo(px, height - 4);
    ctx.stroke();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1;
  }

  if (emptyHint) paintGapHint(ctx, emptyHint, padL + plot / 2, height / 2, Math.max(80, plot - 12));
  return view;
}
