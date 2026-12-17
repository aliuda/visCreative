import { describe, expect, it, vi } from 'vitest'
import { TimelineDoc, type NodeView, type TimelineClip } from '@vis/protocol'
import { createTimelineDraft } from './draft'
import type { LibraryAudioItem, TimelineEditorHost } from './types'
import { addLibraryAudio, type LibraryContext } from './library-audio-actions'
import { deleteClips, sameDocument } from './model/edit'
import { LIBRARY_AUDIO_DRAG_TYPE, libraryDragData, libraryOnCanvas, matchLibrary, readLibraryDrag } from './model/library'
import { NO_TRACKS } from './model/tracks'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 3000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const doc = (): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a')] },
  { id: 'm', kind: 'audio', muted: false, volume: 1, clips: [clip('music', { startMs: 0, outMs: 2000 })] },
] })
const item: LibraryAudioItem = { assetId: 'asset-song', assetVersionId: 'av-song-2', title: 'Song', tags: ['upbeat'], durationMs: 4000, onCanvas: false }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup(opts: { locked?: Set<string>; playhead?: number } = {}) {
  const node = deferred<{ nodeId: string; assetVersionId: string; release?(placed: boolean): void }>()
  const host: TimelineEditorHost = {
    node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: doc() } }] } as NodeView,
    nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})), preview: vi.fn(),
    commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn(),
    libraryAudio: vi.fn(async () => [item]), ensureAudioNode: vi.fn(() => node.promise),
  }
  const controller = createTimelineDraft(host)
  let alive = true
  const ctx: LibraryContext = { host, draft: () => controller.getSnapshot(), alive: () => alive, locked: () => opts.locked ?? NO_TRACKS, playhead: () => opts.playhead ?? 500 }
  return { host, controller, ctx, node, leave: () => { alive = false } }
}

describe('Library audio in the media bin (issue #29)', () => {
  it('resolves the canvas node first, then appends a clip pinned to it as one undo step', async () => {
    const { host, controller, ctx, node } = setup()
    const before = controller.getSnapshot().doc
    const pending = addLibraryAudio(ctx, item)
    expect(host.ensureAudioNode).toHaveBeenCalledWith(item)
    // Nothing reaches the timeline before the node exists
    expect(controller.getSnapshot().doc).toBe(before)
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    const outcome = await pending
    expect(outcome).toMatchObject({ type: 'added', nodeId: 'node-created' })
    const added = controller.getSnapshot().doc.tracks.flatMap(track => track.clips).find(candidate => candidate.source.nodeId === 'node-created')!
    expect(added).toMatchObject({ source: { nodeId: 'node-created', assetVersionId: 'av-song-2' }, inMs: 0, outMs: 4000 })
    // The first audio track is busy at the playhead (0–2000 at 500), so a second audio track takes the clip
    expect(controller.getSnapshot().doc.tracks.filter(track => track.kind === 'audio')).toHaveLength(2)
    expect(added.startMs).toBe(500)
    expect(TimelineDoc.safeParse(controller.getSnapshot().doc).success).toBe(true)
    controller.getSnapshot().undo()
    expect(sameDocument(controller.getSnapshot().doc, before)).toBe(true)
    controller.dispose()
  })

  it('places a dropped item on its track at the drop time and refuses an overlap there without asking for a node', async () => {
    const { host, controller, ctx, node } = setup()
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    expect(await addLibraryAudio(ctx, item, { trackId: 'm', atMs: 1000 })).toEqual({ type: 'notice', notice: 'overlap' })
    expect(host.ensureAudioNode).not.toHaveBeenCalled()
    const outcome = await addLibraryAudio(ctx, item, { trackId: 'm', atMs: 2500 })
    expect(outcome).toMatchObject({ type: 'added', trackId: 'm' })
    expect(controller.getSnapshot().doc.tracks[1]!.clips.map(candidate => candidate.startMs)).toEqual([0, 2500])
    controller.dispose()
  })

  it('reads the live draft after the host answers, so an edit made meanwhile survives', async () => {
    const { controller, ctx, node } = setup({ playhead: 3000 })
    const pending = addLibraryAudio(ctx, item)
    const deleted = deleteClips(controller.getSnapshot().doc, ['a'])
    if (!deleted.ok) throw new Error('delete failed')
    controller.getSnapshot().edit(deleted.doc, { immediate: true })
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    await pending
    const clips = controller.getSnapshot().doc.tracks.flatMap(track => track.clips.map(candidate => candidate.id))
    expect(clips).not.toContain('a')
    expect(controller.getSnapshot().doc.tracks[1]!.clips.map(candidate => candidate.startMs)).toEqual([0, 3000])
    controller.dispose()
  })

  it('never places on a locked track: drops refuse before creating a node, adds pass over it', async () => {
    const { host, controller, ctx, node } = setup({ locked: new Set(['m']), playhead: 2500 })
    expect(await addLibraryAudio(ctx, item, { trackId: 'm', atMs: 2500 })).toEqual({ type: 'notice', notice: 'locked' })
    expect(host.ensureAudioNode).not.toHaveBeenCalled()
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    const outcome = await addLibraryAudio(ctx, item)
    expect(outcome.type).toBe('added')
    const locked = controller.getSnapshot().doc.tracks.find(track => track.id === 'm')!
    expect(locked.clips.map(candidate => candidate.id)).toEqual(['music'])
    controller.dispose()
  })

  it('drops the result when the caller went away, and reports host failures', async () => {
    const first = setup()
    const pending = addLibraryAudio(first.ctx, item)
    first.leave()
    first.node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    expect(await pending).toEqual({ type: 'cancelled' })
    expect(sameDocument(first.controller.getSnapshot().doc, doc())).toBe(true)
    first.controller.dispose()
    const second = setup()
    second.node.reject(new Error('apply failed'))
    expect(await addLibraryAudio(second.ctx, item)).toEqual({ type: 'notice', notice: 'libraryAddFailed' })
    second.controller.dispose()
  })

  it('degrades on hosts without the seam and on items without a duration', async () => {
    const { host, controller, ctx } = setup()
    expect(await addLibraryAudio({ ...ctx, host: {} }, item)).toEqual({ type: 'notice', notice: 'unavailable' })
    const { durationMs: _duration, ...unknown } = item
    expect(await addLibraryAudio(ctx, unknown)).toEqual({ type: 'notice', notice: 'duration' })
    expect(host.ensureAudioNode).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('round-trips drag payloads, rejects foreign ones and searches titles and tags', () => {
    expect(LIBRARY_AUDIO_DRAG_TYPE).toMatch(/^application\//)
    expect(readLibraryDrag(libraryDragData(item))).toEqual(item)
    expect(readLibraryDrag('')).toBeNull()
    expect(readLibraryDrag('{"assetId":1}')).toBeNull()
    expect(readLibraryDrag('not json')).toBeNull()
    const other = { ...item, assetId: 'b', title: 'Rain ambience', tags: ['calm'] }
    expect(matchLibrary([item, other], 'UPBEAT').map(entry => entry.assetId)).toEqual(['asset-song'])
    expect(matchLibrary([item, other], 'rain').map(entry => entry.assetId)).toEqual(['b'])
    expect(matchLibrary([item, other], ' ')).toHaveLength(2)
  })

  it('refuses with zero host calls when four occupied or four locked audio tracks leave no room (review P1 #3)', async () => {
    const full: TimelineDoc = { version: 1, tracks: [
      { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a')] },
      ...['m1', 'm2', 'm3', 'm4'].map(id => ({ id, kind: 'audio' as const, muted: false, volume: 1, clips: [clip(`c-${id}`, { startMs: 0, outMs: 10_000 })] })),
    ] }
    const occupied = setup({ playhead: 500 })
    occupied.controller.getSnapshot().edit(full, { immediate: true })
    expect(await addLibraryAudio(occupied.ctx, item)).toEqual({ type: 'notice', notice: 'limit' })
    expect(occupied.host.ensureAudioNode).not.toHaveBeenCalled()
    occupied.controller.dispose()
    const empty = { ...full, tracks: full.tracks.map(track => track.kind === 'audio' ? { ...track, clips: [] } : track) }
    const locked = setup({ locked: new Set(['m1', 'm2', 'm3', 'm4']) })
    locked.controller.getSnapshot().edit(empty, { immediate: true })
    expect(await addLibraryAudio(locked.ctx, item)).toEqual({ type: 'notice', notice: 'limit' })
    expect(locked.host.ensureAudioNode).not.toHaveBeenCalled()
    locked.controller.dispose()
  })

  it('re-checks the live draft after the host answers and releases the node unused on a late refusal', async () => {
    const { controller, ctx, node } = setup()
    const release = vi.fn()
    const pending = addLibraryAudio(ctx, item, { trackId: 'm', atMs: 2500 })
    // Meanwhile another add fills the dropped range
    const filled = structuredClone(controller.getSnapshot().doc)
    filled.tracks[1]!.clips.push(clip('other', { startMs: 2500, outMs: 1000 }))
    controller.getSnapshot().edit(filled, { immediate: true })
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2', release })
    expect(await pending).toEqual({ type: 'notice', notice: 'overlap' })
    expect(release).toHaveBeenCalledExactlyOnceWith(false)
    expect(controller.getSnapshot().doc.tracks.flatMap(track => track.clips).some(candidate => candidate.source.nodeId === 'node-created')).toBe(false)
    controller.dispose()
  })

  it('releases the node as used after placing, and unused when the caller went away', async () => {
    const placed = setup()
    const release = vi.fn()
    placed.node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2', release })
    expect((await addLibraryAudio(placed.ctx, item)).type).toBe('added')
    expect(release).toHaveBeenCalledExactlyOnceWith(true)
    placed.controller.dispose()
    const gone = setup()
    const dropped = vi.fn()
    const pending = addLibraryAudio(gone.ctx, item)
    gone.leave()
    gone.node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2', release: dropped })
    expect(await pending).toEqual({ type: 'cancelled' })
    expect(dropped).toHaveBeenCalledExactlyOnceWith(false)
    gone.controller.dispose()
  })

  it('two adds resuming in one turn both land, even when the caller holds a rendered (stale) draft', async () => {
    const { controller, ctx, node } = setup({ playhead: 0 })
    // What a React part holds: the snapshot of its last render, which only reaches newer edits through latest()
    const rendered = controller.getSnapshot()
    const stale: LibraryContext = { ...ctx, draft: () => rendered.latest?.() ?? rendered }
    const drop = addLibraryAudio(stale, item, { trackId: 'm', atMs: 5000 })
    const click = addLibraryAudio(stale, item)
    node.resolve({ nodeId: 'node-created', assetVersionId: 'av-song-2' })
    expect((await drop).type).toBe('added')
    expect((await click).type).toBe('added')
    const placed = controller.getSnapshot().doc.tracks.flatMap(track => track.clips).filter(candidate => candidate.source.nodeId === 'node-created')
    expect(placed.map(candidate => candidate.startMs).sort((a, b) => a - b)).toEqual([0, 5000])
    controller.dispose()
  })
  it('round 2: the On canvas badge follows live nodes and clears when every using node is removed', () => {
    const audio = (nodeId: string, assetVersionId: string): NodeView => ({ nodeId, kind: 'audio', x: 0, y: 0, w: 1, h: 1, z: 1, layoutRevision: 1, slots: [{ slotId: `${nodeId}-main`, slotKey: 'main', contentType: 'audio', revision: 1, content: { type: 'asset', assetVersionId, mime: 'audio/wav' } }] })
    expect(libraryOnCanvas([audio('a', 'av-song-2')])(item)).toBe(true)
    expect(libraryOnCanvas([])(item)).toBe(false)
    // An older version on a node the library listed: shown while that node lives, cleared once it is removed
    const used = { ...item, onCanvas: true, usageNodeIds: ['old'] }
    expect(libraryOnCanvas([audio('old', 'av-song-1')])(used)).toBe(true)
    expect(libraryOnCanvas([])(used)).toBe(false)
    // Without a complete usage list the library's answer stands
    expect(libraryOnCanvas([])({ ...item, onCanvas: true })).toBe(true)
  })
})
