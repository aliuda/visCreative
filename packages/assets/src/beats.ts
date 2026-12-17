/**
 * RFC 0024 markers and beats: a deterministic onset and beat tracker over the 8 kHz mono PCM the waveform preview
 * already decodes. No model and no FFT: two energy bands per 10 ms hop (the plain signal and its first difference,
 * which favours clicks and hats over sustained tones), a half-wave rectified log-energy flux as onset strength,
 * autocorrelation with a broad tempo prior for the period, and dynamic programming (Ellis 2007) for the beat times.
 * The same samples always give the same beats, so the result can be cached per immutable asset version.
 */

export const BEATS_SAMPLE_RATE = 8000
/** One analysis frame is 10 ms at 8 kHz */
export const BEATS_HOP = 80
export const BEATS_FPS = BEATS_SAMPLE_RATE / BEATS_HOP
/** Bounded output: 30 minutes at the fastest tempo below is 6000 beats */
export const BEATS_MAX = 10_000
export const BEATS_MIN_BPM = 60
export const BEATS_MAX_BPM = 200
/** Below this much audio there is no tempo to speak of; shorter sources answer with no beats */
const MIN_ANALYSIS_MS = 2000
/** Two hours of frames; longer sources are analyzed over their first two hours */
const MAX_FRAMES = 2 * 60 * 60 * BEATS_FPS
/** Quieter than -50 dBFS RMS in every frame counts as silence */
const SILENCE_RMS = 10 ** (-50 / 20)
/** Below this normalized autocorrelation the onsets have no regular period */
const MIN_CONFIDENCE = 0.1
const ONSET_MARGIN_DB = 1

export type AudioBeats = { durationMs: number; bpm?: number; beatsMs: number[]; confidence?: number }

/** Collects per-frame band energies from normalized samples (-1..1) as they stream in. */
export function createBeatAccumulator() {
  let low = new Float64Array(1024)
  let high = new Float64Array(1024)
  let frames = 0
  let inFrame = 0
  let sumLow = 0
  let sumHigh = 0
  let previous = 0
  let samples = 0
  const grow = () => {
    const nextLow = new Float64Array(low.length * 2)
    const nextHigh = new Float64Array(high.length * 2)
    nextLow.set(low); nextHigh.set(high)
    low = nextLow; high = nextHigh
  }
  return {
    push(value: number) {
      samples++
      if (frames >= MAX_FRAMES) return
      const diff = value - previous
      previous = value
      sumLow += value * value
      sumHigh += diff * diff
      if (++inFrame < BEATS_HOP) return
      if (frames >= low.length) grow()
      low[frames] = sumLow / BEATS_HOP
      high[frames] = sumHigh / BEATS_HOP
      frames++
      inFrame = 0; sumLow = 0; sumHigh = 0
    },
    get samples() { return samples },
    result(): AudioBeats {
      return analyzeBeats(low.subarray(0, frames), high.subarray(0, frames), Math.round(samples / BEATS_SAMPLE_RATE * 1000))
    },
  }
}

/** Beats from 16-bit samples at BEATS_SAMPLE_RATE; tests and callers that already hold PCM use this directly. */
export function detectBeats(samples: ArrayLike<number>, scale = 32768): AudioBeats {
  const accumulator = createBeatAccumulator()
  for (let i = 0; i < samples.length; i++) accumulator.push(samples[i]! / scale)
  return accumulator.result()
}

function onsetStrength(energy: Float64Array, max: number): Float64Array {
  // A floor 60 dB under the loudest frame keeps noise in quiet passages from reading as onsets
  const floor = Math.max(max * 1e-6, 1e-12)
  const out = new Float64Array(energy.length)
  let previous = 10 * Math.log10(Math.max(energy[0] ?? 0, floor))
  for (let i = 1; i < energy.length; i++) {
    const level = 10 * Math.log10(Math.max(energy[i]!, floor))
    out[i] = Math.max(0, level - previous)
    previous = level
  }
  return out
}

/** Pure analysis over frame energies; exported for tests. */
export function analyzeBeats(low: Float64Array, high: Float64Array, durationMs: number): AudioBeats {
  const none: AudioBeats = { durationMs, beatsMs: [] }
  const n = low.length
  if (durationMs < MIN_ANALYSIS_MS || n < MIN_ANALYSIS_MS / 1000 * BEATS_FPS) return none
  let maxLow = 0
  let maxHigh = 0
  for (let i = 0; i < n; i++) { maxLow = Math.max(maxLow, low[i]!); maxHigh = Math.max(maxHigh, high[i]!) }
  if (!(Math.sqrt(maxLow) >= SILENCE_RMS)) return none

  // Onset envelope: both bands' rising log energy, minus a 1 s moving average and a 1 dB margin, half-wave rectified.
  // The margin keeps the ripple of a steady tone (a non-integer number of cycles per frame) from reading as rhythm.
  const a = onsetStrength(low, maxLow)
  const b = onsetStrength(high, maxHigh)
  const raw = new Float64Array(n)
  for (let i = 0; i < n; i++) raw[i] = a[i]! + b[i]!
  const half = BEATS_FPS / 2
  const prefix = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + raw[i]!
  const onset = new Float64Array(n)
  let sum = 0
  let sumSq = 0
  for (let i = 0; i < n; i++) {
    const from = Math.max(0, i - half)
    const to = Math.min(n, i + half + 1)
    const value = Math.max(0, raw[i]! - (prefix[to]! - prefix[from]!) / (to - from) - ONSET_MARGIN_DB)
    onset[i] = value
    sum += value
    sumSq += value * value
  }
  const std = Math.sqrt(Math.max(0, sumSq / n - (sum / n) ** 2))
  if (!(std > 1e-9)) return none
  for (let i = 0; i < n; i++) onset[i] = onset[i]! / std

  // Tempo: autocorrelation over 60–200 BPM, weighted by a one-octave log-Gaussian prior around 120 BPM so a
  // half or double tempo only wins when the music clearly says so
  const minLag = Math.floor(60 * BEATS_FPS / BEATS_MAX_BPM)
  const maxLag = Math.ceil(60 * BEATS_FPS / BEATS_MIN_BPM)
  if (maxLag * 2 >= n) return none
  const ac = (lag: number) => {
    let total = 0
    for (let i = lag; i < n; i++) total += onset[i]! * onset[i - lag]!
    return total / (n - lag)
  }
  const zero = ac(0)
  const values = new Float64Array(maxLag + 2)
  let best = -1
  let bestScore = -Infinity
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    values[lag] = ac(lag)
    if (lag < minLag || lag > maxLag) continue
    const bpm = 60 * BEATS_FPS / lag
    const weight = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2)
    const score = values[lag]! * weight
    if (score > bestScore) { bestScore = score; best = lag }
  }
  const confidence = Math.min(1, Math.max(0, values[best]! / zero))
  if (!(confidence >= MIN_CONFIDENCE)) return none
  // Parabolic refinement gives a fractional period, so long passages do not drift by a frame per beat
  const [l, c, r] = [values[best - 1]!, values[best]!, values[best + 1]!]
  const curvature = l - 2 * c + r
  const period = best + (curvature < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / curvature)) : 0)

  // Beats: each frame's best path through earlier beats about one period back, penalized by log tempo deviation
  const score = new Float64Array(n)
  const back = new Int32Array(n).fill(-1)
  const tightness = 100
  const earliest = Math.round(2 * period)
  const latest = Math.max(1, Math.round(period / 2))
  for (let t = 0; t < n; t++) {
    let bestPrev = -1
    let bestValue = -Infinity
    for (let prev = Math.max(0, t - earliest); prev <= t - latest; prev++) {
      const value = score[prev]! - tightness * Math.log((t - prev) / period) ** 2
      if (value > bestValue) { bestValue = value; bestPrev = prev }
    }
    score[t] = onset[t]! + (bestPrev >= 0 ? bestValue : 0)
    back[t] = bestPrev
  }
  let end = n - 1
  for (let t = Math.max(0, n - Math.round(period)); t < n; t++) if (score[t]! > score[end]!) end = t
  const frames: number[] = []
  for (let t = end; t >= 0; t = back[t]!) frames.push(t)
  frames.reverse()

  // Drop weak beats at either end (fade-ins, silent tails) where the grid runs on without onsets
  const strength = (t: number) => Math.max(...Array.from({ length: 5 }, (_, k) => onset[Math.min(n - 1, Math.max(0, t + k - 2))]!))
  const strengths = frames.map(strength)
  const mean = strengths.reduce((total, value) => total + value, 0) / Math.max(1, strengths.length)
  let first = 0
  let last = frames.length - 1
  while (first <= last && strengths[first]! < mean * 0.3) first++
  while (last >= first && strengths[last]! < mean * 0.3) last--
  const beatsMs: number[] = []
  for (let i = first; i <= last && beatsMs.length < BEATS_MAX; i++) {
    const ms = Math.round(frames[i]! * 1000 / BEATS_FPS)
    if (ms <= durationMs && (!beatsMs.length || ms > beatsMs.at(-1)!)) beatsMs.push(ms)
  }
  if (beatsMs.length < 2) return none
  return { durationMs, bpm: Math.round(60 * BEATS_FPS / period * 10) / 10, beatsMs, confidence: Math.round(confidence * 1000) / 1000 }
}

/** Shape check for a cached result: sorted, bounded, finite. */
export function validBeats(value: AudioBeats): boolean {
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  return finite(value.durationMs) && value.durationMs >= 0 && Array.isArray(value.beatsMs) && value.beatsMs.length <= BEATS_MAX
    && value.beatsMs.every((ms, i) => Number.isInteger(ms) && ms >= 0 && ms <= value.durationMs && (i === 0 || ms > value.beatsMs[i - 1]!))
    && (value.bpm === undefined || (finite(value.bpm) && value.bpm >= BEATS_MIN_BPM - 1 && value.bpm <= BEATS_MAX_BPM + 1))
    && (value.confidence === undefined || (finite(value.confidence) && value.confidence >= 0 && value.confidence <= 1))
}
