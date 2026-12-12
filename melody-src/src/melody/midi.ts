import type { MelodyNote } from './pitch';

const TPQ = 480;
const TEMPO = 500000;
const TICKS_PER_SEC = TPQ * (1_000_000 / TEMPO);

function vlq(value: number): number[] {
  let v = Math.max(0, value | 0);
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function pushBytes(target: number[], bytes: number[]) {
  for (const byte of bytes) target.push(byte & 0xff);
}

export function encodeMidi(notes: MelodyNote[]): Uint8Array {
  type Event = { tick: number; order: number; data: number[] };
  const events: Event[] = [
    { tick: 0, order: 0, data: [0xff, 0x03, 6, ...new TextEncoder().encode('melody')] },
    { tick: 0, order: 1, data: [0xff, 0x51, 0x03, (TEMPO >> 16) & 0xff, (TEMPO >> 8) & 0xff, TEMPO & 0xff] },
    { tick: 0, order: 2, data: [0xc0, 0] },
  ];

  for (const note of notes) {
    const midi = Math.max(0, Math.min(127, Math.round(note.midi)));
    const velocity = Math.max(1, Math.min(127, Math.round(Math.min(1, Math.max(0.15, note.amplitude)) * 110)));
    const on = Math.max(0, Math.round(note.start * TICKS_PER_SEC));
    const off = Math.max(on + 1, Math.round((note.start + Math.max(0.05, note.duration)) * TICKS_PER_SEC));
    events.push({ tick: on, order: 4, data: [0x90, midi, velocity] });
    events.push({ tick: off, order: 3, data: [0x80, midi, 0] });
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const track: number[] = [];
  let last = 0;
  for (const event of events) {
    pushBytes(track, vlq(event.tick - last));
    pushBytes(track, event.data);
    last = event.tick;
  }
  pushBytes(track, vlq(0));
  pushBytes(track, [0xff, 0x2f, 0x00]);

  const header = [
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x00,
    0x00, 0x01,
    (TPQ >> 8) & 0xff, TPQ & 0xff,
  ];
  const out = new Uint8Array(header.length + 8 + track.length);
  out.set(header, 0);
  out.set([0x4d, 0x54, 0x72, 0x6b], header.length);
  const view = new DataView(out.buffer);
  view.setUint32(header.length + 4, track.length, false);
  out.set(track, header.length + 8);
  return out;
}
