import { MAX_FONT_BYTES } from './font-name'

/**
 * Horizontal metrics of a font as libass draws it. emPerSize is unitsPerEm / (usWinAscent + usWinDescent): like GDI,
 * libass scales a font so that its line box, not its em square, equals the style's font size.
 */
export type FontMetrics = {
  emPerSize: number
  /** Advance width in em; null for a code point the font does not map */
  advance(codePoint: number): number | null
}

/** Read only the SFNT tables that hold metrics; null when any of them is missing or damaged. Never throws. */
export function readFontMetrics(bytes: Uint8Array): FontMetrics | null {
  if (bytes.byteLength > MAX_FONT_BYTES) return null
  // Buffer reads are bounds-checked, so a truncated or hostile table ends in the catch
  try { return parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) } catch { return null }
}

function parse(data: Buffer): FontMetrics | null {
  if (data.readUInt32BE(0) !== 0x00010000 && data.toString('latin1', 0, 4) !== 'OTTO') return null
  const tables = new Map<string, Buffer>()
  for (let i = 0, count = data.readUInt16BE(4); i < count; i++) {
    const at = 12 + i * 16
    const offset = data.readUInt32BE(at + 8)
    const length = data.readUInt32BE(at + 12)
    if (offset + length > data.length) return null
    tables.set(data.toString('latin1', at, at + 4), data.subarray(offset, offset + length))
  }
  const head = tables.get('head')
  const hhea = tables.get('hhea')
  const hmtx = tables.get('hmtx')
  const cmap = tables.get('cmap')
  if (!head || !hhea || !hmtx || !cmap) return null
  const unitsPerEm = head.readUInt16BE(18)
  const os2 = tables.get('OS/2')
  // libass reads both win fields as signed and falls back to hhea when they add up to nothing
  const win = os2 && os2.length >= 78 ? os2.readInt16BE(74) + os2.readInt16BE(76) : 0
  const lineBox = win || hhea.readInt16BE(4) - hhea.readInt16BE(6)
  const widths = hhea.readUInt16BE(34)
  if (!unitsPerEm || lineBox <= 0 || !widths || hmtx.length < widths * 4) return null
  const glyph = glyphLookup(cmap)
  if (!glyph) return null
  return {
    emPerSize: unitsPerEm / lineBox,
    advance(codePoint) {
      try {
        const id = glyph(codePoint)
        // Glyphs past the last full record repeat its advance
        return id ? hmtx.readUInt16BE(Math.min(id, widths - 1) * 4) / unitsPerEm : null
      } catch { return null }
    },
  }
}

type GlyphLookup = (codePoint: number) => number

/** The best Unicode subtable: format 12 covers every plane, format 4 only the first */
function glyphLookup(cmap: Buffer): GlyphLookup | undefined {
  let bmp: Buffer | undefined
  for (let i = 0, count = cmap.readUInt16BE(2); i < count; i++) {
    const at = 4 + i * 8
    const platform = cmap.readUInt16BE(at)
    const encoding = cmap.readUInt16BE(at + 2)
    if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue
    const table = cmap.subarray(cmap.readUInt32BE(at + 4))
    const format = table.readUInt16BE(0)
    if (format === 12) return groups(table)
    if (format === 4) bmp ??= table
  }
  return bmp && segments(bmp)
}

function groups(table: Buffer): GlyphLookup {
  const count = table.readUInt32BE(12)
  return codePoint => {
    let low = 0
    let high = count - 1
    while (low <= high) {
      const middle = (low + high) >> 1
      const at = 16 + middle * 12
      const start = table.readUInt32BE(at)
      if (codePoint < start) high = middle - 1
      else if (codePoint > table.readUInt32BE(at + 4)) low = middle + 1
      else return table.readUInt32BE(at + 8) + codePoint - start
    }
    return 0
  }
}

function segments(table: Buffer): GlyphLookup {
  const doubled = table.readUInt16BE(6)
  const starts = 16 + doubled
  return codePoint => {
    if (codePoint > 0xffff) return 0
    for (let i = 0; i < doubled; i += 2) {
      if (codePoint > table.readUInt16BE(14 + i)) continue
      const start = table.readUInt16BE(starts + i)
      if (codePoint < start) return 0
      const delta = table.readUInt16BE(starts + doubled + i)
      const rangeAt = starts + doubled * 2 + i
      const range = table.readUInt16BE(rangeAt)
      if (!range) return (codePoint + delta) & 0xffff
      // The offset is relative to its own position in the table
      const id = table.readUInt16BE(rangeAt + range + (codePoint - start) * 2)
      return id ? (id + delta) & 0xffff : 0
    }
    return 0
  }
}
