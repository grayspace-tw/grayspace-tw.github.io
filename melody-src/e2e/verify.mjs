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
      offset: state.syncOffsetSec,
      min: input.min,
      max: input.max,
      step: input.step,
      value: input.value,
      label: document.querySelector('#sync-val')?.textContent ?? '',
      zero: document.querySelector('#sync-zero')?.textContent ?? '',
      zeroDisabled: document.querySelector('#sync-zero')?.disabled ?? null,
      stored: localStorage.getItem('melody-sync-ms'),
    };
  });
  assert(loadedSync.syncMs === 0 && loadedSync.value === '0' && loadedSync.offset === 0, `stale sync offset should be ignored: ${JSON.stringify(loadedSync)}`);
  assert(loadedSync.min === '-2000' && loadedSync.max === '2000' && loadedSync.step === '25', JSON.stringify(loadedSync));
  assert(loadedSync.label === '0 ms', loadedSync.label);
  assert(loadedSync.zero === '歸零' && loadedSync.zeroDisabled === true, JSON.stringify(loadedSync));
  assert(loadedSync.stored == null, `stale melody-sync-ms should be removed, got ${loadedSync.stored}`);
  await page.evaluate(() => { document.querySelector('#mixer').open = true; });
  await page.evaluate(() => {
    const input = document.querySelector('#sync-offset');
    input.value = '2000';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const armedSync = await page.evaluate(() => ({
    syncMs: window.__melody.state().syncMs,
    offset: window.__melody.state().syncOffsetSec,
    label: document.querySelector('#sync-val')?.textContent ?? '',
    stored: localStorage.getItem('melody-sync-ms'),
  }));
  assert(armedSync.syncMs === 2000 && armedSync.offset === 2 && armedSync.label === '+2000 ms', JSON.stringify(armedSync));
  assert(armedSync.stored == null, `sync offset was written to localStorage: ${armedSync.stored}`);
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
  assert(clearedSync.stored == null && clearedSync.zeroDisabled === true, JSON.stringify(clearedSync));
  await page.evaluate(() => { document.querySelector('#mixer').open = false; });
  await layout('library');

  const songReady = await page.evaluate(() => {
    const state = window.__melody.state();
    const label = document.querySelector('#key-label')?.textContent ?? '';
    const song = document.querySelector('#song-list .song')?.textContent ?? '';
    const phrase = document.querySelector('#phrases .phrase-meta')?.textContent ?? '';
    const preview = document.querySelector('#phrases .preview')?.textContent ?? '';
    const lyricNow = document.querySelector('#lyric-now')?.textContent ?? '';
    const title = document.querySelector('h1')?.textContent ?? '';
    const removed = document.querySelector('#tab-record, #tab-library, #view-record, #btn-rec, #btn-file, #btn-demo, #btn-midi, #file, .tabs');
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
      pageTitle: title,
      removed: removed ? (removed.id || removed.className) : '',
      lyricCount: state.lyricCount,
      lyricChars: state.lyricChars,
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
  assert(songReady.pageTitle === '跟唱音準條', songReady.pageTitle);
  assert(songReady.removed === '', `record, upload, or MIDI download is still on the page: ${songReady.removed}`);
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
  for (const ch of ['還', '沒', '來', '得']) {
    assert(fold.glyphs.includes(ch), `missing lyric character ${ch} in ${fold.glyphs.join('')}`);
  }
  assert(fold.mixerTag === 'DETAILS' && fold.mixerOpen === false, 'mixer should be a collapsed details element');
  assert(fold.mixer && fold.play && fold.mixer.top >= fold.play.bottom - 1, 'mixer should sit below playback');
  assert(fold.phrases && fold.mixer && fold.phrases.top >= fold.mixer.top - 1, 'lyric list should sit below the mixer');

  const readLyricLayout = () => page.evaluate(() => {
    const state = window.__melody.state();
    const roll = state.roll;
    return {
      visual: state.visualTime,
      showRollLyrics: state.showRollLyrics,
      showContour: state.showContour,
      playheadX: roll?.playheadX ?? 0,
      padL: roll?.padL ?? 0,
      plot: roll?.plot ?? 1,
      width: roll?.width ?? 0,
      height: roll?.height ?? 0,
      glyphs: roll?.glyphs ?? [],
      lyricNow: document.querySelector('#lyric-now')?.textContent ?? '',
      lyricHidden: document.querySelector('#lyric-bar')?.hidden ?? null,
    };
  });
  const assertLyricPlacement = (layout, label) => {
    const glyphs = layout.glyphs;
    assert(glyphs.length > 0, `${label} drew no lyric characters`);
    const visible = glyphs.filter((glyph) => {
      const top = glyph.y - glyph.h;
      return glyph.x + glyph.w > 0 && glyph.x < layout.width && glyph.y > 0 && top < layout.height;
    });
    assert(visible.length > 0, `${label} has no visible lyric characters`);
    for (const glyph of visible) {
      const top = glyph.y - glyph.h;
      assert(top >= 1, `${label}「${glyph.text}」clipped at y=${top.toFixed(1)}`);
      const baseline = glyph.barTop - 7;
      assert(Math.abs(glyph.y - baseline) < 0.75, `${label}「${glyph.text}」baseline ${glyph.y.toFixed(2)} is not 7px above the bar ${glyph.barTop.toFixed(2)}`);
      assert(glyph.y < glyph.barTop - 1, `${label}「${glyph.text}」sits on or below its note`);
      assert(glyph.lane === 0, `${label}「${glyph.text}」lane ${glyph.lane}`);
      assert(Math.abs(glyph.x - glyph.noteX) < 0.51, `${label}「${glyph.text}」x ${glyph.x.toFixed(1)} is not locked to the note start ${glyph.noteX.toFixed(1)}`);
      assert(glyph.h >= 13 && glyph.h <= 20, `${label}「${glyph.text}」font ${glyph.h}`);
    }
    const aligned = new Map();
    for (const glyph of visible) {
      const key = Number(glyph.midi).toFixed(2);
      const prev = aligned.get(key);
      if (prev != null) assert(Math.abs(prev - glyph.y) < 0.75, `${label} equal-pitch「${glyph.text}」y ${glyph.y.toFixed(1)} vs ${prev.toFixed(1)}`);
      else aligned.set(key, glyph.y);
    }
    const relOf = (glyph) => (glyph.x + glyph.w / 2 - layout.padL) / layout.plot;
    const sung = visible.filter((glyph) => glyph.end < layout.visual - 0.08 && glyph.x + glyph.w < layout.playheadX - 2);
    assert(sung.length > 0, `${label} expected sung chips left of the playhead to fade`);
    for (const glyph of sung) {
      assert(glyph.alpha < 1, `${label} sung「${glyph.text}」alpha ${glyph.alpha} should fade`);
      assert(glyph.alpha >= 0.14, `${label} sung「${glyph.text}」alpha ${glyph.alpha} dropped out`);
    }
    const incoming = visible.filter((glyph) => relOf(glyph) > 0.86);
    for (const glyph of incoming) {
      assert(glyph.alpha < 1, `${label} incoming「${glyph.text}」alpha ${glyph.alpha} should fade in`);
      assert(glyph.alpha >= 0.07, `${label} incoming「${glyph.text}」alpha ${glyph.alpha} dropped out`);
    }
    const full = visible.filter((glyph) => !(glyph.end < layout.visual && glyph.x + glyph.w < layout.playheadX) && relOf(glyph) <= 0.81);
    for (const glyph of full) assert(glyph.alpha === 1, `${label} live「${glyph.text}」alpha ${glyph.alpha}`);
    if (label === 'chorus') {
      const playRel = (layout.playheadX - layout.padL) / layout.plot;
      const near = visible.filter((glyph) => Math.abs(relOf(glyph) - playRel) < 0.08);
      assert(Math.abs(playRel - 0.45) < 0.02, `${label} playhead is ${playRel.toFixed(4)} of the plot`);
      assert(incoming.length > 0, `${label} has no chips near the right edge`);
      assert(near.length > 0, `${label} has no chips near the playhead`);
      assert(near.every((glyph) => glyph.alpha === 1), `${label} chips near the playhead should stay opaque`);
    }
  };

  const errorsBeforeLyrics = errors.length;
  await page.evaluate(() => window.scrollTo(0, 0));
  const rollLyricsOn = await page.evaluate(() => {
    const btn = document.querySelector('#btn-roll-lyrics');
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      text: (btn.textContent || '').trim(),
      pressed: btn.getAttribute('aria-pressed'),
      show: window.__melody.state().showRollLyrics,
      stored: localStorage.getItem('melody-roll-lyrics'),
      glyphs: (window.__melody.state().roll?.glyphs ?? []).length,
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-roll-lyrics') && onScreen('#btn-contour') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
    };
  });
  assert(rollLyricsOn.text === '琴卷歌詞', rollLyricsOn.text);
  assert(rollLyricsOn.pressed === 'true' && rollLyricsOn.show === true, JSON.stringify(rollLyricsOn));
  assert(rollLyricsOn.stored == null, `roll lyric pref should start unset, got ${rollLyricsOn.stored}`);
  assert(rollLyricsOn.glyphs > 0, 'roll lyrics should be on by default');
  assert(rollLyricsOn.width === 390 && rollLyricsOn.vh === 844 && rollLyricsOn.above, '琴卷歌詞 or the first screen fell below the fold');
  await page.click('#btn-roll-lyrics');
  const rollLyricsOff = await readLyricLayout();
  const offChrome = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const btn = document.querySelector('#btn-roll-lyrics');
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      pressed: btn.getAttribute('aria-pressed'),
      stored: localStorage.getItem('melody-roll-lyrics'),
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-roll-lyrics') && onScreen('#btn-contour') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
    };
  });
  assert(rollLyricsOff.showRollLyrics === false && offChrome.pressed === 'false' && offChrome.stored === '0', JSON.stringify({ show: rollLyricsOff.showRollLyrics, offChrome }));
  assert(rollLyricsOff.glyphs.length === 0, `roll chips still drawn while 琴卷歌詞 is off: ${rollLyricsOff.glyphs.length}`);
  assert(rollLyricsOff.lyricHidden === false && rollLyricsOff.lyricNow.includes('還沒'), rollLyricsOff.lyricNow);
  assert(offChrome.width === 390 && offChrome.vh === 844 && offChrome.above, 'hiding roll lyrics pushed the first screen below the fold');
  await layout('roll lyrics off');
  await page.click('#btn-roll-lyrics');
  const rollLyricsBack = await readLyricLayout();
  const backChrome = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-roll-lyrics').getAttribute('aria-pressed'),
    stored: localStorage.getItem('melody-roll-lyrics'),
  }));
  assert(rollLyricsBack.showRollLyrics === true && backChrome.pressed === 'true' && backChrome.stored === '1', JSON.stringify(backChrome));
  assert(rollLyricsBack.glyphs.length > 0, 'turning 琴卷歌詞 back on did not restore chips');
  for (const ch of ['還', '沒', '來', '得']) {
    assert(rollLyricsBack.glyphs.some((glyph) => glyph.text === ch), `restored characters missing ${ch}`);
  }
  await layout('roll lyrics on');
  await page.evaluate(() => window.scrollTo(0, 0));
  assert(errors.length === errorsBeforeLyrics, `console errors while toggling 琴卷歌詞:\n${errors.slice(errorsBeforeLyrics).join('\n')}`);

  const curvePixels = () => page.evaluate(() => {
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let indigo = 0;
    let rose = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const a = pixels[i + 3];
      if (a < 140) continue;
      if (r > 45 && r < 145 && g < 125 && b > 165 && b > r + 40 && b > g + 40) indigo += 1;
      // #DB2777 solid rose/magenta (玫紅實線), including light antialiasing on white.
      if (r > 185 && g < 120 && b > 70 && b < 175 && r > b + 40 && b > g + 25) rose += 1;
    }
    return { indigo, rose };
  });
  const contourOff = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const btn = document.querySelector('#btn-contour');
    const rect = btn.getBoundingClientRect();
    const vh = window.innerHeight;
    const box = (sel) => {
      const node = document.querySelector(sel);
      const r = node.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= vh;
    };
    return {
      text: (btn.textContent || '').trim(),
      hidden: btn.hidden,
      pressed: btn.getAttribute('aria-pressed'),
      show: window.__melody.state().showContour,
      has: window.__melody.state().hasContour,
      stored: localStorage.getItem('melody-contour'),
      above: rect.height > 20 && rect.top >= 0 && rect.bottom <= vh && box('#btn-roll-lyrics') && box('#lyric-bar') && box('#roll') && box('#btn-play'),
    };
  });
  assert(contourOff.text === '原唱曲線', contourOff.text);
  assert(contourOff.hidden === false && contourOff.has === true, JSON.stringify(contourOff));
  assert(contourOff.pressed === 'false' && contourOff.show === false, JSON.stringify(contourOff));
  assert(contourOff.stored == null, `contour pref should start unset, got ${contourOff.stored}`);
  assert(contourOff.above, '原唱曲線 toggle or the first screen fell below the fold');
  const curveOffPixels = await curvePixels();
  await page.click('#btn-contour');
  await page.evaluate(() => window.__melody.seek(36.2));
  await page.waitForFunction(() => Math.abs(window.__melody.state().visualTime - 36.2) < 0.25, { timeout: 8000 });
  const contourOn = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const btn = document.querySelector('#btn-contour');
    const vh = window.innerHeight;
    const box = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return r.top >= -1 && r.bottom <= vh + 1;
    };
    return {
      pressed: btn.getAttribute('aria-pressed'),
      show: window.__melody.state().showContour,
      stored: localStorage.getItem('melody-contour'),
      above: box('#btn-contour') && box('#btn-roll-lyrics') && box('#lyric-bar') && box('#roll') && box('#btn-play'),
    };
  });
  const curveOnPixels = await curvePixels();
  await page.screenshot({ path: path.join(outDir, 'contour-on-390.png') });
  assert(contourOn.pressed === 'true' && contourOn.show === true, JSON.stringify(contourOn));
  assert(contourOn.stored === '1', JSON.stringify(contourOn));
  assert(contourOn.above, 'turning 原唱曲線 on pushed the first screen below the fold');
  await assertLyricPlacement(await readLyricLayout(), 'strangers 原唱曲線 on');
  assert(curveOnPixels.indigo > curveOffPixels.indigo + 40, `solid vocal curve missing: ${JSON.stringify({ off: curveOffPixels, on: curveOnPixels })}`);
  assert(curveOnPixels.rose > curveOffPixels.rose + 20, `solid rose melisma curve (玫紅實線) missing: ${JSON.stringify({ off: curveOffPixels, on: curveOnPixels })}`);
  assert(errors.length === 0, `console errors after 原唱曲線:\n${errors.join('\n')}`);
  await page.click('#btn-contour');
  const contourClosed = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-contour').getAttribute('aria-pressed'),
    show: window.__melody.state().showContour,
    stored: localStorage.getItem('melody-contour'),
  }));
  assert(contourClosed.pressed === 'false' && contourClosed.show === false && contourClosed.stored === '0', JSON.stringify(contourClosed));
  await page.evaluate(() => window.__melody.seek(17.6));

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

  const assertAnchored = (glyphs, label) => {
    for (const glyph of glyphs) {
      assert(Math.abs(glyph.x - glyph.noteX) < 0.51, `${label}「${glyph.text}」x ${glyph.x.toFixed(1)} left the note start ${glyph.noteX.toFixed(1)}`);
      assert(Math.abs(glyph.y - (glyph.barTop - 7)) < 0.75, `${label}「${glyph.text}」baseline ${glyph.y.toFixed(2)} left the note row`);
      assert(glyph.y < glyph.barTop, `${label}「${glyph.text}」dropped onto its note`);
      assert(glyph.lane === 0, `${label}「${glyph.text}」lane ${glyph.lane}`);
    }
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
  assert(verse.zoom === 'roomy' && verse.span >= 2.5 && verse.span <= 2.55, JSON.stringify({ span: verse.span, zoom: verse.zoom }));
  for (const ch of ['還', '沒', '來', '得', '及', '習', '慣']) {
    assert(verse.glyphs.some((glyph) => glyph.text === ch), `verse glyphs missing ${ch}`);
  }
  assertAnchored(verse.glyphs, 'verse');
  await assertLyricPlacement(await readLyricLayout(), 'verse');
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
  assert(pinned.sync === 2000 && pinned.stored == null, `slider did not accept +2000 ms, or it was stored: ${JSON.stringify(pinned)}`);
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
  assert(leading.sync === -2000 && leading.stored == null, `slider did not accept -2000 ms, or it was stored: ${JSON.stringify(leading)}`);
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
  assert(zeroed.sync === 0 && zeroed.stored == null, JSON.stringify(zeroed));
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
  assertAnchored(chorus.glyphs, 'chorus');
  await assertLyricPlacement(await readLyricLayout(), 'chorus');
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
        padL: roll.padL,
        plot: roll.plot,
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
    const plotFrac = (row.playheadX - row.padL) / row.plot;
    assert(Math.abs(lead - 0.45) < 0.015, `${label} playhead lead ${lead.toFixed(4)} t0=${row.t0.toFixed(3)} span=${row.span.toFixed(3)}`);
    assert(Math.abs(plotFrac - 0.45) < 0.015, `${label} playhead is ${plotFrac.toFixed(4)} of the plot`);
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
      assert(Math.abs(lead - 0.45) < 0.02, `${label} lead ${lead.toFixed(4)} at t=${cur.t.toFixed(3)}`);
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

  await layout('after controls');
  await page.screenshot({ path: path.join(outDir, 'after.png'), fullPage: true });

  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'melody/songs/index.json'), 'utf8'));
  assert(catalog.songs?.length === 4, `song index should list strangers, red-scarf, your-name, and distance-of-love: ${JSON.stringify(catalog.songs?.map((song) => song.id))}`);
  assert(catalog.songs[0].id === 'strangers' && catalog.songs[0].title === '甲乙丙丁 Strangers' && catalog.songs[0].artist === '李佳薇' && catalog.songs[0].path === 'strangers', JSON.stringify(catalog.songs[0]));
  const redEntry = catalog.songs[1];
  assert(redEntry.id === 'red-scarf' && redEntry.title === '如果可以 Red Scarf' && redEntry.artist === '韋禮安', JSON.stringify(redEntry));
  assert(redEntry.duration === 274.83 && redEntry.bpm === 76 && redEntry.key === 'D#' && redEntry.mode === 'major' && redEntry.path === 'red-scarf', JSON.stringify(redEntry));
  const redBook = JSON.parse(fs.readFileSync(path.join(repoRoot, 'melody/songs/red-scarf/melody.json'), 'utf8'));
  const redChars = redBook.lyrics.reduce((sum, line) => sum + line.chars.length, 0);
  const redFrames = redBook.contour.segments.reduce((sum, segment) => sum + (segment.length - 1), 0);
  assert(redBook.id === 'red-scarf' && redBook.notes.length === 643, JSON.stringify({ id: redBook.id, notes: redBook.notes.length }));
  assert(redBook.phrases.length === 52 && redBook.lyrics.length === 52 && redChars === 435, JSON.stringify({ phrases: redBook.phrases.length, lyrics: redBook.lyrics.length, redChars }));
  assert(redBook.contour.hop === 0.02 && redBook.contour.segments.length === 290 && redFrames === 8331, JSON.stringify({ hop: redBook.contour.hop, segments: redBook.contour.segments.length, redFrames }));
  for (const name of ['vocals.mp3', 'backing.mp3']) {
    const size = fs.statSync(path.join(repoRoot, 'melody/songs/red-scarf', name)).size;
    assert(size > 4_000_000, `${name} is ${size} bytes`);
  }
  const nameEntry = catalog.songs[2];
  assert(nameEntry.id === 'your-name' && nameEntry.title === '刻在我心底的名字 Your Name Engraved Herein' && nameEntry.artist === '盧廣仲', JSON.stringify(nameEntry));
  assert(nameEntry.duration === 314.54 && nameEntry.bpm === 68 && nameEntry.key === 'F' && nameEntry.mode === 'major' && nameEntry.path === 'your-name', JSON.stringify(nameEntry));
  const nameBook = JSON.parse(fs.readFileSync(path.join(repoRoot, 'melody/songs/your-name/melody.json'), 'utf8'));
  const nameChars = nameBook.lyrics.reduce((sum, line) => sum + line.chars.length, 0);
  const nameMelisma = nameBook.lyrics.reduce((sum, line) => sum + line.chars.filter((glyph) => Array.isArray(glyph.midis) && glyph.midis.length >= 2).length, 0);
  const nameFrames = nameBook.contour.segments.reduce((sum, segment) => sum + (segment.length - 1), 0);
  const nameMidis = nameBook.notes.map((note) => note.midi);
  assert(nameBook.id === 'your-name' && nameBook.notes.length === 589 && nameBook.duration === 314.54, JSON.stringify({ id: nameBook.id, notes: nameBook.notes.length, duration: nameBook.duration }));
  assert(nameBook.phrases.length === 42 && nameBook.lyrics.length === 42 && nameChars === 374, JSON.stringify({ phrases: nameBook.phrases.length, lyrics: nameBook.lyrics.length, nameChars }));
  assert(nameMelisma === 161, `melisma chars ${nameMelisma}`);
  assert(nameBook.contour.hop === 0.02 && nameBook.contour.segments.length === 283 && nameFrames === 8951, JSON.stringify({ hop: nameBook.contour.hop, segments: nameBook.contour.segments.length, nameFrames }));
  assert(Math.min(...nameMidis) === 50 && Math.max(...nameMidis) === 69, `midi range ${Math.min(...nameMidis)}–${Math.max(...nameMidis)}`);
  for (const name of ['vocals.mp3', 'backing.mp3']) {
    const size = fs.statSync(path.join(repoRoot, 'melody/songs/your-name', name)).size;
    assert(size > 4_000_000, `your-name ${name} is ${size} bytes`);
  }
  const distanceEntry = catalog.songs[3];
  assert(distanceEntry.id === 'distance-of-love' && distanceEntry.title === '以後別做朋友 The Distance of Love' && distanceEntry.artist === '周興哲', JSON.stringify(distanceEntry));
  assert(distanceEntry.duration === 258.04 && distanceEntry.bpm === 66 && distanceEntry.key === 'D#' && distanceEntry.mode === 'major' && distanceEntry.path === 'distance-of-love', JSON.stringify(distanceEntry));
  const distanceBook = JSON.parse(fs.readFileSync(path.join(repoRoot, 'melody/songs/distance-of-love/melody.json'), 'utf8'));
  const distanceChars = distanceBook.lyrics.reduce((sum, line) => sum + line.chars.length, 0);
  const distanceMelisma = distanceBook.lyrics.reduce((sum, line) => sum + line.chars.filter((glyph) => Array.isArray(glyph.midis) && glyph.midis.length >= 2).length, 0);
  const distanceFrames = distanceBook.contour.segments.reduce((sum, segment) => sum + (segment.length - 1), 0);
  const distanceMidis = distanceBook.notes.map((note) => note.midi);
  assert(distanceBook.id === 'distance-of-love' && distanceBook.notes.length === 488 && distanceBook.duration === 258.04, JSON.stringify({ id: distanceBook.id, notes: distanceBook.notes.length, duration: distanceBook.duration }));
  assert(distanceBook.phrases.length === 26 && distanceBook.lyrics.length === 26 && distanceChars === 293, JSON.stringify({ phrases: distanceBook.phrases.length, lyrics: distanceBook.lyrics.length, distanceChars }));
  assert(distanceMelisma === 140, `melisma chars ${distanceMelisma}`);
  assert(distanceBook.contour.hop === 0.02 && distanceBook.contour.segments.length === 182 && distanceFrames === 7669, JSON.stringify({ hop: distanceBook.contour.hop, segments: distanceBook.contour.segments.length, distanceFrames }));
  assert(Math.min(...distanceMidis) === 43 && Math.max(...distanceMidis) === 70, `midi range ${Math.min(...distanceMidis)}–${Math.max(...distanceMidis)}`);
  for (const name of ['vocals.mp3', 'backing.mp3']) {
    const size = fs.statSync(path.join(repoRoot, 'melody/songs/distance-of-love', name)).size;
    assert(size > 4_000_000, `distance-of-love ${name} is ${size} bytes`);
  }

  if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
  const errorsBeforeRed = errors.length;
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.select('#song-select', 'red-scarf');
  await page.waitForFunction(() => {
    const state = window.__melody?.state();
    const now = document.querySelector('#lyric-now')?.textContent ?? '';
    return !!state
      && state.songTitle.includes('如果可以')
      && state.songArtist.includes('韋禮安')
      && state.notes.length === 643
      && state.lyricCount === 52
      && state.lyricChars === 435
      && state.phrases.length === 52
      && state.mediaReady
      && state.backingReady
      && state.hasContour === true
      && now.includes('妳的聲音');
  }, { timeout: 30000 });
  await page.evaluate(() => window.__melody.seek(14.72));
  await page.waitForFunction(() => {
    const state = window.__melody.state();
    const active = document.querySelector('#lyric-now .ch.on')?.textContent ?? '';
    const glyphs = (state.roll?.glyphs ?? []).map((glyph) => glyph.text);
    return Math.abs(state.visualTime - 14.72) < 0.2
      && active === '音'
      && glyphs.includes('聲')
      && glyphs.includes('音');
  }, { timeout: 8000 });
  assert(errors.length === errorsBeforeRed, `console errors while loading red-scarf:\n${errors.slice(errorsBeforeRed).join('\n')}`);
  assert(saw('/melody/songs/red-scarf/melody.json'), 'red-scarf melody.json was not loaded');
  assert(saw('/melody/songs/red-scarf/vocals.mp3'), 'red-scarf vocals.mp3 was not loaded');
  assert(saw('/melody/songs/red-scarf/backing.mp3'), 'red-scarf backing.mp3 was not loaded');

  const redShown = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const state = window.__melody.state();
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let diff = 0;
    const first = `${pixels[0]},${pixels[1]},${pixels[2]}`;
    for (let i = 0; i < pixels.length; i += 64) {
      if (`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}` !== first) diff += 1;
    }
    const vh = window.innerHeight;
    const box = (sel) => {
      const node = document.querySelector(sel);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        onScreen: rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1,
      };
    };
    return {
      title: state.songTitle,
      artist: state.songArtist,
      select: document.querySelector('#song-select')?.value ?? '',
      label: document.querySelector('#key-label')?.textContent ?? '',
      lyricNow: document.querySelector('#lyric-now')?.textContent ?? '',
      lyricNext: document.querySelector('#lyric-next')?.textContent ?? '',
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      noteCount: document.querySelector('#note-count')?.textContent ?? '',
      notes: state.notes.length,
      phrases: state.phrases.length,
      lyricCount: state.lyricCount,
      lyricChars: state.lyricChars,
      hasContour: state.hasContour,
      showContour: state.showContour,
      contourText: (document.querySelector('#btn-contour')?.textContent || '').trim(),
      contourHidden: document.querySelector('#btn-contour')?.hidden ?? null,
      contourPressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
      diff,
      glyphs: (state.roll?.glyphs ?? []).map((glyph) => glyph.text),
      width: window.innerWidth,
      vh,
      song: box('#song-bar'),
      lyric: box('#lyric-bar'),
      roll: box('#roll'),
      play: box('#btn-play'),
      contour: box('#btn-contour'),
      rollLyrics: box('#btn-roll-lyrics'),
    };
  });
  assert(redShown.width === 390 && redShown.vh === 844, `viewport ${redShown.width}×${redShown.vh}`);
  assert(redShown.select === 'red-scarf' && redShown.title.includes('如果可以') && redShown.artist.includes('韋禮安'), JSON.stringify(redShown));
  assert(redShown.label.includes('E♭') && redShown.label.includes('大調'), redShown.label);
  assert(redShown.lyricNow.includes('妳的聲音') && redShown.lyricNow.includes('謎語'), redShown.lyricNow);
  assert(redShown.lyricNext.includes('落下一萬年的約定'), redShown.lyricNext);
  assert(redShown.active === '音', `active char at 14.72s should be 音, got ${redShown.active}`);
  assert(redShown.notes === 643 && redShown.noteCount.includes('643'), JSON.stringify({ notes: redShown.notes, noteCount: redShown.noteCount }));
  assert(redShown.lyricCount === 52 && redShown.lyricChars === 435 && redShown.phrases === 52, JSON.stringify(redShown));
  assert(redShown.diff > 30, 'red-scarf piano roll looks blank');
  for (const ch of ['聲', '音']) {
    assert(redShown.glyphs.includes(ch), `missing lyric chip ${ch} in ${redShown.glyphs.join('')}`);
  }
  assert(redShown.hasContour === true && redShown.contourHidden === false && redShown.contourText === '原唱曲線', JSON.stringify(redShown));
  assert(redShown.contourPressed === 'false' && redShown.showContour === false, JSON.stringify(redShown));
  for (const [name, box] of [['song', redShown.song], ['lyric', redShown.lyric], ['roll', redShown.roll], ['play', redShown.play], ['contour', redShown.contour], ['roll lyrics', redShown.rollLyrics]]) {
    assert(box?.onScreen, `${name} is below the 390×844 fold ${JSON.stringify(box)}`);
  }
  await assertLyricPlacement(await readLyricLayout(), 'red-scarf');
  await layout('red-scarf');
  await page.screenshot({ path: path.join(outDir, 'red-scarf-390.png') });

  const redCurveOff = await curvePixels();
  await page.click('#btn-contour');
  await page.evaluate(() => window.__melody.seek(13.9));
  await page.waitForFunction(() => Math.abs(window.__melody.state().visualTime - 13.9) < 0.25, { timeout: 8000 });
  const redContourOn = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const btn = document.querySelector('#btn-contour');
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      pressed: btn.getAttribute('aria-pressed'),
      show: window.__melody.state().showContour,
      has: window.__melody.state().hasContour,
      stored: localStorage.getItem('melody-contour'),
      lyric: document.querySelector('#lyric-now')?.textContent ?? '',
      above: onScreen('#btn-contour') && onScreen('#btn-roll-lyrics') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
      width: window.innerWidth,
      vh,
    };
  });
  const redCurveOn = await curvePixels();
  await page.screenshot({ path: path.join(outDir, 'red-scarf-contour-390.png') });
  assert(redContourOn.has === true && redContourOn.pressed === 'true' && redContourOn.show === true, JSON.stringify(redContourOn));
  assert(redContourOn.stored === '1', JSON.stringify(redContourOn));
  assert(redContourOn.width === 390 && redContourOn.vh === 844 && redContourOn.above, '原唱曲線 pushed red-scarf below the 390×844 fold');
  assert(redContourOn.lyric.includes('妳的聲音'), redContourOn.lyric);
  await assertLyricPlacement(await readLyricLayout(), 'red-scarf 原唱曲線 on');
  assert(redCurveOn.indigo > redCurveOff.indigo + 40, `red-scarf vocal curve missing: ${JSON.stringify({ off: redCurveOff, on: redCurveOn })}`);
  assert(redCurveOn.rose > redCurveOff.rose + 20, `red-scarf solid rose melisma curve (玫紅實線) missing: ${JSON.stringify({ off: redCurveOff, on: redCurveOn })}`);
  assert(errors.length === errorsBeforeRed, `console errors after red-scarf 原唱曲線:\n${errors.slice(errorsBeforeRed).join('\n')}`);
  await page.click('#btn-contour');
  const redContourOff = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-contour').getAttribute('aria-pressed'),
    show: window.__melody.state().showContour,
    has: window.__melody.state().hasContour,
    stored: localStorage.getItem('melody-contour'),
  }));
  assert(redContourOff.has === true && redContourOff.pressed === 'false' && redContourOff.show === false && redContourOff.stored === '0', JSON.stringify(redContourOff));
  await layout('red-scarf contour');
  for (const [time, label] of [[27.2, 'red-scarf 27.2'], [52.5, 'red-scarf 52.5']]) {
    await page.evaluate((t) => window.__melody.seek(t), time);
    await page.waitForFunction((t) => Math.abs(window.__melody.state().visualTime - t) < 0.25, { timeout: 8000 }, time);
    await assertLyricPlacement(await readLyricLayout(), label);
  }

  if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
  const errorsBeforeName = errors.length;
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.select('#song-select', 'your-name');
  await page.waitForFunction(() => {
    const state = window.__melody?.state();
    const now = document.querySelector('#lyric-now')?.textContent ?? '';
    return !!state
      && state.songTitle.includes('刻在我心底的名字')
      && state.songArtist.includes('盧廣仲')
      && state.notes.length === 589
      && state.lyricCount === 42
      && state.lyricChars === 374
      && state.phrases.length === 42
      && state.mediaReady
      && state.backingReady
      && state.hasContour === true
      && now.includes('Oublie-le');
  }, { timeout: 30000 });
  assert(errors.length === errorsBeforeName, `console errors while loading your-name:\n${errors.slice(errorsBeforeName).join('\n')}`);
  assert(saw('/melody/songs/your-name/melody.json'), 'your-name melody.json was not loaded');
  assert(saw('/melody/songs/your-name/vocals.mp3'), 'your-name vocals.mp3 was not loaded');
  assert(saw('/melody/songs/your-name/backing.mp3'), 'your-name backing.mp3 was not loaded');

  const readNameLyric = () => page.evaluate(() => {
    const chips = [...document.querySelectorAll('#lyric-now .ch')].map((el) => ({
      text: el.textContent ?? '',
      on: el.classList.contains('on'),
    }));
    const punct = [...document.querySelectorAll('#lyric-now .punct')].map((el) => el.textContent ?? '');
    return {
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      next: document.querySelector('#lyric-next')?.textContent ?? '',
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      chips,
      punct,
      glyphs: (window.__melody.state().roll?.glyphs ?? []).map((glyph) => glyph.text),
    };
  });
  const parkName = async (time) => {
    if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
    await page.evaluate((t) => window.__melody.seek(t), time);
    await page.waitForFunction((t) => Math.abs(window.__melody.state().visualTime - t) < 0.06, { timeout: 8000 }, time);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  };

  const nameChrome = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      select: document.querySelector('#song-select')?.value ?? '',
      title: window.__melody.state().songTitle,
      artist: window.__melody.state().songArtist,
      label: document.querySelector('#key-label')?.textContent ?? '',
      notes: window.__melody.state().notes.length,
      noteCount: document.querySelector('#note-count')?.textContent ?? '',
      lyricCount: window.__melody.state().lyricCount,
      lyricChars: window.__melody.state().lyricChars,
      rollLyrics: (document.querySelector('#btn-roll-lyrics')?.textContent || '').trim(),
      rollPressed: document.querySelector('#btn-roll-lyrics')?.getAttribute('aria-pressed'),
      showRollLyrics: window.__melody.state().showRollLyrics,
      contour: (document.querySelector('#btn-contour')?.textContent || '').trim(),
      contourHidden: document.querySelector('#btn-contour')?.hidden ?? null,
      contourPressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
      showContour: window.__melody.state().showContour,
      hasContour: window.__melody.state().hasContour,
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-roll-lyrics') && onScreen('#btn-contour') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
    };
  });
  assert(nameChrome.width === 390 && nameChrome.vh === 844, `viewport ${nameChrome.width}×${nameChrome.vh}`);
  assert(nameChrome.select === 'your-name' && nameChrome.title.includes('刻在我心底的名字') && nameChrome.artist.includes('盧廣仲'), JSON.stringify(nameChrome));
  assert(nameChrome.label.includes('F') && nameChrome.label.includes('大調'), nameChrome.label);
  assert(nameChrome.notes === 589 && nameChrome.noteCount.includes('589'), JSON.stringify({ notes: nameChrome.notes, noteCount: nameChrome.noteCount }));
  assert(nameChrome.lyricCount === 42 && nameChrome.lyricChars === 374, JSON.stringify(nameChrome));
  assert(nameChrome.rollLyrics === '琴卷歌詞' && nameChrome.rollPressed === 'true' && nameChrome.showRollLyrics === true, JSON.stringify(nameChrome));
  assert(nameChrome.contour === '原唱曲線' && nameChrome.contourHidden === false && nameChrome.hasContour === true, JSON.stringify(nameChrome));
  assert(nameChrome.contourPressed === 'false' && nameChrome.showContour === false, JSON.stringify(nameChrome));
  assert(nameChrome.above, 'your-name 原唱曲線 or 琴卷歌詞 fell below the 390×844 fold');

  await parkName(33.6);
  const oublieOff = await readNameLyric();
  assert(oublieOff.now === 'Oublie-le', oublieOff.now);
  assert(oublieOff.chips.map((chip) => chip.text).join('/') === 'Ou/blie/le', JSON.stringify(oublieOff.chips));
  assert(oublieOff.active === 'Ou', `active syllable at 33.6s should be Ou, got ${oublieOff.active}`);
  assert(oublieOff.chips.filter((chip) => chip.on).map((chip) => chip.text).join('/') === 'Ou', JSON.stringify(oublieOff.chips));
  assert(oublieOff.punct.join('') === '-', `hyphen should stay punctuation, got ${JSON.stringify(oublieOff.punct)}`);
  assert(oublieOff.next.includes('好幾次我告訴我自己'), oublieOff.next);
  for (const token of ['Ou', 'blie']) {
    assert(oublieOff.glyphs.includes(token), `Oublie-le roll missing ${token} in ${oublieOff.glyphs.join(' ')}`);
  }
  const nameCurveOff = await curvePixels();
  await page.click('#btn-contour');
  await parkName(33.6);
  const oublieOn = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      pressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
      show: window.__melody.state().showContour,
      stored: localStorage.getItem('melody-contour'),
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-contour') && onScreen('#btn-roll-lyrics') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
    };
  });
  const nameCurveOn = await curvePixels();
  await page.screenshot({ path: path.join(outDir, 'your-name-oublie-390.png') });
  assert(oublieOn.pressed === 'true' && oublieOn.show === true && oublieOn.stored === '1', JSON.stringify(oublieOn));
  assert(oublieOn.now === 'Oublie-le' && oublieOn.active === 'Ou', JSON.stringify(oublieOn));
  assert(oublieOn.width === 390 && oublieOn.vh === 844 && oublieOn.above, '原唱曲線 pushed your-name below the 390×844 fold');
  // Ou and blie are pitch turns, so the curve in this frame is the rose melisma line.
  assert(nameCurveOn.rose > nameCurveOff.rose + 40, `your-name solid rose melisma curve missing: ${JSON.stringify({ off: nameCurveOff, on: nameCurveOn })}`);
  await layout('your-name Oublie-le');

  await parkName(35.0);
  const blie = await readNameLyric();
  assert(blie.now === 'Oublie-le' && blie.active === 'blie', JSON.stringify({ now: blie.now, active: blie.active, chips: blie.chips }));
  assert(blie.chips.map((chip) => chip.text).join('/') === 'Ou/blie/le', JSON.stringify(blie.chips));
  await parkName(35.6);
  const le = await readNameLyric();
  assert(le.now === 'Oublie-le' && le.active === 'le', JSON.stringify({ now: le.now, active: le.active, chips: le.chips }));
  assert(le.glyphs.includes('le'), `le is not on the roll at 35.6s: ${le.glyphs.join(' ')}`);
  await parkName(46.2);
  await page.click('#btn-contour');
  const plainOff = await curvePixels();
  await page.click('#btn-contour');
  await parkName(46.2);
  const plainOn = await curvePixels();
  const plainContour = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
    show: window.__melody.state().showContour,
    now: document.querySelector('#lyric-now')?.textContent ?? '',
    active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
  }));
  assert(plainContour.pressed === 'true' && plainContour.show === true, JSON.stringify(plainContour));
  assert(plainContour.now === '越想努力趕上光的影' && plainContour.active === '努', JSON.stringify(plainContour));
  assert(plainOn.indigo > plainOff.indigo + 40, `your-name steady vocal curve missing: ${JSON.stringify({ off: plainOff, on: plainOn })}`);

  await parkName(62.5);
  const je = await readNameLyric();
  assert(je.now === "Je t'aimais", je.now);
  assert(je.chips.map((chip) => chip.text).join('/') === "Je/t'ai/mais", JSON.stringify(je.chips));
  assert(je.active === 'Je', `active syllable at 62.5s should be Je, got ${je.active}`);
  assert(je.punct.join('') === ' ', `space in Je t'aimais should stay punctuation, got ${JSON.stringify(je.punct)}`);
  assert(je.next.includes('刻骨銘心只有我自己'), je.next);
  for (const token of ['Je', "t'ai", 'mais']) {
    assert(je.glyphs.includes(token), `Je t'aimais roll missing ${token} in ${je.glyphs.join(' ')}`);
  }
  await parkName(63.4);
  const tai = await readNameLyric();
  assert(tai.now === "Je t'aimais" && tai.active === "t'ai", JSON.stringify({ now: tai.now, active: tai.active, chips: tai.chips }));
  await parkName(64.2);
  const mais = await readNameLyric();
  assert(mais.now === "Je t'aimais" && mais.active === 'mais', JSON.stringify({ now: mais.now, active: mais.active, chips: mais.chips }));
  await assertLyricPlacement(await readLyricLayout(), "your-name Je t'aimais");

  await parkName(114.1);
  const spaced = await readNameLyric();
  assert(spaced.now === '如果有下次 我會再愛一次', spaced.now);
  assert(spaced.active === '會', `active char at 114.1s should be 會, got ${spaced.active}`);
  assert(spaced.chips.map((chip) => chip.text).join('') === '如果有下次我會再愛一次', JSON.stringify(spaced.chips));
  assert(spaced.punct.join('') === ' ', `display space should stay punctuation, got ${JSON.stringify(spaced.punct)}`);

  await parkName(90.9);
  const chorusName = await readNameLyric();
  assert(chorusName.now === '刻在我心底的名字', chorusName.now);
  assert(chorusName.active === '心', `active char at 90.9s should be 心, got ${chorusName.active}`);
  assert(chorusName.chips.map((chip) => chip.text).join('') === '刻在我心底的名字', JSON.stringify(chorusName.chips));
  assert(chorusName.chips.every((chip) => [...chip.text].length === 1), `chorus syllables should stay one character ${JSON.stringify(chorusName.chips)}`);
  assert(chorusName.next.includes('忘記了時間這回事'), chorusName.next);
  for (const ch of ['在', '我', '心', '底', '的', '名', '字']) {
    assert(chorusName.glyphs.includes(ch), `chorus roll missing ${ch} in ${chorusName.glyphs.join('')}`);
  }
  await assertLyricPlacement(await readLyricLayout(), 'your-name chorus');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(outDir, 'your-name-chorus-390.png') });
  await layout('your-name chorus');

  await page.evaluate(() => window.__melody.seek(89.41));
  await page.click('#btn-play');
  await page.waitForFunction(() => {
    const state = window.__melody.state();
    return state.playing && state.playTime > 90.15 && state.backingReady;
  }, { timeout: 8000 });
  const nameSynced = await page.evaluate(() => {
    const state = window.__melody.state();
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let diff = 0;
    const first = `${pixels[0]},${pixels[1]},${pixels[2]}`;
    for (let i = 0; i < pixels.length; i += 64) {
      if (`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}` !== first) diff += 1;
    }
    return {
      t: state.playTime,
      b: state.backingTime,
      rate: state.playbackRate,
      backingRate: state.backingRate,
      diff,
    };
  });
  assert(Math.abs(nameSynced.t - nameSynced.b) < 0.2, `your-name vocals and backing drifted: ${JSON.stringify(nameSynced)}`);
  assert(nameSynced.diff > 30, 'your-name piano roll looks blank');
  if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
  await page.click('#btn-contour');
  const nameContourOff = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-contour').getAttribute('aria-pressed'),
    show: window.__melody.state().showContour,
    stored: localStorage.getItem('melody-contour'),
  }));
  assert(nameContourOff.pressed === 'false' && nameContourOff.show === false && nameContourOff.stored === '0', JSON.stringify(nameContourOff));
  assert(errors.length === errorsBeforeName, `console errors after your-name:\n${errors.slice(errorsBeforeName).join('\n')}`);

  if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
  const errorsBeforeDistance = errors.length;
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.select('#song-select', 'distance-of-love');
  await page.waitForFunction(() => {
    const state = window.__melody?.state();
    const now = document.querySelector('#lyric-now')?.textContent ?? '';
    return !!state
      && state.songTitle.includes('以後別做朋友')
      && state.songArtist.includes('周興哲')
      && state.notes.length === 488
      && state.lyricCount === 26
      && state.lyricChars === 293
      && state.phrases.length === 26
      && state.mediaReady
      && state.backingReady
      && state.hasContour === true
      && now.includes('習慣聽你分享');
  }, { timeout: 30000 });
  assert(errors.length === errorsBeforeDistance, `console errors while loading distance-of-love:\n${errors.slice(errorsBeforeDistance).join('\n')}`);
  assert(saw('/melody/songs/distance-of-love/melody.json'), 'distance-of-love melody.json was not loaded');
  assert(saw('/melody/songs/distance-of-love/vocals.mp3'), 'distance-of-love vocals.mp3 was not loaded');
  assert(saw('/melody/songs/distance-of-love/backing.mp3'), 'distance-of-love backing.mp3 was not loaded');

  const distanceChrome = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    const listed = [...document.querySelectorAll('#song-list [data-song]')].map((el) => el.dataset.song);
    const options = [...document.querySelectorAll('#song-select option')].map((el) => el.value);
    return {
      select: document.querySelector('#song-select')?.value ?? '',
      title: window.__melody.state().songTitle,
      artist: window.__melody.state().songArtist,
      label: document.querySelector('#key-label')?.textContent ?? '',
      notes: window.__melody.state().notes.length,
      noteCount: document.querySelector('#note-count')?.textContent ?? '',
      lyricCount: window.__melody.state().lyricCount,
      lyricChars: window.__melody.state().lyricChars,
      rollLyrics: (document.querySelector('#btn-roll-lyrics')?.textContent || '').trim(),
      rollPressed: document.querySelector('#btn-roll-lyrics')?.getAttribute('aria-pressed'),
      showRollLyrics: window.__melody.state().showRollLyrics,
      contour: (document.querySelector('#btn-contour')?.textContent || '').trim(),
      contourHidden: document.querySelector('#btn-contour')?.hidden ?? null,
      contourPressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
      showContour: window.__melody.state().showContour,
      hasContour: window.__melody.state().hasContour,
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-roll-lyrics') && onScreen('#btn-contour') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
      listed,
      options,
    };
  });
  assert(distanceChrome.width === 390 && distanceChrome.vh === 844, `viewport ${distanceChrome.width}×${distanceChrome.vh}`);
  assert(distanceChrome.select === 'distance-of-love' && distanceChrome.title.includes('以後別做朋友') && distanceChrome.artist.includes('周興哲'), JSON.stringify(distanceChrome));
  assert(distanceChrome.label.includes('E♭') && distanceChrome.label.includes('大調'), distanceChrome.label);
  assert(distanceChrome.notes === 488 && distanceChrome.noteCount.includes('488'), JSON.stringify({ notes: distanceChrome.notes, noteCount: distanceChrome.noteCount }));
  assert(distanceChrome.lyricCount === 26 && distanceChrome.lyricChars === 293, JSON.stringify(distanceChrome));
  assert(distanceChrome.rollLyrics === '琴卷歌詞' && distanceChrome.rollPressed === 'true' && distanceChrome.showRollLyrics === true, JSON.stringify(distanceChrome));
  assert(distanceChrome.contour === '原唱曲線' && distanceChrome.contourHidden === false && distanceChrome.hasContour === true, JSON.stringify(distanceChrome));
  assert(distanceChrome.contourPressed === 'false' && distanceChrome.showContour === false, JSON.stringify(distanceChrome));
  assert(distanceChrome.above, 'distance-of-love 原唱曲線 or 琴卷歌詞 fell below the 390×844 fold');
  assert(distanceChrome.options.join(',') === 'strangers,red-scarf,your-name,distance-of-love', `song select should list 4 songs, got ${distanceChrome.options.join(',')}`);
  assert(distanceChrome.listed.join(',') === distanceChrome.options.join(','), `song list ${distanceChrome.listed.join(',')}`);

  await parkName(17.7);
  const opening = await readNameLyric();
  assert(opening.now === '習慣聽你分享 生活細節', opening.now);
  assert(opening.active === '慣', `active char at 17.7s should be 慣, got ${opening.active}`);
  assert(opening.chips.map((chip) => chip.text).join('') === '習慣聽你分享生活細節', JSON.stringify(opening.chips));
  assert(opening.chips.every((chip) => [...chip.text].length === 1), `opening syllables should stay one character ${JSON.stringify(opening.chips)}`);
  assert(opening.punct.join('') === ' ', `display space should stay punctuation, got ${JSON.stringify(opening.punct)}`);
  assert(opening.next.includes('害怕破壞'), opening.next);
  assert(opening.glyphs.includes('慣'), `opening roll missing 慣 in ${opening.glyphs.join('')}`);
  const distanceCurveOff = await curvePixels();
  await page.click('#btn-contour');
  await parkName(17.7);
  const distanceCurveOn = await curvePixels();
  const openingContour = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const vh = window.innerHeight;
    const onScreen = (sel) => {
      const rect = document.querySelector(sel).getBoundingClientRect();
      return rect.height > 20 && rect.top >= -1 && rect.bottom <= vh + 1;
    };
    return {
      pressed: document.querySelector('#btn-contour')?.getAttribute('aria-pressed'),
      show: window.__melody.state().showContour,
      stored: localStorage.getItem('melody-contour'),
      active: document.querySelector('#lyric-now .ch.on')?.textContent ?? '',
      now: document.querySelector('#lyric-now')?.textContent ?? '',
      width: window.innerWidth,
      vh,
      above: onScreen('#btn-contour') && onScreen('#btn-roll-lyrics') && onScreen('#lyric-bar') && onScreen('#roll') && onScreen('#btn-play'),
    };
  });
  await page.screenshot({ path: path.join(outDir, 'distance-of-love-opening-390.png') });
  assert(openingContour.pressed === 'true' && openingContour.show === true && openingContour.stored === '1', JSON.stringify(openingContour));
  assert(openingContour.now === '習慣聽你分享 生活細節' && openingContour.active === '慣', JSON.stringify(openingContour));
  assert(openingContour.width === 390 && openingContour.vh === 844 && openingContour.above, '原唱曲線 pushed distance-of-love below the 390×844 fold');
  assert(distanceCurveOn.indigo > distanceCurveOff.indigo + 40, `distance-of-love steady vocal curve missing: ${JSON.stringify({ off: distanceCurveOff, on: distanceCurveOn })}`);
  await layout('distance-of-love opening');

  await parkName(74.5);
  const hook = await readNameLyric();
  assert(hook.now === '以後別做朋友 朋友不能牽手', hook.now);
  assert(hook.active === '後', `active char at 74.5s should be 後, got ${hook.active}`);
  assert(hook.chips.map((chip) => chip.text).join('') === '以後別做朋友朋友不能牽手', JSON.stringify(hook.chips));
  assert(hook.punct.join('') === ' ', `display space should stay punctuation, got ${JSON.stringify(hook.punct)}`);
  assert(hook.next.includes('想愛你的衝動'), hook.next);
  for (const ch of ['以', '後', '別', '做', '朋']) {
    assert(hook.glyphs.includes(ch), `hook roll missing ${ch} in ${hook.glyphs.join('')}`);
  }
  await assertLyricPlacement(await readLyricLayout(), 'distance-of-love hook');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(outDir, 'distance-of-love-hook-390.png') });
  await layout('distance-of-love hook');
  await parkName(76.4);
  const youChar = await readNameLyric();
  assert(youChar.now === '以後別做朋友 朋友不能牽手' && youChar.active === '友', JSON.stringify({ now: youChar.now, active: youChar.active, chips: youChar.chips }));
  assert(youChar.glyphs.includes('友'), `友 is not on the roll at 76.4s: ${youChar.glyphs.join('')}`);

  await page.evaluate(() => window.__melody.seek(17.15));
  await page.click('#btn-play');
  await page.waitForFunction(() => {
    const state = window.__melody.state();
    return state.playing && state.playTime > 17.5 && state.backingReady;
  }, { timeout: 8000 });
  const distanceSynced = await page.evaluate(() => {
    const state = window.__melody.state();
    const canvas = document.querySelector('#roll');
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let diff = 0;
    const first = `${pixels[0]},${pixels[1]},${pixels[2]}`;
    for (let i = 0; i < pixels.length; i += 64) {
      if (`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}` !== first) diff += 1;
    }
    return {
      t: state.playTime,
      b: state.backingTime,
      rate: state.playbackRate,
      backingRate: state.backingRate,
      diff,
    };
  });
  assert(Math.abs(distanceSynced.t - distanceSynced.b) < 0.2, `distance-of-love vocals and backing drifted: ${JSON.stringify(distanceSynced)}`);
  assert(distanceSynced.diff > 30, 'distance-of-love piano roll looks blank');
  if (await page.evaluate(() => window.__melody.state().playing)) await page.click('#btn-play');
  await page.click('#btn-contour');
  const distanceContourOff = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-contour').getAttribute('aria-pressed'),
    show: window.__melody.state().showContour,
    stored: localStorage.getItem('melody-contour'),
  }));
  assert(distanceContourOff.pressed === 'false' && distanceContourOff.show === false && distanceContourOff.stored === '0', JSON.stringify(distanceContourOff));
  assert(errors.length === errorsBeforeDistance, `console errors after distance-of-love:\n${errors.slice(errorsBeforeDistance).join('\n')}`);

  const summary = await page.evaluate(() => {
    const state = window.__melody.state();
    return {
      title: state.songTitle,
      notes: state.notes.length,
      phrases: state.phrases.length,
      lyricChars: state.lyricChars,
      view: state.view,
    };
  });
  assert(summary.view === 'library' && summary.notes > 50, JSON.stringify(summary));
  assert(errors.length === 0, `console errors:\n${errors.join('\n')}`);
  assert(failed.length === 0, `failed requests:\n${failed.join('\n')}`);

  const mixPage = await browser.newPage();
  const mixErrors = [];
  const mixFailed = [];
  await mixPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  mixPage.setDefaultTimeout(120000);
  mixPage.on('pageerror', (error) => mixErrors.push(String(error)));
  mixPage.on('console', (msg) => {
    if (msg.type() === 'error') mixErrors.push(msg.text());
  });
  mixPage.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    if (reason.includes('ERR_ABORTED')) return;
    mixFailed.push(`${request.url()} ${reason}`);
  });
  mixPage.on('response', (response) => {
    if (response.status() >= 400) mixFailed.push(`${response.status()} ${response.url()}`);
  });
  const readMixer = () => mixPage.evaluate(() => {
    const state = window.__melody.state();
    const text = (sel) => (document.querySelector(sel)?.textContent ?? '').trim();
    const mute = (sel) => {
      const btn = document.querySelector(sel);
      return {
        text: (btn?.textContent ?? '').trim(),
        pressed: btn?.getAttribute('aria-pressed') ?? '',
        muted: btn?.classList.contains('is-muted') ?? false,
      };
    };
    return {
      songId: state.songId,
      songTitle: state.songTitle,
      songArtist: state.songArtist,
      select: document.querySelector('#song-select')?.value ?? '',
      mixer: state.mixer,
      syncMs: state.syncMs,
      syncOffsetSec: state.syncOffsetSec,
      syncValue: document.querySelector('#sync-offset')?.value ?? '',
      syncLabel: text('#sync-val'),
      syncZeroDisabled: document.querySelector('#sync-zero')?.disabled ?? null,
      sliders: {
        vocals: document.querySelector('#mix-vocals')?.value ?? '',
        backing: document.querySelector('#mix-backing')?.value ?? '',
        guide: document.querySelector('#mix-guide')?.value ?? '',
      },
      pct: {
        vocals: text('#mix-vocals-pct'),
        backing: text('#mix-backing-pct'),
        guide: text('#mix-guide-pct'),
      },
      aria: {
        vocals: document.querySelector('#mix-vocals')?.getAttribute('aria-valuetext') ?? '',
        backing: document.querySelector('#mix-backing')?.getAttribute('aria-valuetext') ?? '',
        guide: document.querySelector('#mix-guide')?.getAttribute('aria-valuetext') ?? '',
      },
      mutes: {
        vocals: mute('#mute-vocals'),
        backing: mute('#mute-backing'),
        guide: mute('#mute-guide'),
      },
      presets: [...document.querySelectorAll('[data-preset]')].map((btn) => ({
        name: btn.dataset.preset,
        on: btn.classList.contains('on'),
        pressed: btn.getAttribute('aria-pressed'),
      })),
      storedSync: localStorage.getItem('melody-sync-ms'),
      storedMix: localStorage.getItem('melody-mix'),
      syncKeys: Object.keys(localStorage).filter((key) => /sync/i.test(key)),
    };
  });
  const assertMixUi = (ui, expected, label) => {
    const near = (actual, want, name) => {
      assert(Math.abs(actual - want) < 0.001, `${label} ${name} level ${actual} !== ${want}`);
    };
    near(ui.mixer.vocals, expected.vocals, 'vocals');
    near(ui.mixer.backing, expected.backing, 'backing');
    near(ui.mixer.guide, expected.guide, 'guide');
    assert(ui.mixer.preset === expected.preset, `${label} preset ${JSON.stringify(ui.mixer)}`);
    assert(
      ui.sliders.vocals === expected.vocalsPct
      && ui.sliders.backing === expected.backingPct
      && ui.sliders.guide === expected.guidePct,
      `${label} sliders ${JSON.stringify(ui.sliders)}`,
    );
    assert(
      ui.pct.vocals === `${expected.vocalsPct}%`
      && ui.pct.backing === `${expected.backingPct}%`
      && ui.pct.guide === `${expected.guidePct}%`,
      `${label} percentages ${JSON.stringify(ui.pct)}`,
    );
    assert(
      ui.aria.vocals === `${expected.vocalsPct}%`
      && ui.aria.backing === `${expected.backingPct}%`
      && ui.aria.guide === `${expected.guidePct}%`,
      `${label} aria percentages ${JSON.stringify(ui.aria)}`,
    );
    const muted = {
      vocals: expected.vocalsMuted,
      backing: expected.backingMuted,
      guide: expected.guideMuted,
    };
    for (const name of ['vocals', 'backing', 'guide']) {
      const want = muted[name] ? '靜' : '開';
      assert(ui.mutes[name].text === want, `${label} ${name} toggle ${JSON.stringify(ui.mutes[name])}`);
      assert(ui.mutes[name].pressed === String(muted[name]), `${label} ${name} pressed ${JSON.stringify(ui.mutes[name])}`);
      assert(ui.mutes[name].muted === muted[name], `${label} ${name} muted class ${JSON.stringify(ui.mutes[name])}`);
    }
    assert(ui.presets.length === 5, `${label} preset pills ${JSON.stringify(ui.presets)}`);
    for (const pill of ui.presets) {
      const on = pill.name === expected.preset;
      assert(pill.on === on && pill.pressed === String(on), `${label} pill ${pill.name} ${JSON.stringify(ui.presets)}`);
    }
  };
  const assertSyncCleared = (ui, label) => {
    assert(ui.syncMs === 0 && ui.syncOffsetSec === 0, `${label} playback offset lingered ${JSON.stringify(ui)}`);
    assert(ui.syncValue === '0' && ui.syncLabel === '0 ms' && ui.syncZeroDisabled === true, `${label} sync UI ${JSON.stringify(ui)}`);
    assert(ui.storedSync == null && ui.syncKeys.length === 0, `${label} sync key lingered ${JSON.stringify({ stored: ui.storedSync, keys: ui.syncKeys })}`);
  };
  const waitForSong = (songId) => mixPage.waitForFunction((id) => {
    const state = window.__melody?.state();
    return !!state && state.songId === id && state.mediaReady && state.backingReady;
  }, { timeout: 30000 }, songId);
  const setSyncMs = (ms) => mixPage.evaluate((next) => {
    const input = document.querySelector('#sync-offset');
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, ms);
  const defaults = {
    vocals: 0.85,
    backing: 0.85,
    guide: 0,
    preset: 'song',
    vocalsPct: '85',
    backingPct: '85',
    guidePct: '0',
    vocalsMuted: false,
    backingMuted: false,
    guideMuted: true,
  };
  const karaoke = {
    vocals: 0,
    backing: 0.85,
    guide: 1,
    preset: 'karaoke',
    vocalsPct: '0',
    backingPct: '85',
    guidePct: '100',
    vocalsMuted: true,
    backingMuted: false,
    guideMuted: false,
  };

  await mixPage.goto(`${origin}/melody/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await mixPage.evaluate(() => {
    localStorage.setItem('melody-sync-ms', '800');
    localStorage.setItem('melody-mix', '{"vocals":"nope","backing":1,"guide":1,"preset":"karaoke"}');
  });
  await mixPage.reload({ waitUntil: 'load', timeout: 60000 });
  await waitForSong('strangers');
  const ignored = await readMixer();
  assert(ignored.songId === 'strangers' && ignored.select === 'strangers' && ignored.songTitle.includes('甲乙丙丁'), JSON.stringify(ignored));
  assertMixUi(ignored, defaults, 'malformed mix');
  assertSyncCleared(ignored, 'malformed load');
  const songs = await mixPage.$$eval('#song-select option', (els) => els.map((el) => el.value));
  assert(songs.join(',') === 'strangers,red-scarf,your-name,distance-of-love', `song list should list 4 songs, got ${songs.join(',')}`);

  await mixPage.evaluate(() => { document.querySelector('#mixer').open = true; });
  await mixPage.evaluate(() => {
    const input = document.querySelector('#mix-vocals');
    input.value = '30';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const afterSlider = JSON.parse(await mixPage.evaluate(() => localStorage.getItem('melody-mix')));
  assert(Math.abs(afterSlider.vocals - 0.3) < 0.001 && afterSlider.preset === '', `slider did not save mixer ${JSON.stringify(afterSlider)}`);
  await mixPage.click('#mute-backing');
  const afterMute = JSON.parse(await mixPage.evaluate(() => localStorage.getItem('melody-mix')));
  assert(afterMute.backing === 0 && Math.abs(afterMute.lastLevel.vocals - 0.3) < 0.001, `mute did not save mixer ${JSON.stringify(afterMute)}`);
  await mixPage.click('[data-preset="karaoke"]');
  const afterPreset = JSON.parse(await mixPage.evaluate(() => localStorage.getItem('melody-mix')));
  assert(afterPreset.preset === 'karaoke' && afterPreset.vocals === 0 && Math.abs(afterPreset.backing - 0.85) < 0.001 && afterPreset.guide === 1, JSON.stringify(afterPreset));
  assert(Math.abs(afterPreset.lastLevel.vocals - 0.3) < 0.001, `mute memory was dropped ${JSON.stringify(afterPreset.lastLevel)}`);
  await setSyncMs(450);
  const beforeSwitch = await readMixer();
  assertMixUi(beforeSwitch, karaoke, 'before switch');
  assert(beforeSwitch.syncMs === 450 && Math.abs(beforeSwitch.syncOffsetSec - 0.45) < 0.0001, `sync was not applied ${JSON.stringify(beforeSwitch)}`);
  assert(beforeSwitch.storedSync == null && beforeSwitch.syncKeys.length === 0, `sync was written before switch ${JSON.stringify(beforeSwitch.syncKeys)}`);

  await mixPage.select('#song-select', 'red-scarf');
  await waitForSong('red-scarf');
  const switched = await readMixer();
  assert(switched.songId === 'red-scarf' && switched.select === 'red-scarf' && switched.songTitle.includes('如果可以') && switched.songArtist.includes('韋禮安'), JSON.stringify({ songId: switched.songId, select: switched.select, title: switched.songTitle, artist: switched.songArtist }));
  assertMixUi(switched, karaoke, 'song switch');
  assertSyncCleared(switched, 'song switch');

  await setSyncMs(275);
  const beforeReload = await readMixer();
  assert(beforeReload.syncMs === 275 && Math.abs(beforeReload.syncOffsetSec - 0.275) < 0.0001 && beforeReload.storedSync == null, JSON.stringify(beforeReload));
  await mixPage.reload({ waitUntil: 'load', timeout: 60000 });
  await waitForSong('strangers');
  const reloaded = await readMixer();
  assert(reloaded.songId === 'strangers' && reloaded.select === 'strangers' && reloaded.songTitle.includes('甲乙丙丁'), JSON.stringify({ songId: reloaded.songId, select: reloaded.select, title: reloaded.songTitle }));
  assertMixUi(reloaded, karaoke, 'reload');
  assertSyncCleared(reloaded, 'reload');
  const stored = JSON.parse(reloaded.storedMix);
  assert(stored.preset === 'karaoke' && stored.vocals === 0 && Math.abs(stored.guide - 1) < 0.001, JSON.stringify(stored));

  await mixPage.evaluate(() => { document.querySelector('#mixer').open = true; });
  await mixPage.click('#mute-vocals');
  const unmuted = await readMixer();
  assert(unmuted.sliders.vocals === '30' && unmuted.pct.vocals === '30%' && unmuted.mutes.vocals.text === '開', `unmute did not restore 30% ${JSON.stringify(unmuted)}`);
  assert(Math.abs(unmuted.mixer.vocals - 0.3) < 0.001 && unmuted.mixer.preset === '', JSON.stringify(unmuted.mixer));
  assert(unmuted.syncMs === 0 && unmuted.storedSync == null, JSON.stringify(unmuted));
  assert(mixErrors.length === 0, `mixer persistence console errors:\n${mixErrors.join('\n')}`);
  assert(mixFailed.length === 0, `mixer persistence failed requests:\n${mixFailed.join('\n')}`);

  console.log(JSON.stringify({
    ok: true,
    title: summary.title,
    notes: summary.notes,
    phrases: summary.phrases,
    lyricChars: summary.lyricChars,
    requests: responses.length,
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
