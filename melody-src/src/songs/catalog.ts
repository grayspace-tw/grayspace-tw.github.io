import type { Mode } from '../melody/key';
import type { MelodyNote } from '../melody/pitch';

export type SongSummary = {
  id: string;
  title: string;
  artist: string;
  duration: number;
  bpm: number;
  key: string;
  mode: Mode;
  path: string;
};

export type SongPhrase = {
  index: number;
  start: number;
  end: number;
};

export type SongData = {
  id: string;
  title: string;
  artist: string;
  duration: number;
  bpm: number;
  key: string;
  mode: Mode;
  vocals: string;
  backing: string;
  notes: MelodyNote[];
  phrases: SongPhrase[];
};

const PITCH_CLASS: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, 'D♭': 1,
  D: 2, 'D#': 3, Eb: 3, 'E♭': 3,
  E: 4,
  F: 5, 'F#': 6, Gb: 6, 'G♭': 6,
  G: 7, 'G#': 8, Ab: 8, 'A♭': 8,
  A: 9, 'A#': 10, Bb: 10, 'B♭': 10,
  B: 11,
};

export function tonicOf(key: string): number {
  const pc = PITCH_CLASS[key];
  if (pc == null) throw new Error(`不認得的調性：${key}`);
  return pc;
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`載入失敗（${response.status}）`);
  return response.json();
}

export async function loadCatalog(): Promise<SongSummary[]> {
  const data = await fetchJson('./songs/index.json') as { songs?: SongSummary[] };
  if (!Array.isArray(data.songs) || !data.songs.length) throw new Error('曲庫是空的');
  return data.songs.map((song) => ({
    id: String(song.id),
    title: String(song.title),
    artist: String(song.artist),
    duration: Number(song.duration) || 0,
    bpm: Number(song.bpm) || 0,
    key: String(song.key || 'C'),
    mode: song.mode === 'minor' ? 'minor' : 'major',
    path: String(song.path || song.id),
  }));
}

export async function loadSong(summary: SongSummary): Promise<SongData> {
  const base = `./songs/${summary.path}/`;
  const data = await fetchJson(`${base}melody.json`) as Partial<SongData> & { notes?: MelodyNote[]; phrases?: SongPhrase[] };
  const notes: MelodyNote[] = [];
  for (const note of data.notes ?? []) {
    const start = Number(note.start);
    const duration = Number(note.duration);
    const midi = Number(note.midi);
    if (!Number.isFinite(start) || !Number.isFinite(duration) || !Number.isFinite(midi) || duration <= 0) continue;
    const amplitude = Number(note.amplitude);
    notes.push({ start, duration, midi, amplitude: Number.isFinite(amplitude) ? amplitude : 0.5 });
  }
  const phrases: SongPhrase[] = [];
  for (const [index, phrase] of (data.phrases ?? []).entries()) {
    const start = Number(phrase.start);
    const end = Number(phrase.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    phrases.push({ index: Number(phrase.index) || index + 1, start, end });
  }
  const mode = data.mode === 'minor' ? 'minor' : summary.mode;
  return {
    id: summary.id,
    title: data.title ? String(data.title) : summary.title,
    artist: data.artist ? String(data.artist) : summary.artist,
    duration: Number(data.duration) || summary.duration,
    bpm: Number(data.bpm) || summary.bpm,
    key: data.key ? String(data.key) : summary.key,
    mode,
    vocals: `${base}${data.vocals ?? 'vocals.mp3'}`,
    backing: `${base}${data.backing ?? 'backing.mp3'}`,
    notes,
    phrases,
  };
}
