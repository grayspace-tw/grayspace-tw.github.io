import { makeDemoBuffer } from '../audio/demo';
import { DEMO_PITCHES } from '../audio/demo';
import { getMusicMic, stopStream } from '../audio/mic';
import { MAX_ANALYZE_SECONDS, trimBuffer } from '../audio/buffer';
import { getAudioContext } from '../audio/context';
import { encodeWav } from '../audio/wav';
import { detectPitch } from '../audio/yin';
import { estimateKey, keyName, type KeyEstimate, type Mode } from '../melody/key';
import { referenceTonicMidi, toJianpu } from '../melody/jianpu';
import { jianpuPreview } from '../melody/phrases';
import { encodeMidi } from '../melody/midi';
import { extractMonophonic } from '../melody/monophonic';
import type { MelodyNote } from '../melody/pitch';
import { loadRecognizer, notesFromActivations, transcribe, type Activations } from '../melody/recognize';
import { drawRoll, paintWaveform, timeAt, type PitchMark, type RollLyric, type RollView, type RollZoom } from '../practice/pianoroll';
import type { RollTraceRow } from '../vite-env';
import { PracticePlayer, type PlayMode } from '../practice/player';
import { loadCatalog, loadSong, tonicOf, type LyricLine, type SongData, type SongPhrase, type SongSummary } from '../songs/catalog';

const FILTER_DEFAULT = 28;

function formatClock(seconds: number, tenths = false): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  if (!tenths) return `${minutes}:${String(Math.floor(rest)).padStart(2, '0')}`;
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
}

function formatSigned(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function formatLength(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const SYNC_KEY = 'melody-sync-ms';
const SYNC_LIMIT_MS = 2000;
const SYNC_STEP_MS = 25;

function clampSyncMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  const snapped = Math.round(ms / SYNC_STEP_MS) * SYNC_STEP_MS;
  return Math.max(-SYNC_LIMIT_MS, Math.min(SYNC_LIMIT_MS, snapped));
}

function readSyncMs(): number {
  try {
    return clampSyncMs(Number(localStorage.getItem(SYNC_KEY)));
  } catch {
    return 0;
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

type RecordMemory = {
  wav: Blob;
  melody: MelodyNote[];
  polyCount: number;
  transpose: number;
  keyChoice: string;
  detected: KeyEstimate;
  filter: number;
  lowDrop: number | null;
  highDrop: number | null;
  activations: Activations | null;
  duration: number;
  time: number;
  speed: number;
  mode: PlayMode;
  pointA: number | null;
  pointB: number | null;
  loop: boolean;
  peaks: Float32Array;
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

function peaksFromBuffer(buffer: AudioBuffer, columns = 160): Float32Array {
  const data = buffer.getChannelData(0);
  const out = new Float32Array(columns);
  const size = Math.max(1, Math.floor(data.length / columns));
  for (let i = 0; i < columns; i++) {
    let peak = 0;
    const start = i * size;
    const end = Math.min(data.length, start + size);
    for (let j = start; j < end; j++) peak = Math.max(peak, Math.abs(data[j]));
    out[i] = peak;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const size = 0x8000;
  for (let i = 0; i < bytes.length; i += size) {
    binary += String.fromCharCode(...bytes.subarray(i, i + size));
  }
  return btoa(binary);
}

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  return types.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

export class App {
  private readonly player = new PracticePlayer();
  private activations: Activations | null = null;
  private melody: MelodyNote[] = [];
  private polyCount = 0;
  private transpose = 0;
  private keyChoice = 'auto';
  private detected: KeyEstimate = { tonic: 0, mode: 'major' };
  private filter = FILTER_DEFAULT;
  private busy = false;
  private recording = false;
  private backend = '';
  private modelReady = false;
  private lowDrop: number | null = null;
  private highDrop: number | null = null;
  private lastMidi: Uint8Array | null = null;
  private view: RollView | null = null;
  private jianpuVersion = '';
  private phase = 'boot';
  private liveText = '關閉';
  private liveClass = '';
  private pitchTrail: PitchMark[] = [];
  private liveOn = false;
  private liveStream: MediaStream | null = null;
  private liveSource: MediaStreamAudioSourceNode | null = null;
  private liveAnalyser: AnalyserNode | null = null;
  private liveBuf = new Float32Array(2048);
  private liveTimer = 0;
  private recStream: MediaStream | null = null;
  private recSource: MediaStreamAudioSourceNode | null = null;
  private recAnalyser: AnalyserNode | null = null;
  private recBuf = new Float32Array(1024);
  private recPeaks: number[] = [];
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private recStarted = 0;
  private recRaf = 0;
  private recStopping = false;
  private screen: 'library' | 'record' = 'library';
  private modelStarted = false;
  private catalog: SongSummary[] = [];
  private song: SongData | null = null;
  private selectedId = '';
  private phrases: SongPhrase[] = [];
  private lyrics: LyricLine[] = [];
  private phraseLoop: number | null = null;
  private phraseVersion = '';
  private shownPhrase = -1;
  private rollZoom: RollZoom = 'roomy';
  private jianpuOpen = false;
  private pitchFrame: { min: number; max: number } | null = null;
  private frameStamp = 0;
  private rollTrace: RollTraceRow[] | null = null;
  private lyricKey = '';
  private syncMs = readSyncMs();
  private mix: MixLevels = defaultLibraryMemory().mix;
  private lastLevel: LevelMemory = defaultLibraryMemory().lastLevel;
  private lib: LibraryMemory = defaultLibraryMemory();
  private recordWav: Blob | null = null;
  private recordPeaks: Float32Array = new Float32Array();
  private recordStash: RecordMemory | null = null;
  private midiName = 'melody.mid';

  private statusEl!: HTMLParagraphElement;
  private progressWrap!: HTMLDivElement;
  private progressBar!: HTMLElement;
  private prep!: HTMLParagraphElement;
  private practice!: HTMLElement;
  private filterInput!: HTMLInputElement;
  private filterVal!: HTMLElement;
  private wave!: HTMLCanvasElement;
  private level!: HTMLElement;
  private meterWrap!: HTMLElement;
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
  private recBtn!: HTMLButtonElement;
  private timer!: HTMLElement;
  private fileInput!: HTMLInputElement;
  private demoBtn!: HTMLButtonElement;
  private fileBtn!: HTMLButtonElement;
  private midiBtn!: HTMLButtonElement;
  private tabLibrary!: HTMLButtonElement;
  private tabRecord!: HTMLButtonElement;
  private viewLibrary!: HTMLElement;
  private viewRecord!: HTMLElement;
  private shell!: HTMLElement;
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
  private modeSeg!: HTMLElement;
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
  private rollHint!: HTMLParagraphElement;

  constructor(private readonly root: HTMLElement) {}

  start() {
    this.mount();
    this.player.onTick = () => this.onFrame();
    this.player.onEnded = () => this.syncPlayButton();
    this.player.onMediaError = (which) => {
      if (this.screen !== 'library') return;
      this.setLibStatus(which === 'vocals' ? '原唱音檔無法播放。' : '伴奏音檔無法播放。', 'error');
    };
    window.__melody = {
      state: () => this.snapshot(),
      extract: extractMonophonic,
      yinHz: (freq) => this.yinHz(freq),
      demoPitches: DEMO_PITCHES.slice(),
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
          <h1>旋律練唱</h1>
          <p class="sub">歌詞跟著音高走，也可以錄音或上傳。</p>
        </header>
        <div class="tabs" role="tablist" aria-label="練唱方式">
          <button id="tab-library" type="button" role="tab" aria-selected="true" aria-controls="view-library" class="on">曲庫練唱</button>
          <button id="tab-record" type="button" role="tab" aria-selected="false" aria-controls="view-record">錄音／上傳</button>
        </div>
        <div id="view-library" class="view">
          <div id="song-bar" class="song-bar">
            <div class="song-id">
              <strong id="song-title"></strong>
              <span id="song-artist"></span>
            </div>
            <select id="song-select" class="song-select" hidden aria-label="選擇歌曲"></select>
            <div id="song-list" class="song-list" aria-label="曲庫"></div>
          </div>
          <p id="lib-status" class="status" role="status" aria-live="polite">正在載入曲庫…</p>
        </div>
        <div id="view-record" class="view" hidden>
        <section class="card" id="input-card">
          <h2>錄一段副歌</h2>
          <div class="rec-row">
            <button id="btn-rec" class="rec" type="button">開始錄音</button>
            <div class="timer" id="timer">0:00</div>
          </div>
          <canvas id="wave" class="wave" width="360" height="72" aria-hidden="true"></canvas>
          <div class="meter" id="meter-wrap" hidden><i id="level"></i></div>
          <p class="hint">建議 10–45 秒。會盡量關掉通話用的回音消除、降噪和自動增益，避免音樂被削掉。</p>
          <div class="btn-row">
            <button id="btn-file" type="button">上傳音檔</button>
            <button id="btn-demo" type="button">示範旋律</button>
          </div>
          <input id="file" type="file" accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.webm" hidden>
          <p id="status" class="status" role="status" aria-live="polite">正在準備辨識模型…</p>
          <div class="bar" id="progress-wrap" hidden><i id="progress"></i></div>
        </section>
        <section class="card">
          <label class="lab" for="filter">伴奏過濾 <span id="filter-val">${FILTER_DEFAULT}</span></label>
          <input id="filter" type="range" min="0" max="100" value="${FILTER_DEFAULT}" disabled>
          <div class="scale"><span>保留較多</span><span>只留主旋律</span></div>
          <p class="hint">調高會去掉比較短、比較弱的伴奏音。已分析過的結果會立刻重算，不用重錄。</p>
          <p id="prep" class="hint" hidden></p>
        </section>
        </div>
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
            <button id="btn-jianpu" type="button" aria-expanded="false">簡譜</button>
          </div>
          <div id="jianpu" class="jianpu" aria-label="簡譜"></div>
          <canvas id="roll" class="roll" width="360" height="252" aria-label="旋律琴卷"></canvas>
          <div class="transport">
            <button id="btn-play" class="play primary" type="button">播放</button>
            <span class="clock" id="playhead">0:00.0 / 0:00.0</span>
          </div>
          <p id="roll-hint" class="hint">點琴卷可以跳到那個位置。</p>
          <div id="mode-seg" class="seg" role="group" aria-label="播放模式">
            <button type="button" data-mode="original">原錄音</button>
            <button type="button" data-mode="guide">鋼琴導唱</button>
            <button type="button" data-mode="mix" class="on" aria-pressed="true">混合</button>
          </div>
          <div class="speeds" role="group" aria-label="速度">
            <button type="button" data-speed="0.6">0.6×</button>
            <button type="button" data-speed="0.75">0.75×</button>
            <button type="button" data-speed="0.85">0.85×</button>
            <button type="button" data-speed="1" class="on" aria-pressed="true">1.0×</button>
          </div>
          <p id="speed-hint" class="hint">降速不變調：原錄音維持音高，導唱只把節奏拉長。</p>
          <details id="mixer" class="fold" hidden>
            <summary>三軌混音</summary>
            <div class="mix-row">
              <label for="mix-vocals">原唱人聲</label>
              <input id="mix-vocals" type="range" min="0" max="100" value="85" aria-label="原唱人聲音量">
              <button id="mute-vocals" type="button" aria-pressed="false">開</button>
            </div>
            <div class="mix-row">
              <label for="mix-backing">純伴奏</label>
              <input id="mix-backing" type="range" min="0" max="100" value="85" aria-label="純伴奏音量">
              <button id="mute-backing" type="button" aria-pressed="false">開</button>
            </div>
            <div class="mix-row">
              <label for="mix-guide">鋼琴導唱</label>
              <input id="mix-guide" type="range" min="0" max="100" value="0" aria-label="鋼琴導唱音量">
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
          <div class="live-row">
            <button id="btn-live" type="button" aria-pressed="false">跟唱音高</button>
            <span id="live-readout" class="live">關閉</span>
          </div>
          <p class="hint">開啟後，麥克風會把你的音高畫在琴卷上。建議戴耳機，避免喇叭聲灌進去。</p>
          <button id="btn-midi" type="button">下載 MIDI</button>
          <p id="note-count" class="hint"></p>
        </section>
        <p class="foot">曲庫的人聲與伴奏已先分軌，旋律不用在手機上重算。錄音與上傳仍使用 Spotify Basic Pitch（Apache-2.0）與 TensorFlow.js，全程在瀏覽器內運算，不會上傳。</p>
      </div>`;

    const q = <T extends Element>(id: string) => {
      const node = this.root.querySelector<T>(`#${id}`);
      if (!node) throw new Error(`缺少 #${id}`);
      return node;
    };
    this.statusEl = q('status');
    this.progressWrap = q('progress-wrap');
    this.progressBar = q('progress');
    this.prep = q('prep');
    this.practice = q('practice');
    this.filterInput = q('filter');
    this.filterVal = q('filter-val');
    this.wave = q('wave');
    this.level = q('level');
    this.meterWrap = q('meter-wrap');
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
    this.recBtn = q('btn-rec');
    this.timer = q('timer');
    this.fileInput = q('file');
    this.demoBtn = q('btn-demo');
    this.fileBtn = q('btn-file');
    this.midiBtn = q('btn-midi');
    this.tabLibrary = q('tab-library');
    this.tabRecord = q('tab-record');
    this.viewLibrary = q('view-library');
    this.viewRecord = q('view-record');
    this.shell = this.root.querySelector('.wrap') as HTMLElement;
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
    this.modeSeg = q('mode-seg');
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
    this.rollHint = q('roll-hint');

    this.tabLibrary.addEventListener('click', () => this.showView('library'));
    this.tabRecord.addEventListener('click', () => this.showView('record'));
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
    this.recBtn.addEventListener('click', () => void this.toggleRecord());
    this.fileBtn.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      this.fileInput.value = '';
      if (file) void this.analyzeFile(file);
    });
    this.demoBtn.addEventListener('click', () => void this.analyzeDemo());
    this.filterInput.addEventListener('input', () => {
      this.filter = Number(this.filterInput.value);
      this.filterVal.textContent = String(this.filter);
      if (this.activations && !this.busy) this.refilter();
    });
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
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => {
      button.addEventListener('click', () => this.setMode(button.dataset.mode as PlayMode));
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
    this.midiBtn.addEventListener('click', () => this.downloadMidi());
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
    this.syncInputLocks();
    paintWaveform(this.wave, []);
  }

  private showView(next: 'library' | 'record') {
    if (next === this.screen || this.recording || this.busy) return;
    this.player.pause();
    this.stopLive();
    if (this.screen === 'library') this.stashLibrary();
    if (this.screen === 'record') this.stashRecord();
    this.screen = next;
    this.viewLibrary.hidden = next !== 'library';
    this.viewRecord.hidden = next !== 'record';
    this.shell.classList.toggle('screen-library', next === 'library');
    this.shell.classList.toggle('screen-record', next === 'record');
    this.tabLibrary.classList.toggle('on', next === 'library');
    this.tabRecord.classList.toggle('on', next === 'record');
    this.tabLibrary.setAttribute('aria-selected', String(next === 'library'));
    this.tabRecord.setAttribute('aria-selected', String(next === 'record'));
    if (next === 'library') this.restoreLibrary();
    else this.restoreRecord();
  }

  private stashLibrary() {
    if (!this.song) return;
    this.lib = {
      transpose: this.transpose,
      keyChoice: this.keyChoice,
      speed: this.player.speed,
      pointA: this.player.pointA,
      pointB: this.player.pointB,
      loop: this.player.loop,
      phraseIndex: this.phraseLoop,
      time: this.player.currentTime,
      mix: { ...this.mix },
      lastLevel: { ...this.lastLevel },
    };
  }

  private stashRecord() {
    if (!this.recordWav) return;
    this.recordStash = {
      wav: this.recordWav,
      melody: this.melody.map((note) => ({ ...note })),
      polyCount: this.polyCount,
      transpose: this.transpose,
      keyChoice: this.keyChoice,
      detected: { ...this.detected },
      filter: this.filter,
      lowDrop: this.lowDrop,
      highDrop: this.highDrop,
      activations: this.activations,
      duration: this.player.duration,
      time: this.player.currentTime,
      speed: this.player.speed,
      mode: this.player.mode,
      pointA: this.player.pointA,
      pointB: this.player.pointB,
      loop: this.player.loop,
      peaks: this.recordPeaks,
    };
  }

  private restoreLibrary() {
    if (!this.song) {
      this.practice.hidden = true;
      this.player.setLibrary(true);
      return;
    }
    this.applySong(false);
  }

  private restoreRecord() {
    this.player.setLibrary(false);
    this.player.clearBacking();
    this.mixer.hidden = true;
    this.ensureModel();
    this.phrases = [];
    this.lyrics = [];
    this.phraseLoop = null;
    this.pitchFrame = null;
    this.lyricKey = '';
    const stash = this.recordStash;
    if (!stash) {
      this.practice.hidden = true;
      this.activations = null;
      this.melody = [];
      this.midiName = 'melody.mid';
      this.player.pointA = null;
      this.player.pointB = null;
      this.player.setLoop(false);
      this.setSpeed(1);
      this.setMode('mix');
      return;
    }
    this.activations = stash.activations;
    this.melody = stash.melody.map((note) => ({ ...note }));
    this.polyCount = stash.polyCount;
    this.transpose = stash.transpose;
    this.keyChoice = stash.keyChoice;
    this.detected = { ...stash.detected };
    this.filter = stash.filter;
    this.filterInput.value = String(stash.filter);
    this.filterVal.textContent = String(stash.filter);
    this.lowDrop = stash.lowDrop;
    this.highDrop = stash.highDrop;
    this.midiName = 'melody.mid';
    this.pitchTrail = [];
    this.jianpuVersion = '';
    this.lastMidi = null;
    this.player.setNotes(this.melody);
    this.player.setTranspose(this.transpose);
    this.player.load(stash.wav, stash.duration);
    this.setSpeed(stash.speed);
    this.setMode(stash.mode);
    this.player.pointA = stash.pointA;
    this.player.pointB = stash.pointB;
    this.player.setLoop(stash.loop);
    if (stash.time > 0) this.player.seek(stash.time);
    paintWaveform(this.wave, stash.peaks);
    this.practice.hidden = false;
    this.renderPractice();
  }

  private ensureModel() {
    if (this.modelStarted) return;
    this.modelStarted = true;
    void this.bootModel();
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
      if (this.screen === 'library' && this.practice.hidden) this.applySong(false);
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
      if (this.screen === 'library') this.applySong(true);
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
    this.mix = { ...settings.mix };
    this.lastLevel = { ...settings.lastLevel };
    this.lib = {
      ...settings,
      mix: { ...settings.mix },
      lastLevel: { ...settings.lastLevel },
    };
    this.activations = null;
    this.melody = song.notes;
    this.polyCount = song.notes.length;
    this.lowDrop = null;
    this.highDrop = null;
    this.lyrics = song.lyrics;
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
    this.lastMidi = null;
    this.midiName = `${song.id}.mid`;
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
    this.mixer.hidden = this.screen !== 'library';
    this.practice.hidden = false;
    this.renderMixer();
    this.renderPractice();
  }

  private setSync(ms: number) {
    const snapped = clampSyncMs(ms);
    this.syncMs = snapped;
    this.syncInput.value = String(snapped);
    this.syncVal.textContent = formatSync(snapped);
    this.syncZero.disabled = snapped === 0;
    this.player.syncOffsetSec = snapped / 1000;
    try {
      localStorage.setItem(SYNC_KEY, String(snapped));
    } catch {
      /* private mode can refuse storage; the slider still applies for this visit */
    }
    this.onFrame();
  }

  private setLevel(track: TrackName, value: number, remember: boolean) {
    const next = Math.max(0, Math.min(1, value));
    if (remember && next > 0.001) this.lastLevel[track] = next;
    const mix: MixLevels = { ...this.mix, [track]: next, preset: '' };
    mix.preset = presetFor(mix.vocals, mix.backing, mix.guide);
    this.mix = mix;
    this.player.setMix(mix.vocals, mix.backing, mix.guide);
    this.renderMixer();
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
  }

  private renderMixer() {
    const rows: Array<[TrackName, HTMLInputElement, HTMLButtonElement]> = [
      ['vocals', this.mixVocals, this.muteVocals],
      ['backing', this.mixBacking, this.muteBacking],
      ['guide', this.mixGuide, this.muteGuide],
    ];
    for (const [name, input, button] of rows) {
      const level = this.mix[name];
      input.value = String(Math.round(level * 100));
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
    const library = this.screen === 'library' && this.phrases.length > 0;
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

  private async bootModel() {
    this.setStatus('正在載入辨識模型…', 'loading');
    this.setProgress(0.02);
    try {
      const loaded = await loadRecognizer((ratio) => this.onModelProgress(ratio));
      this.backend = loaded.backend;
      this.modelReady = true;
      if (!this.busy) {
        this.setProgress(null);
        this.setStatus('模型已就緒。可以錄音、上傳音檔，或聽示範旋律。', 'ready');
      }
    } catch (error) {
      this.setStatus(error instanceof Error ? `模型載入失敗：${error.message}` : '模型載入失敗', 'error');
      this.setProgress(null);
    }
  }

  private onModelProgress(ratio: number) {
    if (this.busy) return;
    this.setProgress(ratio);
    this.setStatus(`正在載入辨識模型… ${Math.round(ratio * 100)}%`, 'loading');
  }

  private async analyzeDemo() {
    if (this.busy || this.recording) return;
    const buffer = makeDemoBuffer();
    await this.analyze(buffer, '示範旋律', false);
  }

  private async analyzeFile(file: File) {
    if (this.busy || this.recording) return;
    this.setStatus(`正在讀取 ${file.name}…`, 'analyzing');
    try {
      const ctx = getAudioContext();
      const encoded = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(encoded.slice(0));
      const trimmed = trimBuffer(decoded);
      await this.analyze(trimmed.buffer, '音檔', trimmed.trimmed);
    } catch {
      this.setStatus('無法解碼這個音檔，請改用 mp3、wav 或 m4a。', 'error');
    }
  }

  private async analyze(buffer: AudioBuffer, label: string, trimmed: boolean) {
    this.busy = true;
    this.syncInputLocks();
    this.player.pause();
    this.practice.hidden = true;
    const prefix = trimmed ? `${label}較長，只分析前 ${MAX_ANALYZE_SECONDS} 秒。` : '';
    this.setStatus(`${prefix}正在準備辨識…`, 'analyzing');
    this.setProgress(0.04);
    try {
      const { bp, backend } = await loadRecognizer((ratio) => this.onModelProgress(ratio));
      this.backend = backend;
      this.modelReady = true;
      this.setStatus(`${prefix}正在辨識旋律…`, 'analyzing');
      const activations = await transcribe(bp, buffer, (ratio) => {
        this.setProgress(0.08 + ratio * 0.86);
        this.setStatus(`${prefix}正在辨識旋律… ${Math.round(ratio * 100)}%`, 'analyzing');
      });
      this.setStatus('正在整理主旋律…', 'analyzing');
      await new Promise((resolve) => window.setTimeout(resolve, 16));
      this.activations = activations;
      this.lowDrop = activations.lowDropDb;
      this.highDrop = activations.highDropDb;
      let amount = this.filter;
      let result = notesFromActivations(activations, amount);
      if (!result.melody.length && amount > 20) {
        amount = Math.max(0, amount - 25);
        result = notesFromActivations(activations, amount);
        this.filter = amount;
        this.filterInput.value = String(amount);
        this.filterVal.textContent = String(amount);
      }
      this.melody = result.melody;
      this.polyCount = result.polyCount;
      this.transpose = 0;
      this.keyChoice = 'auto';
      this.detected = estimateKey(this.melody);
      this.player.pointA = null;
      this.player.pointB = null;
      this.player.setLoop(false);
      this.player.setTranspose(0);
      this.player.setNotes(this.melody);
      this.player.setLibrary(false);
      this.player.clearBacking();
      this.phrases = [];
      this.lyrics = [];
      this.phraseLoop = null;
      this.pitchFrame = null;
      this.lyricKey = '';
      this.midiName = 'melody.mid';
      const wav = encodeWav(buffer);
      this.recordWav = wav;
      this.recordPeaks = peaksFromBuffer(buffer);
      this.player.load(wav, buffer.duration);
      this.pitchTrail = [];
      this.jianpuVersion = '';
      this.lastMidi = null;
      paintWaveform(this.wave, this.recordPeaks);
      this.practice.hidden = false;
      this.renderPractice();
      const count = this.melody.length;
      this.setStatus(
        count ? `已擷取 ${count} 個主旋律音` : '沒有留下穩定的主旋律，請把伴奏過濾調低',
        'done',
      );
      this.setProgress(null);
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : '辨識失敗', 'error');
      this.setProgress(null);
    } finally {
      this.busy = false;
      this.syncInputLocks();
    }
  }

  private refilter() {
    if (!this.activations) return;
    const result = notesFromActivations(this.activations, this.filter);
    this.melody = result.melody;
    this.polyCount = result.polyCount;
    this.player.setNotes(this.melody);
    this.jianpuVersion = '';
    this.renderPractice();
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
    this.filterInput.disabled = !this.activations;
    const low = this.lowDrop == null ? '' : `低頻衰減 ${this.lowDrop.toFixed(1)} dB`;
    const high = this.highDrop == null ? '' : `高頻衰減 ${this.highDrop.toFixed(1)} dB`;
    const parts = ['已套用人聲帶通 140–3500 Hz', low, high].filter(Boolean);
    this.prep.hidden = this.lowDrop == null;
    this.prep.textContent = `${parts.join('，')}。`;
    if (this.lowDrop == null) this.prep.removeAttribute('data-low-db');
    else this.prep.dataset.lowDb = this.lowDrop.toFixed(2);
    if (this.highDrop == null) this.prep.removeAttribute('data-high-db');
    else this.prep.dataset.highDb = this.highDrop.toFixed(2);
    this.noteCount.textContent = this.polyCount > this.melody.length
      ? `主旋律 ${this.melody.length} 個音（已從 ${this.polyCount} 個候選音篩出）。`
      : `主旋律 ${this.melody.length} 個音。`;
    this.midiBtn.disabled = !this.melody.length;
    const library = this.screen === 'library' && !!this.song;
    this.modeSeg.hidden = library;
    this.speedHint.textContent = library
      ? '降速不變調：原唱與伴奏維持音高，導唱只把節奏拉長。'
      : '降速不變調：原錄音維持音高，導唱只把節奏拉長。';
    this.rollHint.textContent = this.lyrics.length && this.screen === 'library'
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
    const lyric = this.screen === 'library' && this.lyrics.length > 0;
    const now = performance.now();
    const dt = this.frameStamp > 0 ? Math.max(0, (now - this.frameStamp) / 1000) : 0;
    this.frameStamp = now;
    const time = this.player.visualTime;
    const playing = this.player.playing;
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
      lockLanes: lyric && playing,
      cues: lyric
        ? this.lyrics.map((item) => ({ text: item.display || item.text, start: item.start }))
        : undefined,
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
    const lyric = this.screen === 'library' && this.lyrics.length > 0;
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
    let cursor = 0;
    for (const char of display) {
      const span = document.createElement('span');
      if (cursor < line.chars.length && char === line.chars[cursor].text) {
        span.className = 'ch';
        cursor += 1;
      } else {
        span.className = 'punct';
      }
      span.textContent = char;
      host.append(span);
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

  private setMode(mode: PlayMode) {
    this.player.setMode(mode);
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => {
      const on = button.dataset.mode === mode;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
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

  private downloadMidi() {
    const notes = this.displayNotes();
    if (!notes.length) return;
    const bytes = encodeMidi(notes);
    this.lastMidi = bytes;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/midi' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = this.midiName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  private async toggleRecord() {
    if (this.recording) {
      this.recStopping = true;
      this.recorder?.stop();
      return;
    }
    if (this.busy) return;
    if (typeof MediaRecorder === 'undefined') {
      this.setStatus('這個瀏覽器不能錄音，請改用上傳音檔或示範旋律。', 'error');
      return;
    }
    try {
      const ctx = getAudioContext();
      void ctx.resume();
      this.stopLive();
      const stream = await getMusicMic();
      void ctx.resume();
      this.recStream = stream;
      this.recSource = ctx.createMediaStreamSource(stream);
      this.recAnalyser = ctx.createAnalyser();
      this.recAnalyser.fftSize = 1024;
      this.recBuf = new Float32Array(this.recAnalyser.fftSize);
      this.recSource.connect(this.recAnalyser);
      const mime = pickMime();
      this.chunks = [];
      this.recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      this.recorder.addEventListener('dataavailable', (event) => {
        if (event.data.size) this.chunks.push(event.data);
      });
      this.recorder.addEventListener('stop', () => {
        const blob = new Blob(this.chunks, { type: this.recorder?.mimeType || 'audio/webm' });
        this.finishRecording();
        void this.analyzeBlob(blob);
      });
      this.recorder.start(200);
      this.recording = true;
      this.recStopping = false;
      this.recStarted = performance.now();
      this.recPeaks = [];
      this.recBtn.textContent = '停止錄音';
      this.recBtn.classList.add('hot');
      this.recBtn.setAttribute('aria-pressed', 'true');
      this.meterWrap.hidden = false;
      this.setStatus('錄音中。請把手機對著喇叭。', 'recording');
      this.drawRecording();
    } catch (error) {
      this.finishRecording();
      this.setStatus(error instanceof Error ? error.message : '無法開始錄音', 'error');
    }
  }

  private drawRecording = () => {
    if (!this.recording || !this.recAnalyser) return;
    const elapsed = (performance.now() - this.recStarted) / 1000;
    this.timer.textContent = formatClock(elapsed);
    this.timer.classList.toggle('warn', elapsed >= 40);
    this.recAnalyser.getFloatTimeDomainData(this.recBuf);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < this.recBuf.length; i++) {
      const value = Math.abs(this.recBuf[i]);
      peak = Math.max(peak, value);
      sum += this.recBuf[i] * this.recBuf[i];
    }
    this.recPeaks.push(peak);
    if (this.recPeaks.length > 480) this.recPeaks.shift();
    paintWaveform(this.wave, this.recPeaks);
    this.level.style.width = `${Math.min(100, Math.sqrt(sum / this.recBuf.length) * 280)}%`;
    if (elapsed >= MAX_ANALYZE_SECONDS && !this.recStopping) {
      this.recStopping = true;
      this.setStatus('已錄滿 45 秒，開始辨識。', 'analyzing');
      this.recorder?.stop();
      return;
    }
    this.recRaf = requestAnimationFrame(this.drawRecording);
  };

  private finishRecording() {
    this.recording = false;
    cancelAnimationFrame(this.recRaf);
    this.recSource?.disconnect();
    this.recSource = null;
    this.recAnalyser = null;
    stopStream(this.recStream);
    this.recStream = null;
    this.recBtn.textContent = '開始錄音';
    this.recBtn.classList.remove('hot');
    this.recBtn.setAttribute('aria-pressed', 'false');
    this.timer.classList.remove('warn');
    this.level.style.width = '0%';
    this.meterWrap.hidden = true;
  }

  private async analyzeBlob(blob: Blob) {
    try {
      const ctx = getAudioContext();
      const encoded = await blob.arrayBuffer();
      const decoded = await ctx.decodeAudioData(encoded.slice(0));
      const trimmed = trimBuffer(decoded);
      await this.analyze(trimmed.buffer, '錄音', trimmed.trimmed);
    } catch {
      this.setStatus('無法解碼這段錄音，請改用上傳音檔或示範旋律。', 'error');
    }
  }

  private async toggleLive() {
    if (this.liveOn) {
      this.stopLive();
      return;
    }
    if (this.recording) return;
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
      this.setStatus(error instanceof Error ? error.message : '無法開啟跟唱麥克風', 'error');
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
    const styles = getComputedStyle(document.documentElement);
    const pitchColor = styles.getPropertyValue('--ok').trim() || '#10B981';
    const name = this.pitchName(hit.midi);
    if (target == null) {
      this.liveText = name;
      this.liveClass = '';
    } else {
      const cents = Math.round((hit.midi - target) * 100);
      if (Math.abs(cents) <= 30) {
        this.liveText = `${name}　準`;
        this.liveClass = 'ok';
      } else if (cents > 0) {
        this.liveText = `${name}　偏高 ${cents} 音分`;
        this.liveClass = 'bad';
      } else {
        this.liveText = `${name}　偏低 ${-cents} 音分`;
        this.liveClass = 'flat';
      }
    }
    this.pitchTrail.push({ time: this.player.visualTime, midi: hit.midi, color: pitchColor });
    const cutoff = this.player.visualTime - 4;
    this.pitchTrail = this.pitchTrail.filter((point) => point.time >= cutoff).slice(-80);
    this.renderLive();
    this.draw();
  }

  private renderLive() {
    this.liveReadout.textContent = this.liveText;
    this.liveReadout.className = `live ${this.liveClass}`.trim();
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

  private yinHz(freq: number): number | null {
    const sampleRate = 22050;
    const buffer = new Float32Array(2048);
    for (let i = 0; i < buffer.length; i++) {
      buffer[i] = 0.6 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    }
    return detectPitch(buffer, sampleRate)?.freq ?? null;
  }

  private syncInputLocks() {
    const locked = this.busy || this.recording;
    this.demoBtn.disabled = locked;
    this.fileBtn.disabled = locked;
    this.recBtn.disabled = this.busy && !this.recording;
  }

  private setStatus(text: string, phase: string) {
    this.phase = phase;
    this.statusEl.textContent = text;
    this.statusEl.dataset.state = phase;
    this.statusEl.classList.toggle('error', phase === 'error');
  }

  private setProgress(ratio: number | null) {
    if (ratio == null) {
      this.progressWrap.hidden = true;
      return;
    }
    this.progressWrap.hidden = false;
    this.progressBar.style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  }

  private snapshot() {
    return {
      status: this.statusEl?.textContent ?? '',
      phase: this.phase,
      backend: this.backend,
      modelReady: this.modelReady,
      notes: this.melody.map((note) => ({ ...note })),
      display: this.displayNotes(),
      polyCount: this.polyCount,
      transpose: this.transpose,
      spelling: this.keyLabel?.textContent ?? '',
      concert: this.concert?.textContent ?? '',
      lowDropDb: this.lowDrop,
      highDropDb: this.highDrop,
      playTime: this.player.currentTime,
      visualTime: this.player.visualTime,
      syncMs: this.syncMs,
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
      filter: this.filter,
      lastMidiBase64: this.lastMidi ? bytesToBase64(this.lastMidi) : null,
      view: this.screen,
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
      roll: this.view ? {
        t0: this.view.t0,
        t1: this.view.t1,
        span: this.view.t1 - this.view.t0,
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
          lane: glyph.lane,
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
