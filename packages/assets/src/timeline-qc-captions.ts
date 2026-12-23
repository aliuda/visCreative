import { TEXT_PRESETS, fontKey, textClipEndMs, visibleTextTracks, type QcCaptionOverflow, type TimelineDoc, type TimelineExportRange } from '@vis/protocol'
import type { FontMetrics } from './font-metrics'

/**
 * Captions drawn larger than the reference area, from the same sizes planCaptions gives libass. Fonts are keyed by
 * fontKey(FontRef). Text whose real metrics are unknown is skipped and makes the result incomplete: a guessed width
 * would report overflows that do not exist. Kerning and complex shaping are not modelled.
 */
export function measureCaptions(doc: TimelineDoc, output: { width: number; height: number }, fonts: ReadonlyMap<string, FontMetrics | null>,
  opts: { range?: TimelineExportRange; safeWidthPct: number }): { items: QcCaptionOverflow[]; complete: boolean } {
  const items: QcCaptionOverflow[] = []
  let complete = true
  const from = opts.range?.startMs ?? 0
  const widthLimit = Math.round(output.width * opts.safeWidthPct / 100)
  for (const track of visibleTextTracks(doc)) for (const clip of track.clips) {
    const start = Math.max(clip.startMs, from)
    const end = Math.min(textClipEndMs(clip), opts.range?.endMs ?? Infinity)
    if (end <= start) continue
    const preset = TEXT_PRESETS[clip.style.preset]
    const font = fonts.get(fontKey(clip.style.font ?? { builtin: preset.font }))
    if (!font) { complete = false; continue }
    const size = (clip.style.sizePct ?? preset.sizePct) * output.height / 100
    const outline = 2 * size * preset.outlineEm
    const at = { trackId: track.id, clipId: clip.id, startMs: start - from, endMs: end - from }
    const lines = clip.text.split('\n')
    lines.forEach((line, lineIndex) => {
      let em = 0
      // libass drops the spaces at both ends of a line
      for (const character of line.replace(/^ +| +$/g, '')) {
        const advance = font.advance(character.codePointAt(0)!)
        if (advance === null) { complete = false; return }
        em += advance
      }
      const sizePx = Math.round(em * size * font.emPerSize + outline)
      if (sizePx > widthLimit) items.push({ ...at, axis: 'width', lineIndex, sizePx, limitPx: widthLimit, beyondFrame: sizePx > output.width })
    })
    const sizePx = Math.round(lines.length * size + outline)
    const middle = (clip.style.position ?? preset.position) === 'middle'
    const limitPx = middle ? output.height : output.height - Math.round(preset.marginPct * output.height / 100)
    // Text grows from its margin, so past this limit it leaves the picture on the other side
    if (sizePx > limitPx) items.push({ ...at, axis: 'height', lineIndex: null, sizePx, limitPx, beyondFrame: true })
  }
  // Stable, so the lines of one caption keep their order
  items.sort((a, b) => a.startMs - b.startMs || (a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0))
  return { items, complete }
}
