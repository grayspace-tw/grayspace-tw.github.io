export type PitchHit = {
  freq: number;
  midi: number;
  confidence: number;
};

export function detectPitch(buffer: Float32Array, sampleRate: number): PitchHit | null {
  const minFreq = 75;
  const maxFreq = 1100;
  const threshold = 0.15;
  const half = Math.floor(buffer.length / 2);
  const minTau = Math.max(2, Math.floor(sampleRate / maxFreq));
  const maxTau = Math.min(half - 1, Math.floor(sampleRate / minFreq));
  if (maxTau <= minTau) return null;

  let energy = 0;
  for (let i = 0; i < buffer.length; i++) energy += buffer[i] * buffer[i];
  if (energy / buffer.length < 1e-5) return null;

  const diff = new Float32Array(maxTau + 1);
  for (let tau = 1; tau <= maxTau; tau++) {
    let sum = 0;
    const limit = buffer.length - tau;
    for (let i = 0; i < limit; i++) {
      const delta = buffer[i] - buffer[i + tau];
      sum += delta * delta;
    }
    diff[tau] = sum;
  }

  const cmnd = new Float32Array(maxTau + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    running += diff[tau];
    cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
  }

  let tau = -1;
  for (let i = minTau; i <= maxTau; i++) {
    if (cmnd[i] < threshold) {
      while (i + 1 <= maxTau && cmnd[i + 1] < cmnd[i]) i++;
      tau = i;
      break;
    }
  }
  if (tau < 0) return null;

  const x0 = tau > 0 ? cmnd[tau - 1] : cmnd[tau];
  const x1 = cmnd[tau];
  const x2 = tau < maxTau ? cmnd[tau + 1] : cmnd[tau];
  const denom = 2 * x1 - x2 - x0;
  const better = denom !== 0 ? tau + (x2 - x0) / (2 * denom) : tau;
  if (!Number.isFinite(better) || better <= 0) return null;
  const freq = sampleRate / better;
  if (freq < minFreq || freq > maxFreq) return null;
  const confidence = 1 - x1;
  return {
    freq,
    midi: 69 + 12 * Math.log2(freq / 440),
    confidence,
  };
}
