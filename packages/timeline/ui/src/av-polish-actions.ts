import type { TimelineClip, TimelineDoc } from '@vis/protocol'
import type { TimelineDraft, TimelineEditorHost } from './types'
import { detachAudio, removeClipSilences, type PolishReason } from './model/av-polish'
import { locateClip } from './model/edit'

/**
 * Pack C: the asynchronous halves of Detach audio and Remove silences, kept free of React so their races can be
 * tested with a real draft. Both wait for the host, then act only if the caller is still current and the clip still
 * plays exactly what was checked; otherwise nothing changes.
 */

export type SourceKind = 'video' | 'audio' | 'image' | undefined
export type SilenceSettings = { thresholdDb: number; minSilenceMs: number; padMs: number }
export type ActionContext = {
  host: Pick<TimelineEditorHost, 'preview' | 'analyzeSilence' | 'nodes'>
  /** The live draft at the moment of reading, never a copy captured when the action started */
  draft(): TimelineDraft
  /** False once the caller unmounted or moved to another clip: the result is dropped silently */
  alive(): boolean
  kindOf(assetVersionId: string, nodeId: string): SourceKind
  /** Session-locked track IDs at the moment of reading: Detach audio never targets a locked audio track */
  locked?(): ReadonlySet<string>
}
export type ActionNotice = PolishReason | 'stale' | 'silenceUnavailable' | 'sourceMissing' | 'silenceFailed' | 'audioCheckFailed' | 'captions' | 'locked'
export type ActionOutcome =
  | { type: 'cancelled' }
  | { type: 'notice'; notice: ActionNotice }
  | { type: 'detached'; trackId: string; doc: TimelineDoc }
  | { type: 'silencesRemoved'; removedCount: number; removedMs: number; limited: boolean }

type Target = Pick<TimelineClip, 'inMs' | 'outMs' | 'speed'> & { assetVersionId: string }
const targetOf = (clip: TimelineClip): Target => ({ assetVersionId: clip.source.assetVersionId, inMs: clip.inMs, outMs: clip.outMs, speed: clip.speed })

/** The clip still exists with the same pinned version, range and speed, so the checked media still applies. */
function unchanged(ctx: ActionContext, clipId: string, target: Target) {
  const entry = locateClip(ctx.draft().doc, clipId)
  return !!entry && entry.clip.source.assetVersionId === target.assetVersionId && entry.clip.inMs === target.inMs &&
    entry.clip.outMs === target.outMs && (entry.clip.speed ?? 1) === (target.speed ?? 1)
}

const reasonOf = (error: unknown) => {
  if (!error || typeof error !== 'object') return undefined
  const failure = error as { data?: { reason?: unknown }; details?: { reason?: unknown } }
  const reason = failure.data?.reason ?? failure.details?.reason
  return typeof reason === 'string' ? reason : undefined
}

/** Peaks preview is cached per immutable version and refuses with media.no_audio for video without sound. */
export async function sourceHasAudio(host: Pick<TimelineEditorHost, 'preview'>, assetVersionId: string): Promise<boolean> {
  try {
    await host.preview(assetVersionId, 'peaks')
    return true
  } catch (error) {
    if (reasonOf(error) === 'media.no_audio') return false
    throw error
  }
}

/** Refusals that need no media check, so they never wait on the network. */
export function detachPrecheck(ctx: ActionContext, clipId: string): ActionNotice | null {
  const entry = locateClip(ctx.draft().doc, clipId)
  if (!entry) return 'missing'
  if (ctx.locked?.().has(entry.track.id)) return 'locked'
  const result = detachAudio(ctx.draft().doc, clipId, { kind: ctx.kindOf(entry.clip.source.assetVersionId, entry.clip.source.nodeId), hasAudio: true, locked: ctx.locked?.() })
  return result.ok ? null : result.reason
}

export async function runDetachAudio(ctx: ActionContext, clipId: string): Promise<ActionOutcome> {
  const entry = locateClip(ctx.draft().doc, clipId)
  if (!entry) return { type: 'notice', notice: 'missing' }
  const target = targetOf(entry.clip)
  const kind = ctx.kindOf(target.assetVersionId, entry.clip.source.nodeId)
  let hasAudio: boolean
  try { hasAudio = await sourceHasAudio(ctx.host, target.assetVersionId) } catch {
    return ctx.alive() ? { type: 'notice', notice: 'audioCheckFailed' } : { type: 'cancelled' }
  }
  if (!ctx.alive()) return { type: 'cancelled' }
  if (!unchanged(ctx, clipId, target)) return { type: 'notice', notice: 'stale' }
  const draft = ctx.draft()
  const result = detachAudio(draft.doc, clipId, { kind, hasAudio, locked: ctx.locked?.() })
  if (!result.ok) return { type: 'notice', notice: result.reason }
  const refused = draft.edit(result.doc, { immediate: true })
  return refused ? { type: 'notice', notice: refused } : { type: 'detached', trackId: result.trackId, doc: result.doc }
}

export async function runRemoveSilences(ctx: ActionContext, clipId: string, settings: SilenceSettings): Promise<ActionOutcome> {
  const entry = locateClip(ctx.draft().doc, clipId)
  if (!entry) return { type: 'notice', notice: 'missing' }
  // The draft refuses the edit anyway; refusing first spares an analysis whose result could not apply
  if (ctx.locked?.().has(entry.track.id)) return { type: 'notice', notice: 'locked' }
  if (!ctx.host.analyzeSilence) return { type: 'notice', notice: 'silenceUnavailable' }
  const kind = ctx.kindOf(entry.clip.source.assetVersionId, entry.clip.source.nodeId)
  if (kind === 'image') return { type: 'notice', notice: 'kind' }
  if (!ctx.host.nodes.some(node => node.nodeId === entry.clip.source.nodeId)) return { type: 'notice', notice: 'sourceMissing' }
  const target = targetOf(entry.clip)
  let intervals: { startMs: number; endMs: number }[] | null
  try {
    intervals = (await ctx.host.analyzeSilence({ nodeId: entry.clip.source.nodeId, assetVersionId: target.assetVersionId }, { thresholdDb: settings.thresholdDb, minSilenceMs: settings.minSilenceMs })).intervals
  } catch (error) {
    if (!ctx.alive()) return { type: 'cancelled' }
    return { type: 'notice', notice: reasonOf(error) === 'media.no_audio' ? 'noAudio' : 'silenceFailed' }
  }
  if (!ctx.alive()) return { type: 'cancelled' }
  if (!intervals) return { type: 'notice', notice: 'silenceUnavailable' }
  // Pauses were found in this version and range; a new version or a trim meanwhile would cut the wrong words
  if (!unchanged(ctx, clipId, target)) return { type: 'notice', notice: 'stale' }
  const draft = ctx.draft()
  const result = removeClipSilences(draft.doc, clipId, intervals, { padMs: settings.padMs, sourceKind: kind, captionLinkage: draft.captionLinkage })
  if (!result.ok) return { type: 'notice', notice: result.reason }
  const refused = draft.edit(result.doc, { immediate: true })
  return refused ? { type: 'notice', notice: refused } : { type: 'silencesRemoved', removedCount: result.removedCount, removedMs: result.removedMs, limited: result.limited }
}
