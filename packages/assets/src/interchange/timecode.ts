import type { Rational } from '../frame-grid'

// RFC 0058 1.4: start timecode of a source, from the tags ffprobe already prints. Pure.

export type TimecodeIssue = 'timecode_negative' | 'timecode_malformed' | 'timecode_drop_frame_mismatch'
export type ParsedTimecode = { frames: number; dropFrame: boolean; issue?: TimecodeIssue }

const GRAMMAR = /^(\d{2}):(\d{2}):(\d{2})([:;.,])(\d{2,3})$/

/** Frames dropped per minute in drop-frame labels; only the two NTSC rates have them */
function dropPerMinute(rate: Rational): number {
  if (rate.num === 30000 && rate.den === 1001) return 2
  if (rate.num === 60000 && rate.den === 1001) return 4
  return 0
}

/**
 * Frames from 00:00:00:00 at the timecode base (24 for 23.976, 30 for 29.97). As in ffmpeg's
 * av_timecode_init_from_string, the separator before the frames decides the label: `:` is non-drop, `;` `.` `,` drop.
 * Problems fall back to zero with the reason, never throw.
 */
export function parseTimecode(raw: string, rate: Rational): ParsedTimecode {
  const text = raw.trim()
  if (text.startsWith('-')) return { frames: 0, dropFrame: false, issue: 'timecode_negative' }
  const match = GRAMMAR.exec(text)
  if (!match) return { frames: 0, dropFrame: false, issue: 'timecode_malformed' }
  const [hh, mm, ss, ff] = [match[1], match[2], match[3], match[5]].map(Number) as [number, number, number, number]
  const base = Math.round(rate.num / rate.den)
  if (hh >= 24 || mm >= 60 || ss >= 60 || ff >= base) return { frames: 0, dropFrame: false, issue: 'timecode_malformed' }
  const nonDrop = ((hh * 60 + mm) * 60 + ss) * base + ff
  if (match[4] === ':') return { frames: nonDrop, dropFrame: false }
  const drop = dropPerMinute(rate)
  if (!drop) return { frames: nonDrop, dropFrame: false, issue: 'timecode_drop_frame_mismatch' }
  // Labels ;00 and ;01 (;00–;03 at 59.94) do not exist at the start of a minute not divisible by ten
  if (ss === 0 && mm % 10 !== 0 && ff < drop) return { frames: 0, dropFrame: false, issue: 'timecode_malformed' }
  const minutes = 60 * hh + mm
  return { frames: nonDrop - drop * (minutes - Math.floor(minutes / 10)), dropFrame: true }
}

/** Label of a frame count, the inverse of parseTimecode; drop-frame only at the NTSC rates */
export function formatTimecode(frames: number, rate: Rational, dropFrame: boolean): string {
  const base = Math.round(rate.num / rate.den)
  const drop = dropFrame ? dropPerMinute(rate) : 0
  let n = Math.max(0, Math.floor(frames))
  if (drop) {
    // Standard SMPTE drop-frame conversion: add back the labels skipped before this frame
    const perTen = base * 600 - drop * 9
    const perMinute = base * 60 - drop
    const tens = Math.floor(n / perTen)
    const rest = n % perTen
    n += drop * 9 * tens + (rest > drop ? drop * Math.floor((rest - drop) / perMinute) : 0)
  }
  const pad = (value: number) => String(value).padStart(2, '0')
  const ff = n % base
  const seconds = Math.floor(n / base)
  return `${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${drop ? ';' : ':'}${pad(ff)}`
}
