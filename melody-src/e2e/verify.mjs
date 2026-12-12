import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const outDir = '/tmp/melody-e2e';
fs.mkdirSync(outDir, { recursive: true });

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
    fs.readFile(file, (error, data) => {
      if (error) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
      res.writeHead(200, {
        'content-type': type,
        'content-length': data.length,
        'cache-control': 'no-store',
      });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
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
    failed.push(`${request.url()} ${request.failure()?.errorText ?? ''}`);
  });
  page.on('response', (response) => {
    responses.push({ url: response.url(), status: response.status() });
    if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
  });

  await page.goto(`${origin}/melody/`, { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'ready', { timeout: 60000 });
  await page.screenshot({ path: path.join(outDir, 'loaded.png') });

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
      const controls = [...document.querySelectorAll('button, select, input[type="range"]')]
        .filter((el) => !el.closest('#jianpu'))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { id: el.id || el.textContent?.trim() || el.tagName, rect, hidden: rect.width < 1 || rect.height < 1 };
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
  await layout('initial');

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
