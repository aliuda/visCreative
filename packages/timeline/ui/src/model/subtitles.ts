import { TimelineDoc, TIMELINE_LIMITS, textClipEndMs, visibleTextTracks, type TextClip, type TextTrack } from '@vis/protocol'
import { newId } from './edit'

// Issue #44: SRT / WebVTT interchange for text tracks. Everything here is pure; the toolbar reads the file and offers
// the download. Imported cues are fitted to the same invariants TimelineDoc enforces, so an import never yields a
// document the draft would refuse.

export type SubtitleFormat = 'srt' | 'vtt'
export type SubtitleCue = { startMs: number; endMs: number; text: string }
export type ParsedSubtitles = {
  format: SubtitleFormat
  cues: SubtitleCue[]
  /** Blocks that looked like cues but had no valid timing, no text left after stripping tags, or no duration */
  skipped: number
}

/** Larger files are refused before parsing: 200 captions of 200 characters never need this much */
export const SUBTITLE_MAX_BYTES = 4 * 1024 * 1024

const TIMING = /^(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t].*)?$/
const TIMESTAMP = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/

/** Milliseconds of `HH:MM:SS,mmm`, `HH:MM:SS.mmm` or the WebVTT short form `MM:SS.mmm`; undefined when malformed */
export function parseTimestamp(value: string): number | undefined {
  const match = TIMESTAMP.exec(value.trim())
  if (!match) return undefined
  const [, h, m, s, frac] = match
  const minutes = Number(m), seconds = Number(s)
  if (minutes > 59 || seconds > 59) return undefined
  // A short fraction is a decimal fraction (",5" is half a second), as players read it
  const ms = Number(frac!.padEnd(3, '0'))
  return ((Number(h ?? 0) * 60 + minutes) * 60 + seconds) * 1000 + ms
}

export function formatTimestamp(ms: number, format: SubtitleFormat): string {
  const total = Math.max(0, Math.round(ms))
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const h = Math.floor(total / 3_600_000), m = Math.floor(total / 60_000) % 60, s = Math.floor(total / 1000) % 60
  return `${pad(h)}:${pad(m)}:${pad(s)}${format === 'srt' ? ',' : '.'}${pad(total % 1000, 3)}`
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", lrm: '', rlm: '' }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED[name.toLowerCase()] ?? whole
  })
}

// Only markup players render is dropped; anything else in angle brackets ("<music>", "2<3 and 5>4") is caption text.
// Formatting and ruby tags take optional WebVTT classes (`<c.yellow>`); voice, language and font tags take an
// annotation or attributes (`<v Roger>`, `<font color="#fff">`). Karaoke timestamps are `<00:01.000>` or `<00:00:01.000>`.
const MARKUP = /<\/?(?:(?:b|i|u|s|c|ruby|rt)(?:\.[^\s<>]*)?|(?:v|lang|font)(?:[.\s][^<>\n]*)?)>|<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/gi

/**
 * Plain text of a cue payload: formatting and voice tags (`<i>`, `<b>`, `<u>`, `<c.x>`, `<v Name>`, `<font ...>`,
 * karaoke timestamps) and ASS override blocks some SRT files carry (`{\an8}`) are dropped. WebVTT escapes &, < and >,
 * so its entities are decoded afterwards and an escaped `&lt;i&gt;` stays literal text. SRT has no escaping: our
 * export writes text as is, so entities stay literal and "&amp;" reads back as typed. Characters the protocol forbids
 * (control characters other than \n) become spaces or disappear.
 */
export function cueText(lines: readonly string[], format: SubtitleFormat): string {
  return lines
    .map(line => {
      const plain = line.replace(MARKUP, '').replace(/\{\\[^}\n]*\}/g, '')
      return (format === 'vtt' ? decodeEntities(plain) : plain)
        .replace(/\t/g, ' ').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, '').trim()
    })
    .filter(line => line.length > 0)
    .join('\n')
}

/** Text of a file's bytes: UTF-8 (with or without BOM), UTF-16 with a BOM, otherwise GB18030 for legacy Chinese files */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try { return new TextDecoder('gb18030').decode(bytes) } catch { return new TextDecoder('utf-8').decode(bytes) }
  }
}

/**
 * Cues of an SRT or WebVTT file. The format comes from the content (a `WEBVTT` first line) and falls back to the hint
 * (the file extension). SRT numeric indices and VTT cue identifiers are optional; VTT cue settings after the end
 * timestamp are ignored; NOTE, STYLE and REGION blocks are skipped without counting as bad cues.
 */
export function parseSubtitles(source: string, hint?: SubtitleFormat): ParsedSubtitles {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const vtt = /^WEBVTT(?:[ \t].*)?(?:\n|$)/.test(text)
  const format: SubtitleFormat = vtt ? 'vtt' : hint ?? 'srt'
  // Lines holding only spaces separate cues too; hand-edited SRT files often have them
  const blocks = text.split(/\n(?:[ \t]*\n)+/).map(block => block.replace(/^(?:[ \t]*\n)+/, '')).filter(block => block.trim())
  if (vtt) blocks.shift()
  const cues: SubtitleCue[] = []
  let skipped = 0
  for (const block of blocks) {
    const lines = block.split('\n')
    const at = lines.findIndex(line => line.includes('-->'))
    if (at < 0 || at > 1) {
      if (!/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block)) skipped++
      continue
    }
    const timing = TIMING.exec(lines[at]!.trim())
    const startMs = timing ? parseTimestamp(timing[1]!) : undefined
    const endMs = timing ? parseTimestamp(timing[2]!) : undefined
    const body = cueText(lines.slice(at + 1), format)
    if (startMs === undefined || endMs === undefined || endMs <= startMs || !body) { skipped++; continue }
    cues.push({ startMs, endMs, text: body })
  }
  return { format, cues, skipped }
}

export type FitResult = {
  cues: SubtitleCue[]
  /** Cues dropped because they could not be placed (overlap left too little time, past the maximum length, existing captions) */
  skipped: number
  /** Cues kept with shorter text, fewer lines or moved timing */
  adjusted: number
  /** Cues past the per-track caption limit */
  dropped: number
}

function clampText(text: string): { text: string; changed: boolean } {
  let lines = text.split('\n')
  let changed = false
  if (lines.length > TIMELINE_LIMITS.textMaxLines) {
    // Extra lines join the last allowed line, so no words are lost to the line limit
    lines = [...lines.slice(0, TIMELINE_LIMITS.textMaxLines - 1), lines.slice(TIMELINE_LIMITS.textMaxLines - 1).join(' ')]
    changed = true
  }
  let joined = lines.join('\n')
  if (joined.length > TIMELINE_LIMITS.textMaxChars) {
    let cut = TIMELINE_LIMITS.textMaxChars
    // Never split a surrogate pair
    if (/[\ud800-\udbff]/.test(joined[cut - 1]!)) cut--
    joined = joined.slice(0, cut).trimEnd()
    changed = true
  }
  return { text: joined, changed }
}

/**
 * Fits cues to the text track rules: sorted, each at least textMinMs long, ending by maxDurationMs, no overlaps with
 * each other or with `occupied` (the target track's existing captions, which are never moved), text within the
 * character and line limits, and at most `room` cues. An overlap shortens the earlier cue to end where the later one
 * starts, as players switch cues; when that leaves too little time the later cue starts after the earlier one instead,
 * and is skipped when that leaves it too short as well.
 */
export function fitCues(input: readonly SubtitleCue[], occupied: readonly Pick<TextClip, 'startMs' | 'durationMs'>[] = [], room: number = TIMELINE_LIMITS.clipsPerTrack): FitResult {
  const min = TIMELINE_LIMITS.textMinMs, max = TIMELINE_LIMITS.maxDurationMs
  let skipped = 0
  const adjusted = new Set<SubtitleCue>()
  const sorted = input.map(cue => ({ ...cue })).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const placed: SubtitleCue[] = []
  for (const cue of sorted) {
    const original = cue.startMs + ':' + cue.endMs
    const fitted = clampText(cue.text)
    cue.text = fitted.text
    if (fitted.changed) adjusted.add(cue)
    if (cue.endMs > max) cue.endMs = max
    // A cue shorter than the minimum is lengthened; the overlap pass below keeps it clear of the next one
    if (cue.endMs - cue.startMs < min) cue.endMs = Math.min(max, cue.startMs + min)
    if (cue.endMs - cue.startMs < min) { skipped++; continue }
    const previous = placed.at(-1)
    if (previous && cue.startMs < previous.endMs) {
      if (cue.startMs - previous.startMs >= min) { previous.endMs = cue.startMs; adjusted.add(previous) }
      else if (cue.endMs - previous.endMs >= min) cue.startMs = previous.endMs
      else { skipped++; continue }
    }
    if (cue.startMs + ':' + cue.endMs !== original) adjusted.add(cue)
    placed.push(cue)
  }
  const free = placed.filter(cue => {
    const hit = occupied.some(clip => cue.startMs < textClipEndMs(clip) && clip.startMs < cue.endMs)
    if (hit) { skipped++; adjusted.delete(cue) }
    return !hit
  })
  const kept = free.slice(0, Math.max(0, room))
  for (const cue of free.slice(kept.length)) adjusted.delete(cue)
  return { cues: kept, skipped, adjusted: kept.filter(cue => adjusted.has(cue)).length, dropped: free.length - kept.length }
}

export type ImportPlan =
  | { ok: true; doc: TimelineDoc; trackId: string; createdTrack: boolean; imported: number; skipped: number; adjusted: number; dropped: number }
  | { ok: false; reason: 'empty' | 'locked' | 'full'; skipped: number }

/**
 * One document holding the imported captions, so a single edit (and a single undo) adds them all. The target is,
 * in order: an unlocked empty text track, a new text track while the limit allows one, the unlocked track holding
 * `preferTrackId`, then the first unlocked track. Captions already on the target never move; cues that would
 * overlap them are skipped. Locked tracks are never touched.
 */
export function planSubtitleImport(doc: TimelineDoc, parsed: Pick<ParsedSubtitles, 'cues' | 'skipped'>, opts: { locked?: ReadonlySet<string>; preferTrackId?: string } = {}): ImportPlan {
  if (!parsed.cues.length) return { ok: false, reason: 'empty', skipped: parsed.skipped }
  const next = structuredClone(doc)
  next.textTracks ??= []
  const unlocked = next.textTracks.filter(track => !opts.locked?.has(track.id))
  let track: TextTrack | undefined = unlocked.find(track => !track.clips.length)
  let createdTrack = false
  if (!track && next.textTracks.length < TIMELINE_LIMITS.textTracks) {
    track = { id: newId(next), hidden: false, clips: [] }
    next.textTracks.push(track)
    createdTrack = true
  }
  track ??= unlocked.find(track => track.id === opts.preferTrackId) ?? unlocked[0]
  if (!track) return { ok: false, reason: 'locked', skipped: parsed.skipped }
  const fit = fitCues(parsed.cues, track.clips, TIMELINE_LIMITS.clipsPerTrack - track.clips.length)
  if (!fit.cues.length) return fit.dropped ? { ok: false, reason: 'full', skipped: parsed.skipped + fit.skipped } : { ok: false, reason: 'empty', skipped: parsed.skipped + fit.skipped }
  for (const cue of fit.cues) {
    const clip: TextClip = { id: '', startMs: cue.startMs, durationMs: cue.endMs - cue.startMs, text: cue.text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }
    clip.id = newId(next)
    track.clips.push(clip)
  }
  track.clips.sort((a, b) => a.startMs - b.startMs)
  // fitCues already keeps every rule; parsing again guards against a rule added to the protocol later
  if (!TimelineDoc.safeParse(next).success) return { ok: false, reason: 'empty', skipped: parsed.skipped + fit.skipped + fit.cues.length }
  return { ok: true, doc: next, trackId: track.id, createdTrack, imported: fit.cues.length, skipped: parsed.skipped + fit.skipped, adjusted: fit.adjusted, dropped: fit.dropped }
}

/**
 * `all` merges the visible tracks the export renders; `track` exports that track even while hidden. A discriminated
 * union, because "all" is itself a valid track ID.
 */
export type SubtitleScope = { kind: 'all' } | { kind: 'track'; trackId: string }

export const sameScope = (a: SubtitleScope, b: SubtitleScope) => a.kind === b.kind && (a.kind === 'all' || a.trackId === (b as { trackId: string }).trackId)

export function scopeCues(doc: Pick<TimelineDoc, 'textTracks'>, scope: SubtitleScope): SubtitleCue[] {
  const tracks = scope.kind === 'all' ? visibleTextTracks(doc) : (doc.textTracks ?? []).filter(track => track.id === scope.trackId)
  return tracks.flatMap(track => track.clips.map(clip => ({ startMs: clip.startMs, endMs: textClipEndMs(clip), text: clip.text })))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
}

const escapeVtt = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * SRT or WebVTT text of cues, sorted by start. A blank line would end a cue early in both formats, so empty lines
 * inside a caption are left out. WebVTT escapes &, < and >, which also keeps a literal "-->" out of the payload.
 */
export function serializeSubtitles(cues: readonly SubtitleCue[], format: SubtitleFormat): string {
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const body = sorted.map((cue, index) => {
    const lines = cue.text.split('\n').filter(line => line.trim()).map(line => format === 'vtt' ? escapeVtt(line) : line)
    const timing = `${formatTimestamp(cue.startMs, format)} --> ${formatTimestamp(cue.endMs, format)}`
    return `${format === 'srt' ? `${index + 1}\n` : ''}${timing}\n${lines.join('\n')}\n\n`
  }).join('')
  return format === 'vtt' ? `WEBVTT\n\n${body}` : body
}

/** Download name: the timeline title (and the track when exporting one of several), without path or reserved characters */
export function subtitleFileName(title: string | null | undefined, format: SubtitleFormat, fallback: string, track?: string): string {
  const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '')
  const base = [clean(title ?? ''), clean(track ?? '')].filter(Boolean).join(' - ').slice(0, 120).trim() || fallback
  return `${base}.${format}`
}

/** Format of a file name or MIME type; undefined when neither names SRT or WebVTT */
export function subtitleFormatOf(name: string, type = ''): SubtitleFormat | undefined {
  if (/\.vtt$/i.test(name) || type === 'text/vtt') return 'vtt'
  if (/\.srt$/i.test(name) || type === 'application/x-subrip') return 'srt'
  return undefined
}
