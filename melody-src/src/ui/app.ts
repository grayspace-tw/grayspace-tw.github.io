import { getMusicMic, stopStream } from '../audio/mic';
import { getAudioContext } from '../audio/context';
import { detectPitch } from '../audio/yin';
import { keyName, type KeyEstimate, type Mode } from '../melody/key';
import { referenceTonicMidi, toJianpu } from '../melody/jianpu';
import { jianpuPreview } from '../melody/phrases';
import type { MelodyNote } from '../melody/pitch';
import { drawRoll, pitchDeviation, PITCH_TRAIL_SEC, timeAt, type PitchMark, type RollLyric, type RollView, type RollZoom } from '../practice/pianoroll';
import type { RollTraceRow } from '../vite-env';
import { PracticePlayer } from '../practice/player';
import { loadCatalog, loadSong, tonicOf, type LyricLine, type SongData, type SongPhrase, type SongSummary } from '../songs/catalog';

const CONTOUR_KEY = 'melody-contour';
const ROLL_LYRICS_KEY = 'melody-roll-lyrics';

function readContourPref(): boolean {
  try {
    return localStorage.getItem(CONTOUR_KEY) === '1';
  } catch {
    return false;
  }
}

function readRollLyricsPref(): boolean {
  try {
    return localStorage.getItem(ROLL_LYRICS_KEY) !== '0';
  } catch {
    return true;
  }
}

function formatClock(seconds: number, tenths = false): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  if (!tenths) return `${minutes}:${String(Math.floor(rest)).padStart(2, '0')}`;
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
}

/** True when display[index…] is this sung token, including a case-only difference. */
function displayMatchesToken(display: string, index: number, token: string): boolean {
  if (!token || index + token.length > display.length) return false;
  const slice = display.slice(index, index + token.length);
  return slice === token || slice.toLowerCase() === token.toLowerCase();
}

function displayCharAt(display: string, index: number): string {
  const code = display.codePointAt(index);
  return code == null ? display[index] ?? '' : String.fromCodePoint(code);
}

function formatSigned(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function formatLength(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const SYNC_KEY = 'melody-sync-ms';
const MIX_KEY = 'melody-mix';
const SYNC_LIMIT_MS = 2000;
const SYNC_STEP_MS = 25;

function clampSyncMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  const snapped = Math.round(ms / SYNC_STEP_MS) * SYNC_STEP_MS;
  return Math.max(-SYNC_LIMIT_MS, Math.min(SYNC_LIMIT_MS, snapped));
}

/** Drop a sync offset saved by older builds so it cannot come back on the next visit. */
function forgetStoredSync(): void {
  try {
    localStorage.removeItem(SYNC_KEY);
  } catch {
    /* private mode can refuse storage; the offset still starts at 0 */
  }
}

function formatSync(ms: number): string {
  if (ms > 0) return `+${ms} ms`;
  return `${ms} ms`;
}

function formatMark(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

type MixLevels = { vocals: number; backing: number; guide: number; preset: string };
type LevelMemory = { vocals: number; backing: number; guide: number };
type TrackName = 'vocals' | 'backing' | 'guide';

type LibraryMemory = {
  transpose: number;
  keyChoice: string;
  speed: number;
  pointA: number | null;
  pointB: number | null;
  loop: boolean;
  phraseIndex: number | null;
  time: number;
  mix: MixLevels;
  lastLevel: LevelMemory;
};

const PRESETS: Record<string, [number, number, number]> = {
  song: [0.85, 0.85, 0],
  vocals: [1, 0, 0],
  backing: [0, 1, 0],
  karaoke: [0, 0.85, 1],
  guide: [0, 0, 1],
};

function presetFor(vocals: number, backing: number, guide: number): string {
  for (const [name, levels] of Object.entries(PRESETS)) {
    const near = Math.abs(levels[0] - vocals) < 0.011
      && Math.abs(levels[1] - backing) < 0.011
      && Math.abs(levels[2] - guide) < 0.011;
    if (near) return name;
  }
  return '';
}

function defaultLibraryMemory(): LibraryMemory {
  return {
    transpose: 0,
    keyChoice: 'auto',
    speed: 1,
    pointA: null,
    pointB: null,
    loop: false,
    phraseIndex: null,
    time: 0,
    mix: { vocals: 0.85, backing: 0.85, guide: 0, preset: 'song' },
    lastLevel: { vocals: 0.85, backing: 0.85, guide: 0.8 },
  };
}

function readUnit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < -0.0001 || value > 1.0001) return null;
  return Math.min(1, Math.max(0, value));
}

function readLastUnit(value: unknown): number | null {
  const unit = readUnit(value);
  if (unit == null || unit <= 0.001) return null;
  return unit;
}

function readStoredMix(): { mix: MixLevels; lastLevel: LevelMemory } {
  const fallback = defaultLibraryMemory();
  const fresh = () => ({ mix: { ...fallback.mix }, lastLevel: { ...fallback.lastLevel } });
  try {
    const raw = localStorage.getItem(MIX_KEY);
    if (!raw) return fresh();
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fresh();
    const rec = data as Record<string, unknown>;
    const vocals = readUnit(rec.vocals);
    const backing = readUnit(rec.backing);
    const guide = readUnit(rec.guide);
    if (vocals == null || backing == null || guide == null) return fresh();
    const levels: LevelMemory = { vocals, backing, guide };
    const lastRaw = rec.lastLevel;
    const lastRec = lastRaw && typeof lastRaw === 'object' && !Array.isArray(lastRaw)
      ? lastRaw as Record<string, unknown>
      : null;
    const pickLast = (name: TrackName): number => {
      const stored = lastRec ? readLastUnit(lastRec[name]) : null;
      if (stored != null) return stored;
      if (levels[name] > 0.001) return levels[name];
      return fallback.lastLevel[name];
    };
    return {
      mix: { ...levels, preset: presetFor(vocals, backing, guide) },
      lastLevel: {
        vocals: pickLast('vocals'),
        backing: pickLast('backing'),
        guide: pickLast('guide'),
      },
    };
  } catch {
    return fresh();
  }
}

export class App {
  private readonly player = new PracticePlayer();
  private melody: MelodyNote[] = [];
  private transpose = 0;
  private keyChoice = 'auto';
  private detected: KeyEstimate = { tonic: 0, mode: 'major' };
  private view: RollView | null = null;
  private jianpuVersion = '';
  private liveText = '關閉';
  private liveClass = '';
  private pitchTrail: PitchMark[] = [];
  private liveOn = false;
  private liveStream: MediaStream | null = null;
  private liveSource: MediaStreamAudioSourceNode | null = null;
  private liveAnalyser: AnalyserNode | null = null;
  private liveBuf = new Float32Array(2048);
  private liveTimer = 0;
  private catalog: SongSummary[] = [];
  private song: SongData | null = null;
  private selectedId = '';
  private phrases: SongPhrase[] = [];
  private lyrics: LyricLine[] = [];
  private phraseLoop: number | null = null;
  private phraseVersion = '';
  private shownPhrase = -1;
  private rollZoom: RollZoom = 'roomy';
  private showContour = readContourPref();
  private showRollLyrics = readRollLyricsPref();
  private melisma: { start: number; end: number }[] = [];
  private jianpuOpen = false;
  private pitchFrame: { min: number; max: number } | null = null;
  private frameStamp = 0;
  private rollTrace: RollTraceRow[] | null = null;
  private lyricKey = '';
  private syncMs = 0;
  private mix: MixLevels = defaultLibraryMemory().mix;
  private lastLevel: LevelMemory = defaultLibraryMemory().lastLevel;
  private lib: LibraryMemory = defaultLibraryMemory();

  private practice!: HTMLElement;
  private roll!: HTMLCanvasElement;
  private jianpu!: HTMLDivElement;
  private keySelect!: HTMLSelectElement;
  private keyLabel!: HTMLElement;
  private concert!: HTMLElement;
  private trVal!: HTMLElement;
  private trDown!: HTMLButtonElement;
  private trUp!: HTMLButtonElement;
  private playBtn!: HTMLButtonElement;
  private playhead!: HTMLElement;
  private abLabel!: HTMLElement;
  private loopBtn!: HTMLButtonElement;
  private noteCount!: HTMLElement;
  private liveBtn!: HTMLButtonElement;
  private liveReadout!: HTMLElement;
  private songBar!: HTMLElement;
  private songList!: HTMLElement;
  private songSelect!: HTMLSelectElement;
  private songTitle!: HTMLElement;
  private songArtist!: HTMLElement;
  private libStatus!: HTMLParagraphElement;
  private mixer!: HTMLElement;
  private mixVocals!: HTMLInputElement;
  private mixBacking!: HTMLInputElement;
  private mixGuide!: HTMLInputElement;
  private muteVocals!: HTMLButtonElement;
  private muteBacking!: HTMLButtonElement;
  private muteGuide!: HTMLButtonElement;
  private syncInput!: HTMLInputElement;
  private syncVal!: HTMLElement;
  private syncZero!: HTMLButtonElement;
  private speedHint!: HTMLParagraphElement;
  private phraseWrap!: HTMLElement;
  private phrasesEl!: HTMLElement;
  private phraseTitle!: HTMLElement;
  private phraseHint!: HTMLParagraphElement;
  private lyricBar!: HTMLElement;
  private lyricNow!: HTMLParagraphElement;
  private lyricNext!: HTMLParagraphElement;
  private rollTools!: HTMLElement;
  private jianpuBtn!: HTMLButtonElement;
  private contourBtn!: HTMLButtonElement;
  private rollLyricsBtn!: HTMLButtonElement;
  private rollHint!: HTMLParagraphElement;

  constructor(private readonly root: HTMLElement) {
    const stored = readStoredMix();
    this.mix = stored.mix;
    this.lastLevel = stored.lastLevel;
    this.lib = {
      ...this.lib,
      mix: { ...stored.mix },
      lastLevel: { ...stored.lastLevel },
    };
    forgetStoredSync();
  }

  start() {
    this.mount();
    this.player.onTick = () => this.onFrame();
    this.player.onEnded = () => this.syncPlayButton();
    this.player.onMediaError = (which) => {
      this.setLibStatus(which === 'vocals' ? '原唱音檔無法播放。' : '伴奏音檔無法播放。', 'error');
    };
    window.__melody = {
      state: () => this.snapshot(),
      seek: (time: number) => {
        this.player.seek(time);
      },
      armRollTrace: () => {
        this.rollTrace = [];
      },
      takeRollTrace: () => {
        const rows = this.rollTrace ?? [];
        this.rollTrace = null;
        return rows;
      },
    };
    window.addEventListener('pagehide', () => this.stopLive());
    void this.bootLibrary();
  }

  private mount() {
    this.root.innerHTML = `
      <div class="wrap screen-library">
        <header>
          <h1>跟唱音準條</h1>
        </header>
          <div id="song-bar" class="song-bar">
            <div class="song-id">
              <strong id="song-title"></strong>
              <span id="song-artist"></span>
            </div>
            <select id="song-select" class="song-select" hidden aria-label="選擇歌曲"></select>
            <div id="song-list" class="song-list" aria-label="曲庫"></div>
          </div>
          <p id="lib-status" class="status" role="status" aria-live="polite">正在載入曲庫…</p>
        <section class="card" id="practice" hidden aria-label="練唱">
          <div id="lyric-bar" class="lyric-bar" hidden>
            <p id="lyric-now" class="lyric-now"></p>
            <p id="lyric-next" class="lyric-next"></p>
          </div>
          <div id="roll-tools" class="roll-tools" hidden>
            <div class="zoom" role="group" aria-label="琴卷間距">
              <button type="button" data-zoom="roomy" class="on" aria-pressed="true">寬鬆</button>
              <button type="button" data-zoom="standard" aria-pressed="false">標準</button>
            </div>
            <div class="roll-pills">
              <button id="btn-contour" type="button" hidden aria-pressed="false">原唱曲線</button>
              <button id="btn-roll-lyrics" type="button" class="on" aria-pressed="true">琴卷歌詞</button>
              <button id="btn-jianpu" type="button" aria-expanded="false">簡譜</button>
            </div>
          </div>
          <div id="jianpu" class="jianpu" aria-label="簡譜"></div>
          <div class="roll-stage">
            <canvas id="roll" class="roll" width="360" height="252" aria-label="旋律琴卷"></canvas>
            <p id="live-readout" class="live-readout" aria-live="polite">關閉</p>
          </div>
          <div class="transport">
            <button id="btn-play" class="play primary" type="button">播放</button>
            <button id="btn-live" type="button" aria-pressed="false" aria-label="跟唱音高">跟唱</button>
            <span class="clock" id="playhead">0:00.0 / 0:00.0</span>
          </div>
          <p id="roll-hint" class="hint">點琴卷跳到那個位置，字會跟著音高升降。</p>
          <div class="speeds" role="group" aria-label="速度">
            <button type="button" data-speed="0.6">0.6×</button>
            <button type="button" data-speed="0.75">0.75×</button>
            <button type="button" data-speed="0.85">0.85×</button>
            <button type="button" data-speed="1" class="on" aria-pressed="true">1.0×</button>
          </div>
          <p id="speed-hint" class="hint">降速不變調：原唱與伴奏維持音高，導唱只把節奏拉長。</p>
          <p class="hint">跟唱會把音準畫在琴卷上。請戴耳機，避免喇叭聲灌進去。</p>
          <details id="mixer" class="fold" hidden>
            <summary>三軌混音</summary>
            <div class="mix-row">
              <label for="mix-vocals">原唱人聲 <output id="mix-vocals-pct" for="mix-vocals">85%</output></label>
              <input id="mix-vocals" type="range" min="0" max="100" value="85" aria-label="原唱人聲音量" aria-valuetext="85%">
              <button id="mute-vocals" type="button" aria-pressed="false">開</button>
            </div>
            <div class="mix-row">
              <label for="mix-backing">純伴奏 <output id="mix-backing-pct" for="mix-backing">85%</output></label>
              <input id="mix-backing" type="range" min="0" max="100" value="85" aria-label="純伴奏音量" aria-valuetext="85%">
              <button id="mute-backing" type="button" aria-pressed="false">開</button>
            </div>
            <div class="mix-row">
              <label for="mix-guide">鋼琴導唱 <output id="mix-guide-pct" for="mix-guide">0%</output></label>
              <input id="mix-guide" type="range" min="0" max="100" value="0" aria-label="鋼琴導唱音量" aria-valuetext="0%">
              <button id="mute-guide" type="button" class="is-muted" aria-pressed="true">靜</button>
            </div>
            <div class="presets" role="group" aria-label="混音預設">
              <button type="button" data-preset="song" class="on" aria-pressed="true">原曲</button>
              <button type="button" data-preset="vocals" aria-pressed="false">純人聲</button>
              <button type="button" data-preset="backing" aria-pressed="false">純伴奏</button>
              <button type="button" data-preset="karaoke" aria-pressed="false">伴奏+導唱</button>
              <button type="button" data-preset="guide" aria-pressed="false">純導唱</button>
            </div>
            <p class="hint">三軌用同一個播放時間，快轉、變速、循環都不會分開。</p>
            <div class="sync-row">
              <div class="sync-head">
                <label class="lab" for="sync-offset">同步微調 <span id="sync-val">0 ms</span></label>
                <button id="sync-zero" type="button" disabled aria-label="同步微調歸零">歸零</button>
              </div>
              <input id="sync-offset" type="range" min="${-SYNC_LIMIT_MS}" max="${SYNC_LIMIT_MS}" step="${SYNC_STEP_MS}" value="0" aria-label="同步微調">
              <p class="hint">畫面跑在聲音前面時往右調（藍牙耳機常見 +150～300 ms，可調 ±2000 ms）。</p>
            </div>
          </details>
          <div id="phrase-wrap" class="phrase-wrap" hidden>
            <h3 id="phrase-title">樂句</h3>
            <p id="phrase-hint" class="hint">點一句會跳到那裡並打開單句循環。再按「循環」可以關掉。下面的 A–B 仍可自己設區間。</p>
            <div id="phrases" class="phrases"></div>
          </div>
          <div class="ab">
            <button id="btn-a" type="button">設 A 點</button>
            <button id="btn-b" type="button">設 B 點</button>
            <button id="btn-ab-clear" type="button">清除</button>
            <button id="btn-loop" type="button" aria-pressed="false">A–B 循環</button>
          </div>
          <p id="ab-label" class="hint">尚未設定循環區間。點琴卷可先跳到位置，再設 A、B。</p>
          <div id="tune" class="tune">
            <div class="keyhead">
              <label class="field">調性
                <select id="key"></select>
              </label>
              <div class="tr">
                <span>移調</span>
                <button id="tr-down" type="button" aria-label="降半音">－</button>
                <strong id="tr-val">0</strong>
                <button id="tr-up" type="button" aria-label="升半音">＋</button>
                <button id="tr-reset" type="button">還原</button>
              </div>
            </div>
            <p class="solfege" id="key-label">簡譜　1 = C　大調</p>
            <p class="concert" id="concert-key">導唱調：C 大調</p>
          </div>
          <p id="note-count" class="hint"></p>
        </section>
        <p class="foot">曲庫的人聲與伴奏已先分軌，旋律不用在手機上重算。</p>
      </div>`;

    const q = <T extends Element>(id: string) => {
      const node = this.root.querySelector<T>(`#${id}`);
      if (!node) throw new Error(`缺少 #${id}`);
      return node;
    };
    this.practice = q('practice');
    this.roll = q('roll');
    this.jianpu = q('jianpu');
    this.keySelect = q('key');
    this.keyLabel = q('key-label');
    this.concert = q('concert-key');
    this.trVal = q('tr-val');
    this.trDown = q('tr-down');
    this.trUp = q('tr-up');
    this.playBtn = q('btn-play');
    this.playhead = q('playhead');
    this.abLabel = q('ab-label');
    this.loopBtn = q('btn-loop');
    this.noteCount = q('note-count');
    this.liveBtn = q('btn-live');
    this.liveReadout = q('live-readout');
    this.songBar = q('song-bar');
    this.songList = q('song-list');
    this.songSelect = q('song-select');
    this.songTitle = q('song-title');
    this.songArtist = q('song-artist');
    this.libStatus = q('lib-status');
    this.mixer = q('mixer');
    this.mixVocals = q('mix-vocals');
    this.mixBacking = q('mix-backing');
    this.mixGuide = q('mix-guide');
    this.muteVocals = q('mute-vocals');
    this.muteBacking = q('mute-backing');
    this.muteGuide = q('mute-guide');
    this.syncInput = q('sync-offset');
    this.syncVal = q('sync-val');
    this.syncZero = q('sync-zero');
    this.speedHint = q('speed-hint');
    this.phraseWrap = q('phrase-wrap');
    this.phrasesEl = q('phrases');
    this.phraseTitle = q('phrase-title');
    this.phraseHint = q('phrase-hint');
    this.lyricBar = q('lyric-bar');
    this.lyricNow = q('lyric-now');
    this.lyricNext = q('lyric-next');
    this.rollTools = q('roll-tools');
    this.jianpuBtn = q('btn-jianpu');
    this.contourBtn = q('btn-contour');
    this.rollLyricsBtn = q('btn-roll-lyrics');
    this.rollHint = q('roll-hint');

    this.songSelect.addEventListener('change', () => void this.openSong(this.songSelect.value));
    this.mixVocals.addEventListener('input', () => this.setLevel('vocals', Number(this.mixVocals.value) / 100, true));
    this.mixBacking.addEventListener('input', () => this.setLevel('backing', Number(this.mixBacking.value) / 100, true));
    this.mixGuide.addEventListener('input', () => this.setLevel('guide', Number(this.mixGuide.value) / 100, true));
    this.muteVocals.addEventListener('click', () => this.toggleMute('vocals'));
    this.muteBacking.addEventListener('click', () => this.toggleMute('backing'));
    this.muteGuide.addEventListener('click', () => this.toggleMute('guide'));
    this.syncInput.value = String(this.syncMs);
    this.syncVal.textContent = formatSync(this.syncMs);
    this.syncZero.disabled = this.syncMs === 0;
    this.player.syncOffsetSec = this.syncMs / 1000;
    this.syncInput.addEventListener('input', () => this.setSync(Number(this.syncInput.value)));
    this.syncZero.addEventListener('click', () => this.setSync(0));
    this.root.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((button) => {
      button.addEventListener('click', () => this.applyPreset(button.dataset.preset ?? ''));
    });
    this.rollTools.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((button) => {
      button.addEventListener('click', () => {
        const zoom: RollZoom = button.dataset.zoom === 'standard' ? 'standard' : 'roomy';
        if (zoom === this.rollZoom) return;
        this.rollZoom = zoom;
        this.syncLyricChrome();
        this.draw();
      });
    });
    this.jianpuBtn.addEventListener('click', () => {
      this.jianpuOpen = !this.jianpuOpen;
      this.syncLyricChrome();
      this.markJianpu();
    });
    this.contourBtn.addEventListener('click', () => this.toggleContour());
    this.rollLyricsBtn.addEventListener('click', () => this.toggleRollLyrics());
    this.keySelect.addEventListener('change', () => {
      this.keyChoice = this.keySelect.value;
      this.jianpuVersion = '';
      this.renderPractice();
    });
    this.trDown.addEventListener('click', () => this.bumpTranspose(-1));
    this.trUp.addEventListener('click', () => this.bumpTranspose(1));
    q<HTMLButtonElement>('tr-reset').addEventListener('click', () => this.bumpTranspose(-this.transpose));
    this.playBtn.addEventListener('click', () => {
      this.player.toggle();
      this.syncPlayButton();
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((button) => {
      button.addEventListener('click', () => this.setSpeed(Number(button.dataset.speed)));
    });
    q<HTMLButtonElement>('btn-a').addEventListener('click', () => this.setPoint('a'));
    q<HTMLButtonElement>('btn-b').addEventListener('click', () => this.setPoint('b'));
    q<HTMLButtonElement>('btn-ab-clear').addEventListener('click', () => this.clearPoints());
    this.loopBtn.addEventListener('click', () => {
      this.player.setLoop(!this.player.loop);
      this.renderLoop();
      this.markPhrases();
    });
    this.liveBtn.addEventListener('click', () => void this.toggleLive());
    this.renderMixer();
    this.roll.addEventListener('pointerdown', (event) => {
      if (!this.view) return;
      const rect = this.roll.getBoundingClientRect();
      this.player.seek(timeAt(event.clientX - rect.left, this.view));
      this.onFrame();
    });
    this.jianpu.addEventListener('click', (event) => {
      const item = (event.target as Element | null)?.closest<HTMLElement>('.jp');
      if (!item?.dataset.start) return;
      this.player.seek(Number(item.dataset.start));
      this.onFrame();
    });
    new ResizeObserver(() => this.draw()).observe(this.roll);
    this.fillKeys();
  }

  private async bootLibrary() {
    this.setLibStatus('正在載入曲庫…', 'loading');
    try {
      this.catalog = await loadCatalog();
      this.renderSongList();
      await this.openSong(this.catalog[0].id);
    } catch (error) {
      this.setLibStatus(error instanceof Error ? error.message : '曲庫載入失敗', 'error');
    }
  }

  private async openSong(id: string) {
    if (this.song?.id === id) {
      this.selectedId = id;
      this.renderSongList();
      if (this.practice.hidden) this.applySong(false);
      return;
    }
    const summary = this.catalog.find((song) => song.id === id);
    if (!summary) return;
    this.selectedId = id;
    this.renderSongList();
    this.setLibStatus(`正在載入${summary.title}…`, 'loading');
    try {
      const song = await loadSong(summary);
      if (!song.notes.length) throw new Error('這首歌沒有旋律資料');
      this.song = song;
      this.applySong(true);
      this.setLibStatus('人聲、伴奏與旋律已備妥，直接練唱。', 'ready');
    } catch (error) {
      this.setLibStatus(error instanceof Error ? error.message : '歌曲載入失敗', 'error');
    }
  }

  private renderSongList() {
    this.songList.replaceChildren();
    this.songSelect.replaceChildren();
    const multi = this.catalog.length > 1;
    this.songBar.classList.toggle('multi', multi);
    this.songSelect.hidden = !multi;
    for (const song of this.catalog) {
      const selected = song.id === this.selectedId;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'song';
      button.dataset.song = song.id;
      button.classList.toggle('on', selected);
      button.setAttribute('aria-pressed', String(selected));
      button.title = this.songBlurb(song);
      const title = document.createElement('b');
      title.textContent = song.title;
      const meta = document.createElement('small');
      meta.textContent = song.artist;
      button.append(title, meta);
      button.addEventListener('click', () => void this.openSong(song.id));
      this.songList.append(button);
      const option = document.createElement('option');
      option.value = song.id;
      option.textContent = `${song.title} · ${song.artist}`;
      option.selected = selected;
      this.songSelect.append(option);
    }
    const current = this.catalog.find((song) => song.id === this.selectedId);
    this.songTitle.textContent = current?.title ?? '';
    this.songArtist.textContent = current?.artist ?? '';
  }

  private songBlurb(song: SongSummary): string {
    let key = song.key;
    try {
      key = keyName(tonicOf(song.key), song.mode);
    } catch {
      key = song.key;
    }
    return [song.artist, key, song.bpm ? `${song.bpm} BPM` : '', formatLength(song.duration)].filter(Boolean).join(' · ');
  }

  private applySong(reset: boolean) {
    const song = this.song;
    if (!song) return;
    const settings = reset ? defaultLibraryMemory() : this.lib;
    this.transpose = settings.transpose;
    this.keyChoice = settings.keyChoice;
    this.phraseLoop = settings.phraseIndex;
    if (!reset) {
      this.mix = { ...settings.mix };
      this.lastLevel = { ...settings.lastLevel };
    }
    this.lib = {
      ...settings,
      mix: { ...this.mix },
      lastLevel: { ...this.lastLevel },
    };
    this.melody = song.notes;
    this.lyrics = song.lyrics;
    this.melisma = [];
    for (const line of song.lyrics) {
      for (const glyph of line.chars) {
        if (glyph.midis && glyph.midis.length >= 2) this.melisma.push({ start: glyph.start, end: glyph.end });
      }
    }
    this.phrases = song.lyrics.length
      ? song.lyrics.map((line) => ({
        index: line.index,
        start: line.start,
        end: line.end,
        text: line.display || line.text,
      }))
      : song.phrases;
    this.detected = { tonic: tonicOf(song.key), mode: song.mode };
    this.pitchTrail = [];
    this.jianpuVersion = '';
    this.phraseVersion = '';
    this.shownPhrase = -1;
    this.pitchFrame = null;
    this.lyricKey = '';
    if (reset) {
      this.jianpuOpen = false;
      this.rollZoom = 'roomy';
    }
    this.player.setLibrary(true);
    this.player.setNotes(this.melody);
    this.player.setTranspose(this.transpose);
    this.player.setMix(this.mix.vocals, this.mix.backing, this.mix.guide);
    this.player.loadSource(song.vocals, song.duration);
    this.player.loadBacking(song.backing);
    this.setSpeed(settings.speed);
    this.player.pointA = settings.pointA;
    this.player.pointB = settings.pointB;
    this.player.setLoop(settings.loop);
    const entry = reset ? (this.phrases[0]?.start ?? 0) : settings.time;
    if (entry > 0) this.player.seek(entry);
    if (reset) this.setSync(0, false);
    this.renderMixer();
    this.mixer.hidden = false;
    this.practice.hidden = false;
    this.renderPractice();
  }

  private setSync(ms: number, paint = true) {
    const snapped = clampSyncMs(ms);
    this.syncMs = snapped;
    this.syncInput.value = String(snapped);
    this.syncVal.textContent = formatSync(snapped);
    this.syncZero.disabled = snapped === 0;
    this.player.syncOffsetSec = snapped / 1000;
    if (paint) this.onFrame();
  }

  private rememberMix() {
    this.lib = {
      ...this.lib,
      mix: { ...this.mix },
      lastLevel: { ...this.lastLevel },
    };
    try {
      localStorage.setItem(MIX_KEY, JSON.stringify({
        vocals: this.mix.vocals,
        backing: this.mix.backing,
        guide: this.mix.guide,
        preset: this.mix.preset,
        lastLevel: this.lastLevel,
      }));
    } catch {
      /* private mode can refuse storage; the mixer still applies for this visit */
    }
  }

  private setLevel(track: TrackName, value: number, remember: boolean) {
    const next = Math.max(0, Math.min(1, value));
    if (remember && next > 0.001) this.lastLevel[track] = next;
    const mix: MixLevels = { ...this.mix, [track]: next, preset: '' };
    mix.preset = presetFor(mix.vocals, mix.backing, mix.guide);
    this.mix = mix;
    this.player.setMix(mix.vocals, mix.backing, mix.guide);
    this.renderMixer();
    this.rememberMix();
  }

  private toggleMute(track: TrackName) {
    if (this.mix[track] > 0.001) this.setLevel(track, 0, false);
    else this.setLevel(track, this.lastLevel[track] || 0.8, false);
  }

  private applyPreset(name: string) {
    const levels = PRESETS[name];
    if (!levels) return;
    const [vocals, backing, guide] = levels;
    if (vocals > 0) this.lastLevel.vocals = vocals;
    if (backing > 0) this.lastLevel.backing = backing;
    if (guide > 0) this.lastLevel.guide = guide;
    this.mix = { vocals, backing, guide, preset: name };
    this.player.setMix(vocals, backing, guide);
    this.renderMixer();
    this.rememberMix();
  }

  private renderMixer() {
    const rows: Array<[TrackName, HTMLInputElement, HTMLButtonElement]> = [
      ['vocals', this.mixVocals, this.muteVocals],
      ['backing', this.mixBacking, this.muteBacking],
      ['guide', this.mixGuide, this.muteGuide],
    ];
    for (const [name, input, button] of rows) {
      const level = this.mix[name];
      const percent = Math.round(level * 100);
      input.value = String(percent);
      input.setAttribute('aria-valuetext', `${percent}%`);
      const pct = this.root.querySelector<HTMLOutputElement>(`#mix-${name}-pct`);
      if (pct) pct.textContent = `${percent}%`;
      const muted = level <= 0.001;
      button.textContent = muted ? '靜' : '開';
      button.classList.toggle('is-muted', muted);
      button.setAttribute('aria-pressed', String(muted));
    }
    this.root.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((button) => {
      const on = button.dataset.preset === this.mix.preset;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
  }

  private setLibStatus(text: string, phase: string) {
    this.libStatus.textContent = text;
    this.libStatus.dataset.state = phase;
    this.libStatus.hidden = phase === 'ready';
    this.libStatus.classList.toggle('error', phase === 'error');
  }

  private phraseNotes(phrase: SongPhrase): MelodyNote[] {
    return this.displayNotes().filter((note) => note.start < phrase.end && note.start + note.duration > phrase.start);
  }

  private selectPhrase(index: number) {
    const phrase = this.phrases[index];
    if (!phrase) return;
    this.phraseLoop = index;
    this.player.pointA = phrase.start;
    this.player.pointB = phrase.end;
    this.player.setLoop(true);
    this.player.seek(phrase.start);
    this.renderLoop();
    this.onFrame();
  }

  private tapLyric(index: number) {
    const phrase = this.phrases[index];
    if (!phrase) return;
    const wasLooping = this.phraseLoop === index && this.player.loop;
    this.phraseLoop = index;
    this.player.pointA = phrase.start;
    this.player.pointB = phrase.end;
    this.player.setLoop(!wasLooping);
    this.player.seek(phrase.start);
    this.renderLoop();
    this.onFrame();
  }

  private togglePhraseLoop(index: number) {
    if (this.phraseLoop === index && this.player.loop) {
      this.player.setLoop(false);
      this.renderLoop();
      this.markPhrases();
      return;
    }
    this.selectPhrase(index);
  }

  private renderPhrases() {
    const library = this.phrases.length > 0;
    this.phraseWrap.hidden = !library;
    if (!library) return;
    const lyric = this.lyrics.length > 0;
    this.phraseTitle.textContent = lyric ? '歌詞' : '樂句';
    this.phraseHint.textContent = lyric
      ? '點一句歌詞會跳到那裡，並切換單句循環。下面的 A–B 仍可自己設區間。'
      : '點一句會跳到那裡並打開單句循環。再按「循環」可以關掉。下面的 A–B 仍可自己設區間。';
    const spelling = this.spellingKey();
    const version = lyric
      ? `lyric|${this.song?.id ?? ''}|${this.phrases.map((phrase) => `${phrase.start}:${phrase.text ?? ''}`).join('|')}`
      : `${this.song?.id ?? ''}|${this.transpose}|${spelling.tonic}|${spelling.mode}|${this.phrases.length}`;
    if (version !== this.phraseVersion) {
      this.phraseVersion = version;
      this.shownPhrase = -1;
      this.phrasesEl.replaceChildren();
      this.phrases.forEach((phrase, index) => {
        const row = document.createElement('div');
        row.className = lyric ? 'phrase lyric' : 'phrase';
        row.dataset.index = String(index);
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.className = 'phrase-jump';
        jump.dataset.start = String(phrase.start);
        jump.dataset.end = String(phrase.end);
        const meta = document.createElement('span');
        meta.className = 'phrase-meta';
        if (lyric && phrase.text) {
          meta.textContent = `${formatMark(phrase.start)}  ${phrase.text}`;
          jump.setAttribute('aria-label', `${formatMark(phrase.start)} ${phrase.text}`);
          jump.append(meta);
          jump.addEventListener('click', () => this.tapLyric(index));
          row.append(jump);
        } else {
          meta.textContent = `第 ${phrase.index} 句　${formatMark(phrase.start)}–${formatMark(phrase.end)}`;
          const preview = document.createElement('span');
          preview.className = 'preview';
          preview.textContent = jianpuPreview(this.phraseNotes(phrase), spelling.tonic, spelling.mode);
          jump.append(meta, preview);
          jump.addEventListener('click', () => this.selectPhrase(index));
          const loop = document.createElement('button');
          loop.type = 'button';
          loop.className = 'phrase-loop';
          loop.setAttribute('aria-label', `循環第 ${phrase.index} 句`);
          loop.addEventListener('click', () => this.togglePhraseLoop(index));
          row.append(jump, loop);
        }
        this.phrasesEl.append(row);
      });
    }
    this.markPhrases();
  }

  private markPhrases() {
    if (this.phraseWrap.hidden) return;
    const time = this.player.visualTime;
    let here = -1;
    this.phrases.forEach((phrase, index) => {
      if (time >= phrase.start && time < phrase.end) here = index;
    });
    const rows = [...this.phrasesEl.querySelectorAll<HTMLElement>('.phrase')];
    rows.forEach((row) => {
      const index = Number(row.dataset.index);
      const looping = this.phraseLoop === index && this.player.loop;
      row.classList.toggle('here', index === here);
      const jump = row.querySelector<HTMLButtonElement>('.phrase-jump');
      jump?.classList.toggle('on', looping);
      const loop = row.querySelector<HTMLButtonElement>('.phrase-loop');
      if (loop) {
        loop.classList.toggle('on', looping);
        loop.setAttribute('aria-pressed', String(looping));
        loop.textContent = looping ? '循環中' : '循環';
      } else if (jump) {
        jump.setAttribute('aria-pressed', String(looping));
      }
    });
    if (here !== this.shownPhrase) {
      this.shownPhrase = here;
      const row = rows[here];
      if (row && this.player.playing) {
        const top = row.offsetTop - (this.phrasesEl.clientHeight - row.offsetHeight) / 2;
        this.phrasesEl.scrollTop = Math.max(0, top);
      }
    }
  }

  private renderPractice() {
    this.fillKeys();
    const spelling = this.spellingKey();
    const concert = this.concertKey();
    this.keyLabel.textContent = `簡譜　1 = ${keyName(spelling.tonic, spelling.mode).replace(' ', '　')}`;
    this.concert.textContent = `導唱調：${keyName(concert.tonic, concert.mode)}`;
    this.trVal.textContent = formatSigned(this.transpose);
    this.trDown.disabled = this.transpose <= -6;
    this.trUp.disabled = this.transpose >= 6;
    this.noteCount.textContent = `主旋律 ${this.melody.length} 個音。`;
    this.speedHint.textContent = '降速不變調：原唱與伴奏維持音高，導唱只把節奏拉長。';
    this.rollHint.textContent = this.lyrics.length
      ? '點琴卷跳到那個位置，字會跟著音高升降。'
      : '點琴卷可以跳到那個位置。';
    this.syncLyricChrome();
    this.renderJianpu();
    this.renderPhrases();
    this.renderLoop();
    this.draw();
    this.onFrame();
  }

  private renderJianpu() {
    const spelling = this.spellingKey();
    const display = this.displayNotes();
    const ref = referenceTonicMidi(spelling.tonic, display);
    const version = `${this.transpose}|${spelling.tonic}|${spelling.mode}|${display.map((note) => `${note.midi}:${note.start.toFixed(3)}`).join(',')}`;
    if (version !== this.jianpuVersion) {
      this.jianpuVersion = version;
      this.jianpu.replaceChildren();
      display.forEach((note, index) => {
        const token = toJianpu(note.midi, spelling.tonic, spelling.mode, ref);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'jp';
        item.dataset.index = String(index);
        item.dataset.midi = String(note.midi);
        item.dataset.degree = String(token.degree);
        item.dataset.name = token.name;
        item.dataset.start = String(note.start);
        const high = document.createElement('span');
        high.className = 'dots';
        high.textContent = '•'.repeat(Math.min(3, token.highDots));
        const line = document.createElement('span');
        line.className = 'numline';
        const acc = document.createElement('span');
        acc.className = 'acc';
        acc.textContent = token.accidental;
        const num = document.createElement('b');
        num.textContent = String(token.degree);
        line.append(acc, num);
        const low = document.createElement('span');
        low.className = 'dots';
        low.textContent = '•'.repeat(Math.min(3, token.lowDots));
        const name = document.createElement('small');
        name.textContent = token.name;
        item.append(high, line, low, name);
        this.jianpu.append(item);
      });
    }
    this.markJianpu();
  }

  private markJianpu() {
    const time = this.player.visualTime;
    const items = [...this.jianpu.querySelectorAll<HTMLElement>('.jp')];
    let current: HTMLElement | null = null;
    for (const item of items) {
      const index = Number(item.dataset.index);
      const note = this.melody[index];
      const on = !!note && time >= note.start && time < note.start + note.duration;
      item.classList.toggle('on', on);
      if (on) current = item;
    }
    if (!current) return;
    const left = current.offsetLeft - this.jianpu.clientWidth / 2 + current.clientWidth / 2;
    this.jianpu.scrollLeft = Math.max(0, left);
  }

  private renderLoop() {
    const a = this.player.pointA;
    const b = this.player.pointB;
    this.loopBtn.classList.toggle('on', this.player.loop);
    this.loopBtn.setAttribute('aria-pressed', String(this.player.loop));
    if (this.phraseLoop != null) {
      const phrase = this.phrases[this.phraseLoop];
      if (phrase) {
        const state = this.player.loop ? '，循環開' : '，循環關';
        const label = phrase.text
          ? `${formatMark(phrase.start)}　${phrase.text}`
          : `第 ${phrase.index} 句　${formatMark(phrase.start)}–${formatMark(phrase.end)}`;
        this.abLabel.textContent = `單句循環　${label}${state}`;
        return;
      }
    }
    if (a == null && b == null) {
      this.abLabel.textContent = '尚未設定循環區間。點琴卷可先跳到位置，再設 A、B。';
      return;
    }
    const aText = a == null ? '—' : formatClock(a, true);
    const bText = b == null ? '—' : formatClock(b, true);
    if (a != null && b != null && b <= a + 0.05) {
      this.abLabel.textContent = `A ${aText}　B ${bText}。B 點要在 A 點之後。`;
      return;
    }
    this.abLabel.textContent = `A ${aText}　B ${bText}${this.player.loop ? '，循環開' : ''}`;
  }

  private lyricGlyphs(): RollLyric[] {
    const shift = this.transpose;
    const glyphs: RollLyric[] = [];
    for (const line of this.lyrics) {
      for (const glyph of line.chars) {
        glyphs.push({
          text: glyph.text,
          start: glyph.start,
          end: glyph.end,
          midi: glyph.midi + shift,
        });
      }
    }
    return glyphs;
  }

  private draw() {
    if (this.practice.hidden) return;
    const lyric = this.lyrics.length > 0;
    const now = performance.now();
    const dt = this.frameStamp > 0 ? Math.max(0, (now - this.frameStamp) / 1000) : 0;
    this.frameStamp = now;
    const time = this.player.visualTime;
    const snap = this.pitchFrame == null || this.player.consumePitchSnap();
    this.view = drawRoll(this.roll, {
      notes: this.displayNotes(),
      duration: this.player.duration,
      playhead: time,
      pointA: this.player.pointA,
      pointB: this.player.pointB,
      pitches: this.pitchTrail,
      lyrics: lyric ? this.lyricGlyphs() : [],
      zoom: lyric ? this.rollZoom : undefined,
      transpose: this.transpose,
      frame: lyric && !snap ? this.pitchFrame : null,
      frameDt: dt,
      showLyrics: this.showRollLyrics,
      cues: lyric
        ? this.lyrics.map((item) => ({ text: item.display || item.text, start: item.start }))
        : undefined,
      showContour: this.showContour,
      contour: this.song?.contour ?? null,
      melisma: this.melisma,
    });
    if (lyric && this.view) this.pitchFrame = { min: this.view.minMidi, max: this.view.maxMidi };
    else this.pitchFrame = null;
    if (this.rollTrace && this.view) {
      this.rollTrace.push({
        t: time,
        t0: this.view.t0,
        span: this.view.t1 - this.view.t0,
        playheadX: this.view.playheadX,
        minMidi: this.view.minMidi,
        maxMidi: this.view.maxMidi,
        glyphs: this.view.glyphs.map((glyph) => ({
          text: glyph.text,
          start: glyph.start,
          lane: glyph.lane,
        })),
      });
    }
  }

  private onFrame() {
    this.playhead.textContent = `${formatClock(this.player.visualTime, true)} / ${formatClock(this.player.duration, true)}`;
    this.syncPlayButton();
    this.markJianpu();
    this.markPhrases();
    this.renderLyricBar();
    this.draw();
  }

  private syncLyricChrome() {
    const lyric = this.lyrics.length > 0;
    this.lyricBar.hidden = !lyric;
    this.rollTools.hidden = !lyric;
    this.jianpu.hidden = lyric && !this.jianpuOpen;
    this.jianpuBtn.setAttribute('aria-expanded', String(lyric && this.jianpuOpen));
    this.jianpuBtn.classList.toggle('on', lyric && this.jianpuOpen);
    this.rollTools.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((button) => {
      const on = button.dataset.zoom === this.rollZoom;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
    this.syncContourToggle();
    this.syncRollLyricsToggle();
  }

  private hasContour(): boolean {
    return (this.song?.contour?.segments.length ?? 0) > 0;
  }

  private syncContourToggle() {
    const available = this.hasContour();
    this.contourBtn.hidden = !available;
    const on = available && this.showContour;
    this.contourBtn.classList.toggle('on', on);
    this.contourBtn.setAttribute('aria-pressed', String(on));
  }

  private toggleContour() {
    if (!this.hasContour()) return;
    this.showContour = !this.showContour;
    try {
      localStorage.setItem(CONTOUR_KEY, this.showContour ? '1' : '0');
    } catch {
      /* private mode can refuse storage; the button still applies for this visit */
    }
    this.syncContourToggle();
    this.draw();
  }

  private syncRollLyricsToggle() {
    this.rollLyricsBtn.classList.toggle('on', this.showRollLyrics);
    this.rollLyricsBtn.setAttribute('aria-pressed', String(this.showRollLyrics));
  }

  private toggleRollLyrics() {
    this.showRollLyrics = !this.showRollLyrics;
    try {
      localStorage.setItem(ROLL_LYRICS_KEY, this.showRollLyrics ? '1' : '0');
    } catch {
      /* private mode can refuse storage; the button still applies for this visit */
    }
    this.pitchFrame = null;
    this.syncRollLyricsToggle();
    this.draw();
  }

  private lyricCursor(): { current: LyricLine | null; next: LyricLine | null; live: boolean } {
    const lines = this.lyrics;
    if (!lines.length) return { current: null, next: null, live: false };
    const time = this.player.visualTime;
    const index = lines.findIndex((line) => time >= line.start && time < line.end);
    if (index >= 0) return { current: lines[index], next: lines[index + 1] ?? null, live: true };
    const upcoming = lines.findIndex((line) => line.start >= time - 0.05);
    if (upcoming >= 0) return { current: lines[upcoming], next: lines[upcoming + 1] ?? null, live: false };
    return { current: lines[lines.length - 1], next: null, live: false };
  }

  private fillLyricLine(host: HTMLElement, line: LyricLine | null) {
    host.replaceChildren();
    if (!line) return;
    const display = line.display || line.text;
    let i = 0;
    let a = 0;
    while (i < display.length) {
      const token = a < line.chars.length ? line.chars[a].text : '';
      // Whole syllables (Ou, blie, t'ai) are one highlight. Spaces and
      // punctuation that are not part of the next token stay separate.
      if (token && displayMatchesToken(display, i, token)) {
        const span = document.createElement('span');
        span.className = 'ch';
        span.textContent = display.slice(i, i + token.length);
        host.append(span);
        i += token.length;
        a += 1;
        continue;
      }
      const span = document.createElement('span');
      span.className = 'punct';
      const char = displayCharAt(display, i);
      span.textContent = char;
      host.append(span);
      i += char.length;
    }
  }

  private renderLyricBar() {
    if (this.lyricBar.hidden) return;
    const time = this.player.visualTime;
    const { current, next, live } = this.lyricCursor();
    const key = `${current?.index ?? 'none'}|${live ? 'live' : 'wait'}`;
    if (key !== this.lyricKey) {
      this.lyricKey = key;
      this.fillLyricLine(this.lyricNow, current);
      this.lyricNext.textContent = next ? (next.display || next.text) : '';
    }
    this.lyricNow.classList.toggle('wait', !live);
    let active = -1;
    if (live && current) {
      active = current.chars.findIndex((glyph) => time >= glyph.start && time < glyph.end);
    }
    this.lyricNow.querySelectorAll<HTMLElement>('.ch').forEach((el, index) => {
      el.classList.toggle('on', index === active);
    });
  }

  private syncPlayButton() {
    const playing = this.player.playing;
    this.playBtn.textContent = playing ? '暫停' : '播放';
    this.playBtn.setAttribute('aria-pressed', String(playing));
  }

  private bumpTranspose(delta: number) {
    const next = Math.max(-6, Math.min(6, this.transpose + delta));
    if (next === this.transpose) return;
    this.transpose = next;
    this.player.setTranspose(next);
    this.jianpuVersion = '';
    this.renderPractice();
  }


  private setSpeed(speed: number) {
    this.player.setSpeed(speed);
    this.root.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((button) => {
      const on = Number(button.dataset.speed) === speed;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
  }

  private setPoint(which: 'a' | 'b') {
    this.phraseLoop = null;
    const time = this.player.currentTime;
    if (which === 'a') this.player.pointA = time;
    else this.player.pointB = time;
    this.renderLoop();
    this.markPhrases();
    this.draw();
  }

  private clearPoints() {
    this.phraseLoop = null;
    this.player.pointA = null;
    this.player.pointB = null;
    this.player.setLoop(false);
    this.renderLoop();
    this.markPhrases();
    this.draw();
  }

  private displayNotes(): MelodyNote[] {
    return this.melody.map((note) => ({ ...note, midi: note.midi + this.transpose }));
  }

  private spellingKey(): KeyEstimate {
    if (this.keyChoice === 'auto') return this.concertKey();
    const [pc, mode] = this.keyChoice.split('-');
    return { tonic: Number(pc) || 0, mode: mode === 'minor' ? 'minor' : 'major' };
  }

  private concertKey(): KeyEstimate {
    return {
      tonic: (this.detected.tonic + this.transpose + 120) % 12,
      mode: this.detected.mode,
    };
  }

  private fillKeys() {
    const detected = keyName(this.detected.tonic, this.detected.mode);
    const current = this.keyChoice;
    this.keySelect.replaceChildren();
    this.keySelect.add(new Option(`自動（${detected}）`, 'auto'));
    const modes: Mode[] = ['major', 'minor'];
    for (const mode of modes) {
      for (let pc = 0; pc < 12; pc++) this.keySelect.add(new Option(keyName(pc, mode), `${pc}-${mode}`));
    }
    const exists = [...this.keySelect.options].some((option) => option.value === current);
    this.keySelect.value = exists ? current : 'auto';
    this.keyChoice = this.keySelect.value;
  }


  private async toggleLive() {
    if (this.liveOn) {
      this.stopLive();
      return;
    }
    try {
      const ctx = getAudioContext();
      void ctx.resume();
      this.liveStream = await getMusicMic();
      void ctx.resume();
      this.liveSource = ctx.createMediaStreamSource(this.liveStream);
      this.liveAnalyser = ctx.createAnalyser();
      this.liveAnalyser.fftSize = 2048;
      this.liveBuf = new Float32Array(this.liveAnalyser.fftSize);
      this.liveSource.connect(this.liveAnalyser);
      this.liveOn = true;
      this.pitchTrail = [];
      this.liveBtn.classList.add('on');
      this.liveBtn.setAttribute('aria-pressed', 'true');
      this.liveText = '聆聽中…';
      this.liveClass = '';
      this.renderLive();
      this.liveTimer = window.setInterval(() => this.pollPitch(), 80);
    } catch (error) {
      this.stopLive();
      this.setLibStatus(error instanceof Error ? error.message : '無法開啟跟唱麥克風', 'error');
    }
  }

  stopLive() {
    window.clearInterval(this.liveTimer);
    this.liveTimer = 0;
    this.liveSource?.disconnect();
    this.liveSource = null;
    this.liveAnalyser = null;
    stopStream(this.liveStream);
    this.liveStream = null;
    this.liveOn = false;
    this.liveText = '關閉';
    this.liveClass = '';
    this.pitchTrail = [];
    if (this.liveBtn) {
      this.liveBtn.classList.remove('on');
      this.liveBtn.setAttribute('aria-pressed', 'false');
      this.renderLive();
    }
  }

  private pollPitch() {
    if (!this.liveAnalyser) return;
    this.liveAnalyser.getFloatTimeDomainData(this.liveBuf);
    const hit = detectPitch(this.liveBuf, getAudioContext().sampleRate);
    const target = this.targetMidi(this.player.visualTime);
    if (!hit || hit.confidence < 0.82) {
      this.liveText = '聆聽中…';
      this.liveClass = '';
      this.renderLive();
      return;
    }
    const name = this.pitchName(hit.midi);
    const dev = pitchDeviation(hit.midi, target);
    if (!dev.label) {
      this.liveText = name;
      this.liveClass = '';
    } else if (dev.tone === 'ok') {
      this.liveText = `${name} 準`;
      this.liveClass = 'ok';
    } else {
      this.liveText = `${name} ${dev.label}`;
      this.liveClass = dev.tone === 'near' ? 'near' : 'bad';
    }
    this.pitchTrail.push({ time: this.player.visualTime, midi: hit.midi, color: dev.color });
    const cutoff = this.player.visualTime - PITCH_TRAIL_SEC;
    // Slowest transport is 0.6× and the mic is polled every 80ms, so each
    // sample covers ~0.048s of the song. Keep enough points to fill the left side.
    const cap = Math.ceil(PITCH_TRAIL_SEC / (0.08 * 0.6)) + 24;
    this.pitchTrail = this.pitchTrail.filter((point) => point.time >= cutoff).slice(-cap);
    this.renderLive();
    this.draw();
  }

  private renderLive() {
    this.liveReadout.textContent = this.liveText;
    this.liveReadout.className = `live-readout ${this.liveClass}`.trim();
  }

  private targetMidi(time: number): number | null {
    const note = this.melody.find((item) => time >= item.start && time < item.start + item.duration);
    return note ? note.midi + this.transpose : null;
  }

  private pitchName(midi: number): string {
    const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
    const rounded = Math.round(midi);
    const pc = ((rounded % 12) + 12) % 12;
    return `${names[pc]}${Math.floor(rounded / 12) - 1}`;
  }


  private snapshot() {
    return {
      notes: this.melody.map((note) => ({ ...note })),
      display: this.displayNotes(),
      transpose: this.transpose,
      spelling: this.keyLabel?.textContent ?? '',
      concert: this.concert?.textContent ?? '',
      playTime: this.player.currentTime,
      visualTime: this.player.visualTime,
      syncMs: this.syncMs,
      syncOffsetSec: this.player.syncOffsetSec,
      songId: this.song?.id ?? '',
      pitchTimes: this.pitchTrail.map((point) => point.time),
      duration: this.player.duration,
      playing: this.player.playing,
      speed: this.player.speed,
      preservesPitch: this.player.preservesPitch,
      playbackRate: this.player.audio.playbackRate,
      mode: this.player.mode,
      loop: this.player.loop,
      pointA: this.player.pointA,
      pointB: this.player.pointB,
      live: this.liveOn,
      liveText: this.liveText,
      view: 'library',
      songTitle: this.song?.title ?? '',
      songArtist: this.song?.artist ?? '',
      phrases: this.phrases.map((phrase) => ({
        index: phrase.index,
        start: phrase.start,
        end: phrase.end,
        text: phrase.text ?? '',
      })),
      phraseLoop: this.phraseLoop,
      lyricCount: this.lyrics.length,
      lyricChars: this.lyrics.reduce((sum, line) => sum + line.chars.length, 0),
      rollZoom: this.rollZoom,
      showContour: this.showContour && this.hasContour(),
      hasContour: this.hasContour(),
      showRollLyrics: this.showRollLyrics,
      roll: this.view ? {
        t0: this.view.t0,
        t1: this.view.t1,
        span: this.view.t1 - this.view.t0,
        padL: this.view.padL,
        plot: this.view.plot,
        minMidi: this.view.minMidi,
        maxMidi: this.view.maxMidi,
        playheadX: this.view.playheadX,
        width: this.view.width,
        height: this.view.height,
        glyphs: this.view.glyphs.map((glyph) => ({
          text: glyph.text,
          x: glyph.x,
          y: glyph.y,
          w: glyph.w,
          h: glyph.h,
          midi: glyph.midi,
          start: glyph.start,
          end: glyph.end,
          lane: glyph.lane,
          alpha: glyph.alpha,
          barTop: glyph.barTop,
          noteX: glyph.noteX,
        })),
        emptyHint: this.view.emptyHint,
      } : null,
      mixer: {
        vocals: this.player.vocalsLevel,
        backing: this.player.backingLevel,
        guide: this.player.guideLevel,
        preset: this.mix.preset,
      },
      mediaReady: this.player.mediaReady,
      backingReady: this.player.backingReady,
      backingTime: this.player.backingTime,
      backingRate: this.player.backingRate,
      backingPreservesPitch: this.player.backingPreservesPitch,
      hasBacking: this.player.hasBacking,
    };
  }
}
