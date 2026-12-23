import { describe, expect, it } from 'vitest'
import { blackOverlapMs, createShotLogParser, cutsToShotSpans, medianBlur } from './shot-log'
import { shotLogVector, shotSpanVectors } from './shot-vectors'

describe('createShotLogParser', () => {
  it('matches shotLogVector', () => {
    const parser = createShotLogParser(shotLogVector.durationMs)
    for (const line of shotLogVector.lines) parser.line(line)
    expect(parser.finish()).toEqual(shotLogVector.expected)
  })

  it('closes an unended black interval at durationMs and merges overlapping spans', () => {
    const parser = createShotLogParser(5000)
    parser.line('[Parsed_blackdetect_4 @ 0x1] black_start:0.5 black_end:1.5 black_duration:1')
    parser.line('[Parsed_blackdetect_4 @ 0x1] black_start:1.2 black_end:2.0 black_duration:0.8')
    parser.line('[Parsed_metadata_5 @ 0x1] lavfi.black_start=4')
    expect(parser.finish().black).toEqual([
      { startMs: 500, endMs: 2000 },
      { startMs: 4000, endMs: 5000 },
    ])
  })
})

describe('cutsToShotSpans', () => {
  for (const vector of shotSpanVectors) {
    it(vector.name, () => {
      const { spans, truncated } = cutsToShotSpans(vector.durationMs, vector.cutsMs)
      expect(truncated).toBe(false)
      expect(spans.map(span => [span.startMs, span.endMs, span.keyframeMs])).toEqual(vector.expected)
    })
  }

  it('truncates when cuts exceed maxShots and runs the last shot to the end', () => {
    const cuts = [500, 1000, 1500, 2000, 2500]
    const { spans, truncated } = cutsToShotSpans(3000, cuts, 200, 3)
    expect(truncated).toBe(true)
    expect(spans).toEqual([
      { startMs: 0, endMs: 500, keyframeMs: 250 },
      { startMs: 500, endMs: 1000, keyframeMs: 750 },
      { startMs: 1000, endMs: 3000, keyframeMs: 2000 },
    ])
  })
})

describe('shot metric aggregation', () => {
  it('computes black overlap within a shot', () => {
    const spans = [{ startMs: 1000, endMs: 2500 }, { startMs: 3000, endMs: 4000 }]
    expect(blackOverlapMs(spans, 0, 1000)).toBe(0)
    expect(blackOverlapMs(spans, 1500, 3500)).toBe(1500)
  })

  it('computes median blur and ignores empty shots', () => {
    const samples = [
      { atMs: 0, value: 4 },
      { atMs: 500, value: 10 },
      { atMs: 1000, value: 6 },
      { atMs: 2000, value: 20 },
    ]
    expect(medianBlur(samples, 0, 2000)).toBe(6)
    expect(medianBlur(samples, 0, 1000)).toBe(7)
    expect(medianBlur(samples, 2000, 3000)).toBe(20)
    expect(medianBlur(samples, 2500, 3000)).toBeNull()
    expect(medianBlur([{ atMs: 3000, value: 8 }], 2000, 3000, true)).toBe(8)
  })
})
