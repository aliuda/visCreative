import { TIMELINE_LIMITS, TimelineDoc, clipEndMs, isMainVideoTrack, textClipEndMs, type TextClip, type TimelineClip, type Transcript } from '@vis/protocol'
import { locateClip } from './edit'
import { rippleCutClip, type PolishReason, type SourceCut } from './av-polish'
import { planSubtitleImport, type ImportPlan, type SubtitleCue } from './subtitles'
import { linkCaptions } from './linkage'

/**
 * #44 Part B: a transcript (source milliseconds of one asset version) seen through one clip, turned into captions or
 * into ripple cuts. Pure: each edit returns one complete document, so the draft records it as a single undo step.
 */

/** One unit of the transcript: a recognized word, or a whole segment when the engine gave no word timing */
export type TranscriptItem = {
  key: string
  segment: number
  text: string
  /** Source milliseconds, endMs > startMs */
  startMs: number
  endMs: number
  /** Where it plays on the timeline through this clip */
  timelineMs: number
  /**
   * False for a segment without word timing whose span overlaps other items: which part is which speech is unknown, so
   * it is shown for reading but cannot be selected. A cut still never touches it.
   */
  selectable: boolean
}

type Placement = Pick<TimelineClip, 'startMs' | 'inMs' | 'outMs' | 'speed'>
const timelineAt = (clip: Pick<TimelineClip, 'startMs' | 'inMs' | 'speed'>, sourceMs: number) => clip.startMs + Math.round((sourceMs - clip.inMs) / (clip.speed ?? 1))
export const itemKey = (startMs: number, endMs: number) => `${startMs}-${endMs}`

/**
 * Items whose middle plays inside the clip, in order; the rest of the transcript belongs to other ranges of the source.
 * Units without a positive span are left out: they have no media to select or cut.
 */
export function clipTranscriptItems(transcript: Transcript, clip: Placement): TranscriptItem[] {
  const items: TranscriptItem[] = []
  transcript.segments.forEach((segment, index) => {
    const timed = !!segment.words?.length
    const units = timed ? segment.words!.map(word => ({ startMs: word.startMs, endMs: word.endMs, text: word.word })) : [{ startMs: segment.startMs, endMs: segment.endMs, text: segment.text }]
    for (const unit of units) {
      const middle = (unit.startMs + unit.endMs) / 2
      if (!unit.text || !(unit.endMs > unit.startMs) || middle < clip.inMs || middle >= clip.outMs) continue
      items.push({ key: itemKey(unit.startMs, unit.endMs), segment: index, text: unit.text, startMs: unit.startMs, endMs: unit.endMs, timelineMs: timelineAt(clip, Math.max(clip.inMs, unit.startMs)), selectable: true })
    }
  })
  items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  // A segment-only span that overlaps another item is ambiguous; words never overlap after normalization
  const segmentOnly = (item: TranscriptItem) => !transcript.segments[item.segment]?.words?.length
  for (const item of items) {
    if (segmentOnly(item) && items.some(other => other !== item && other.startMs < item.endMs && item.startMs < other.endMs)) item.selectable = false
  }
  return items
}

/** Whether a cached transcript of this range can serve the clip: it must cover what the clip plays */
export const transcriptCovers = (range: { startMs: number; endMs: number }, clip: Pick<TimelineClip, 'inMs' | 'outMs'>) =>
  range.startMs < clip.outMs && range.endMs > clip.inMs &&
  range.startMs <= clip.inMs + 50 && range.endMs >= clip.outMs - 50

// Scripts written without spaces between words
const UNSPACED = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/
/** How generated captions put two pieces of text together: a space between words, none in unspaced scripts or before punctuation */
export const joinText = (left: string, right: string) => !left ? right : !right ? left : UNSPACED.test(left.at(-1)!) || UNSPACED.test(right[0]!) || /^[,.!?;:，。！？；：、]/.test(right) ? left + right : `${left} ${right}`

export type CaptionOptions = {
  /** Longest caption in characters; captions break between words. Defaults to the protocol limit. */
  maxChars?: number
}

type Piece = { text: string; startMs: number; endMs: number }
/** Caption lengths the panel offers; a generated caption is recognized under either */
export const SHORT_CAPTION_CHARS = 42
const CAPTION_LENGTHS = [TIMELINE_LIMITS.textMaxChars, SHORT_CAPTION_CHARS] as const
// UTF-16 length, the measure the text track limit uses; Array.from keeps surrogate pairs together when splitting
const size = (text: string) => text.length

/**
 * Text longer than maxChars cut at boundaries without losing any of it: between words when the text has spaces,
 * otherwise between characters (never inside a surrogate pair). Timing is shared out by length.
 */
export function splitText(piece: Piece, maxChars: number): Piece[] {
  const text = piece.text.trim()
  if (size(text) <= maxChars) return [{ ...piece, text }]
  const chunks: string[] = []
  const pushChars = (value: string) => {
    let current = ''
    for (const char of Array.from(value)) {
      if (current && size(current + char) > maxChars) { chunks.push(current); current = '' }
      current += char
    }
    if (current) chunks.push(current)
  }
  if (/\s/.test(text)) {
    let current = ''
    for (const word of text.split(/\s+/)) {
      if (size(word) > maxChars) {
        if (current) chunks.push(current)
        current = ''
        pushChars(word)
        continue
      }
      const joined = current ? `${current} ${word}` : word
      if (size(joined) > maxChars) { chunks.push(current); current = word } else current = joined
    }
    if (current) chunks.push(current)
  } else pushChars(text)
  const total = chunks.reduce((sum, chunk) => sum + size(chunk), 0)
  const span = piece.endMs - piece.startMs
  let offset = 0
  return chunks.map(chunk => {
    const startMs = piece.startMs + Math.round(span * offset / total)
    offset += size(chunk)
    return { text: chunk, startMs, endMs: piece.startMs + Math.round(span * offset / total) }
  })
}

type PlayingClip = Placement & { id: string }
/** A piece of one transcript item, as it plays in one clip */
type Part = Piece & { key: string; clipId: string }
type GeneratedCue = SubtitleCue & { parts: Part[] }

/**
 * Where a run of parts plays: from the first part's start to the last part's end, clamped to the clips they play in.
 * A run shorter than the caption minimum starts earlier when the first clip has room, so captions never lengthen the
 * timeline. Generation and the rebuild after a cut both place captions this way, so a rebuilt caption is again an
 * exact generated cue.
 */
function placeParts(parts: readonly Part[], clips: ReadonlyMap<string, PlayingClip>, text: string): SubtitleCue | null {
  const first = clips.get(parts[0]!.clipId), last = clips.get(parts.at(-1)!.clipId)
  if (!first || !last || !text.trim()) return null
  const floor = first.startMs, ceiling = clipEndMs(last)
  let startMs = Math.max(floor, timelineAt(first, parts[0]!.startMs))
  const endMs = Math.min(ceiling, Math.max(timelineAt(last, parts.at(-1)!.endMs), startMs + TIMELINE_LIMITS.textMinMs))
  if (endMs - startMs < TIMELINE_LIMITS.textMinMs) startMs = Math.max(floor, endMs - TIMELINE_LIMITS.textMinMs)
  return endMs > startMs ? { startMs, endMs, text: text.trim() } : null
}

/**
 * Captions for what a run of clips plays, in timeline order. Each transcript segment becomes captions of at most
 * maxChars, broken between words (or inside long text, losslessly); a segment that plays across clips cut from one
 * another stays one caption, as before the cut.
 */
function generatedCues(transcript: Transcript, clips: readonly PlayingClip[], maxChars: number): GeneratedCue[] {
  const ordered = [...clips].sort((a, b) => a.startMs - b.startMs)
  const byId = new Map(ordered.map(clip => [clip.id, clip]))
  const items = ordered.flatMap(clip => clipTranscriptItems(transcript, clip).map(item => ({ item, clipId: clip.id })))
  const cues: GeneratedCue[] = []
  let group: Part[] = []
  let text = ''
  let segment = -1
  const flush = () => {
    const cue = group.length ? placeParts(group, byId, text) : null
    if (cue) cues.push({ ...cue, parts: group })
    group = []
    text = ''
  }
  for (const { item, clipId } of items) {
    if (item.segment !== segment) { flush(); segment = item.segment }
    for (const piece of splitText(item, maxChars)) {
      if (group.length && size(joinText(text, piece.text)) > maxChars) flush()
      group.push({ ...piece, key: item.key, clipId })
      text = joinText(text, piece.text)
    }
  }
  flush()
  return cues.sort((a, b) => a.startMs - b.startMs)
}

const clampChars = (maxChars: number | undefined) => Math.max(1, Math.min(TIMELINE_LIMITS.textMaxChars, maxChars ?? TIMELINE_LIMITS.textMaxChars))

/** Caption cues on the timeline for what the clip plays (see generatedCues) */
export function transcriptCues(transcript: Transcript, clip: Placement, options: CaptionOptions = {}): SubtitleCue[] {
  return generatedCues(transcript, [{ ...clip, id: '' }], clampChars(options.maxChars)).map(({ parts: _parts, ...cue }) => cue)
}

export type CaptionPlanReason = 'missing' | 'noSpeech'
/**
 * The transcript of one clip as captions, added in one edit. Placement follows subtitle import: an unlocked empty
 * text track, a new one, then an existing unlocked track; existing captions never move and locked tracks are untouched.
 * The plan's skipped and dropped counts say how many cues could not be placed.
 */
export function planTranscriptCaptions(doc: TimelineDoc, clipId: string, transcript: Transcript, options: CaptionOptions & { locked?: ReadonlySet<string> | undefined } = {}): ImportPlan | { ok: false; reason: CaptionPlanReason; skipped: number } {
  const entry = locateClip(doc, clipId)
  if (!entry) return { ok: false, reason: 'missing', skipped: 0 }
  const cues = transcriptCues(transcript, entry.clip, options)
  if (!cues.length) return { ok: false, reason: 'noSpeech', skipped: 0 }
  return planSubtitleImport(doc, { cues, skipped: 0 }, options.locked ? { locked: options.locked } : {})
}

/** Pause kept next to each remaining word, so a cut never clips its attack or tail */
export const TEXT_CUT_PAD_MS = 60

/** `range` minus every protected span, in order; pieces of zero length disappear */
function subtract(range: SourceCut, protectedSpans: readonly SourceCut[]): SourceCut[] {
  let pieces = [range]
  for (const span of protectedSpans) {
    pieces = pieces.flatMap(piece => span.to <= piece.from || span.from >= piece.to ? [piece]
      : [{ from: piece.from, to: span.from }, { from: span.to, to: piece.to }].filter(part => part.to > part.from))
  }
  return pieces
}

/**
 * Source ranges removing the selected items. Each run of selected items is cut from just after the previous kept item
 * to just before the next one, keeping padMs of each pause; at the clip's own edge the cut starts or ends at the item,
 * so picture before the first word or after the last one stays. Invariant: no range overlaps an unselected item.
 */
export function textCuts(items: readonly TranscriptItem[], selected: ReadonlySet<string>, clip: Pick<TimelineClip, 'inMs' | 'outMs'>, padMs = TEXT_CUT_PAD_MS): SourceCut[] {
  const chosen = (item: TranscriptItem) => item.selectable && selected.has(item.key)
  const kept = items.filter(item => !chosen(item))
  const keptSpans = kept.map(item => ({ from: item.startMs, to: item.endMs }))
  const cuts: SourceCut[] = []
  for (let index = 0; index < items.length; index++) {
    if (!chosen(items[index]!)) continue
    let last = index
    while (last + 1 < items.length && chosen(items[last + 1]!)) last++
    const first = items[index]!, final = items[last]!
    const before = kept.filter(item => item.startMs < first.startMs)
    const after = kept.filter(item => item.endMs > final.endMs)
    const previousEnd = before.length ? Math.max(...before.map(item => item.endMs)) : undefined
    const nextStart = after.length ? Math.min(...after.map(item => item.startMs)) : undefined
    const from = previousEnd !== undefined ? Math.min(first.startMs, previousEnd + padMs) : first.startMs
    const to = nextStart !== undefined ? Math.max(final.endMs, nextStart - padMs) : final.endMs
    const bounded = { from: Math.max(clip.inMs, Math.round(from)), to: Math.min(clip.outMs, Math.round(to)) }
    for (const part of bounded.to > bounded.from ? subtract(bounded, keptSpans) : []) {
      const prior = cuts.at(-1)
      if (prior && part.from <= prior.to) prior.to = Math.max(prior.to, part.to)
      else cuts.push(part)
    }
    index = last
  }
  return cuts
}

/** Keys of the selection that are still shown: selectable items of the clip as it plays now */
export function selectedInView(items: readonly TranscriptItem[], selected: ReadonlySet<string>): Set<string> {
  return new Set(items.filter(item => item.selectable && selected.has(item.key)).map(item => item.key))
}

export type TextCutReason = PolishReason | 'nothingSelected' | 'locked' | 'unplayable' | 'captions'
export type TextCutResult = { ok: true; doc: TimelineDoc; removedMs: number; removedWords: number; removedClip: boolean } | { ok: false; reason: TextCutReason }

/** Clips on a track that play the same source version as the edited clip: the run a generated caption can span */
const sameSource = (track: { clips: readonly TimelineClip[] }, clip: TimelineClip): PlayingClip[] =>
  track.clips.filter(other => other.source.nodeId === clip.source.nodeId && other.source.assetVersionId === clip.source.assetVersionId)

/**
 * Ripple the selected words out of one clip in a single edit. The clip becomes its kept ranges (later main-track
 * clips move left, other tracks keep a gap); when every moment of the clip is cut, the clip itself goes. Speech the
 * author kept is never removed: a kept word too short to play at the clip's speed refuses the cut ('unplayable').
 *
 * With caption linkage on, a caption overlapping the clip that is exactly a generated cue of this transcript (text,
 * start and end, in either caption length, split fragments included) is rebuilt from its surviving words, or deleted
 * when none survive, on main and audio tracks alike. Every other caption is the author's: main-track captions move
 * with their clip as silence removal moves them, text untouched, and captions elsewhere stay as they are. The result
 * is checked the way the draft will check it; an edit the draft would refuse is refused here ('captions', 'locked').
 */
export function cutTranscriptWords(doc: TimelineDoc, clipId: string, transcript: Transcript, selected: ReadonlySet<string>, options: { padMs?: number; captionLinkage?: boolean; locked?: ReadonlySet<string> | undefined } = {}): TextCutResult {
  const entry = locateClip(doc, clipId)
  if (!entry) return { ok: false, reason: 'missing' }
  if (options.locked?.has(entry.track.id)) return { ok: false, reason: 'locked' }
  const items = clipTranscriptItems(transcript, entry.clip)
  const chosen = selectedInView(items, selected)
  if (!chosen.size) return { ok: false, reason: 'nothingSelected' }
  // One predicate everywhere: a read-only span sharing a selected word's times is still kept speech
  const isChosen = (item: TranscriptItem) => item.selectable && chosen.has(item.key)
  const cuts = textCuts(items, chosen, entry.clip, options.padMs)
  if (!cuts.length) return { ok: false, reason: 'nothingSelected' }
  const kept = items.filter(item => !isChosen(item))
  const protect = (range: SourceCut) => kept.some(item => item.startMs < range.to && range.from < item.endMs)
  // Generated captions are recognized on the document before the cut; linkage carries every other caption
  const generated = options.captionLinkage ? matchGenerated(doc, entry.clip, entry.track.id, transcript) : new Map<string, GeneratedCue>()
  const cutKeys = new Set(items.filter(isChosen).map(item => item.key))
  // Slivers under 100 ms at the clip's edges without kept speech are not words; anything holding kept speech stays
  const plan = { minKeepMs: 100, overLimit: 'refuse' as const, removeEmpty: true, protect }
  const result = rippleCutClip(doc, clipId, cuts, {
    ...plan, captionLinkage: !!options.captionLinkage, skipCaptions: new Set(generated.keys()),
    afterCut: (before, after) => generated.size ? rebuildGeneratedCaptions(before, after, entry.clip, entry.track.id, generated, cutKeys) : after,
  })
  if (!result.ok) {
    // An invalid result only because of captions says so, not that the clip limit was reached
    if (result.reason === 'limit' && options.captionLinkage && rippleCutClip(doc, clipId, cuts, plan).ok) return { ok: false, reason: 'captions' }
    return result
  }
  const next = result.doc
  if (options.captionLinkage && next.textTracks?.length) {
    const linked = linkCaptions(doc, next)
    if (!linked.ok || !TimelineDoc.safeParse(linked.doc).success) return { ok: false, reason: 'captions' }
    if ((doc.textTracks ?? []).some(track => options.locked?.has(track.id) && JSON.stringify(track) !== JSON.stringify(linked.doc.textTracks?.find(candidate => candidate.id === track.id)))) {
      return { ok: false, reason: 'locked' }
    }
  }
  return { ok: true, doc: next, removedMs: result.removedMs, removedWords: chosen.size, removedClip: result.removedClip }
}

/**
 * Captions overlapping the clip that are exactly a cue this transcript generates over the clip's run (text, start and
 * end within a millisecond, in either offered length, split fragments included). Anything else is the author's.
 */
function matchGenerated(doc: TimelineDoc, original: TimelineClip, trackId: string, transcript: Transcript): Map<string, GeneratedCue> {
  const track = doc.tracks.find(candidate => candidate.id === trackId)!
  const candidates = CAPTION_LENGTHS.flatMap(maxChars => generatedCues(transcript, sameSource(track, original), maxChars))
    .filter(cue => cue.parts.some(part => part.clipId === original.id))
  const near = (a: number, b: number) => Math.abs(a - b) <= 1
  const end = clipEndMs(original)
  const matched = new Map<string, GeneratedCue>()
  for (const caption of (doc.textTracks ?? []).flatMap(text => text.clips)) {
    if (caption.startMs >= end || textClipEndMs(caption) <= original.startMs) continue
    const cue = candidates.find(candidate => candidate.text === caption.text && near(candidate.startMs, caption.startMs) && near(candidate.endMs, textClipEndMs(caption)))
    if (cue) matched.set(caption.id, cue)
  }
  return matched
}

function rebuildGeneratedCaptions(before: TimelineDoc, after: TimelineDoc, original: TimelineClip, trackId: string, generated: ReadonlyMap<string, GeneratedCue>, cut: ReadonlySet<string>): TimelineDoc {
  const beforeTrack = before.tracks.find(track => track.id === trackId)!
  const afterTrack = after.tracks.find(track => track.id === trackId)!
  const runAfter = new Map(sameSource(afterTrack, original).map(clip => [clip.id, clip]))
  const previousIds = new Set(beforeTrack.clips.map(clip => clip.id))
  const pieces = afterTrack.clips.filter(clip => clip.id === original.id || !previousIds.has(clip.id))
  // A part of the edited clip now plays in whichever piece kept its source time
  const home = (part: Part): Part => {
    if (part.clipId !== original.id) return part
    const piece = pieces.find(candidate => part.startMs < candidate.outMs && part.endMs > candidate.inMs)
    return { ...part, clipId: piece?.id ?? '' }
  }
  // The draft's linkage then moves each caption by its owner's displacement (main track only), so that is left out
  const mainBefore = before.tracks.filter(isMainVideoTrack).flatMap(track => track.clips)
  const mainAfter = new Map(after.tracks.filter(isMainVideoTrack).flatMap(track => track.clips).map(clip => [clip.id, clip]))
  const displacement = (startMs: number) => {
    const owner = mainBefore.findLast(video => startMs >= video.startMs && startMs < clipEndMs(video))
    const moved = owner ? mainAfter.get(owner.id) : undefined
    return owner && moved ? moved.startMs - owner.startMs : 0
  }
  const replaced = new Map<string, TextClip | null>()
  for (const caption of (before.textTracks ?? []).flatMap(track => track.clips)) {
    const cue = generated.get(caption.id)
    if (!cue) continue
    const surviving = cue.parts.filter(part => !cut.has(part.key) || part.clipId !== original.id).map(home).filter(part => runAfter.has(part.clipId))
    const placed = surviving.length ? placeParts(surviving, runAfter, surviving.reduce((text, part) => joinText(text, part.text), '')) : null
    replaced.set(caption.id, placed && { ...caption, text: placed.text, startMs: placed.startMs - displacement(caption.startMs), durationMs: placed.endMs - placed.startMs })
  }
  if (!replaced.size) return after
  return {
    ...after,
    textTracks: (after.textTracks ?? []).map(track => ({
      ...track,
      clips: track.clips.flatMap(caption => replaced.has(caption.id) ? (replaced.get(caption.id) ? [replaced.get(caption.id)!] : []) : [caption]).sort((a, b) => a.startMs - b.startMs),
    })),
  }
}

/** Main-track clips ripple; elsewhere a cut leaves a gap. The panel says which will happen. */
export const ripples = (doc: TimelineDoc, clipId: string) => {
  const entry = locateClip(doc, clipId)
  return !!entry && isMainVideoTrack(entry.track)
}
