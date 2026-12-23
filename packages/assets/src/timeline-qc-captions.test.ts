import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TEXT_PRESETS, TimelineDoc, type TextPreset } from '@vis/protocol'
import { BUILTIN_FONT_FILES } from '../../../resources/fonts/paths'
import { readAssFontFamily } from './font-name'
import { readFontMetrics, type FontMetrics } from './font-metrics'
import { planCaptions } from './timeline-captions'
import { measureCaptions } from './timeline-qc-captions'

const HD = { width: 1920, height: 1080 }
const square: FontMetrics = { emPerSize: 0.7, advance: codePoint => codePoint === 0x2603 ? null : 1 }
const fonts = new Map([['builtin:noto-sans-sc', square]])
const text = (value: string, extra: object = {}, style: object = {}) => ({ id: 'c', startMs: 0, durationMs: 2000, text: value, style: { preset: 'subtitle', ...style }, fadeInMs: 0, fadeOutMs: 0, ...extra })
const doc = (...clips: object[]) => TimelineDoc.parse({ version: 1, tracks: [], textTracks: [{ id: 't', hidden: false, clips }] })
const measure = (value: TimelineDoc, output = HD, opts: Partial<Parameters<typeof measureCaptions>[3]> = {}) => measureCaptions(value, output, fonts, { safeWidthPct: 90, ...opts })

describe('caption overflow', () => {
  it.each([
    [HD, 40, null], [HD, 42, { sizePx: 1756, limitPx: 1728, beyondFrame: false }], [HD, 47, { sizePx: 1964, limitPx: 1728, beyondFrame: true }],
    [{ width: 1080, height: 1920 }, 12, null], [{ width: 1080, height: 1920 }, 13, { sizePx: 978, limitPx: 972, beyondFrame: false }],
  ])('T1/T2: measures lines at %o with %i characters', (output, count, expected) => {
    expect(measure(doc(text('m'.repeat(count))), output)).toEqual({
      items: expected ? [{ trackId: 't', clipId: 'c', startMs: 0, endMs: 2000, axis: 'width', lineIndex: 0, ...expected }] : [], complete: true })
  })

  it('names the line, and ignores spaces at its ends', () => {
    const { items } = measure(doc(text(`short\n${'m'.repeat(42)}`)))
    expect(items.map(item => [item.axis, item.lineIndex])).toEqual([['width', 1]])
    expect(measure(doc(text(`${' '.repeat(10)}${'m'.repeat(40)}   `))).items).toEqual([])
  })

  it('measures the height of the whole caption against its margin', () => {
    // Built past the document's own line limit, which today keeps every valid caption shorter than this
    const lines = (count: number, style: object) => {
      const value = doc(text('m', {}, { sizePct: 20, ...style }))
      value.textTracks![0]!.clips[0]!.text = Array(count).fill('m').join('\n')
      return measure(value).items
    }
    // 216 px a line plus the outline; the subtitle margin leaves 1080 - 76
    expect(lines(4, {})).toEqual([])
    expect(lines(5, {})).toEqual([{ trackId: 't', clipId: 'c', startMs: 0, endMs: 2000, axis: 'height', lineIndex: null, sizePx: 1115, limitPx: 1004, beyondFrame: true }])
    expect(lines(5, { position: 'middle' })[0]).toMatchObject({ axis: 'height', limitPx: 1080 })
  })

  it('uses the exported clock and only captions inside the window', () => {
    const wide = 'm'.repeat(60)
    const value = doc(text(wide, { id: 'before', startMs: 0, durationMs: 1000 }), text(wide, { id: 'cut', startMs: 9000, durationMs: 2000 }), text(wide, { id: 'inside', startMs: 12_000, durationMs: 1000 }))
    expect(measure(value, HD, { range: { startMs: 10_000, endMs: 20_000 } }).items.map(item => [item.clipId, item.startMs, item.endMs])).toEqual([['cut', 0, 1000], ['inside', 2000, 3000]])
  })

  it('skips what it cannot measure and says the result is incomplete', () => {
    const value = doc(text(`${'m'.repeat(60)}\u2603\n${'m'.repeat(42)}`))
    expect(measure(value)).toMatchObject({ items: [{ lineIndex: 1 }], complete: false })
    expect(measureCaptions(value, HD, new Map([['builtin:noto-sans-sc', null]]), { safeWidthPct: 90 })).toEqual({ items: [], complete: false })
    const hidden = doc(text('m'.repeat(60)))
    hidden.textTracks![0]!.hidden = true
    expect(measureCaptions(hidden, HD, new Map(), { safeWidthPct: 90 })).toEqual({ items: [], complete: true })
  })
})

const fontDir = process.env['VIS_FONTS_DIR'] ?? fileURLToPath(new URL('../../../resources/fonts/files/', import.meta.url))
let filters = ''
try { filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { windowsHide: true, encoding: 'utf8' }) } catch { /* no ffmpeg: skipped below */ }
const canRender = / ass /.test(filters) && / bbox /.test(filters)

describe('against real libass', () => {
  for (const preset of Object.keys(TEXT_PRESETS) as TextPreset[]) {
    const id = TEXT_PRESETS[preset].font
    const path = join(fontDir, BUILTIN_FONT_FILES[id])
    it.skipIf(!canRender || !existsSync(path))(`estimates ${id} within 3% of the drawn width`, () => {
      const bytes = readFileSync(path)
      const metrics = readFontMetrics(bytes)
      const dir = mkdtempSync(join(tmpdir(), 'vis-qc-captions-'))
      try {
        for (const line of ['The quick brown fox jumps over it', '第一镜：清晨的海边，渔船慢慢离开港口']) {
          const value = doc(text(line, {}, { preset, sizePct: 7, position: 'middle' }))
          const plan = planCaptions(value, HD, new Map([[`builtin:${id}`, { path, family: readAssFontFamily(bytes) }]]))!
          mkdirSync(join(dir, 'fonts'), { recursive: true })
          writeFileSync(join(dir, 'captions.ass'), plan.ass)
          copyFileSync(path, join(dir, 'fonts', plan.fonts[0]!.name))
          // On mid-gray, so the box includes black outlines as well as light text
          const run = spawnSync('ffmpeg', ['-hide_banner', '-f', 'lavfi', '-i', 'color=0x808080:s=1920x1080:r=5:d=0.4', '-vf', "ass=captions.ass:fontsdir=fonts,format=gray,lutyuv=y='if(lt(abs(val-126),12),0,255)',bbox", '-f', 'null', '-'], { cwd: dir, windowsHide: true, encoding: 'utf8' })
          const drawn = Number(/ w:(\d+)/.exec(run.stderr)?.[1])
          const estimate = measureCaptions(value, HD, new Map([[`builtin:${id}`, metrics]]), { safeWidthPct: 0.1 }).items[0]!.sizePx
          expect(Math.abs(estimate / drawn - 1), `${line}: estimated ${estimate}, drawn ${drawn}`).toBeLessThan(0.03)
        }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    })
  }
})
