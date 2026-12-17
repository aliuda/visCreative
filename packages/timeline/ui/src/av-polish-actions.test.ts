import { describe, expect, it, vi } from 'vitest'
import type { NodeView, TimelineClip, TimelineDoc } from '@vis/protocol'
import { createTimelineDraft } from './draft'
import type { TimelineEditorHost } from './types'
import { runDetachAudio, runRemoveSilences, type ActionContext } from './av-polish-actions'
import { sameDocument, updateClip, useNewVersion, trimClip, deleteClips } from './model/edit'
import { changesLockedTrack } from './model/tracks'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 6000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const doc = (): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a'), clip('b', { startMs: 6000 })] },
  { id: 'm', kind: 'audio', muted: false, volume: 1, clips: [] },
] })
const sourceNode = (id: string): NodeView => ({ nodeId: `node_${id}`, kind: 'video', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [] })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup() {
  const analysis = deferred<{ durationMs: number; intervals: { startMs: number; endMs: number }[] | null }>()
  const peaks = deferred<never>()
  const host: TimelineEditorHost = {
    node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: doc() } }] } as NodeView,
    nodes: [sourceNode('a'), sourceNode('b')], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
    preview: vi.fn(() => peaks.promise), analyzeSilence: vi.fn(() => analysis.promise),
    commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn(),
  }
  const controller = createTimelineDraft(host)
  let alive = true
  const ctx: ActionContext = { host, draft: () => controller.getSnapshot(), alive: () => alive, kindOf: () => 'video' }
  return { host, controller, ctx, analysis, peaks, cancel: () => { alive = false } }
}
const settings = { thresholdDb: -35, minSilenceMs: 500, padMs: 120 }
const pause = { durationMs: 6000, intervals: [{ startMs: 2000, endMs: 4000 }] }

describe('Pack C actions against a live draft', () => {
  it('removes silences as one undo step when nothing changed meanwhile', async () => {
    const { controller, ctx, analysis } = setup()
    const before = controller.getSnapshot().doc
    const pending = runRemoveSilences(ctx, 'a', settings)
    analysis.resolve(pause)
    expect(await pending).toMatchObject({ type: 'silencesRemoved', removedCount: 1, removedMs: 1760 })
    expect(controller.getSnapshot().doc.tracks[0]!.clips).toHaveLength(3)
    controller.getSnapshot().undo()
    expect(sameDocument(controller.getSnapshot().doc, before)).toBe(true)
    controller.dispose()
  })

  it('drops the result when the caller moved on, without restoring a clip deleted meanwhile', async () => {
    const { controller, ctx, analysis, cancel } = setup()
    const pending = runRemoveSilences(ctx, 'a', settings)
    // The author selects B, deletes it, and the Inspector that started the analysis unmounts
    const deleted = deleteClips(controller.getSnapshot().doc, ['b'])
    if (!deleted.ok) throw new Error('delete failed')
    controller.getSnapshot().edit(deleted.doc, { immediate: true })
    cancel()
    analysis.resolve(pause)
    expect(await pending).toEqual({ type: 'cancelled' })
    expect(controller.getSnapshot().doc).toEqual(deleted.doc)
    controller.dispose()
  })

  it.each([
    ['a new version', (d: TimelineDoc) => useNewVersion(d, 'a', 'asset_a2', { kind: 'video', durationMs: 6000 })],
    ['a trim', (d: TimelineDoc) => trimClip(d, 'a', 'in', 500, { kind: 'video', durationMs: 6000 })],
    ['deletion', (d: TimelineDoc) => deleteClips(d, ['a'])],
  ] as const)('refuses analysis of an older state after %s, leaving the document as edited', async (_name, change) => {
    const { controller, ctx, analysis } = setup()
    const pending = runRemoveSilences(ctx, 'a', settings)
    const changed = change(controller.getSnapshot().doc)
    if (!changed.ok) throw new Error('setup edit failed')
    controller.getSnapshot().edit(changed.doc, { immediate: true })
    analysis.resolve(pause)
    expect(await pending).toEqual({ type: 'notice', notice: 'stale' })
    expect(controller.getSnapshot().doc).toEqual(changed.doc)
    controller.dispose()
  })

  it('checks detach against the version whose sound was probed', async () => {
    const { controller, ctx, peaks, host } = setup()
    // The preview resolves: the probed version has sound
    host.preview = vi.fn(async () => ({ kind: 'peaks' as const, durationMs: 6000, binsPerSecond: 50, peaks: [] }))
    const pending = runDetachAudio(ctx, 'a')
    const swapped = useNewVersion(controller.getSnapshot().doc, 'a', 'asset_a2', { kind: 'video', durationMs: 6000 })
    if (!swapped.ok) throw new Error('setup edit failed')
    controller.getSnapshot().edit(swapped.doc, { immediate: true })
    expect(await pending).toEqual({ type: 'notice', notice: 'stale' })
    expect(controller.getSnapshot().doc).toEqual(swapped.doc)
    void peaks
    controller.dispose()
  })

  it('detaches once the sound check passes and reports refusals that need no check', async () => {
    const { controller, ctx, host } = setup()
    host.preview = vi.fn(async () => ({ kind: 'peaks' as const, durationMs: 6000, binsPerSecond: 50, peaks: [] }))
    const outcome = await runDetachAudio(ctx, 'a')
    expect(outcome).toMatchObject({ type: 'detached', trackId: 'm' })
    expect(controller.getSnapshot().doc.tracks[1]!.clips).toHaveLength(1)
    const muted = updateClip(controller.getSnapshot().doc, 'b', { volume: 0 })
    if (!muted.ok) throw new Error('setup edit failed')
    controller.getSnapshot().edit(muted.doc, { immediate: true })
    expect(await runDetachAudio(ctx, 'b')).toEqual({ type: 'notice', notice: 'alreadyMuted' })
    host.preview = vi.fn(async () => { throw { data: { reason: 'media.no_audio' } } })
    const fresh = setup()
    fresh.host.preview = host.preview
    expect(await runDetachAudio(fresh.ctx, 'a')).toEqual({ type: 'notice', notice: 'noAudio' })
    controller.dispose()
    fresh.controller.dispose()
  })

  // Track lock (RFC 0024 amendment) composes with Pack C: the draft guard refuses, and the actions refuse first
  it('never edits a locked track and detaches past a locked audio track', async () => {
    const { controller, ctx, host, analysis } = setup()
    host.preview = vi.fn(async () => ({ kind: 'peaks' as const, durationMs: 6000, binsPerSecond: 50, peaks: [] }))
    let locked: ReadonlySet<string> = new Set(['v'])
    controller.setGuard((before, after) => changesLockedTrack(before, after, locked) ? 'locked' : undefined)
    const lockedCtx: ActionContext = { ...ctx, locked: () => locked }
    const before = controller.getSnapshot().doc
    expect(await runDetachAudio(lockedCtx, 'a')).toEqual({ type: 'notice', notice: 'locked' })
    expect(await runRemoveSilences(lockedCtx, 'a', settings)).toEqual({ type: 'notice', notice: 'locked' })
    expect(host.analyzeSilence).not.toHaveBeenCalled()
    // Without the up-front check the draft guard still refuses, so a lock set during analysis holds
    locked = new Set()
    const pending = runRemoveSilences(lockedCtx, 'a', settings)
    locked = new Set(['v'])
    analysis.resolve(pause)
    expect(await pending).toEqual({ type: 'notice', notice: 'locked' })
    expect(controller.getSnapshot().doc).toBe(before)
    // A locked audio track is never the target: the sound goes to a new track instead
    locked = new Set(['m'])
    const outcome = await runDetachAudio(lockedCtx, 'a')
    expect(outcome).toMatchObject({ type: 'detached' })
    if (outcome.type !== 'detached') throw new Error('expected a detach')
    expect(outcome.trackId).not.toBe('m')
    const tracks = controller.getSnapshot().doc.tracks
    expect(tracks.find(track => track.id === 'm')!.clips).toHaveLength(0)
    expect(tracks.find(track => track.id === outcome.trackId)!.clips).toHaveLength(1)
    controller.dispose()
  })
})
