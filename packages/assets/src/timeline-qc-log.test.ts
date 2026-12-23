import { describe, expect, it } from 'vitest'
import { createQcLogParser } from './timeline-qc-log'

function feed(durationMs: number, lines: readonly string[]) {
  const parser = createQcLogParser(durationMs)
  for (const line of lines) parser.line(line)
  return parser.finish()
}

function r128Blocks(count: number, shortTermForBlock: (block: number) => number | string): string[] {
  const lines: string[] = []
  for (let block = 1; block <= count; block += 1) {
    lines.push(`[Parsed_ametadata_2 @ 0x1] frame:${block - 1} pts:${(block - 1) * 4800}`)
    lines.push(`[Parsed_ametadata_2 @ 0x1] lavfi.r128.M=-21.100`)
    lines.push(`[Parsed_ametadata_2 @ 0x1] lavfi.r128.S=${shortTermForBlock(block)}`)
  }
  return lines
}

describe('createQcLogParser', () => {
  it('Q1: parses black, closed and EOF-open freeze, and full ebur128 summary', () => {
    const result = feed(7000, [
      '[blackdetect @ 0x1] black_start:0 black_end:1 black_duration:1',
      '[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 0',
      '[freezedetect @ 0x2] lavfi.freezedetect.freeze_duration: 1',
      '[freezedetect @ 0x2] lavfi.freezedetect.freeze_end: 1',
      // FFmpeg 9.0.2 omits freeze_end when a freeze lasts until EOF
      '[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 5',
      // Per-frame ebur128 progress lines before Summary must be ignored
      '[Parsed_ebur128_1 @ 0x3] t: 0.5   TARGET:-23 LUFS  M:-12.0 S:-12.0  I: -12.0 LUFS  LRA: 5.0 LU  TPK: -1.0 dBFS',
      ...r128Blocks(70, block => (block < 30 ? -10.0 : block === 45 ? -21.0 : -21.2)),
      '[Parsed_ebur128_1 @ 0x3] Summary:',
      '',
      '  Integrated loudness:',
      '    I:         -21.1 LUFS',
      '    Threshold: -31.1 LUFS',
      '',
      '  Loudness range:',
      '    LRA:         0.0 LU',
      '    Threshold: -41.1 LUFS',
      '    LRA low:   -21.1 LUFS',
      '    LRA high:  -21.1 LUFS',
      '',
      '  True peak:',
      '    Peak:      -13.9 dBFS',
    ])

    expect(result).toEqual({
      sawSummary: true,
      sawPeak: true,
      integratedLufs: -21.1,
      loudnessRangeLu: 0,
      maxShortTermLufs: -21.0,
      truePeakDbtp: -13.9,
      black: [{ startMs: 0, endMs: 1000 }],
      frozen: [
        { startMs: 0, endMs: 1000 },
        { startMs: 5000, endMs: 7000 },
      ],
    })
  })

  it('Q2: treats silence (I: -70.0, Peak: -inf) as null measurements with sawSummary and sawPeak true', () => {
    const result = feed(2000, [
      ...r128Blocks(20, () => -120.691),
      '[Parsed_ebur128_1 @ 0x3] Summary:',
      '  Integrated loudness:',
      '    I:         -70.0 LUFS',
      '  Loudness range:',
      '    LRA:         0.0 LU',
      '  True peak:',
      '    Peak:       -inf dBFS',
    ])

    expect(result).toEqual({
      sawSummary: true,
      sawPeak: true,
      integratedLufs: null,
      loudnessRangeLu: null,
      maxShortTermLufs: null,
      truePeakDbtp: null,
      black: [],
      frozen: [],
    })
  })

  it('Q3: returns null maxShortTermLufs for a 1 s tone shorter than the 3 s window', () => {
    const result = feed(1000, [
      ...r128Blocks(10, () => -20.5),
      '[Parsed_ebur128_1 @ 0x3] Summary:',
      '    I:         -20.5 LUFS',
      '    LRA:         0.0 LU',
      '    Peak:      -13.5 dBFS',
    ])

    expect(result.maxShortTermLufs).toBeNull()
    expect(result.integratedLufs).toBe(-20.5)
    expect(result.loudnessRangeLu).toBe(0)
    expect(result.truePeakDbtp).toBe(-13.5)
  })

  it('starts reading short-term loudness at exactly block 30 (3000 ms) and requires S > -70', () => {
    const atBoundary = feed(3000, [
      ...r128Blocks(30, block => (block === 29 ? -5.0 : block === 30 ? -24.3 : -70.0)),
    ])
    expect(atBoundary.maxShortTermLufs).toBe(-24.3)

    const atFloorOnly = feed(4000, [
      ...r128Blocks(40, () => -70.0),
    ])
    expect(atFloorOnly.maxShortTermLufs).toBeNull()
  })

  it('reports sawPeak false when summary omits True peak', () => {
    const result = feed(5000, [
      '[Parsed_ebur128_1 @ 0x3] Summary:',
      '    I:         -18.2 LUFS',
      '    LRA:         3.4 LU',
    ])

    expect(result.sawSummary).toBe(true)
    expect(result.sawPeak).toBe(false)
    expect(result.integratedLufs).toBe(-18.2)
    expect(result.loudnessRangeLu).toBe(3.4)
    expect(result.truePeakDbtp).toBeNull()
  })

  it('clamps spans to [0, durationMs], rounds seconds to ms, drops empty spans, and is idempotent on finish()', () => {
    const parser = createQcLogParser(5000)
    parser.line('[blackdetect @ 0x1] black_start:-0.01 black_end:0.2504 black_duration:0.26')
    parser.line('[blackdetect @ 0x1] black_start:1.0 black_end:1.0004 black_duration:0.0004')
    parser.line('[blackdetect @ 0x1] black_start:4.8 black_end:5.4 black_duration:0.6')
    // Stray freeze_end without freeze_start is ignored
    parser.line('[freezedetect @ 0x2] lavfi.freezedetect.freeze_end: 0.5')
    // Open freeze starting right at durationMs produces an empty span and is dropped
    parser.line('[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 5.0')

    const first = parser.finish()
    const second = parser.finish()

    expect(first).toEqual(second)
    expect(first.black).toEqual([
      { startMs: 0, endMs: 250 },
      { startMs: 4800, endMs: 5000 },
    ])
    expect(first.frozen).toEqual([])
  })

  it('handles CRLF line endings and normalizes negative zero', () => {
    const result = feed(3000, [
      '[Parsed_ebur128_1 @ 0x3] Summary:\r',
      '    I:         -16.0 LUFS\r',
      '    LRA:        -0.0 LU\r',
      '    Peak:       -0.0 dBFS\r',
    ])

    expect(result.sawSummary).toBe(true)
    expect(result.sawPeak).toBe(true)
    expect(Object.is(result.loudnessRangeLu, 0)).toBe(true)
    expect(Object.is(result.truePeakDbtp, 0)).toBe(true)
  })
})
