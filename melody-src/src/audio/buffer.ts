export const MAX_ANALYZE_SECONDS = 45;

export function downmix(buffer: AudioBuffer): AudioBuffer {
  if (buffer.numberOfChannels === 1) return buffer;
  const out = new AudioBuffer({
    length: buffer.length,
    numberOfChannels: 1,
    sampleRate: buffer.sampleRate,
  });
  const dst = out.getChannelData(0);
  const gain = 1 / buffer.numberOfChannels;
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const src = buffer.getChannelData(channel);
    for (let i = 0; i < src.length; i++) dst[i] += src[i] * gain;
  }
  return out;
}

export function trimBuffer(buffer: AudioBuffer, maxSec = MAX_ANALYZE_SECONDS): { buffer: AudioBuffer; trimmed: boolean } {
  if (buffer.duration <= maxSec + 0.02) return { buffer, trimmed: false };
  const length = Math.max(1, Math.floor(maxSec * buffer.sampleRate));
  const out = new AudioBuffer({
    length,
    numberOfChannels: buffer.numberOfChannels,
    sampleRate: buffer.sampleRate,
  });
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    out.copyToChannel(buffer.getChannelData(channel).subarray(0, length), channel);
  }
  return { buffer: out, trimmed: true };
}

function rms(data: Float32Array): number {
  if (!data.length) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return Math.sqrt(sum / data.length);
}

async function render(
  buffer: AudioBuffer,
  sampleRate: number,
  shape: (ctx: OfflineAudioContext, source: AudioBufferSourceNode) => AudioNode,
): Promise<AudioBuffer> {
  const length = Math.max(1, Math.ceil(buffer.duration * sampleRate));
  const ctx = new OfflineAudioContext(1, length, sampleRate);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  shape(ctx, source).connect(ctx.destination);
  source.start();
  return ctx.startRendering();
}

function biquad(ctx: BaseAudioContext, type: BiquadFilterType, freq: number): BiquadFilterNode {
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = freq;
  filter.Q.value = Math.SQRT1_2;
  return filter;
}

export async function bandEnergy(buffer: AudioBuffer, highpass: number | null, lowpass: number | null): Promise<number> {
  const rendered = await render(buffer, buffer.sampleRate, (ctx, source) => {
    let node: AudioNode = source;
    if (highpass != null) {
      const filter = biquad(ctx, 'highpass', highpass);
      node.connect(filter);
      node = filter;
    }
    if (lowpass != null) {
      const filter = biquad(ctx, 'lowpass', lowpass);
      node.connect(filter);
      node = filter;
    }
    return node;
  });
  return rms(rendered.getChannelData(0));
}

export type VocalFilterResult = {
  buffer: AudioBuffer;
  lowDropDb: number;
  highDropDb: number | null;
};

/**
 * Wide vocal-range bandpass, built from cascaded highpass (140 Hz) and
 * lowpass (3500 Hz) stages. A single biquad bandpass would be far too narrow.
 */
export async function applyVocalBandpass(input: AudioBuffer): Promise<VocalFilterResult> {
  const mono = downmix(input);
  const filtered = await render(mono, mono.sampleRate, (ctx, source) => {
    const hp1 = biquad(ctx, 'highpass', 140);
    const hp2 = biquad(ctx, 'highpass', 140);
    const lp1 = biquad(ctx, 'lowpass', 3500);
    const lp2 = biquad(ctx, 'lowpass', 3500);
    source.connect(hp1);
    hp1.connect(hp2);
    hp2.connect(lp1);
    lp1.connect(lp2);
    return lp2;
  });

  const lowBefore = await bandEnergy(mono, null, 100);
  const lowAfter = await bandEnergy(filtered, null, 100);
  const lowDropDb = 20 * Math.log10((lowBefore + 1e-9) / (lowAfter + 1e-9));

  let highDropDb: number | null = null;
  if (mono.sampleRate / 2 > 6000) {
    const highBefore = await bandEnergy(mono, 5000, null);
    const highAfter = await bandEnergy(filtered, 5000, null);
    highDropDb = 20 * Math.log10((highBefore + 1e-9) / (highAfter + 1e-9));
  }

  return { buffer: filtered, lowDropDb, highDropDb };
}

export async function resampleMono(buffer: AudioBuffer, sampleRate: number): Promise<AudioBuffer> {
  const mono = buffer.numberOfChannels === 1 ? buffer : downmix(buffer);
  if (mono.sampleRate === sampleRate && mono.numberOfChannels === 1) return mono;
  return render(mono, sampleRate, (_ctx, source) => source);
}
