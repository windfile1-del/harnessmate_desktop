export type NotificationSoundKind = 'completed' | 'approval';

const SAMPLE_RATE = 44_100;

interface ToneSpec {
  startSec: number;
  durationSec: number;
  freqHz: number;
  gain: number;
  attackSec?: number;
  decayRate?: number;
  harmonics?: ReadonlyArray<readonly [ratio: number, amp: number, decayMult?: number]>;
}

const COMPLETED_SCORE: readonly ToneSpec[] = [
  // Calm rising glass-marimba fifth + airy octave resolve (E5 -> B5 -> E6)
  {
    startSec: 0.0,
    durationSec: 0.62,
    freqHz: 659.25,
    gain: 0.42,
    attackSec: 0.008,
    decayRate: 5.4,
    harmonics: [
      [2, 0.18, 1.5],
      [3, 0.055, 2.2],
    ],
  },
  {
    startSec: 0.13,
    durationSec: 0.72,
    freqHz: 987.77,
    gain: 0.36,
    attackSec: 0.007,
    decayRate: 4.8,
    harmonics: [
      [2, 0.14, 1.6],
      [3, 0.04, 2.4],
    ],
  },
  {
    startSec: 0.25,
    durationSec: 0.74,
    freqHz: 1318.51,
    gain: 0.24,
    attackSec: 0.012,
    decayRate: 4.1,
    harmonics: [[2, 0.09, 1.9]],
  },
];

const APPROVAL_SCORE: readonly ToneSpec[] = [
  // Distinct warm mid-range two-step bell dyad + soft echo (F4+C5 -> A4+E5)
  {
    startSec: 0.0,
    durationSec: 0.36,
    freqHz: 349.23,
    gain: 0.34,
    attackSec: 0.006,
    decayRate: 7.2,
    harmonics: [
      [2, 0.2, 1.6],
      [3, 0.06, 2.3],
    ],
  },
  {
    startSec: 0.0,
    durationSec: 0.34,
    freqHz: 523.25,
    gain: 0.26,
    attackSec: 0.006,
    decayRate: 7.6,
    harmonics: [[2, 0.12, 1.8]],
  },
  {
    startSec: 0.19,
    durationSec: 0.44,
    freqHz: 440.0,
    gain: 0.36,
    attackSec: 0.006,
    decayRate: 6.2,
    harmonics: [
      [2, 0.18, 1.6],
      [3, 0.05, 2.4],
    ],
  },
  {
    startSec: 0.19,
    durationSec: 0.44,
    freqHz: 659.25,
    gain: 0.27,
    attackSec: 0.006,
    decayRate: 6.4,
    harmonics: [[2, 0.1, 2.0]],
  },
  {
    startSec: 0.41,
    durationSec: 0.46,
    freqHz: 523.25,
    gain: 0.16,
    attackSec: 0.01,
    decayRate: 5.5,
    harmonics: [[2, 0.08, 2.0]],
  },
];

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Pure deterministic RIFF/WAVE 16-bit mono PCM synthesizer for HarnessMate
 * notification chimes. Runs offline with zero external audio assets.
 */
export function synthesizeNotificationWav(
  kind: NotificationSoundKind,
  sampleRate = SAMPLE_RATE,
): Uint8Array {
  const score = kind === 'approval' ? APPROVAL_SCORE : COMPLETED_SCORE;
  const durationSec = kind === 'approval' ? 0.92 : 1.02;
  const numSamples = Math.max(1, Math.floor(durationSec * sampleRate));
  const samples = new Float32Array(numSamples);

  for (const tone of score) {
    const startIdx = Math.max(0, Math.floor(tone.startSec * sampleRate));
    const endIdx = Math.min(numSamples, startIdx + Math.floor(tone.durationSec * sampleRate));
    const attackSec = tone.attackSec ?? 0.008;
    const decayRate = tone.decayRate ?? 5.5;
    const fadeOutSec = 0.025;
    for (let i = startIdx; i < endIdx; i += 1) {
      const t = (i - startIdx) / sampleRate;
      const remain = tone.durationSec - t;
      const attackEnv = t < attackSec ? t / attackSec : 1;
      const tailEnv = remain < fadeOutSec ? Math.max(0, remain / fadeOutSec) : 1;
      const baseEnv = Math.exp(-decayRate * t);
      let sample = Math.sin(2 * Math.PI * tone.freqHz * t) * baseEnv;
      if (tone.harmonics) {
        for (const [ratio, amp, decayMult] of tone.harmonics) {
          const hEnv = Math.exp(-decayRate * (decayMult ?? 1.5) * t);
          sample += Math.sin(2 * Math.PI * tone.freqHz * ratio * t) * hEnv * amp;
        }
      }
      samples[i] = (samples[i] ?? 0) + sample * tone.gain * attackEnv * tailEnv;
    }
  }

  // Gentle saturation + normalize to peak ~0.78 (-2.2 dBFS) so chimes are crisp, never harsh
  let peak = 0;
  for (let i = 0; i < numSamples; i += 1) {
    const v = Math.tanh((samples[i] ?? 0) * 1.15);
    samples[i] = v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
  }
  const scale = peak > 0 ? Math.min(1.6, 0.78 / peak) : 1;

  const dataByteLen = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLen);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLen, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLen, true);

  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, (samples[i] ?? 0) * scale));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Uint8Array(buffer);
}

const wavUrlCache = new Map<NotificationSoundKind, string>();

function getWavUrl(kind: NotificationSoundKind): string | null {
  const existing = wavUrlCache.get(kind);
  if (existing) return existing;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob === 'undefined') {
    return null;
  }
  const bytes = synthesizeNotificationWav(kind);
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: 'audio/wav',
  });
  const url = URL.createObjectURL(blob);
  wavUrlCache.set(kind, url);
  return url;
}

export async function playNotificationSound(kind: NotificationSoundKind, volume = 0.7): Promise<boolean> {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return false;
  const clampedVol = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.7));
  if (clampedVol <= 0.001) return false;
  const url = getWavUrl(kind);
  if (!url) return false;
  try {
    const audio = new Audio(url);
    audio.volume = clampedVol;
    audio.preload = 'auto';
    await audio.play();
    return true;
  } catch {
    return false;
  }
}
