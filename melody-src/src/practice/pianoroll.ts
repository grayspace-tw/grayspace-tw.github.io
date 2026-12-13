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
  /** Left edge, locked to the note-bar start. */
  x: number;
  /** Text baseline. */
  y: number;
  /** Advance width at the font size in `h`. */
  w: number;
  /** Font size in px. Shrinks toward 13 only when the next character starts closer than the base size. */
  h: number;
  midi: number;
  start: number;
  end: number;
  /**
   * Always 0. Characters stay above their own note: no stagger lane and no flip below the bar.
   */
  lane: number;
  active: boolean;
  /** 1 near the playhead. Sung characters ease toward 0.15; characters entering from the right ease up from 0.08. */
  alpha: number;
  /** Top of this character's note bar. The text baseline sits 7px above it. */
  barTop: number;
  /** Note-bar start x. The character's left edge is locked to this. */
  noteX: number;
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
  /** Pixel x of the playhead. Stays put while the roll scrolls. */
  playheadX: number;
  glyphs: RollGlyph[];
  emptyHint: string | null;
};

/** Fraction of the window behind the playhead, so the head stays at 45% of the plot. */
const PLAYHEAD_LEAD = 0.45;
/** Longest scroll span (the non-lyric overview). Its left edge is the trail the mic must fill. */
const OVERVIEW_SPAN = 12;
/**
 * Seconds of live pitch kept behind the playhead. Covers the left side of the
 * widest roll, plus a short pad so the oldest dot is clipped by the edge.
 */
export const PITCH_TRAIL_SEC = OVERVIEW_SPAN * PLAYHEAD_LEAD + 0.6;
/** Opacity of a lyric character as its center meets the right edge of the plot. */
const INCOMING_EDGE_ALPHA = 0.08;
/** Rightmost share of the plot over which upcoming characters fade in to 1. */
const INCOMING_FADE = 0.19;
/** Seconds of exponential smoothing for the vertical pitch window. */
const PITCH_TAU = 0.75;
/** Largest vertical move in one frame, so a new phrase cannot read as a page flip. */
const PITCH_MAX_STEP = 0.45;
const LYRIC_FAMILY = '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif';
/** Text baseline, in pixels above the note-bar top. Characters never drop below the bar. */
const LYRIC_ABOVE = 7;
const LYRIC_ROOMY_PX = 20;
const LYRIC_STANDARD_PX = 18;
const LYRIC_MIN_PX = 13;
/** Half of the active sticker stroke, so the outline stays inside the top of the plot. */
const LYRIC_HALO = 2.7;
/** Sung characters ease from 1 to this floor. They stay faintly visible instead of popping off. */
const SUNG_FADE_SEC = 0.9;
const SUNG_FADE_FLOOR = 0.15;
const IN_TUNE = '#10B981';
const NEAR_TUNE = '#F59E0B';
const OFF_TUNE = '#EF4444';

export type PitchTone = '' | 'ok' | 'near' | 'bad';

export type PitchDeviation = {
  cents: number | null;
  color: string;
  alpha: number;
  label: string | null;
  tone: PitchTone;
};

/** Sung midi minus the transposed target. Live pitch is not octave-folded. */
export function pitchDeviation(sungMidi: number, targetMidi: number | null): PitchDeviation {
  if (targetMidi == null || !Number.isFinite(sungMidi)) {
    return { cents: null, color: IN_TUNE, alpha: 0.55, label: null, tone: '' };
  }
  const cents = Math.round((sungMidi - targetMidi) * 100);
  const abs = Math.abs(cents);
  if (abs <= 35) {
    return { cents, color: IN_TUNE, alpha: 0.95, label: '準', tone: 'ok' };
  }
  const label = cents > 0 ? `↑ +${cents}¢` : `↓ ${cents}¢`;
  if (abs <= 80) return { cents, color: NEAR_TUNE, alpha: 1, label, tone: 'near' };
  return { cents, color: OFF_TUNE, alpha: 1, label, tone: 'bad' };
}

function targetMidiAt(notes: MelodyNote[], time: number): number | null {
  let found: number | null = null;
  for (const note of notes) {
    if (time >= note.start && time < note.start + note.duration) found = note.midi;
  }
  return found;
}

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

function lyricFontPx(zoom: RollZoom): number {
  return zoom === 'roomy' ? LYRIC_ROOMY_PX : LYRIC_STANDARD_PX;
}

function lyricFont(px: number): string {
  return `700 ${px}px ${LYRIC_FAMILY}`;
}

/**
 * Baseline 7px above the bar. If that would leave the face outside the plot,
 * move it down only far enough to clear the top edge, and never onto the bar.
 */
function lyricBaseline(barTop: number, basePx: number): number {
  const ideal = barTop - LYRIC_ABOVE;
  const minBaseline = 2 + basePx + LYRIC_HALO;
  if (ideal >= minBaseline) return ideal;
  return Math.min(barTop - 1, minBaseline);
}

function rollSpan(zoom: RollZoom, plot: number, duration: number): number {
  const roomy = zoom === 'roomy';
  // 332px of plot (a 390px phone) is exactly 2.50s, about 35% wider than the old 3.38s window.
  const density = roomy ? 332 / 2.5 : 74;
  let windowSec = plot / Math.max(1, density);
  windowSec = roomy
    ? Math.min(2.55, Math.max(2.50, windowSec))
    : Math.min(6.2, Math.max(4.25, windowSec));
  return Math.min(windowSec, Math.max(0.5, duration));
}

/** Fixed playhead lead. t0 may be negative so the head never jumps at the start or the end. */
function scrollWindow(span: number, playhead: number): { t0: number; t1: number } {
  const t0 = playhead - span * PLAYHEAD_LEAD;
  return { t0, t1: t0 + span };
}

function approach(current: number, target: number, dt: number): number {
  if (!(dt > 0) || current === target) return current;
  const alpha = 1 - Math.exp(-Math.min(0.05, dt) / PITCH_TAU);
  let next = current + (target - current) * alpha;
  const step = next - current;
  if (step > PITCH_MAX_STEP) next = current + PITCH_MAX_STEP;
  else if (step < -PITCH_MAX_STEP) next = current - PITCH_MAX_STEP;
  return next;
}

function lookaheadMidis(
  notes: MelodyNote[],
  lyrics: RollLyric[] | undefined,
  playhead: number,
  shift: number,
  span: number,
): number[] {
  const a = playhead - Math.max(1, span * PLAYHEAD_LEAD);
  const b = playhead + 4;
  const values: number[] = [];
  for (const note of notes) {
    if (note.start + note.duration <= a || note.start >= b) continue;
    values.push(note.midi - shift);
  }
  for (const glyph of lyrics ?? []) {
    if (glyph.end <= a || glyph.start >= b) continue;
    values.push(glyph.midi - shift);
  }
  return values;
}

function pitchTarget(
  lo: number,
  hi: number,
  innerH: number,
  abovePx: number,
  belowPx: number,
): { min: number; max: number } {
  const span = Math.max(0, hi - lo);
  const top = innerH > 1 ? Math.min(0.24, Math.max(0, abovePx) / innerH) : 0.16;
  const bot = innerH > 1 ? Math.min(0.24, Math.max(0, belowPx) / innerH) : 0.16;
  const denom = Math.max(0.52, 1 - top - bot);
  const range = Math.min(24, Math.max(18, span / denom));
  const mid = (lo + hi) / 2;
  const tilt = ((top - bot) / 2) * range;
  return { min: mid - range / 2 + tilt, max: mid + range / 2 + tilt };
}

function noteThickness(innerH: number, range: number): number {
  return Math.min(14, Math.max(8, (innerH / Math.max(1, range)) * 0.55));
}

/** Shift the window so a high note's lyric stays on canvas. Scale is kept when the bottom has room. */
function fitChipHeadroom(
  minMidi: number,
  maxMidi: number,
  lo: number,
  hi: number,
  innerTop: number,
  innerH: number,
  height: number,
): { min: number; max: number } {
  let min = minMidi;
  let max = maxMidi;
  for (let pass = 0; pass < 4; pass++) {
    const range = Math.max(1, max - min);
    const noteH = noteThickness(innerH, range);
    const yHi = innerTop + ((max - hi) / range) * innerH;
    const textTop = yHi - noteH / 2 - LYRIC_ABOVE - LYRIC_ROOMY_PX - LYRIC_HALO;
    if (textTop >= 2) return { min, max };
    const deficit = 2 - textTop;
    const px = innerH / range;
    const yLo = innerTop + ((max - lo) / range) * innerH;
    const slack = height - 4 - (yLo + noteH / 2);
    if (slack >= deficit) {
      const semis = deficit / px;
      return { min: min + semis, max: max + semis };
    }
    max += Math.max(0.4, deficit / px);
  }
  return { min, max };
}

/** Full opacity until the character ends and its ink has cleared the playhead, then a 0.9s ease to 0.15. */
function sungAlpha(visualTime: number, end: number, rightEdge: number, playheadX: number): number {
  if (!(visualTime > end) || rightEdge >= playheadX - 0.5) return 1;
  const age = visualTime - end;
  if (age >= SUNG_FADE_SEC) return SUNG_FADE_FLOOR;
  const t = age / SUNG_FADE_SEC;
  const eased = t * t * (3 - 2 * t);
  return 1 - (1 - SUNG_FADE_FLOOR) * eased;
}

/** Upcoming characters ramp from 0.08 at the right edge to 1 across the rightmost band of the plot. */
function incomingAlpha(centerX: number, padL: number, plot: number): number {
  const rel = plot > 0 ? (centerX - padL) / plot : 0.5;
  if (rel <= 1 - INCOMING_FADE) return 1;
  if (rel >= 1) return INCOMING_EDGE_ALPHA;
  const t = (1 - rel) / INCOMING_FADE;
  const s = t * t * (3 - 2 * t);
  return INCOMING_EDGE_ALPHA + (1 - INCOMING_EDGE_ALPHA) * s;
}

function placeLyrics(
  ctx: CanvasRenderingContext2D,
  lyrics: RollLyric[],
  zoom: RollZoom,
  playhead: number,
  playheadX: number,
  xOf: (time: number) => number,
  yOf: (midi: number) => number,
  noteH: number,
  padL: number,
  plot: number,
  width: number,
  height: number,
): RollGlyph[] {
  const ordered = lyrics
    .map((glyph, index) => ({ glyph, index }))
    .sort((a, b) => a.glyph.start - b.glyph.start || a.glyph.midi - b.glyph.midi || a.index - b.index);
  const basePx = lyricFontPx(zoom);
  const nearStart = playhead - 4;
  const nearEnd = playhead + 6;
  const near = ordered.filter((item) => item.glyph.end >= nearStart && item.glyph.start <= nearEnd);
  const starts = near.map((item) => xOf(item.glyph.start));
  const drawn: RollGlyph[] = [];
  for (let i = 0; i < near.length; i++) {
    const glyph = near[i].glyph;
    const x = starts[i];
    const gapPx = i + 1 < starts.length ? starts[i + 1] - x : Number.POSITIVE_INFINITY;
    const fontPx = gapPx < basePx ? Math.max(LYRIC_MIN_PX, Math.floor(gapPx - 1)) : basePx;
    ctx.font = lyricFont(fontPx);
    const w = Math.ceil(ctx.measureText(glyph.text).width);
    const barTop = yOf(glyph.midi) - noteH / 2;
    const y = lyricBaseline(barTop, basePx);
    if (x + w < padL - 2 || x > width - 2) continue;
    if (y < -2 || y - fontPx > height + 2) continue;
    drawn.push({
      text: glyph.text,
      x,
      y,
      w,
      h: fontPx,
      midi: glyph.midi,
      start: glyph.start,
      end: glyph.end,
      lane: 0,
      active: playhead >= glyph.start && playhead < glyph.end,
      alpha: Math.min(
        sungAlpha(playhead, glyph.end, x + w, playheadX),
        incomingAlpha(x + w / 2, padL, plot),
      ),
      barTop,
      noteX: x,
    });
  }
  return drawn;
}

function paintLyricGlyph(ctx: CanvasRenderingContext2D, glyph: RollGlyph) {
  ctx.save();
  ctx.globalAlpha = glyph.alpha;
  ctx.font = lyricFont(glyph.h);
  if (glyph.active) {
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 5.4;
    ctx.strokeText(glyph.text, glyph.x, glyph.y);
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 3.6;
    ctx.strokeText(glyph.text, glyph.x, glyph.y);
    ctx.fillStyle = '#2563EB';
    ctx.fillText(glyph.text, glyph.x, glyph.y);
  } else {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.lineWidth = 4;
    ctx.strokeText(glyph.text, glyph.x, glyph.y);
    ctx.fillStyle = '#111827';
    ctx.fillText(glyph.text, glyph.x, glyph.y);
  }
  ctx.restore();
}

function paintLyrics(
  ctx: CanvasRenderingContext2D,
  glyphs: RollGlyph[],
  padL: number,
  width: number,
  height: number,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL - 1, 1, Math.max(1, width - padL - 2), Math.max(1, height - 2));
  ctx.clip();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.setLineDash([]);
  for (const glyph of glyphs) {
    if (!glyph.active) paintLyricGlyph(ctx, glyph);
  }
  for (const glyph of glyphs) {
    if (glyph.active) paintLyricGlyph(ctx, glyph);
  }
  ctx.restore();
}

const CURVE_SOLID = '#4F46E5';
const CURVE_TURN = '#DB2777';

type CurvePoint = { x: number; y: number; turn: boolean };

function inMelisma(spans: { start: number; end: number }[], time: number): boolean {
  for (const span of spans) {
    if (time < span.start) return false;
    if (time < span.end) return true;
  }
  return false;
}

function strokeCurve(ctx: CanvasRenderingContext2D, points: CurvePoint[], from: number, to: number, turn: boolean) {
  if (to - from < 1) return;
  ctx.beginPath();
  ctx.moveTo(points[from].x, points[from].y);
  for (let i = from + 1; i <= to; i++) ctx.lineTo(points[i].x, points[i].y);
  if (turn) {
    ctx.strokeStyle = CURVE_TURN;
    ctx.lineWidth = 2.8;
    ctx.setLineDash([]);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  } else {
    ctx.strokeStyle = CURVE_SOLID;
    ctx.lineWidth = 2.5;
    ctx.setLineDash([]);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
  ctx.stroke();
}

/** Continuous original-vocal pitch. Multi-note characters are solid rose turns (玫紅實線). */
function paintVocalCurve(
  ctx: CanvasRenderingContext2D,
  contour: { hop: number; segments: number[][] },
  transpose: number,
  melisma: { start: number; end: number }[],
  xOf: (time: number) => number,
  yOf: (midi: number) => number,
  t0: number,
  t1: number,
  padL: number,
  width: number,
  height: number,
) {
  const hop = contour.hop;
  if (!(hop > 0) || !(t1 > t0)) return;
  const spans = melisma
    .filter((span) => span.end > t0 && span.start < t1)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, 0, Math.max(1, width - padL), height);
  ctx.clip();
  ctx.globalAlpha = 1;
  for (const segment of contour.segments) {
    if (segment.length < 3) continue;
    const start = segment[0];
    const last = start + (segment.length - 2) * hop;
    if (last < t0 || start > t1) continue;
    const points: CurvePoint[] = [];
    for (let i = 1; i < segment.length; i++) {
      const time = start + (i - 1) * hop;
      if (time < t0 - hop || time > t1 + hop) continue;
      points.push({
        x: xOf(time),
        y: yOf(segment[i] + transpose),
        turn: inMelisma(spans, time),
      });
    }
    let from = 0;
    while (from < points.length - 1) {
      const turn = points[from].turn;
      let to = from + 1;
      while (to < points.length - 1 && points[to].turn === turn) to += 1;
      strokeCurve(ctx, points, from, to, turn);
      from = to;
    }
  }
  ctx.restore();
}

function paintPitchDots(
  ctx: CanvasRenderingContext2D,
  pitches: PitchMark[],
  notes: MelodyNote[],
  xOf: (time: number) => number,
  yOf: (midi: number) => number,
  t0: number,
  t1: number,
  height: number,
) {
  for (const pitch of pitches) {
    if (pitch.time < t0 || pitch.time > t1) continue;
    const y = yOf(pitch.midi);
    if (y < -6 || y > height + 6) continue;
    const dev = pitchDeviation(pitch.midi, targetMidiAt(notes, pitch.time));
    ctx.globalAlpha = dev.alpha;
    ctx.fillStyle = dev.color;
    ctx.beginPath();
    ctx.arc(xOf(pitch.time), y, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function paintDeviationPill(
  ctx: CanvasRenderingContext2D,
  label: string,
  color: string,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  ctx.save();
  ctx.font = '700 12px "WenQuanYi Micro Hei", "Droid Sans Fallback", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const textW = Math.ceil(ctx.measureText(label).width);
  const pillH = 20;
  const pillW = textW + 12;
  let left = x + 10;
  if (left + pillW > width - 4) left = x - 10 - pillW;
  if (left < 2) left = 2;
  if (left + pillW > width - 2) left = Math.max(2, width - 2 - pillW);
  let top = Math.round(y - pillH / 2);
  if (top < 2) top = 2;
  if (top + pillH > height - 2) top = height - 2 - pillH;
  ctx.beginPath();
  ctx.roundRect(left, top, pillW, pillH, 999);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(label, left + 6, top + pillH / 2);
  ctx.restore();
}

function paintLiveCallout(
  ctx: CanvasRenderingContext2D,
  pitches: PitchMark[],
  notes: MelodyNote[],
  playhead: number,
  xOf: (time: number) => number,
  yOf: (midi: number) => number,
  width: number,
  height: number,
) {
  let live: PitchMark | null = null;
  let bestDt = Number.POSITIVE_INFINITY;
  for (const pitch of pitches) {
    const dt = Math.abs(pitch.time - playhead);
    if (dt > 0.35) continue;
    if (!live || dt < bestDt - 1e-4 || (Math.abs(dt - bestDt) <= 1e-4 && pitch.time >= live.time)) {
      live = pitch;
      bestDt = dt;
    }
  }
  if (!live) return;
  const target = targetMidiAt(notes, live.time);
  const dev = pitchDeviation(live.midi, target);
  const x = xOf(live.time);
  const y = Math.max(8, Math.min(height - 8, yOf(live.midi)));
  if (target != null && dev.label) {
    const yTarget = Math.max(6, Math.min(height - 6, yOf(target)));
    ctx.save();
    ctx.strokeStyle = dev.color;
    ctx.globalAlpha = 0.8;
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x, yTarget);
    ctx.stroke();
    ctx.restore();
  }
  ctx.save();
  ctx.fillStyle = dev.color;
  ctx.globalAlpha = target == null ? 0.7 : 1;
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#FFFFFF';
  ctx.globalAlpha = 1;
  ctx.stroke();
  ctx.restore();
  if (target != null && dev.label) paintDeviationPill(ctx, dev.label, dev.color, x, y, width, height);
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
    frame?: { min: number; max: number } | null;
    /** Seconds since the previous painted frame. Used to ease the pitch window. */
    frameDt?: number;
    /** Draw lyric characters above the notes. Off skips the extra headroom too. */
    showLyrics?: boolean;
    cues?: { text: string; start: number }[];
    /** Original-vocal pitch curve. Drawn only when `showContour` is set. */
    showContour?: boolean;
    contour?: { hop: number; segments: number[][] } | null;
    /** Lyric characters whose `midis` cover two or more notes (轉音). */
    melisma?: { start: number; end: number }[];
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
  const innerTop = padT + labelBand;
  const innerH = Math.max(48, height - innerTop - padB - bottomBand);
  let t0 = 0;
  let t1 = duration;
  if (opts.zoom) {
    const windowed = scrollWindow(rollSpan(opts.zoom, plot, duration), opts.playhead);
    t0 = windowed.t0;
    t1 = windowed.t1;
  } else if (duration > 16) {
    const windowed = scrollWindow(12, opts.playhead);
    t0 = windowed.t0;
    t1 = windowed.t1;
  }

  let minMidi = 58;
  let maxMidi = 74;
  const showChips = !!(opts.zoom && opts.showLyrics !== false && opts.lyrics?.length);
  if (opts.zoom) {
    const shift = opts.transpose ?? 0;
    const samples = lookaheadMidis(opts.notes, opts.lyrics, opts.playhead, shift, t1 - t0);
    let targetMin: number;
    let targetMax: number;
    if (samples.length) {
      const range = bounds(samples) ?? { lo: 60, hi: 72 };
      // A 20px face sits 7px above the bar, plus the sticker stroke. Below the bar,
      // only the note itself needs air, so the scale is not squeezed from both ends.
      // Hidden roll lyrics drop that reserve and let the bars fill the roll.
      const aboveReach = showChips ? 14 / 2 + LYRIC_ABOVE + LYRIC_ROOMY_PX + LYRIC_HALO + 2 : 14 / 2 + 8;
      const belowReach = 14 / 2 + 6;
      const abovePx = Math.max(0, aboveReach - innerTop);
      const belowPx = Math.max(0, belowReach - (height - innerTop - innerH));
      const target = pitchTarget(range.lo, range.hi, innerH, abovePx, belowPx);
      const fitted = showChips
        ? fitChipHeadroom(target.min, target.max, range.lo, range.hi, innerTop, innerH, height)
        : target;
      targetMin = fitted.min;
      targetMax = fitted.max;
    } else if (opts.frame) {
      targetMin = opts.frame.min;
      targetMax = opts.frame.max;
    } else {
      targetMin = 58;
      targetMax = 74;
    }
    if (opts.frame) {
      minMidi = approach(opts.frame.min, targetMin, opts.frameDt ?? 0);
      maxMidi = approach(opts.frame.max, targetMax, opts.frameDt ?? 0);
    } else {
      minMidi = targetMin;
      maxMidi = targetMax;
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
  const xOf = (time: number) => padL + ((time - t0) / (t1 - t0)) * plot;
  const playheadX = xOf(opts.playhead);
  const view: RollView = { t0, t1, padL, plot, width, height, minMidi, maxMidi, playheadX, glyphs, emptyHint };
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
  const curveOn = !!(opts.showContour && opts.contour && opts.contour.segments.length);
  opts.notes.forEach((note) => {
    const x = xOf(note.start);
    const w = Math.max(3, xOf(note.start + note.duration) - x);
    const y = yOf(note.midi) - noteH / 2;
    const active = playhead >= note.start && playhead < note.start + note.duration;
    ctx.beginPath();
    ctx.roundRect(x, y, w, noteH, 4);
    if (curveOn) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = 'rgba(96, 165, 250, 0.35)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#60A5FA';
      ctx.stroke();
      return;
    }
    ctx.fillStyle = active ? color('--accent', '#2563EB') : color('--note', '#60A5FA');
    ctx.globalAlpha = active ? 1 : 0.95;
    if (active) {
      ctx.shadowColor = 'rgba(37, 99, 235, 0.25)';
      ctx.shadowBlur = 8;
    }
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
  });
  ctx.globalAlpha = 1;
  if (curveOn && opts.contour) {
    paintVocalCurve(
      ctx,
      opts.contour,
      opts.transpose ?? 0,
      opts.melisma ?? [],
      xOf,
      yOf,
      t0,
      t1,
      padL,
      width,
      height,
    );
  }

  if (showChips && opts.lyrics) {
    const placed = placeLyrics(
      ctx,
      opts.lyrics,
      opts.zoom ?? 'roomy',
      playhead,
      playheadX,
      xOf,
      yOf,
      noteH,
      padL,
      plot,
      width,
      height,
    );
    glyphs.push(...placed);
    paintLyrics(ctx, placed, padL, width, height);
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

  paintPitchDots(ctx, opts.pitches, opts.notes, xOf, yOf, t0, t1, height);

  if (playhead >= t0 - 0.02 && playhead <= t1 + 0.02) {
    const px = playheadX;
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

  paintLiveCallout(ctx, opts.pitches, opts.notes, playhead, xOf, yOf, width, height);

  if (emptyHint) paintGapHint(ctx, emptyHint, padL + plot / 2, height / 2, Math.max(80, plot - 12));
  return view;
}
