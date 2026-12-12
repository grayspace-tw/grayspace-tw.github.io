import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const outDir = '/tmp/melody-e2e';
fs.mkdirSync(outDir, { recursive: true });

function lyricAt(lyrics, time) {
  for (const line of lyrics) {
    if (time < line.start || time >= line.end) continue;
    const glyph = line.chars.find((item) => time >= item.start && time < item.end);
    return { line: line.display || line.text, ch: glyph?.text ?? '' };
  }
  return { line: '', ch: '' };
}

function assertLyricFollows(lyrics, sample) {
  const near = [-0.12, -0.06, 0, 0.06, 0.12]
    .map((delta) => lyricAt(lyrics, sample.visual + delta))
    .filter((hit) => hit.ch);
  const media = lyricAt(lyrics, sample.play);
  const matched = near.filter((hit) => hit.ch === sample.active && sample.now.includes(hit.line));
  assert(matched.length > 0, `active「${sample.active}」in「${sample.now}」is not the lyric at visual ${sample.visual.toFixed(3)} (${near.map((hit) => hit.ch).join('/')})`);
  assert(matched.some((hit) => hit.line !== media.line), `lyric highlight stayed on the media line「${media.line}」at ${sample.play.toFixed(3)}`);
  assert(sample.glyphs.includes(sample.active), `piano roll glyphs ${sample.glyphs.join('')} missing「${sample.active}」`);
}

function clockSeconds(text) {
  const match = /^(\d+):(\d+(?:\.\d+)?)/.exec(String(text).trim());
  if (!match) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.mid': 'audio/midi',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.map': 'application/json',
};

function startServer(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = path.normalize(path.join(root, pathname));
    if (!file.startsWith(root)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.stat(file, (error, stat) => {
      if (error || !stat.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(String(range));
        if (!match) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
          res.end();
          return;
        }
        const start = match[1] ? Number(match[1]) : 0;
        let end = match[2] ? Number(match[2]) : stat.size - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
          res.end();
          return;
        }
        end = Math.min(end, stat.size - 1);
        res.writeHead(206, {
          'content-type': type,
          'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${stat.size}`,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
        });
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'content-type': type,
        'content-length': stat.size,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readVlq(bytes, index) {
  let value = 0;
  let byte = 0;
  do {
    byte = bytes[index++];
    value = (value << 7) | (byte & 0x7f);
  } while (byte & 0x80);
  return { value, index };
}

function countNoteOns(bytes) {
  let index = 14;
  if (bytes.toString('ascii', index, index + 4) !== 'MTrk') throw new Error('MIDI track missing');
  index += 8;
  let running = 0;
  let noteOns = 0;
  while (index < bytes.length) {
    const delta = readVlq(bytes, index);
    index = delta.index;
    if (index >= bytes.length) break;
    let status = bytes[index];
    if (status >= 0x80) {
      running = status;
      index += 1;
    } else {
      status = running;
    }
    if (status === 0xff) {
      const type = bytes[index++];
      const length = readVlq(bytes, index);
      index = length.index + length.value;
      if (type === 0x2f) break;
      continue;
    }
    const dataBytes = (status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0 ? 1 : 2;
    if ((status & 0xf0) === 0x90 && bytes[index + 1] > 0) noteOns += 1;
    index += dataBytes;
  }
  return noteOns;
}

function matchCount(expected, actual) {
  let index = 0;
  for (const midi of actual) {
    if (index >= expected.length) break;
    const target = expected[index];
    const near = Math.abs(midi - target) <= 1
      || Math.abs(midi - 12 - target) <= 1
      || Math.abs(midi + 12 - target) <= 1;
    if (near) index += 1;
  }
  return index;
}

const server = await startServer(repoRoot);
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
const errors = [];
const failed = [];
const responses = [];

const browser = await puppeteer.launch({
  executablePath: '/opt/google/chrome/chrome',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(120000);
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') errors.push(text);
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    // Media elements abort the previous fetch when seeking or when the src changes.
    if (reason.includes('ERR_ABORTED')) return;
    failed.push(`${request.url()} ${reason}`);
  });
  page.on('response', (response) => {
    responses.push({ url: response.url(), status: response.status() });
    if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
  });

  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('melody-sync-ms', '2500');
  });
  await page.goto(`${origin}/melody/`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => {
    const state = window.__melody?.state();
    return !!state
      && state.view === 'library'
      && state.notes.length > 50
      && state.mediaReady
      && state.backingReady
      && state.phrases.length >= 15;
  }, { timeout: 30000 });
  await page.screenshot({ path: path.join(outDir, 'library-top.png') });

  const layout = async (label) => {
    const report = await page.evaluate(() => {
      const viewport = window.innerWidth;
      const overflow = [];
      for (const el of document.querySelectorAll('body *')) {
        if (el.closest('#jianpu')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        if (rect.right > viewport + 1 || rect.left < -1) {
          overflow.push(`${el.tagName}.${el.className} left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)}`);
        }
      }
      const clipToScrollers = (el, rect) => {
        let top = rect.top;
        let left = rect.left;
        let right = rect.right;
        let bottom = rect.bottom;
        let parent = el.parentElement;
        while (parent) {
          const style = getComputedStyle(parent);
          if (/(auto|scroll|hidden)/.test(`${style.overflowX}${style.overflowY}`)) {
            const box = parent.getBoundingClientRect();
            left = Math.max(left, box.left);
            right = Math.min(right, box.right);
            top = Math.max(top, box.top);
            bottom = Math.min(bottom, box.bottom);
          }
          parent = parent.parentElement;
        }
        return { left, top, right, bottom };
      };
      const controls = [...document.querySelectorAll('button, select, input[type="range"]')]
        .filter((el) => !el.closest('#jianpu'))
        .map((el) => {
          const raw = el.getBoundingClientRect();
          const rect = clipToScrollers(el, raw);
          const hidden = rect.right - rect.left < 1 || rect.bottom - rect.top < 1;
          return { id: el.id || el.textContent?.trim() || el.tagName, rect, hidden };
        })
        .filter((item) => !item.hidden);
      const overlaps = [];
      for (let i = 0; i < controls.length; i++) {
        for (let j = i + 1; j < controls.length; j++) {
          const a = controls[i].rect;
          const b = controls[j].rect;
          const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (width > 4 && height > 4) overlaps.push(`${controls[i].id} ∩ ${controls[j].id}`);
        }
      }
      return {
        overflow,
        overlaps,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    assert(report.overflow.length === 0, `${label} horizontal overflow: ${report.overflow.slice(0, 8).join(' | ')}`);
    assert(report.overlaps.length === 0, `${label} overlapping controls: ${report.overlaps.join(' | ')}`);
    assert(report.scrollWidth <= report.clientWidth + 1, `${label} document scrollWidth ${report.scrollWidth} > ${report.clientWidth}`);
  };
  const loadedSync = await page.evaluate(() => {
    const input = document.querySelector('#sync-offset');
    const state = window.__melody.state();
    return {
      syncMs: state.syncMs,
      min: input.min,
      max: input.max,
      step: input.step,
      value: input.value,
      label: document.querySelector('#sync-val')?.textContent ?? '',
      zero: document.querySelector('#sync-zero')?.textContent ?? '',
      zeroDisabled: document.querySelector('#sync-zero')?.disabled ?? null,
    };
  });
  assert(loadedSync.syncMs === 2000 && loadedSync.value === '2000', `stored 2500 ms was not clamped to 2000: ${JSON.stringify(loadedSync)}`);
  assert(loadedSync.min === '-2000' && loadedSync.max === '2000' && loadedSync.step === '25', JSON.stringify(loadedSync));
  assert(loadedSync.label === '+2000 ms', loadedSync.label);
  assert(loadedSync.zero === '歸零' && loadedSync.zeroDisabled === false, JSON.stringify(loadedSync));
  await page.evaluate(() => { document.querySelector('#mixer').open = true; });
  const syncBox = await page.evaluate(() => {
    const box = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height };
    };
    return { val: box('#sync-val'), zero: box('#sync-zero'), slider: box('#sync-offset'), width: window.innerWidth };
  });
  assert(syncBox.zero.left >= syncBox.val.right - 1, `歸零 should sit beside the ms readout ${JSON.stringify(syncBox)}`);
  assert(Math.abs((syncBox.zero.top + syncBox.zero.bottom) / 2 - (syncBox.val.top + syncBox.val.bottom) / 2) < 18, JSON.stringify(syncBox));
  assert(syncBox.slider.top >= syncBox.zero.bottom - 2, `slider should stay under the readout ${JSON.stringify(syncBox)}`);
  assert(syncBox.zero.right <= syncBox.width + 1 && syncBox.zero.height >= 36, JSON.stringify(syncBox));
  await layout('sync +2000');
  await page.evaluate(() => document.querySelector('#sync-zero').scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: path.join(outDir, 'sync-trim-2000.png') });
  await page.click('#sync-zero');
  const clearedSync = await page.evaluate(() => ({
    syncMs: window.__melody.state().syncMs,
    label: document.querySelector('#sync-val')?.textContent ?? '',
    value: document.querySelector('#sync-offset')?.value ?? '',
    stored: localStorage.getItem('melody-sync-ms'),
    zeroDisabled: document.querySelector('#sync-zero')?.disabled ?? null,
  }));
  assert(clearedSync.syncMs === 0 && clearedSync.value === '0' && clearedSync.label === '0 ms', JSON.stringify(clearedSync));
  assert(clearedSync.stored === '0' && clearedSync.zeroDisabled === true, JSON.stringify(clearedSync));
  await page.evaluate(() => { document.querySelector('#mixer').open = false; });
  await layout('library');

  const songReady = await page.evaluate(() => {
    const state = window.__melody.state();
    const label = document.querySelector('#key-label')?.textContent ?? '';
    const song = document.querySelector('#song-list .song')?.textContent ?? '';
    const phrase = document.querySelector('#phrases .phrase-meta')?.textContent ?? '';
    const preview = document.querySelector('#phrases .preview')?.textContent ?? '';
    const lyricNow = document.querySelector('#lyric-now')?.textContent ?? '';
    const tab = document.querySelector('#tab-library')?.getAttribute('aria-selected');
    const spans = state.phrases.map((item) => item.end - item.start);
    const tokens = [...document.querySelectorAll('#jianpu .jp')].map((el) => el.dataset.degree);
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let diff = 0;
    const first = `${pixels[0]},${pixels[1]},${pixels[2]}`;
    for (let i = 0; i < pixels.length; i += 64) {
      const key = `${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`;
      if (key !== first) diff += 1;
    }
    return {
      title: state.songTitle,
      artist: state.songArtist,
      label,
      song,
      phrase,
      preview,
      lyricNow,
      lyricCount: state.lyricCount,
      lyricChars: state.lyricChars,
      tab,
      phrases: state.phrases.length,
      min: Math.min(...spans),
      max: Math.max(...spans),
      tokens: tokens.length,
      degreesOk: tokens.every((degree) => /^[1-7]$/.test(degree ?? '')),
      diff,
      preset: state.mixer.preset,
      hasBacking: state.hasBacking,
    };
  });
  assert(songReady.tab === 'true', 'song library is not the default tab');
  assert(songReady.title.includes('甲乙丙丁') && songReady.artist.includes('李佳薇'), JSON.stringify(songReady));
  assert(songReady.song.includes('甲乙丙丁') && songReady.song.includes('李佳薇'), songReady.song);
  assert(songReady.label.includes('F') && songReady.label.includes('大調'), songReady.label);
  assert(songReady.phrase.includes('00:17') && songReady.phrase.includes('還沒來得及習慣'), songReady.phrase);
  assert(songReady.lyricNow.includes('還沒來得及習慣'), songReady.lyricNow);
  assert(songReady.lyricCount === 42 && songReady.lyricChars === 356, JSON.stringify(songReady));
  assert(songReady.phrases === 42 && songReady.min >= 1.2 && songReady.max <= 8, JSON.stringify(songReady));
  assert(songReady.tokens === songReady.tokens && songReady.tokens > 50 && songReady.degreesOk, 'jianpu did not render');
  assert(songReady.diff > 30, 'piano roll looks blank');
  assert(songReady.preset === 'song' && songReady.hasBacking, JSON.stringify(songReady));
  const fold = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const vh = window.innerHeight;
    const box = (sel) => {
      const node = document.querySelector(sel);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const state = window.__melody.state();
    return {
      y: window.scrollY,
      vh,
      lyric: box('#lyric-bar'),
      roll: box('#roll'),
      play: box('#btn-play'),
      song: box('#song-bar'),
      mixer: box('#mixer'),
      phrases: box('#phrase-wrap'),
      glyphs: (state.roll?.glyphs ?? []).map((glyph) => glyph.text),
      mixerOpen: document.querySelector('#mixer')?.open ?? null,
      mixerTag: document.querySelector('#mixer')?.tagName ?? '',
    };
  });
  assert(fold.y === 0, `scroll should stay at 0, got ${fold.y}`);
  assert(fold.lyric && fold.lyric.top >= 0 && fold.lyric.bottom <= fold.vh, `lyric card offscreen ${JSON.stringify(fold.lyric)}`);
  assert(fold.roll && fold.roll.top >= 0 && fold.roll.bottom <= fold.vh, `piano roll offscreen ${JSON.stringify(fold.roll)}`);
  assert(fold.play && fold.play.top >= 0 && fold.play.bottom <= fold.vh, `play button offscreen ${JSON.stringify(fold.play)}`);
  assert(fold.song && fold.lyric && fold.song.bottom <= fold.lyric.top + 1, 'song bar should sit above the lyric card');
  for (const ch of ['還', '沒', '來', '得', '及', '習', '慣']) {
    assert(fold.glyphs.includes(ch), `missing lyric chip ${ch} in ${fold.glyphs.join('')}`);
  }
  assert(fold.mixerTag === 'DETAILS' && fold.mixerOpen === false, 'mixer should be a collapsed details element');
  assert(fold.mixer && fold.play && fold.mixer.top >= fold.play.bottom - 1, 'mixer should sit below playback');
  assert(fold.phrases && fold.mixer && fold.phrases.top >= fold.mixer.top - 1, 'lyric list should sit below the mixer');
  const saw = (suffix) => responses.some((item) => item.url.includes(suffix) && item.status >= 200 && item.status < 400);
  assert(saw('/melody/songs/index.json'), 'songs/index.json was not loaded');
  assert(saw('/melody/songs/strangers/melody.json'), 'melody.json was not loaded');
  assert(saw('/melody/songs/strangers/vocals.mp3'), 'vocals.mp3 was not loaded');
  assert(saw('/melody/songs/strangers/backing.mp3'), 'backing.mp3 was not loaded');
  assert(responses.some((item) => /\/songs\/index\.json\?v=[^&]+/.test(item.url) && item.status < 400), 'index.json was not cache-busted');
  assert(responses.some((item) => /\/melody\.json\?v=[^&]+/.test(item.url) && item.status < 400), 'melody.json was not cache-busted');

  await page.evaluate(() => { document.querySelector('#mixer').open = true; });
  await page.click('[data-preset="vocals"]');
  await page.click('[data-preset="backing"]');
  await page.click('[data-preset="karaoke"]');
  const mixed = await page.evaluate(() => window.__melody.state().mixer);
  assert(mixed.preset === 'karaoke' && mixed.vocals === 0 && Math.abs(mixed.backing - 0.85) < 0.001 && mixed.guide === 1, JSON.stringify(mixed));

  const phrase = await page.$eval('#phrases [data-index="0"] .phrase-jump', (el) => ({
    start: Number(el.dataset.start),
    end: Number(el.dataset.end),
  }));
  await page.click('#phrases [data-index="0"] .phrase-jump');
  const jumped = await page.evaluate(() => {
    const state = window.__melody.state();
    return { t: state.playTime, a: state.pointA, b: state.pointB, loop: state.loop, phrase: state.phraseLoop };
  });
  assert(jumped.loop && jumped.phrase === 0, `phrase loop was not armed: ${JSON.stringify(jumped)}`);
  assert(Math.abs(jumped.t - phrase.start) < 0.15, `playhead ${jumped.t} did not jump to ${phrase.start}`);
  assert(Math.abs(jumped.a - phrase.start) < 0.02 && Math.abs(jumped.b - phrase.end) < 0.02, JSON.stringify(jumped));
  await page.click('#btn-play');
  await page.waitForFunction((start) => window.__melody.state().playTime > start + 0.8, { timeout: 8000 }, phrase.start);
  const synced = await page.evaluate(() => {
    const state = window.__melody.state();
    return { t: state.playTime, b: state.backingTime, rate: state.playbackRate, backingRate: state.backingRate };
  });
  assert(Math.abs(synced.t - synced.b) < 0.2, `vocals and backing drifted: ${JSON.stringify(synced)}`);
  await page.waitForFunction((start) => window.__melody.state().playTime < start + 0.45, { timeout: 8000 }, phrase.start);
  const wrapped = await page.evaluate(() => window.__melody.state());
  assert(wrapped.loop && wrapped.playTime < phrase.start + 0.7, `phrase did not loop: ${wrapped.playTime}`);
  if (wrapped.playing) await page.click('#btn-play');
  await page.evaluate(() => document.querySelector('#roll').scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(outDir, 'library-practice.png') });
  await layout('phrase');

  const glyphCrowded = (glyphs) => {
    const gap = 3;
    const hits = [];
    for (let i = 0; i < glyphs.length; i++) {
      for (let j = i + 1; j < glyphs.length; j++) {
        const a = glyphs[i];
        const b = glyphs[j];
        const overlap = a.x < b.x + b.w + gap && a.x + a.w + gap > b.x
          && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
        if (overlap) hits.push(`${a.text}@${a.x.toFixed(0)} ∩ ${b.text}@${b.x.toFixed(0)}`);
      }
    }
    return hits;
  };
  await page.click('#btn-ab-clear');
  await page.evaluate(() => window.__melody.seek(18.7));
  await page.evaluate(() => document.querySelector('#lyric-bar').scrollIntoView({ block: 'start' }));
  const verse = await page.evaluate(() => {
    const state = window.__melody.state();
    return {
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      next: document.querySelector('#lyric-next')?.textContent ?? '',
      span: state.roll?.span ?? 0,
      glyphs: state.roll?.glyphs ?? [],
      zoom: state.rollZoom,
    };
  });
  assert(verse.now.includes('還沒來得及習慣'), verse.now);
  assert(verse.active === '來', `active char at 18.7s should be 來, got ${verse.active}`);
  assert(verse.next.includes('獨自入睡的不安'), verse.next);
  assert(verse.zoom === 'roomy' && verse.span >= 2.5 && verse.span <= 3.55, JSON.stringify({ span: verse.span, zoom: verse.zoom }));
  assert(verse.glyphs.some((glyph) => glyph.text === '來'), 'verse glyphs missing 來');
  const verseHits = glyphCrowded(verse.glyphs);
  assert(verseHits.length === 0, `verse lyric overlap: ${verseHits.join(' | ')}`);
  await page.screenshot({ path: path.join(outDir, 'lyric-verse-390.png') });

  const lyricBook = JSON.parse(fs.readFileSync(path.join(repoRoot, 'melody/songs/strangers/melody.json'), 'utf8')).lyrics;
  const readSync = () => page.evaluate(() => {
    const state = window.__melody.state();
    return {
      play: state.playTime,
      visual: state.visualTime,
      sync: state.syncMs,
      playing: state.playing,
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      clock: document.querySelector('#playhead')?.textContent ?? '',
      t0: state.roll?.t0 ?? null,
      t1: state.roll?.t1 ?? null,
      glyphs: (state.roll?.glyphs ?? []).map((glyph) => glyph.text),
      pitchTimes: state.pitchTimes ?? [],
      stored: localStorage.getItem('melody-sync-ms'),
    };
  });
  const setSyncSlider = (ms) => page.evaluate((next) => {
    const input = document.querySelector('#sync-offset');
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, ms);
  await page.evaluate(() => window.__melody.seek(25.2));
  await setSyncSlider(2500);
  const pinned = await readSync();
  assert(pinned.sync === 2000 && pinned.stored === '2000', `slider did not accept +2000 ms: ${JSON.stringify(pinned)}`);
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__melody.state().playing && window.__melody.state().playTime > 25.45, { timeout: 8000 });
  const lagging = await readSync();
  const lag = lagging.play - lagging.visual;
  assert(lagging.playing && lag > 1.95 && lag < 2.55, `+2000 ms did not delay the picture: ${JSON.stringify(lagging)}`);
  assert(lagging.visual >= lagging.t0 - 0.08 && lagging.visual <= lagging.t1 + 0.08, `piano roll is not following visual time ${JSON.stringify(lagging)}`);
  assert(Math.abs(clockSeconds(lagging.clock) - lagging.visual) < 0.2, `playhead clock ${lagging.clock} is not visual time ${lagging.visual}`);
  assertLyricFollows(lyricBook, lagging);
  await setSyncSlider(-2500);
  await page.waitForFunction(() => {
    const state = window.__melody.state();
    const active = document.querySelector('#lyric-now .ch.on')?.textContent ?? '';
    return state.playing && active.length > 0 && state.visualTime - state.playTime > 1.45;
  }, { timeout: 4000 });
  const leading = await readSync();
  const lead = leading.visual - leading.play;
  assert(leading.sync === -2000 && leading.stored === '-2000', `slider did not accept -2000 ms: ${JSON.stringify(leading)}`);
  assert(leading.playing && lead > 1.45 && lead < 2.08, `-2000 ms did not advance the picture: ${JSON.stringify(leading)}`);
  assert(leading.visual >= leading.t0 - 0.08 && leading.visual <= leading.t1 + 0.08, `piano roll missed the leading playhead ${JSON.stringify(leading)}`);
  assert(Math.abs(clockSeconds(leading.clock) - leading.visual) < 0.2, `playhead clock ${leading.clock} is not visual time ${leading.visual}`);
  assertLyricFollows(lyricBook, leading);
  await page.evaluate(() => {
    const proto = AnalyserNode.prototype;
    window.__melodyRestoreAnalyser = proto.getFloatTimeDomainData;
    proto.getFloatTimeDomainData = function (array) {
      const rate = this.context.sampleRate || 48000;
      for (let i = 0; i < array.length; i++) array[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate);
    };
  });
  await page.click('#btn-live');
  await page.waitForFunction(() => (window.__melody.state().pitchTimes ?? []).length > 0, { timeout: 4000 });
  const voiced = await readSync();
  const dot = voiced.pitchTimes[voiced.pitchTimes.length - 1];
  assert(Math.abs(dot - voiced.visual) < 0.45, `pitch dot ${dot} is not on visual time ${voiced.visual} (media ${voiced.play})`);
  assert(Math.abs(dot - voiced.play) > 1.4, `pitch dot ${dot} followed media time ${voiced.play} instead of the sync offset`);
  await page.click('#btn-live');
  await page.evaluate(() => {
    if (window.__melodyRestoreAnalyser) AnalyserNode.prototype.getFloatTimeDomainData = window.__melodyRestoreAnalyser;
  });
  await page.click('#sync-zero');
  const zeroed = await readSync();
  assert(zeroed.sync === 0 && zeroed.stored === '0', JSON.stringify(zeroed));
  assert(Math.abs(zeroed.play - zeroed.visual) < 0.6, `歸零 left a picture offset: ${JSON.stringify(zeroed)}`);
  if (zeroed.playing) await page.click('#btn-play');

  await page.evaluate(() => window.__melody.seek(61.5));
  const chorus = await page.evaluate(() => {
    const state = window.__melody.state();
    return {
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      next: document.querySelector('#lyric-next')?.textContent ?? '',
      glyphs: state.roll?.glyphs ?? [],
      span: state.roll?.span ?? 0,
    };
  });
  assert(chorus.now.includes('你我怎麼兩清') && chorus.now.includes('怎麼忍心'), chorus.now);
  assert(chorus.active === '兩', `active char at 61.5s should be 兩, got ${chorus.active}`);
  assert(chorus.next.includes('怎麼做回甲乙丙丁'), chorus.next);
  assert(chorus.glyphs.filter((glyph) => glyph.text === '怎').length >= 1, 'chorus glyphs missing 怎');
  const chorusHits = glyphCrowded(chorus.glyphs);
  assert(chorusHits.length === 0, `chorus lyric overlap: ${chorusHits.join(' | ')}`);
  await page.screenshot({ path: path.join(outDir, 'lyric-chorus-390.png') });

  const parkedRoll = async (time) => {
    if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
    await page.evaluate((t) => window.__melody.seek(t), time);
    await page.waitForFunction((t) => Math.abs(window.__melody.state().visualTime - t) < 0.2, { timeout: 8000 }, time);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    return page.evaluate(() => {
      const state = window.__melody.state();
      const roll = state.roll;
      return {
        visualTime: state.visualTime,
        t0: roll.t0,
        span: roll.span,
        playheadX: roll.playheadX,
        width: roll.width,
      };
    });
  };
  const leadOf = (row) => (row.visualTime - row.t0) / row.span;
  const atStart = await parkedRoll(0);
  const atVerse = await parkedRoll(20);
  const atEnd = await parkedRoll(200);
  for (const [label, row] of [['t=0', atStart], ['t=20', atVerse], ['t=200', atEnd]]) {
    const lead = leadOf(row);
    assert(Math.abs(lead - 0.28) < 0.015, `${label} playhead lead ${lead.toFixed(4)} t0=${row.t0.toFixed(3)} span=${row.span.toFixed(3)}`);
  }
  assert(atStart.t0 < -0.4, `t0 at the downbeat should stay negative, got ${atStart.t0}`);
  assert(atEnd.t0 > 200 - atEnd.span, `t0 at the end was clamped to ${atEnd.t0}`);
  assert(Math.abs(atStart.playheadX - atVerse.playheadX) < 1, `playhead x moved from start ${atStart.playheadX} to verse ${atVerse.playheadX}`);
  assert(Math.abs(atVerse.playheadX - atEnd.playheadX) < 1, `playhead x moved from verse ${atVerse.playheadX} to end ${atEnd.playheadX}`);

  const playAcross = async (from, startAt, stopAt) => {
    if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
    await page.evaluate((t) => window.__melody.seek(t), from);
    await page.waitForFunction((t) => Math.abs(window.__melody.state().visualTime - t) < 0.2, { timeout: 8000 }, from);
    await page.evaluate(() => window.__melody.armRollTrace());
    await page.click('#btn-play');
    await page.waitForFunction((stop) => {
      const state = window.__melody.state();
      return state.playing && state.visualTime >= stop;
    }, { timeout: 15000 }, stopAt);
    const rows = await page.evaluate(() => window.__melody.takeRollTrace());
    if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
    return rows.filter((row) => row.t >= startAt && row.t <= stopAt + 0.05);
  };
  const assertSmooth = (rows, label) => {
    assert(rows.length >= 8, `${label} captured ${rows.length} frames`);
    const lanes = new Map();
    const flips = [];
    let progress = 0;
    for (let i = 0; i < rows.length; i++) {
      const cur = rows[i];
      const lead = (cur.t - cur.t0) / cur.span;
      assert(Math.abs(lead - 0.28) < 0.02, `${label} lead ${lead.toFixed(4)} at t=${cur.t.toFixed(3)}`);
      for (const glyph of cur.glyphs) {
        const key = `${glyph.start.toFixed(3)}|${glyph.text}`;
        const prevLane = lanes.get(key);
        if (prevLane != null && prevLane !== glyph.lane) flips.push(`${key} ${prevLane}->${glyph.lane}@${cur.t.toFixed(2)}`);
        else lanes.set(key, glyph.lane);
      }
      if (i === 0) continue;
      const prev = rows[i - 1];
      const dt0 = cur.t0 - prev.t0;
      progress += dt0;
      assert(dt0 >= -0.002, `${label} t0 moved backward ${dt0.toFixed(4)} at t=${cur.t.toFixed(3)}`);
      assert(dt0 < 0.12, `${label} t0 jumped ${dt0.toFixed(4)} at t=${cur.t.toFixed(3)}`);
      assert(Math.abs(cur.playheadX - prev.playheadX) < 1, `${label} playhead x moved ${(cur.playheadX - prev.playheadX).toFixed(2)}`);
      assert(Math.abs(cur.minMidi - prev.minMidi) <= 1, `${label} minMidi jumped ${(cur.minMidi - prev.minMidi).toFixed(3)} at t=${cur.t.toFixed(3)}`);
      assert(Math.abs(cur.maxMidi - prev.maxMidi) <= 1, `${label} maxMidi jumped ${(cur.maxMidi - prev.maxMidi).toFixed(3)} at t=${cur.t.toFixed(3)}`);
    }
    assert(progress > 0.9, `${label} scrolled only ${progress.toFixed(3)}s`);
    assert(flips.length === 0, `${label} character chips flipped lane: ${flips.slice(0, 8).join(' | ')}`);
  };
  assertSmooth(await playAcross(19.4, 20, 21.55), 'phrase 20s→21.5s');
  assertSmooth(await playAcross(57.9, 58.5, 60.55), 'verse 58.5s→chorus 60.5s');

  await page.evaluate(() => window.__melody.seek(1));
  const introHint = await page.evaluate(() => window.__melody.state().roll?.emptyHint ?? '');
  assert(introHint.includes('前奏') && introHint.includes('還沒來得及習慣'), introHint);
  await page.evaluate(() => window.__melody.seek(96));
  const breakHint = await page.evaluate(() => window.__melody.state().roll?.emptyHint ?? '');
  assert(breakHint.startsWith('間奏'), breakHint);
  await page.evaluate(() => window.__melody.seek(18.5));
  const beforeLift = await page.evaluate(() => {
    const glyph = window.__melody.state().roll.glyphs.find((item) => item.text === '來');
    return { y: glyph.y, midi: glyph.midi };
  });
  for (let step = 0; step < 6; step++) await page.click('#tr-up');
  const lifted = await page.evaluate(() => {
    const state = window.__melody.state();
    const glyph = state.roll.glyphs.find((item) => item.text === '來');
    return { y: glyph.y, midi: glyph.midi, transpose: state.transpose };
  });
  assert(lifted.transpose === 6, `transpose should be +6, got ${lifted.transpose}`);
  assert(lifted.midi === beforeLift.midi + 6, `lyric midi ${lifted.midi} did not follow transpose from ${beforeLift.midi}`);
  assert(lifted.y < beforeLift.y - 12, `lyric y ${lifted.y} did not rise from ${beforeLift.y}`);
  await page.screenshot({ path: path.join(outDir, 'lyric-transpose-390.png') });
  await page.click('#tr-reset');

  await page.click('[data-zoom="standard"]');
  const standard = await page.evaluate(() => window.__melody.state().roll.span);
  assert(standard > verse.span + 0.8, `standard zoom span ${standard} should be wider than roomy ${verse.span}`);
  await layout('standard zoom');
  await page.click('[data-zoom="roomy"]');

  const chorusLine = await page.$eval('#phrases [data-index="11"] .phrase-jump', (el) => ({
    text: el.textContent ?? '',
    start: Number(el.dataset.start),
  }));
  assert(chorusLine.text.includes('00:59') && chorusLine.text.includes('你我怎麼兩清'), chorusLine.text);
  await page.click('#phrases [data-index="11"] .phrase-jump');
  const chorusLoop = await page.evaluate(() => {
    const state = window.__melody.state();
    return { t: state.playTime, loop: state.loop, phrase: state.phraseLoop, a: state.pointA };
  });
  assert(chorusLoop.loop && chorusLoop.phrase === 11, JSON.stringify(chorusLoop));
  assert(Math.abs(chorusLoop.t - chorusLine.start) < 0.15, `playhead ${chorusLoop.t} did not jump to ${chorusLine.start}`);
  await page.click('#phrases [data-index="11"] .phrase-jump');
  const chorusOff = await page.evaluate(() => window.__melody.state().loop);
  assert(chorusOff === false, 'tapping the lyric line again should toggle the loop off');
  await page.click('#btn-ab-clear');

  await page.click('[data-speed="0.75"]');
  const slowed = await page.evaluate(() => {
    const state = window.__melody.state();
    return {
      speed: state.speed,
      rate: state.playbackRate,
      backingRate: state.backingRate,
      preserves: state.preservesPitch,
      backingPreserves: state.backingPreservesPitch,
    };
  });
  assert(slowed.speed === 0.75 && Math.abs(slowed.rate - 0.75) < 0.001 && Math.abs(slowed.backingRate - 0.75) < 0.001, JSON.stringify(slowed));
  assert(slowed.preserves === true && slowed.backingPreserves === true, 'preservesPitch should stay on for both tracks');

  const beforePhrase = await page.evaluate(() => ({
    degrees: [...document.querySelectorAll('#jianpu .jp')].map((el) => el.dataset.degree).join(''),
    concert: window.__melody.state().concert,
  }));
  await page.click('#tr-up');
  const shifted = await page.evaluate(() => {
    const state = window.__melody.state();
    return {
      transpose: state.transpose,
      concert: state.concert,
      degrees: [...document.querySelectorAll('#jianpu .jp')].map((el) => el.dataset.degree).join(''),
    };
  });
  assert(shifted.transpose === 1, `transpose should be +1, got ${shifted.transpose}`);
  assert(shifted.degrees === beforePhrase.degrees, 'auto-key 簡譜 degrees should stay stable when transposing');
  assert(shifted.concert !== beforePhrase.concert, shifted.concert);
  await page.click('#tr-reset');

  await page.click('#btn-midi');
  const libraryMidi = await page.evaluate(() => window.__melody.state().lastMidiBase64);
  assert(libraryMidi, 'library MIDI export produced no bytes');
  const libraryBytes = Buffer.from(libraryMidi, 'base64');
  assert(libraryBytes.subarray(0, 4).toString('ascii') === 'MThd', 'library MIDI header missing');
  const libraryNotes = await page.evaluate(() => window.__melody.state().notes.length);
  assert(countNoteOns(libraryBytes) === libraryNotes, `library MIDI note-ons != ${libraryNotes}`);

  await page.click('#tab-record');
  await page.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'ready', { timeout: 60000 });
  await layout('record');

  const modelHits = responses.filter((item) => item.url.includes('/melody/model/'));
  assert(modelHits.some((item) => item.url.endsWith('model.json') && item.status === 200), 'model.json was not loaded');
  assert(modelHits.some((item) => item.url.endsWith('.bin') && item.status === 200), 'model weights were not loaded');

  const units = await page.evaluate(() => {
    const api = window.__melody;
    const yin = api.yinHz(440);
    const strict = api.extract([
      { start: 0, duration: 0.45, midi: 60, amplitude: 0.9 },
      { start: 0, duration: 0.45, midi: 48, amplitude: 0.55 },
      { start: 0.5, duration: 0.08, midi: 61, amplitude: 0.5 },
      { start: 0.55, duration: 0.45, midi: 62, amplitude: 0.88 },
      { start: 0.55, duration: 0.45, midi: 50, amplitude: 0.4 },
    ], 100).map((note) => note.midi);
    const loose = api.extract([
      { start: 0, duration: 0.45, midi: 60, amplitude: 0.9 },
      { start: 0, duration: 0.45, midi: 48, amplitude: 0.55 },
      { start: 0.5, duration: 0.08, midi: 61, amplitude: 0.5 },
      { start: 0.55, duration: 0.45, midi: 62, amplitude: 0.88 },
      { start: 0.55, duration: 0.45, midi: 50, amplitude: 0.4 },
    ], 0).map((note) => note.midi);
    return { yin, strict, loose, demo: api.demoPitches };
  });
  assert(units.yin != null && Math.abs(units.yin - 440) < 3, `YIN expected ~440 Hz, got ${units.yin}`);
  assert(JSON.stringify(units.strict) === '[60,62]', `strict melody filter got ${units.strict}`);
  assert(units.loose.includes(61) && units.loose[0] === 60, `loose melody filter got ${units.loose}`);

  await page.click('#btn-demo');
  await page.waitForFunction(() => {
    const state = document.querySelector('#status')?.dataset.state;
    return state === 'done' || state === 'error';
  }, { timeout: 120000 });
  const after = await page.evaluate(() => window.__melody.state());
  assert(after.phase === 'done', `analysis did not finish: ${after.status}`);
  assert(after.notes.length >= 5, `too few melody notes: ${JSON.stringify(after.notes)}`);
  assert(after.lowDropDb >= 8, `vocal highpass did not attenuate bass (${after.lowDropDb} dB)`);
  assert(after.highDropDb >= 8, `vocal lowpass did not attenuate hiss (${after.highDropDb} dB)`);
  const recognized = after.notes.map((note) => note.midi);
  const matched = matchCount(units.demo, recognized);
  assert(matched >= 6, `recognized ${recognized.join(',')} matched ${matched}/${units.demo.length} of the demo phrase`);

  const notation = await page.evaluate(() => {
    const tokens = [...document.querySelectorAll('#jianpu .jp')].map((el) => {
      const dots = [...el.querySelectorAll('.dots')].map((node) => node.textContent ?? '');
      return {
        degree: el.dataset.degree,
        name: el.dataset.name,
        high: dots[0] ?? '',
        low: dots[1] ?? '',
      };
    });
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let diff = 0;
    const first = `${pixels[0]},${pixels[1]},${pixels[2]}`;
    for (let i = 0; i < pixels.length; i += 64) {
      const key = `${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`;
      if (key !== first) diff += 1;
    }
    return {
      tokens,
      diff,
      prep: document.querySelector('#prep')?.textContent ?? '',
      key: document.querySelector('#key-label')?.textContent ?? '',
    };
  });
  assert(notation.tokens.length === after.notes.length, 'jianpu count does not match notes');
  assert(notation.tokens.every((token) => /^[1-7]$/.test(token.degree ?? '')), `jianpu degrees invalid: ${JSON.stringify(notation.tokens)}`);
  const noteDump = after.notes.map((note) => ({
    midi: note.midi,
    start: Number(note.start.toFixed(2)),
    dur: Number(note.duration.toFixed(2)),
  }));
  assert(
    notation.tokens.some((token) => token.high.includes('•') || token.low.includes('•')),
    `expected an octave dot: ${JSON.stringify(notation.tokens)} notes=${JSON.stringify(noteDump)}`,
  );
  assert(notation.diff > 30, 'piano roll looks blank');
  assert(notation.prep.includes('140'), notation.prep);
  await layout('practice');
  await page.screenshot({ path: path.join(outDir, 'practice.png'), fullPage: true });

  const beforeNames = notation.tokens.map((token) => token.name);
  const beforeDegrees = notation.tokens.map((token) => token.degree);
  const beforeKey = notation.key;
  await page.click('#tr-up');
  await page.click('#tr-up');
  const transposed = await page.evaluate(() => {
    const state = window.__melody.state();
    const tokens = [...document.querySelectorAll('#jianpu .jp')];
    return {
      transpose: state.transpose,
      concert: state.concert,
      spelling: state.spelling,
      names: tokens.map((el) => el.dataset.name),
      degrees: tokens.map((el) => el.dataset.degree),
      midis: state.display.map((note) => note.midi),
    };
  });
  assert(transposed.transpose === 2, `transpose should be +2, got ${transposed.transpose}`);
  assert(transposed.concert !== beforeKey && transposed.concert.includes('導唱調'), transposed.concert);
  assert(transposed.names.join() !== beforeNames.join(), 'note names did not change with transpose');
  assert(transposed.degrees.join() === beforeDegrees.join(), 'auto-key 簡譜 degrees should stay stable when transposing');
  assert(transposed.midis[0] === after.notes[0].midi + 2, 'guide pitches were not transposed');

  await page.select('#key', '7-major');
  const manual = await page.evaluate(() => [...document.querySelectorAll('#jianpu .jp')].map((el) => el.dataset.degree).join(''));
  assert(manual !== transposed.degrees.join(''), 'manual key change should rewrite 簡譜 degrees');
  await page.select('#key', 'auto');
  await page.click('#tr-reset');

  await page.click('[data-speed="0.75"]');
  await page.click('[data-mode="guide"]');
  const transport = await page.evaluate(() => {
    const state = window.__melody.state();
    return { speed: state.speed, rate: state.playbackRate, preserves: state.preservesPitch, mode: state.mode };
  });
  assert(transport.speed === 0.75 && Math.abs(transport.rate - 0.75) < 0.001, `speed not applied: ${JSON.stringify(transport)}`);
  assert(transport.preserves === true, 'preservesPitch should stay on for 降速不變調');
  assert(transport.mode === 'guide', 'guide mode was not selected');

  await page.click('#btn-a');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__melody.state().playTime > 0.45, { timeout: 8000 });
  await page.click('#btn-b');
  await page.click('#btn-loop');
  const looped = await page.evaluate(() => {
    const state = window.__melody.state();
    return { a: state.pointA, b: state.pointB, loop: state.loop, t: state.playTime };
  });
  assert(looped.loop && looped.b > looped.a + 0.05, `A-B was not armed: ${JSON.stringify(looped)}`);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  const later = await page.evaluate(() => window.__melody.state().playTime);
  assert(later < looped.b + 0.35, `playhead ${later.toFixed(2)} ran past B ${looped.b.toFixed(2)}`);
  await page.click('#btn-play');

  await page.click('#btn-midi');
  const midi = await page.evaluate(() => window.__melody.state().lastMidiBase64);
  assert(midi, 'MIDI export produced no bytes');
  const bytes = Buffer.from(midi, 'base64');
  assert(bytes.subarray(0, 4).toString('ascii') === 'MThd', 'MIDI header missing');
  let noteOns = 0;
  for (let i = 0; i < bytes.length - 2; i++) {
    if (bytes[i] === 0x90 && bytes[i + 2] > 0) noteOns += 1;
  }
  const finalNotes = await page.evaluate(() => window.__melody.state().notes.length);
  assert(noteOns === finalNotes, `MIDI note-ons ${noteOns} != melody notes ${finalNotes}`);

  await page.click('#btn-live');
  await page.waitForFunction(() => {
    const text = document.querySelector('#live-readout')?.textContent ?? '';
    return text !== '關閉';
  }, { timeout: 4000 });
  await page.click('#btn-live');

  await layout('after controls');
  await page.screenshot({ path: path.join(outDir, 'after.png'), fullPage: true });

  assert(errors.length === 0, `console errors:\n${errors.join('\n')}`);
  assert(failed.length === 0, `failed requests:\n${failed.join('\n')}`);
  console.log(JSON.stringify({
    ok: true,
    backend: after.backend,
    notes: after.notes.map((note) => ({
      midi: note.midi,
      start: Number(note.start.toFixed(2)),
      dur: Number(note.duration.toFixed(2)),
      amp: Number(note.amplitude.toFixed(2)),
    })),
    matched,
    lowDropDb: after.lowDropDb,
    highDropDb: after.highDropDb,
    polyCount: after.polyCount,
    requests: responses.length,
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
