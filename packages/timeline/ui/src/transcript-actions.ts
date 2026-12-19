import type { TimelineClip, Transcript } from '@vis/protocol'
import type { TimelineDraft, TimelineEditorHost, TranscribeChoice } from './types'
import type { SourceKind } from './av-polish-actions'
import { locateClip } from './model/edit'
import { clipTranscriptItems, cutTranscriptWords, planTranscriptCaptions, selectedInView, transcriptCovers, type CaptionOptions, type TranscriptItem } from './model/transcript'

/**
 * #44 Part B: the asynchronous half of the Transcript panel, kept free of React so its races can be tested with a
 * real draft (the same pattern as av-polish-actions). A transcription result is kept only if the caller is still
 * current and the clip still plays exactly what was sent; the caption and cut edits read the live draft when clicked.
 */

/** Transcripts are of immutable asset versions, so they stay valid for the editor session; keyed by node and version */
export type CachedTranscript = { range: { startMs: number; endMs: number }; transcript: Transcript; /** Unique per result, so two transcripts with equal timestamps never share a selection */ id: string }
const cache = new Map<string, CachedTranscript>()
const CACHE_LIMIT = 24
const cacheKey = (nodeId: string, assetVersionId: string) => `${nodeId}\u0000${assetVersionId}`
let results = 0

/** The cached transcript serving this clip: same source version and a range covering what the clip plays */
export function cachedTranscript(clip: Pick<TimelineClip, 'source' | 'inMs' | 'outMs'>): CachedTranscript | undefined {
  const entry = cache.get(cacheKey(clip.source.nodeId, clip.source.assetVersionId))
  return entry && transcriptCovers(entry.range, clip) ? entry : undefined
}

export function rememberTranscript(source: { nodeId: string; assetVersionId: string }, entry: CachedTranscript) {
  const key = cacheKey(source.nodeId, source.assetVersionId)
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
}

export function clearTranscriptCache() { cache.clear() }

/**
 * What a selection belongs to: the clip, the source node and pinned version it plays, and the transcript result the
 * words came from. Undo, a new version or a new transcription changes it, and a selection made under another
 * identity selects nothing (#44 review P1-2).
 */
export type TranscriptView = { identity: string; entry: CachedTranscript; items: TranscriptItem[] }
export function transcriptView(doc: TimelineDraft['doc'], clipId: string): TranscriptView | undefined {
  const located = locateClip(doc, clipId)
  const entry = located ? cachedTranscript(located.clip) : undefined
  if (!located || !entry) return undefined
  const { clip } = located
  return { identity: [clipId, clip.source.nodeId, clip.source.assetVersionId, entry.id].join('\u0000'), entry, items: clipTranscriptItems(entry.transcript, clip) }
}

export type TranscriptSelection = { identity: string; keys: ReadonlySet<string> }
export const NO_SELECTION: TranscriptSelection = { identity: '', keys: new Set() }
/** The selected keys that apply to what is shown now: same identity, and items the clip still plays */
export function effectiveSelection(view: TranscriptView | undefined, selection: TranscriptSelection): Set<string> {
  return view && view.identity === selection.identity ? selectedInView(view.items, selection.keys) : new Set()
}

export type TranscribeContext = {
  host: Pick<TimelineEditorHost, 'transcribe' | 'nodes'>
  /** The live draft at the moment of reading, never a copy captured when the action started */
  draft(): TimelineDraft
  /** False once the caller unmounted or moved to another clip: the result is dropped silently */
  alive(): boolean
  kindOf(assetVersionId: string, nodeId: string): SourceKind
}
export type TranscribeNotice = 'missing' | 'kind' | 'sourceMissing' | 'stale' | 'noSpeech'
export type TranscribeOutcome =
  | { type: 'cancelled' }
  | { type: 'notice'; notice: TranscribeNotice }
  | { type: 'failed'; error: unknown }
  | { type: 'transcribed'; entry: CachedTranscript; words: number }

type Target = Pick<TimelineClip, 'inMs' | 'outMs' | 'speed'> & { assetVersionId: string; nodeId: string }

function unchanged(ctx: TranscribeContext, clipId: string, target: Target) {
  const entry = locateClip(ctx.draft().doc, clipId)
  return !!entry && entry.clip.source.assetVersionId === target.assetVersionId && entry.clip.source.nodeId === target.nodeId &&
    entry.clip.inMs === target.inMs && entry.clip.outMs === target.outMs && (entry.clip.speed ?? 1) === (target.speed ?? 1)
}

/** Transcribe what the clip plays: its pinned version over inMs..outMs. Nothing in the document changes. */
export async function runTranscribe(ctx: TranscribeContext, clipId: string, engine: TranscribeChoice): Promise<TranscribeOutcome> {
  const entry = locateClip(ctx.draft().doc, clipId)
  if (!entry) return { type: 'notice', notice: 'missing' }
  if (!ctx.host.transcribe) return { type: 'cancelled' }
  const { clip } = entry
  if (ctx.kindOf(clip.source.assetVersionId, clip.source.nodeId) === 'image') return { type: 'notice', notice: 'kind' }
  if (!ctx.host.nodes.some(node => node.nodeId === clip.source.nodeId)) return { type: 'notice', notice: 'sourceMissing' }
  const target: Target = { assetVersionId: clip.source.assetVersionId, nodeId: clip.source.nodeId, inMs: clip.inMs, outMs: clip.outMs, speed: clip.speed }
  const range = { startMs: clip.inMs, endMs: clip.outMs }
  let transcript: Transcript
  try {
    const refresh = engine === 'auto' && !!cachedTranscript(clip)
    transcript = await ctx.host.transcribe({ nodeId: target.nodeId, assetVersionId: target.assetVersionId }, { engine, range, ...(refresh ? { refresh: true } : {}) })
  } catch (error) {
    return ctx.alive() ? { type: 'failed', error } : { type: 'cancelled' }
  }
  if (!ctx.alive()) return { type: 'cancelled' }
  // Words were timed against this version and range; a trim, a new version or a delete meanwhile would misplace them
  if (!unchanged(ctx, clipId, target)) return { type: 'notice', notice: 'stale' }
  const result: CachedTranscript = { range, transcript, id: `t${++results}` }
  rememberTranscript(target, result)
  const words = transcript.segments.reduce((sum, segment) => sum + (segment.words?.length ?? (segment.text ? 1 : 0)), 0)
  return words ? { type: 'transcribed', entry: result, words } : { type: 'notice', notice: 'noSpeech' }
}

export type CaptionOutcome =
  | { type: 'added'; count: number; skipped: number }
  | { type: 'notice'; notice: 'missing' | 'noSpeech' | 'captionsLocked' | 'captionsFull' | 'captions' | 'locked' }

/**
 * Apply one edit and say whether it landed. draft.edit returns nothing both when it applies a document and when it
 * drops one (invalid, unchanged, in conflict), so success is read from the newest snapshot, never assumed.
 */
function commitEdit(live: TimelineDraft, doc: TimelineDraft['doc']): 'captions' | 'locked' | 'invalid' | undefined {
  const refused = live.edit(doc, { immediate: true })
  if (refused) return refused
  const after = live.latest?.()
  return after && after.doc === live.doc ? 'invalid' : undefined
}

/** Add the clip's transcript as captions in one draft edit (one undo step); locked text tracks are never touched */
export function addTranscriptCaptions(draft: TimelineDraft, clipId: string, options: CaptionOptions & { locked?: ReadonlySet<string> | undefined }): CaptionOutcome {
  // The live draft and the transcript of what the clip plays at the moment of the click, never a held snapshot
  const live = draft.latest?.() ?? draft
  const view = transcriptView(live.doc, clipId)
  if (!view) return { type: 'notice', notice: locateClip(live.doc, clipId) ? 'noSpeech' : 'missing' }
  const plan = planTranscriptCaptions(live.doc, clipId, view.entry.transcript, options)
  if (!plan.ok) {
    const reason = plan.reason
    return { type: 'notice', notice: reason === 'locked' ? 'captionsLocked' : reason === 'full' ? 'captionsFull' : reason === 'missing' ? 'missing' : 'noSpeech' }
  }
  const refused = commitEdit(live, plan.doc)
  return refused ? { type: 'notice', notice: refused === 'invalid' ? 'captions' : refused } : { type: 'added', count: plan.imported, skipped: plan.skipped + plan.dropped }
}

export type CutOutcome =
  | { type: 'cut'; removedWords: number; removedMs: number; removedClip: boolean }
  | { type: 'notice'; notice: 'missing' | 'locked' | 'nothingSelected' | 'limit' | 'captions' | 'kind' | 'stale' | 'unplayable' }

/**
 * Ripple the selected words out of the live draft in one edit; Cmd+Z restores the clip and its captions. The selection
 * must still belong to what the clip shows now, otherwise nothing changes ('stale').
 */
export function cutSelectedText(draft: TimelineDraft, clipId: string, selection: TranscriptSelection, locked?: ReadonlySet<string>): CutOutcome {
  // A held snapshot may predate an edit such as Use new version; identity is checked against the live draft
  const live = draft.latest?.() ?? draft
  const view = transcriptView(live.doc, clipId)
  if (!view) return { type: 'notice', notice: locateClip(live.doc, clipId) ? 'stale' : 'missing' }
  if (view.identity !== selection.identity) return { type: 'notice', notice: 'stale' }
  const keys = effectiveSelection(view, selection)
  if (!keys.size) return { type: 'notice', notice: 'nothingSelected' }
  const result = cutTranscriptWords(live.doc, clipId, view.entry.transcript, keys, { captionLinkage: live.captionLinkage, locked })
  if (!result.ok) {
    const reason = result.reason
    return { type: 'notice', notice: reason === 'locked' || reason === 'nothingSelected' || reason === 'missing' || reason === 'kind' || reason === 'unplayable' || reason === 'captions' ? reason : 'limit' }
  }
  const refused = commitEdit(live, result.doc)
  return refused ? { type: 'notice', notice: refused === 'invalid' ? 'captions' : refused } : { type: 'cut', removedWords: result.removedWords, removedMs: result.removedMs, removedClip: result.removedClip }
}
