import { makeDemoBuffer } from '../audio/demo';
import { DEMO_PITCHES } from '../audio/demo';
import { getMusicMic, stopStream } from '../audio/mic';
import { MAX_ANALYZE_SECONDS, trimBuffer } from '../audio/buffer';
import { getAudioContext } from '../audio/context';
import { encodeWav } from '../audio/wav';
import { detectPitch } from '../audio/yin';
import { estimateKey, keyName, type KeyEstimate, type Mode } from '../melody/key';
import { referenceTonicMidi, toJianpu } from '../melody/jianpu';
import { encodeMidi } from '../melody/midi';
import { extractMonophonic } from '../melody/monophonic';
import type { MelodyNote } from '../melody/pitch';
import { loadRecognizer, notesFromActivations, transcribe, type Activations } from '../melody/recognize';
import { drawRoll, paintWaveform, timeAt, type PitchMark, type RollView } from '../practice/pianoroll';
import { PracticePlayer, type PlayMode } from '../practice/player';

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

  constructor(private readonly root: HTMLElement) {}

  start() {
    this.mount();
    this.player.onTick = () => this.onFrame();
    this.player.onEnded = () => this.syncPlayButton();
    window.__melody = {
      state: () => this.snapshot(),
      extract: extractMonophonic,
      yinHz: (freq) => this.yinHz(freq),
      demoPitches: DEMO_PITCHES.slice(),
    };
    window.addEventListener('pagehide', () => this.stopLive());
    void this.bootModel();
  }

  private mount() {
    this.root.innerHTML = `
      <div class="wrap">
        <header>
          <h1>旋律練唱</h1>
          <p class="sub">把手機對準喇叭，錄下流行歌副歌。瀏覽器會抓出主旋律，接著用簡譜和鋼琴導唱練唱。錄音只留在這支裝置，不會上傳。</p>
        </header>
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
        <section class="card" id="practice" hidden>
          <h2>練唱</h2>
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
          <div id="jianpu" class="jianpu" aria-label="簡譜"></div>
          <canvas id="roll" class="roll" width="360" height="232" aria-label="旋律琴卷"></canvas>
          <p class="hint">點琴卷可以跳到那個位置。</p>
          <div class="transport">
            <button id="btn-play" class="play primary" type="button">播放</button>
            <span class="clock" id="playhead">0:00.0 / 0:00.0</span>
          </div>
          <div class="seg" role="group" aria-label="播放模式">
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
          <p class="hint">降速不變調：原錄音維持音高，導唱只把節奏拉長。</p>
          <div class="ab">
            <button id="btn-a" type="button">設 A 點</button>
            <button id="btn-b" type="button">設 B 點</button>
            <button id="btn-ab-clear" type="button">清除</button>
            <button id="btn-loop" type="button" aria-pressed="false">A–B 循環</button>
          </div>
          <p id="ab-label" class="hint">尚未設定循環區間。點琴卷可先跳到位置，再設 A、B。</p>
          <div class="live-row">
            <button id="btn-live" type="button" aria-pressed="false">跟唱音高</button>
            <span id="live-readout" class="live">關閉</span>
          </div>
          <p class="hint">開啟後，麥克風會把你的音高畫在琴卷上。建議戴耳機，避免喇叭聲灌進去。</p>
          <button id="btn-midi" type="button">下載 MIDI</button>
          <p id="note-count" class="hint"></p>
        </section>
        <p class="foot">旋律辨識使用 Spotify Basic Pitch（Apache-2.0）與 TensorFlow.js，全程在瀏覽器內運算。</p>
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
      this.player.load(encodeWav(buffer), buffer.duration);
      this.pitchTrail = [];
      this.jianpuVersion = '';
      this.lastMidi = null;
      paintWaveform(this.wave, peaksFromBuffer(buffer));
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
    this.renderJianpu();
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
    const time = this.player.currentTime;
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

  private draw() {
    if (this.practice.hidden) return;
    this.view = drawRoll(this.roll, {
      notes: this.displayNotes(),
      duration: this.player.duration,
      playhead: this.player.currentTime,
      pointA: this.player.pointA,
      pointB: this.player.pointB,
      pitches: this.pitchTrail,
    });
  }

  private onFrame() {
    this.playhead.textContent = `${formatClock(this.player.currentTime, true)} / ${formatClock(this.player.duration, true)}`;
    this.syncPlayButton();
    this.markJianpu();
    this.draw();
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
    const time = this.player.currentTime;
    if (which === 'a') this.player.pointA = time;
    else this.player.pointB = time;
    this.renderLoop();
    this.draw();
  }

  private clearPoints() {
    this.player.pointA = null;
    this.player.pointB = null;
    this.player.setLoop(false);
    this.renderLoop();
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
    link.download = 'melody.mid';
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
    const target = this.targetMidi(this.player.currentTime);
    if (!hit || hit.confidence < 0.82) {
      this.liveText = '聆聽中…';
      this.liveClass = '';
      this.renderLive();
      return;
    }
    const styles = getComputedStyle(document.documentElement);
    const read = (token: string) => styles.getPropertyValue(token).trim();
    const name = this.pitchName(hit.midi);
    let colorName = read('--muted');
    if (target == null) {
      this.liveText = name;
      this.liveClass = '';
    } else {
      const cents = Math.round((hit.midi - target) * 100);
      if (Math.abs(cents) <= 30) {
        this.liveText = `${name}　準`;
        this.liveClass = 'ok';
        colorName = read('--ok');
      } else if (cents > 0) {
        this.liveText = `${name}　偏高 ${cents} 音分`;
        this.liveClass = 'bad';
        colorName = read('--bad');
      } else {
        this.liveText = `${name}　偏低 ${-cents} 音分`;
        this.liveClass = 'flat';
        colorName = read('--flat');
      }
    }
    this.pitchTrail.push({ time: this.player.currentTime, midi: hit.midi, color: colorName });
    const cutoff = this.player.currentTime - 4;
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
    };
  }
}
