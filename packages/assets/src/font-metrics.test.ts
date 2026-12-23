import { describe, expect, it } from 'vitest'
import { readFontMetrics } from './font-metrics'

const u16 = (...values: number[]) => { const b = Buffer.alloc(values.length * 2); values.forEach((v, i) => b.writeUInt16BE(v & 0xffff, i * 2)); return b }
const u32 = (...values: number[]) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b }

// 'A'-'C' by delta to glyphs 1-3, U+4E00-4E01 through the glyph array to 3 and 0 (unmapped), then the closing segment
const format4 = Buffer.concat([u16(4, 0, 0, 6, 0, 0, 0), u16(0x43, 0x4e01, 0xffff), u16(0), u16(0x41, 0x4e00, 0xffff), u16(1 - 0x41, 0, 1), u16(0, 4, 0), u16(3, 0)])
const format12 = Buffer.concat([u16(12, 0), u32(40, 0, 2), u32(0x41, 0x42, 1), u32(0x1f600, 0x1f600, 3)])

function font(opts: { win?: [number, number]; hhea?: [number, number]; subtables?: [platform: number, encoding: number, table: Buffer][]; without?: string } = {}) {
  const [winAscent, winDescent] = opts.win ?? [1100, 300]
  const subtables = opts.subtables ?? [[3, 1, format4]]
  let at = 4 + subtables.length * 8
  const cmap = Buffer.concat([u16(0, subtables.length), ...subtables.map(([platform, encoding, table]) => {
    const record = Buffer.concat([u16(platform, encoding), u32(at)])
    at += table.length
    return record
  }), ...subtables.map(([, , table]) => table)])
  const head = Buffer.alloc(54); head.writeUInt16BE(1000, 18)
  const hhea = Buffer.alloc(36); hhea.writeInt16BE(opts.hhea?.[0] ?? 900, 4); hhea.writeInt16BE(opts.hhea?.[1] ?? -100, 6); hhea.writeUInt16BE(3, 34)
  const os2 = Buffer.alloc(78); os2.writeUInt16BE(winAscent, 74); os2.writeUInt16BE(winDescent, 76)
  // Glyphs 0-2 have records; glyph 3 repeats the last advance
  const hmtx = u16(500, 0, 600, 0, 1000, 0, 0)
  const tables = Object.entries({ 'OS/2': os2, cmap, head, hhea, hmtx }).filter(([tag]) => tag !== opts.without)
  let offset = 12 + tables.length * 16
  const records = tables.map(([tag, table]) => {
    const record = Buffer.concat([Buffer.from(tag, 'latin1'), u32(0, offset, table.length)])
    offset += table.length
    return record
  })
  return Buffer.concat([u32(0x00010000), u16(tables.length, 0, 0, 0), ...records, ...tables.map(([, table]) => table)])
}

describe('font metrics for caption measuring', () => {
  it('scales by the Windows line box, as libass does, and falls back to hhea', () => {
    expect(readFontMetrics(font())!.emPerSize).toBeCloseTo(1000 / 1400)
    expect(readFontMetrics(font({ win: [0, 0] }))!.emPerSize).toBe(1)
    expect(readFontMetrics(font({ without: 'OS/2' }))!.emPerSize).toBe(1)
    expect(readFontMetrics(font({ win: [0, 0], hhea: [0, 0] }))).toBeNull()
  })

  it('reads cmap format 4, by delta and through the glyph array', () => {
    const metrics = readFontMetrics(font())!
    expect([0x41, 0x42, 0x43, 0x4e00].map(metrics.advance)).toEqual([0.6, 1, 1, 1])
    // Unmapped is null, never a guessed width
    expect([0x40, 0x44, 0x4e01, 0xffff, 0x1f600].map(metrics.advance)).toEqual([null, null, null, null, null])
  })

  it('prefers format 12, which reaches past the first plane', () => {
    const metrics = readFontMetrics(font({ subtables: [[3, 1, format4], [3, 10, format12]] }))!
    expect([0x41, 0x42, 0x1f600].map(metrics.advance)).toEqual([0.6, 1, 1])
    expect([0x43, 0x1f601].map(metrics.advance)).toEqual([null, null])
  })

  it('returns null for anything unreadable instead of throwing', () => {
    const bytes = font()
    for (const tag of ['head', 'hhea', 'hmtx', 'cmap']) expect(readFontMetrics(font({ without: tag }))).toBeNull()
    expect(readFontMetrics(font({ subtables: [[1, 0, format4]] }))).toBeNull()
    expect(readFontMetrics(Buffer.from('not a font'))).toBeNull()
    for (let length = 0; length < bytes.length; length++) expect(() => readFontMetrics(bytes.subarray(0, length))?.advance(0x41)).not.toThrow()
  })
})
