import { isAudioTrack, type TimelineDoc } from '@vis/protocol'
import type { LibraryAudioItem, LibraryAudioSource, TimelineDraft, TimelineEditorHost } from './types'
import { placeAudio, type EditReason, type EditResult } from './model/edit'
import { appendAudioClip, sourceClip } from './model/media'

/**
 * Issue #29: add a library audio asset to the timeline. The host resolves a canvas node for the asset (reusing one or
 * creating it), because clips pin { nodeId, assetVersionId } and the backend rejects a clip whose node does not exist.
 * Placement is checked twice: with a provisional source before the host is asked, so a refused add never creates a
 * node, and again on the live draft after the host answers. The host learns through release whether the node was used,
 * so a node created for an add that was refused late is removed again. Kept free of React like av-polish-actions.ts.
 */

export type LibraryContext = {
  host: Pick<TimelineEditorHost, 'ensureAudioNode'>
  /** The live draft at the moment of reading */
  draft(): TimelineDraft
  /** False once the caller unmounted; the timeline stays untouched and the host may remove a node it created */
  alive(): boolean
  /** Session-locked track IDs at the moment of reading */
  locked(): ReadonlySet<string>
  /** Playhead at the moment of placing, for adds without a drop position */
  playhead(): number
}
export type LibraryNotice = EditReason | 'libraryAddFailed' | 'unavailable' | 'conflict'
export type LibraryOutcome =
  | { type: 'cancelled' }
  | { type: 'notice'; notice: LibraryNotice }
  | { type: 'added'; clipId: string; nodeId: string; trackId: string }

/** Where a drag put the clip; absent places it at the playhead on the first audio track with room */
export type LibraryTarget = { trackId: string; atMs: number }

/** Never a real node ID: only used to run the placement rules before the host has a node */
const PROVISIONAL_NODE = 'provisional-library-node'

type Placement = { ok: true; result: Extract<EditResult, { ok: true }>; clipId: string } | { ok: false; notice: LibraryNotice }

function place(doc: TimelineDoc, item: LibraryAudioItem, source: { nodeId: string; assetVersionId: string }, locked: ReadonlySet<string>, playhead: number, target?: LibraryTarget): Placement {
  const clip = sourceClip(doc, source, item.durationMs)
  if (!clip) return { ok: false, notice: 'duration' }
  if (target) {
    const track = doc.tracks.find(candidate => candidate.id === target.trackId)
    if (!track || !isAudioTrack(track)) return { ok: false, notice: 'missing' }
    if (locked.has(track.id)) return { ok: false, notice: 'locked' }
  }
  const result = target ? placeAudio(doc, target.trackId, clip, target.atMs) : appendAudioClip(doc, clip, playhead, locked)
  return result.ok ? { ok: true, result, clipId: clip.id } : { ok: false, notice: result.reason }
}

export async function addLibraryAudio(ctx: LibraryContext, item: LibraryAudioItem, target?: LibraryTarget): Promise<LibraryOutcome> {
  const ensure = ctx.host.ensureAudioNode
  if (!ensure) return { type: 'notice', notice: 'unavailable' }
  if (ctx.draft().conflict) return { type: 'notice', notice: 'conflict' }
  // The same rules as the real placement, so an occupied range, four busy tracks or locked tracks create no node
  const provisional = place(ctx.draft().doc, item, { nodeId: PROVISIONAL_NODE, assetVersionId: item.assetVersionId }, ctx.locked(), ctx.playhead(), target)
  if (!provisional.ok) return { type: 'notice', notice: provisional.notice }
  let source: LibraryAudioSource
  try { source = await ensure.call(ctx.host, item) } catch {
    return ctx.alive() ? { type: 'notice', notice: 'libraryAddFailed' } : { type: 'cancelled' }
  }
  let placed = false
  try {
    if (!ctx.alive()) return { type: 'cancelled' }
    const draft = ctx.draft()
    if (draft.conflict) return { type: 'notice', notice: 'conflict' }
    // The draft may have changed while the host worked (another add, an edit, a lock): place against it as it is now
    const placement = place(draft.doc, item, source, ctx.locked(), ctx.playhead(), target)
    if (!placement.ok) return { type: 'notice', notice: placement.notice }
    const refused = draft.edit(placement.result.doc, { immediate: true })
    if (refused) return { type: 'notice', notice: refused }
    placed = true
    const trackId = placement.result.doc.tracks.find(track => track.clips.some(candidate => candidate.id === placement.clipId))!.id
    return { type: 'added', clipId: placement.clipId, nodeId: source.nodeId, trackId }
  } finally {
    source.release?.(placed)
  }
}
