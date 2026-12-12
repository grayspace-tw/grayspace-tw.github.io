/**
 * Build one pre-separated song into melody-src/songs/.
 *
 * Usage:
 *   node scripts/build-song.mjs /path/to/dir
 * The directory must contain vocals.mp3, backing.mp3, and melody_notes.json
 * ({ notes: [[startSec, durationSec, midi, amplitude], ...] }).
 *
 * Phrases split on rests >= 0.6s. Longer stretches split again at breaths
 * >= 0.25s so each phrase lands around 3–10 seconds. Isolated quiet CREPE
 * blips (and a few low-amplitude octave jumps) are dropped first.
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.resolve(process.argv[2] ?? '');
if (!srcDir || srcDir === path.resolve('')) {
  console.error('請提供歌曲資料夾，例如 node scripts/build-song.mjs /tmp/strangers');
  process.exit(1);
}

const SONG = {
  id: 'strangers',
  title: '甲乙丙丁 Strangers',
  artist: '李佳薇',
  bpm: 65,
  key: 'F',
  mode: 'major',
  vocals: 'vocals.mp3',
  backing: 'backing.mp3',
};

function round(value, digits) {
  const m = 10 ** digits;
  return Math.round(value * m) / m;
}

function loadNotes(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const rows = Array.isArray(raw) ? raw : raw.notes;
  if (!Array.isArray(rows)) throw new Error('melody_notes.json 缺少 notes');
  const notes = [];
  for (const row of rows) {
    const [start, duration, midi, amplitude] = row;
    if (amplitude < 0.02) continue;
    const s = round(start, 3);
    const end = round(start + duration, 3);
    notes.push({
      start: s,
      duration: round(end - s, 3),
      end,
      midi: Math.round(midi),
      amplitude,
    });
  }
  return notes;
}

function groupByRest(notes, rest) {
  const groups = [];
  let cur = [notes[0]];
  for (let i = 1; i < notes.length; i++) {
    const gap = notes[i].start - cur[cur.length - 1].end;
    if (gap >= rest) {
      groups.push(cur);
      cur = [notes[i]];
    } else {
      cur.push(notes[i]);
    }
  }
  groups.push(cur);
  return groups;
}

function clean(notes) {
  const kept = [];
  for (const group of groupByRest(notes, 0.6)) {
    const span = group[group.length - 1].end - group[0].start;
    const maxAmp = Math.max(...group.map((note) => note.amplitude));
    if (group.length <= 3 && span < 1.2 && maxAmp < 0.04) continue;
    kept.push(...group);
  }
  const strong = kept.filter((note) => note.amplitude >= 0.05);
  return kept.filter((note) => {
    if (note.amplitude >= 0.04 || !strong.length) return true;
    let nearest = strong[0];
    let best = Math.abs(strong[0].start - note.start);
    for (const other of strong) {
      const dist = Math.abs(other.start - note.start);
      if (dist < best) {
        best = dist;
        nearest = other;
      }
    }
    const outlier = best < 1.2 && Math.abs(nearest.midi - note.midi) >= 12;
    return !outlier;
  });
}

function spanOf(group) {
  return group[group.length - 1].end - group[0].start;
}

function candidates(group, minGap, minSide) {
  const found = [];
  for (let i = 1; i < group.length; i++) {
    const gap = group[i].start - group[i - 1].end;
    if (gap < minGap) continue;
    const left = group[i - 1].end - group[0].start;
    const right = group[group.length - 1].end - group[i].start;
    if (left < minSide || right < minSide) continue;
    found.push({ i, gap, left });
  }
  return found;
}

function splitLong(group) {
  const span = spanOf(group);
  if (span <= 10.5) return [group];
  let found = candidates(group, 0.25, 2.6);
  if (!found.length && span > 11) found = candidates(group, 0.15, 3.2);
  if (!found.length) return [group];
  found.sort((a, b) => {
    const bandA = a.left >= 3 && a.left <= 9.5 ? 0 : 1;
    const bandB = b.left >= 3 && b.left <= 9.5 ? 0 : 1;
    return bandA - bandB || Math.abs(a.left - 6.5) - Math.abs(b.left - 6.5) || b.gap - a.gap;
  });
  const cut = found[0].i;
  return [...splitLong(group.slice(0, cut)), ...splitLong(group.slice(cut))];
}

function phrasesFrom(notes) {
  const phrases = [];
  for (const group of groupByRest(notes, 0.6)) {
    for (const piece of splitLong(group)) {
      phrases.push({
        index: phrases.length + 1,
        start: round(piece[0].start, 3),
        end: round(piece[piece.length - 1].end, 3),
      });
    }
  }
  return phrases;
}

const rawNotes = loadNotes(path.join(srcDir, 'melody_notes.json'));
const notes = clean(rawNotes);
if (!notes.length) throw new Error('整理後沒有旋律音');
const phrases = phrasesFrom(notes);
const bad = phrases.filter((phrase) => phrase.end - phrase.start > 10.5 || phrase.end - phrase.start < 2);
if (bad.length) {
  console.error('樂句長度超出 2–10.5 秒', bad);
  process.exit(1);
}

const duration = 210.49;
const songDir = path.join(root, 'songs', SONG.id);
mkdirSync(songDir, { recursive: true });
cpSync(path.join(srcDir, 'vocals.mp3'), path.join(songDir, 'vocals.mp3'));
cpSync(path.join(srcDir, 'backing.mp3'), path.join(songDir, 'backing.mp3'));

let keptLyrics;
try {
  const prev = JSON.parse(readFileSync(path.join(songDir, 'melody.json'), 'utf8'));
  if (Array.isArray(prev.lyrics) && prev.lyrics.length) keptLyrics = prev.lyrics;
} catch {
  keptLyrics = undefined;
}

const melody = {
  id: SONG.id,
  title: SONG.title,
  artist: SONG.artist,
  duration,
  bpm: SONG.bpm,
  key: SONG.key,
  mode: SONG.mode,
  vocals: SONG.vocals,
  backing: SONG.backing,
  separation: 'demucs',
  melody: 'crepe',
  notes: notes.map((note) => ({
    start: note.start,
    duration: note.duration,
    midi: note.midi,
    amplitude: round(note.amplitude, 4),
  })),
  phrases,
};
if (keptLyrics) melody.lyrics = keptLyrics;

writeFileSync(path.join(songDir, 'melody.json'), `${JSON.stringify(melody)}\n`);

const index = {
  version: 1,
  songs: [
    {
      id: SONG.id,
      title: SONG.title,
      artist: SONG.artist,
      duration,
      bpm: SONG.bpm,
      key: SONG.key,
      mode: SONG.mode,
      path: SONG.id,
    },
  ],
};
writeFileSync(path.join(root, 'songs', 'index.json'), `${JSON.stringify(index, null, 2)}\n`);

const lengths = phrases.map((phrase) => phrase.end - phrase.start);
console.log(JSON.stringify({
  notes: notes.length,
  dropped: rawNotes.length - notes.length,
  phrases: phrases.length,
  min: round(Math.min(...lengths), 2),
  max: round(Math.max(...lengths), 2),
  first: phrases[0],
  last: phrases[phrases.length - 1],
}, null, 2));
