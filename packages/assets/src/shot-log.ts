import { SHOT_LIMITS } from '@vis/protocol'

export type ShotBlackSpan = { startMs: number; endMs: number }
export type ShotBlurSample = { atMs: number; value: number }
export type ShotLogResult = {
  cutsMs: number[]
  black: ShotBlackSpan[]
  blur: ShotBlurSample[]
}
export type ShotSpan = { startMs: number; endMs: number; keyframeMs: number }

const NUMBER = '([+-]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)'
const PTS_TIME_RE = new RegExp(`\\bpts_time:${NUMBER}`)
const SCD_TIME_RE = new RegExp(`\\blavfi\\.scd\\.time\\s*[:=]\\s*${NUMBER}`)
const BLACK_SPAN_RE = new RegExp(`\\bblack_start:${NUMBER}\\b.*\\bblack_end:${NUMBER}\\b`)
const BLACK_START_META_RE = new RegExp(`\\blavfi\\.black_start\\s*=\\s*${NUMBER}`)
const BLACK_END_META_RE = new RegExp(`\\blavfi\\.black_end\\s*=\\s*${NUMBER}`)
const BLUR_META_RE = /\blavfi\.blur\s*=\s*([^\s,]+)/

/**
 * Incremental parser for FFmpeg scdet, blurdetect, blackdetect and metadata=mode=print stderr lines.
 * Clamps times to [0, durationMs], deduplicates cuts repeated by scdet and metadata, and ignores nan blur.
 */
export function createShotLogParser(durationMs: number): { line(text: string): void; finish(): ShotLogResult } {
  const maxMs = Math.max(0, Math.round(durationMs))
  const toMs = (seconds: number): number => Math.max(0, Math.min(maxMs, Math.round(seconds * 1000)))

  const cuts = new Set<number>()
  const black: ShotBlackSpan[] = []
  const blur: ShotBlurSample[] = []
  let currentAtMs: number | null = null
  let openBlackStartMs: number | null = null

  const line = (text: string): void => {
    const ptsMatch = PTS_TIME_RE.exec(text)
    if (ptsMatch) {
      const seconds = Number(ptsMatch[1])
      if (Number.isFinite(seconds)) currentAtMs = toMs(seconds)
    }

    const scdMatch = SCD_TIME_RE.exec(text)
    if (scdMatch) {
      const seconds = Number(scdMatch[1])
      if (Number.isFinite(seconds)) cuts.add(toMs(seconds))
    }

    const blackSpanMatch = BLACK_SPAN_RE.exec(text)
    if (blackSpanMatch) {
      const startMs = toMs(Number(blackSpanMatch[1]))
      const endMs = toMs(Number(blackSpanMatch[2]))
      if (endMs > startMs) black.push({ startMs, endMs })
      openBlackStartMs = null
    } else {
      const blackStartMatch = BLACK_START_META_RE.exec(text)
      if (blackStartMatch) {
        const seconds = Number(blackStartMatch[1])
        if (Number.isFinite(seconds)) openBlackStartMs = toMs(seconds)
      }
      const blackEndMatch = BLACK_END_META_RE.exec(text)
      if (blackEndMatch && openBlackStartMs !== null) {
        const endMs = toMs(Number(blackEndMatch[1]))
        if (endMs > openBlackStartMs && !black.some(span => span.startMs === openBlackStartMs && span.endMs === endMs)) {
          black.push({ startMs: openBlackStartMs, endMs })
        }
        openBlackStartMs = null
      }
    }

    const blurMatch = BLUR_META_RE.exec(text)
    if (blurMatch && currentAtMs !== null) {
      const value = Number(blurMatch[1])
      if (Number.isFinite(value) && value >= 0) {
        blur.push({ atMs: currentAtMs, value: value === 0 ? 0 : value })
      }
    }
  }

  const finish = (): ShotLogResult => {
    const allBlack = openBlackStartMs !== null && maxMs > openBlackStartMs
      ? [...black, { startMs: openBlackStartMs, endMs: maxMs }]
      : [...black]
    return {
      cutsMs: [...cuts].sort((a, b) => a - b),
      black: mergeSpans(allBlack),
      blur: [...blur],
    }
  }

  return { line, finish }
}

/** Split [0, durationMs] into contiguous shots, dropping cuts closer than minShotMs to the previous boundary or end. */
export function cutsToShotSpans(
  durationMs: number,
  cutsMs: readonly number[],
  minShotMs: number = SHOT_LIMITS.minShotMs,
  maxShots: number = SHOT_LIMITS.shots,
): { spans: ShotSpan[]; truncated: boolean } {
  const maxMs = Math.max(0, Math.round(durationMs))
  if (maxMs === 0) return { spans: [], truncated: false }

  const sorted = [...cutsMs]
    .filter(Number.isFinite)
    .map(cut => Math.round(cut))
    .sort((a, b) => a - b)

  const boundaries = [0]
  let last = 0
  for (const cut of sorted) {
    if (cut - last < minShotMs) continue
    if (maxMs - cut < minShotMs) continue
    boundaries.push(cut)
    last = cut
  }

  let truncated = false
  if (boundaries.length > maxShots) {
    boundaries.length = maxShots
    truncated = true
  }
  boundaries.push(maxMs)

  const spans: ShotSpan[] = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startMs = boundaries[i]!
    const endMs = boundaries[i + 1]!
    spans.push({ startMs, endMs, keyframeMs: Math.floor((startMs + endMs) / 2) })
  }
  return { spans, truncated }
}

/** Total overlap in ms between merged black spans and [startMs, endMs]. */
export function blackOverlapMs(spans: readonly ShotBlackSpan[], startMs: number, endMs: number): number {
  let total = 0
  for (const span of spans) {
    if (span.endMs <= startMs) continue
    if (span.startMs >= endMs) break
    total += Math.min(endMs, span.endMs) - Math.max(startMs, span.startMs)
  }
  return Math.min(endMs - startMs, total)
}

/** Median blur over samples in [startMs, endMs) (inclusive of endMs on the last shot), or null when empty. */
export function medianBlur(samples: readonly ShotBlurSample[], startMs: number, endMs: number, includeEnd = false): number | null {
  const values: number[] = []
  for (const sample of samples) {
    if (sample.atMs >= startMs && (sample.atMs < endMs || (includeEnd && sample.atMs === endMs))) {
      values.push(sample.value)
    }
  }
  if (values.length === 0) return null
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2
}

function mergeSpans(spans: readonly ShotBlackSpan[]): ShotBlackSpan[] {
  if (spans.length <= 1) return [...spans]
  const sorted = [...spans].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const merged: ShotBlackSpan[] = [sorted[0]!]
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (curr.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, curr.endMs)
    } else {
      merged.push({ ...curr })
    }
  }
  return merged
}
