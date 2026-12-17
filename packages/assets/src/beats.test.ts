import { describe, expect, it } from 'vitest'
import { BEATS_SAMPLE_RATE, detectBeats, validBeats } from './beats'

/** Deterministic pseudo-random noise so every run analyzes the same samples */
function noise(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32 * 2 - 1
  }
}

/** A click track: a short decaying noise burst every intervalMs, optionally over a quiet steady tone */
function clicks(intervalMs: number, durationMs: number, opts: { offsetMs?: number; bed?: number } = {}) {
  const samples = new Int16Array(Math.round(durationMs * BEATS_SAMPLE_RATE / 1000))
  const random = noise(7)
  for (let i = 0; i < samples.length; i++) {
    const ms = i * 1000 / BEATS_SAMPLE_RATE - (opts.offsetMs ?? 0)
    const local = ms >= 0 ? ms % intervalMs : Infinity
    const burst = local < 30 ? Math.exp(-local / 6) * random() * 0.8 : 0
    const bed = (opts.bed ?? 0) * Math.sin(2 * Math.PI * 220 * i / BEATS_SAMPLE_RATE)
    samples[i] = Math.round((burst + bed) * 32767)
  }
  return samples
}

describe('Beat detection over 8 kHz PCM', () => {
  it('finds 120 BPM and every click of a click track within 20 ms', () => {
    const result = detectBeats(clicks(500, 10_000, { offsetMs: 120 }))
    expect(result.bpm).toBeGreaterThan(118)
    expect(result.bpm).toBeLessThan(122)
    expect(result.confidence).toBeGreaterThan(0.3)
    expect(result.durationMs).toBe(10_000)
    expect(result.beatsMs.length).toBeGreaterThanOrEqual(18)
    for (const beat of result.beatsMs) {
      const offset = (beat - 120) % 500
      expect(Math.min(offset, 500 - offset)).toBeLessThanOrEqual(20)
    }
    expect(validBeats(result)).toBe(true)
  })

  it('does not jump an octave for 90 BPM over a steady tone', () => {
    const result = detectBeats(clicks(60_000 / 90, 12_000, { bed: 0.05 }))
    expect(result.bpm).toBeGreaterThan(88)
    expect(result.bpm).toBeLessThan(92)
  })

  it('is deterministic', () => {
    const samples = clicks(400, 8000, { offsetMs: 33 })
    expect(detectBeats(samples)).toEqual(detectBeats(samples))
  })

  it('answers silence, a 200 ms clip and a steady tone with no beats, never NaN', () => {
    for (const samples of [new Int16Array(BEATS_SAMPLE_RATE * 5), clicks(500, 200), new Int16Array(0)]) {
      const result = detectBeats(samples)
      expect(result.beatsMs).toEqual([])
      expect(result.bpm).toBeUndefined()
      expect(Number.isNaN(result.durationMs)).toBe(false)
      expect(validBeats(result)).toBe(true)
    }
    const tone = Int16Array.from({ length: BEATS_SAMPLE_RATE * 6 }, (_, i) => Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * 440 * i / BEATS_SAMPLE_RATE)))
    expect(detectBeats(tone)).toEqual({ durationMs: 6000, beatsMs: [] })
  })

  it('drops beats in a silent tail instead of running the grid on', () => {
    const music = clicks(500, 6000)
    const samples = new Int16Array(BEATS_SAMPLE_RATE * 10)
    samples.set(music)
    const result = detectBeats(samples)
    expect(result.bpm).toBeGreaterThan(118)
    expect(result.beatsMs.at(-1)).toBeLessThanOrEqual(6000)
  })

  it('rejects malformed cached results', () => {
    expect(validBeats({ durationMs: 1000, beatsMs: [500, 400] })).toBe(false)
    expect(validBeats({ durationMs: 1000, beatsMs: [1500] })).toBe(false)
    expect(validBeats({ durationMs: 1000, beatsMs: [], bpm: Number.NaN })).toBe(false)
    expect(validBeats({ durationMs: 1000, beatsMs: [], confidence: 2 })).toBe(false)
  })
})
