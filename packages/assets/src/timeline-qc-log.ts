import type { QcSpan } from '@vis/protocol'

export type QcLogResult = {
  sawSummary: boolean
  sawPeak: boolean
  integratedLufs: number | null
  loudnessRangeLu: number | null
  maxShortTermLufs: number | null
  truePeakDbtp: number | null
  black: QcSpan[]
  frozen: QcSpan[]
}

const NUMBER = '([+-]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)'
const BLACK_RE = new RegExp(`\\bblack_start:${NUMBER}\\b.*\\bblack_end:${NUMBER}\\b`)
const FREEZE_START_RE = new RegExp(`\\bfreeze_start:\\s*${NUMBER}`)
const FREEZE_END_RE = new RegExp(`\\bfreeze_end:\\s*${NUMBER}`)
const R128_M_RE = /\blavfi\.r128\.M\s*=/
const R128_S_RE = /\blavfi\.r128\.S\s*=\s*([+-]?\d+(?:\.\d+)?)/
const SUMMARY_RE = /\bSummary:\s*$/
const SUMMARY_I_RE = /(?:^|\s)I:\s*([+-]?\d+(?:\.\d+)?|-inf|inf)\s*LUFS\b/i
const SUMMARY_LRA_RE = /(?:^|\s)LRA:\s*([+-]?\d+(?:\.\d+)?|-inf|inf)\s*LU\b/i
const SUMMARY_PEAK_RE = /(?:^|\s)Peak:\s*([+-]?\d+(?:\.\d+)?|-inf|inf)\s*dB(?:FS|TP)\b/i

const R128_BLOCK_MS = 100
// Short-term loudness uses a 3 s sliding window; earlier blocks are still filling it.
const R128_SHORT_TERM_START_MS = 3000
const R128_SILENCE_FLOOR_LUFS = -70

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function parseSummaryNumber(raw: string): number | null {
  if (/^[+-]?inf$/i.test(raw)) return null
  const value = Number(raw)
  return Number.isFinite(value) ? normalizeZero(value) : null
}

/**
 * Incremental parser for FFmpeg blackdetect, freezedetect and ebur128+ametadata stderr lines.
 * Clamps spans to [0, durationMs] and closes an unended freeze at durationMs (FFmpeg 9.0.2
 * omits freeze_end when a freeze runs to EOF).
 */
export function createQcLogParser(durationMs: number): { line(text: string): void; finish(): QcLogResult } {
  const maxMs = Math.max(0, Math.round(durationMs))
  const toMs = (seconds: number): number => Math.max(0, Math.min(maxMs, Math.round(seconds * 1000)))

  const black: QcSpan[] = []
  const frozen: QcSpan[] = []
  let openFreezeStartMs: number | null = null

  let r128Blocks = 0
  let maxShortTermLufs: number | null = null

  let inSummary = false
  let sawSummary = false
  let sawPeak = false
  let rawIntegratedLufs: number | null = null
  let rawLoudnessRangeLu: number | null = null
  let truePeakDbtp: number | null = null

  const line = (text: string): void => {
    const blackMatch = BLACK_RE.exec(text)
    if (blackMatch) {
      const startMs = toMs(Number(blackMatch[1]))
      const endMs = toMs(Number(blackMatch[2]))
      if (endMs > startMs) black.push({ startMs, endMs })
    }

    const freezeStartMatch = FREEZE_START_RE.exec(text)
    if (freezeStartMatch) {
      openFreezeStartMs = toMs(Number(freezeStartMatch[1]))
    }

    const freezeEndMatch = FREEZE_END_RE.exec(text)
    if (freezeEndMatch && openFreezeStartMs !== null) {
      const endMs = toMs(Number(freezeEndMatch[1]))
      if (endMs > openFreezeStartMs) frozen.push({ startMs: openFreezeStartMs, endMs })
      openFreezeStartMs = null
    }

    if (R128_M_RE.test(text)) {
      r128Blocks += 1
    }

    const shortTermMatch = R128_S_RE.exec(text)
    if (shortTermMatch && r128Blocks * R128_BLOCK_MS >= R128_SHORT_TERM_START_MS) {
      const value = Number(shortTermMatch[1])
      if (Number.isFinite(value) && value > R128_SILENCE_FLOOR_LUFS) {
        const normalized = normalizeZero(value)
        maxShortTermLufs = maxShortTermLufs === null ? normalized : Math.max(maxShortTermLufs, normalized)
      }
    }

    if (SUMMARY_RE.test(text.trimEnd())) {
      inSummary = true
      sawSummary = true
      return
    }

    if (!inSummary) return

    const iMatch = SUMMARY_I_RE.exec(text)
    if (iMatch) rawIntegratedLufs = parseSummaryNumber(iMatch[1]!)

    const lraMatch = SUMMARY_LRA_RE.exec(text)
    if (lraMatch) rawLoudnessRangeLu = parseSummaryNumber(lraMatch[1]!)

    const peakMatch = SUMMARY_PEAK_RE.exec(text)
    if (peakMatch) {
      sawPeak = true
      truePeakDbtp = parseSummaryNumber(peakMatch[1]!)
    }
  }

  const finish = (): QcLogResult => {
    const allFrozen = openFreezeStartMs !== null && maxMs > openFreezeStartMs
      ? [...frozen, { startMs: openFreezeStartMs, endMs: maxMs }]
      : [...frozen]
    const silent = rawIntegratedLufs === null || rawIntegratedLufs <= R128_SILENCE_FLOOR_LUFS
    return {
      sawSummary,
      sawPeak,
      integratedLufs: silent ? null : rawIntegratedLufs,
      loudnessRangeLu: silent ? null : rawLoudnessRangeLu,
      maxShortTermLufs,
      truePeakDbtp,
      black: [...black],
      frozen: allFrozen,
    }
  }

  return { line, finish }
}
