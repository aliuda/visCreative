import { describe, expect, it, vi } from 'vitest'
import type { CanvasActions } from '@vis/canvas-ui'
import type { LibraryAsset, NodeView, SessionSummary, SpaceEvent, TimelineDoc } from '@vis/protocol'
import { LIBRARY_AUDIO_QUERY, findAudioNode, libraryAudioItem, timelineEditorHost, timelineExportRequest, unusedLibraryNode } from './timeline-editor'
import { emptyState } from './store'
import { RpcError } from './rpc'
import type { SpaceConnection } from './space'

const doc: TimelineDoc = { version: 1, tracks: [] }
const node: NodeView = { nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 320, h: 240, z: 1, layoutRevision: 1, slots: [
  { slotId: 'main', slotKey: 'main', contentType: 'timeline', revision: 4, content: { type: 'timeline', doc } },
] }

function fixture() {
  const state = emptyState()
  state.nodes.set(node.nodeId, node)
  const view = { space: { spaceId: 'project' }, ready: true, state }
  const call = vi.fn(async (method: string) => method === 'asset.get'
    ? { kind: 'video', version: 2, durationMs: 2000, width: 160, height: 90, fps: 29.97, url: '/private-media', path: 'private-path' }
    : { kind: 'peaks', peaks: [], durationMs: 0, binsPerSecond: 10 })
  const refreshNodes = vi.fn(async () => {})
  const conn = { getView: () => view, token: 'token', rpc: { call }, refreshNodes } as unknown as SpaceConnection
  const onApply = vi.fn(async () => {})
  const onMediaProcess = vi.fn(async () => ({}))
  const onMediaCancel = vi.fn(async () => ({}))
  const onDownload = vi.fn()
  const close = vi.fn()
  const focus = vi.fn()
  const host = timelineEditorHost({ conn, node, nodes: [node], actions: { onApply, onMediaProcess, onMediaCancel, onDownload } as unknown as CanvasActions, locale: 'en', close, focus, upload: vi.fn() })
  return { host, view, onApply, onMediaProcess, onMediaCancel, call, close, focus, refreshNodes, conn }
}

/** Library node creation against a fake server whose canvas.get is the truth, while the view may lag behind it */
function libraryHarness() {
  const f = fixture()
  const item = { assetId: 'asset-song', assetVersionId: 'av-song-2', title: 'Song', tags: [], durationMs: 4000, onCanvas: false }
  const server = new Map<string, NodeView>()
  const deleted: string[] = []
  const descriptions: string[] = []
  const gates: { create?: Promise<void>; read?: Promise<void>; fail?: boolean } = {}
  let created = 0
  f.call.mockImplementation((async (method: string, params: { ops: { op: string; nodeId?: string }[]; description?: string }) => {
    if (method === 'canvas.get') { await gates.read; return { nodes: [...server.values()] } }
    if (method !== 'canvas.apply') return {}
    const op = params.ops[0]!
    if (op.op === 'node.delete') {
      deleted.push(op.nodeId!)
      descriptions.push(params.description ?? '')
      server.delete(op.nodeId!)
      return { operationId: 'op', idMap: {}, slotRevisions: {}, eventSeq: 1 }
    }
    if (gates.fail) throw new Error('offline')
    await gates.create
    const nodeId = `node-${++created}`
    const fresh: NodeView = { nodeId, kind: 'audio', x: 10, y: 20, w: 360, h: 140, z: 3, layoutRevision: 1, title: 'Song', slots: [{ slotId: `${nodeId}-main`, slotKey: 'main', contentType: 'audio', revision: 1, content: { type: 'asset', assetVersionId: 'av-song-2', mime: 'audio/wav' } }] }
    server.set(nodeId, fresh)
    f.view.state.nodes.set(nodeId, fresh)
    return { operationId: 'op', idMap: { 'library-audio': nodeId }, placements: { 'library-audio': { x: 10, y: 20, w: 360, h: 140 } }, slotRevisions: { [`${nodeId}-main`]: 1 }, eventSeq: 2 }
  }) as never)
  const build = () => timelineEditorHost({ conn: f.conn, node, nodes: [node], actions: { onApply: vi.fn(), onMediaProcess: vi.fn(), onDownload: vi.fn() } as unknown as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
  return {
    ...f, item, server, deleted, gates, build,
    creates: () => created,
    deleteDescriptions: () => descriptions,
    /** Drop a node from the server and the view, as if the author deleted it */
    forget: (nodeId: string) => { server.delete(nodeId); f.view.state.nodes.delete(nodeId) },
  }
}

describe('Timeline editor host', () => {
  it('reports a timeline undo with its way back and never calls the canvas history', () => {
    const { conn, call, host } = fixture()
    // A host without notices leaves the report out
    expect(host.onHistory).toBeUndefined()
    const notify = vi.fn()
    const reverse = vi.fn()
    const reporting = timelineEditorHost({ conn, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', notify, close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    reporting.onHistory!('undo', reverse)
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: 'info', key: 'history', durationMs: 2400, text: 'Undone', action: { label: 'Redo', run: reverse } })
    reporting.onHistory!('redo', reverse)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Redone', action: { label: 'Undo', run: reverse } }))
    expect(call).not.toHaveBeenCalled()
  })

  it('sends {} for a default export and only the options the author changed (I1)', async () => {
    const { host, onMediaProcess } = fixture()
    expect(host.exportOptions).toBe(true)
    await host.export!(5, {})
    await host.export!(5, { audioOnly: false, quality: 'standard' })
    await host.export!(5, { audioOnly: true, quality: 'high' })
    await host.export!(5, { quality: 'draft' })
    expect((onMediaProcess.mock.calls as unknown as [{ params: unknown }][]).map(([request]) => request.params)).toEqual([{}, {}, { audioOnly: true }, { quality: 'draft' }])
    expect(timelineExportRequest(undefined)).toEqual({})
    // An In/Out range (issue #35) travels with the options; quality still drops out of an audio-only export
    expect(timelineExportRequest({ range: { startMs: 200, endMs: 800 }, audioOnly: true, quality: 'high' })).toEqual({ range: { startMs: 200, endMs: 800 }, audioOnly: true })
    expect(timelineExportRequest({ range: { startMs: 200, endMs: 800 }, quality: 'draft' })).toEqual({ range: { startMs: 200, endMs: 800 }, quality: 'draft' })
  })
  it('reports the submitted task ID, which is what Cancel is pinned to', async () => {
    const { host, onMediaProcess } = fixture()
    onMediaProcess.mockImplementationOnce((async (_request: unknown, started?: (task: { taskId: string }) => void) => { started?.({ taskId: 'mine' }); return {} }) as never)
    const started = vi.fn()
    await host.export!(5, undefined, started)
    expect(started).toHaveBeenCalledExactlyOnceWith('mine')
  })
  it('cancels through media.cancel, and offers no cancel or options where the host cannot (F1)', async () => {
    const { host, onMediaCancel, view, conn } = fixture()
    await host.cancelExport!('task-1')
    expect(onMediaCancel).toHaveBeenCalledExactlyOnceWith('task-1')
    view.space.spaceId = 'other'
    await expect(host.cancelExport!('task-1')).rejects.toThrow('project')
    view.space.spaceId = 'project'
    const withoutCancel = timelineEditorHost({ conn, node, nodes: [node], actions: { onApply: vi.fn(), onMediaProcess: vi.fn(), onDownload: vi.fn() } as unknown as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    expect(withoutCancel.cancelExport).toBeUndefined()
    expect(withoutCancel.exportOptions).toBe(true)
    // A hosted (cloud) connection runs exports elsewhere: neither options nor cancel are offered
    const hosted = { ...conn, mediaUrl: (id: string) => `https://cloud.example.com/${id}` } as unknown as SpaceConnection
    const cloud = timelineEditorHost({ conn: hosted, node, nodes: [node], actions: { onApply: vi.fn(), onMediaProcess: vi.fn(), onMediaCancel: vi.fn(), onDownload: vi.fn() } as unknown as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    expect(cloud.cancelExport).toBeUndefined()
    expect(cloud.exportOptions).toBeUndefined()
  })
  it('pins commit and export to the passed revision and maps conflicts only', async () => {
    const { host, onApply, onMediaProcess, refreshNodes } = fixture()
    expect(await host.commit(doc, 4)).toBe('ok')
    expect(onApply.mock.calls[0]).toEqual([[{ op: 'timeline.set', slotId: 'main', expectedRevision: 4, doc }], 'Edit timeline'])
    onApply.mockRejectedValueOnce(new RpcError('revision_conflict', 'Stale revision'))
    expect(await host.commit(doc, 4)).toBe('conflict')
    expect(refreshNodes).toHaveBeenCalledWith(['timeline'])
    onApply.mockRejectedValueOnce(new RpcError('unavailable', 'Disconnected'))
    await expect(host.commit(doc, 4)).rejects.toThrow('Disconnected')
    await host.export!(5)
    expect(onMediaProcess).toHaveBeenCalledWith({ operation: 'timeline.export', nodeId: 'timeline', slotId: 'main', expectedRevision: 5, params: {} })
  })
  it('issue #35 I1: sends {} for a full export and only the range for an In/Out export', async () => {
    const { host, onMediaProcess } = fixture()
    await host.export!(5, {})
    expect(onMediaProcess).toHaveBeenLastCalledWith({ operation: 'timeline.export', nodeId: 'timeline', slotId: 'main', expectedRevision: 5, params: {} })
    await host.export!(6, { range: { startMs: 1000, endMs: 2500, extra: true } as { startMs: number; endMs: number } })
    expect(onMediaProcess).toHaveBeenLastCalledWith({ operation: 'timeline.export', nodeId: 'timeline', slotId: 'main', expectedRevision: 6, params: { range: { startMs: 1000, endMs: 2500 } } })
  })
  it('uses authenticated preview routes and closes before focusing exports', async () => {
    const { host, call, close, focus } = fixture()
    expect(host.assetUrl('clip /1')).toBe('/assets/project/clip%20%2F1?t=token')
    expect(host.filmstripUrl('clip /1')).toBe('/previews/project/clip%20%2F1/filmstrip?t=token')
    await host.preview('asset', 'peaks')
    expect(call).toHaveBeenCalledWith('media.preview', { assetVersionId: 'asset', kind: 'peaks' })
    host.showOnCanvas('export')
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0]!)
    expect(focus).toHaveBeenCalledWith('export')
  })
  it('rejects editor mutations after the project changes', async () => {
    const { host, view, onApply, onMediaProcess } = fixture()
    view.space.spaceId = 'other'
    await expect(host.commit(doc, 4)).rejects.toThrow('project')
    await expect(host.export!(4)).rejects.toThrow('project')
    expect(onApply).not.toHaveBeenCalled()
    expect(onMediaProcess).not.toHaveBeenCalled()
  })
  it('deduplicates immutable asset metadata and returns only editor fields', async () => {
    const { host, call } = fixture()
    const results = await Promise.all([host.assetInfo('asset'), host.assetInfo('asset')])
    expect(results).toEqual([{ kind: 'video', version: 2, durationMs: 2000, width: 160, height: 90, fps: 29.97 }, { kind: 'video', version: 2, durationMs: 2000, width: 160, height: 90, fps: 29.97 }])
    await host.assetInfo('asset')
    expect(call.mock.calls.filter(([method]) => method === 'asset.get')).toHaveLength(1)
  })
  it('reads the latest agent writer and session title from the live project view', () => {
    const { host, view } = fixture()
    const write = (writer: NodeView['slots'][number]['writer']) => {
      const slot = { ...node.slots[0]! }
      if (writer) slot.writer = writer
      view.state.nodes.set(node.nodeId, { ...node, slots: [slot] })
    }
    expect(host.lastWriter?.()).toBeUndefined()
    view.state.sessions.set('agent', { sessionId: 'agent', title: 'Rough cut assistant' } as SessionSummary)
    write({ actor: 'agent', sessionId: 'agent' })
    expect(host.lastWriter?.()).toBe('Rough cut assistant')
    view.state.sessions.set('agent', { sessionId: 'agent', title: 'Renamed assistant' } as SessionSummary)
    expect(host.lastWriter?.()).toBe('Renamed assistant')
    for (const writer of [{ actor: 'user' }, { actor: 'system' }, { actor: 'agent' }, { actor: 'agent', sessionId: 'missing' }] as const) {
      write(writer)
      expect(host.lastWriter?.()).toBeUndefined()
    }
    write({ actor: 'agent', sessionId: 'agent' })
    view.space.spaceId = 'other'
    expect(host.lastWriter?.()).toBeUndefined()
  })
  it('RFC 0024 #45: wires snapshots to timeline.snapshot* for this slot and follows only its change events', async () => {
    const { host, call, conn, view } = fixture()
    const listeners = new Set<(event: SpaceEvent) => void>()
    ;(conn as { onEvent?: SpaceConnection['onEvent'] }).onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener) }
    const snapshots = timelineEditorHost({ conn, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() }).snapshots!
    // Canvas events rebuild the host; the editor keeps the same seam, so its list and listeners survive them
    expect(snapshots).toBe(host.snapshots)
    await snapshots.list()
    await snapshots.get('snap-1')
    await snapshots.create({ name: 'Director', doc })
    await snapshots.create({ name: 'Notes', note: 'tighter', doc })
    await snapshots.rename('snap-1', { name: 'Final', note: null })
    await snapshots.rename('snap-1', { name: 'Final' })
    await snapshots.delete('snap-1')
    const calls = call.mock.calls as unknown as [string, Record<string, unknown>][]
    expect(calls.map(([method, params]) => [method, { ...params, ...(params.requestId ? { requestId: 'id' } : {}) }])).toEqual([
      ['timeline.snapshotList', { slotId: 'main' }],
      ['timeline.snapshotGet', { snapshotId: 'snap-1' }],
      ['timeline.snapshotCreate', { requestId: 'id', slotId: 'main', name: 'Director', doc }],
      ['timeline.snapshotCreate', { requestId: 'id', slotId: 'main', name: 'Notes', note: 'tighter', doc }],
      ['timeline.snapshotRename', { snapshotId: 'snap-1', name: 'Final', note: null }],
      ['timeline.snapshotRename', { snapshotId: 'snap-1', name: 'Final' }],
      ['timeline.snapshotDelete', { snapshotId: 'snap-1' }],
    ])
    // Each save is its own request; a retry of one keeps its ID inside the RPC client
    expect(calls[2]![1].requestId).not.toBe(calls[3]![1].requestId)
    const changed = vi.fn()
    const unsubscribe = snapshots.subscribe(changed)
    const emit = (type: string, payload: unknown) => { for (const listener of listeners) listener({ seq: 1, type, entityType: 'timelineSnapshot', entityId: 'snap-1', payload, createdAt: 0 } as unknown as SpaceEvent) }
    emit('timeline.snapshotChanged', { slotId: 'other', snapshotId: 'snap-1' })
    emit('slot.revised', { slotId: 'main' })
    emit('timeline.snapshotChanged', { slotId: 'main', snapshotId: 'snap-1', deleted: true })
    expect(changed).toHaveBeenCalledTimes(1)
    unsubscribe()
    emit('timeline.snapshotChanged', { slotId: 'main', snapshotId: 'snap-1' })
    expect(changed).toHaveBeenCalledTimes(1)
    view.space.spaceId = 'other'
    await expect(snapshots.list()).rejects.toThrow('project')
  })
  it('RFC 0024 #45: hides snapshots on a hosted project, whose relay does not serve them', () => {
    const { conn } = fixture()
    const hosted = { ...conn, mediaUrl: (id: string) => `https://cloud.example.com/${id}` } as unknown as SpaceConnection
    const cloud = timelineEditorHost({ conn: hosted, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    expect(cloud.snapshots).toBeUndefined()
  })

  it('issues #28/#29: reads beats and library audio, and reuses or creates the audio node clips pin', async () => {
    const { host, call, view, refreshNodes } = fixture()
    const song = { assetId: 'asset-song', kind: 'audio', origin: 'import', displayName: 'Song', category: null, effectiveCategory: null, tags: ['upbeat'], archived: false, revision: 1, createdAt: 1, labeledBy: null, userFields: [],
      latest: { assetVersionId: 'av-song-2', assetId: 'asset-song', version: 2, kind: 'audio', mime: 'audio/wav', durationMs: 4000, url: '/x' }, versionCount: 2, usage: { count: 0, nodeIds: [] }, entityIds: [] } as LibraryAsset
    call.mockImplementation((async (method: string, params: Record<string, unknown>) => {
      if (method === 'media.preview') return { kind: 'beats', durationMs: 4000, bpm: 120, beatsMs: [0, 500], confidence: 0.9 }
      if (method === 'asset.list') return { items: [song, { ...song, assetId: 'clip', kind: 'video' }] }
      if (method === 'canvas.apply') return { idMap: { 'library-audio': 'node-new' }, eventSeq: 9, params }
      return {}
    }) as never)
    expect(await host.detectBeats!('av-song-2')).toMatchObject({ kind: 'beats', bpm: 120 })
    expect(call).toHaveBeenCalledWith('media.preview', { assetVersionId: 'av-song-2', kind: 'beats' })
    const items = await host.libraryAudio!()
    expect(call).toHaveBeenCalledWith('asset.list', { kind: 'audio', archived: false, usage: 'all', limit: 200 })
    expect(LIBRARY_AUDIO_QUERY).toEqual({ kind: 'audio', archived: false, usage: 'all', limit: 200 })
    expect(items).toEqual([{ assetId: 'asset-song', assetVersionId: 'av-song-2', title: 'Song', tags: ['upbeat'], durationMs: 4000, onCanvas: false, usageNodeIds: [] }])
    // No node holds the version yet: one is created beside the timeline, refreshed, and returned
    const placed = await host.ensureAudioNode!(items[0]!)
    expect(placed).toMatchObject({ nodeId: 'node-new', assetVersionId: 'av-song-2' })
    placed.release!(true)
    const apply = call.mock.calls.find(([method]) => method === 'canvas.apply') as unknown as [string, { ops: { op: string; kind: string; content: unknown }[]; description: string }]
    expect(apply[1].ops).toEqual([expect.objectContaining({ op: 'node.create', kind: 'audio', title: 'Song', content: { assetVersionId: 'av-song-2' } })])
    expect(apply[1].description).toBe('Place library audio on the canvas')
    expect(refreshNodes).toHaveBeenCalledWith(['node-new'])
    // A live node already showing that exact version is reused without another canvas.apply
    const existing: NodeView = { nodeId: 'node-old', kind: 'audio', x: 0, y: 0, w: 1, h: 1, z: 2, layoutRevision: 1, slots: [{ slotId: 'a', slotKey: 'main', contentType: 'audio', revision: 1, content: { type: 'asset', assetVersionId: 'av-song-2', mime: 'audio/wav' } }] }
    view.state.nodes.set(existing.nodeId, existing)
    const applies = call.mock.calls.filter(([method]) => method === 'canvas.apply').length
    expect(await host.ensureAudioNode!(items[0]!)).toEqual({ nodeId: 'node-old', assetVersionId: 'av-song-2' })
    expect(call.mock.calls.filter(([method]) => method === 'canvas.apply').length).toBe(applies)
    expect(findAudioNode([existing], 'av-song-1')).toBeUndefined()
    expect(libraryAudioItem({ ...song, displayName: undefined, usage: { count: 1, nodeIds: ['n'] } } as unknown as LibraryAsset, 'Audio')).toMatchObject({ title: 'Audio', onCanvas: true, usageNodeIds: ['n'] })
    // A capped usage list cannot prove every using node is gone, so the badge keeps the server's answer
    expect(libraryAudioItem({ ...song, usage: { count: 21, nodeIds: ['n'] } } as unknown as LibraryAsset, 'Audio')).not.toHaveProperty('usageNodeIds')
  })
  it('issues #28/#29: a hosted project offers neither beats nor the library', () => {
    const { conn } = fixture()
    const hosted = { ...conn, mediaUrl: (id: string) => `https://cloud.example.com/${id}` } as unknown as SpaceConnection
    const cloud = timelineEditorHost({ conn: hosted, node, nodes: [node], actions: { onApply: vi.fn(), onMediaProcess: vi.fn(), onDownload: vi.fn() } as unknown as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    expect(cloud.detectBeats).toBeUndefined()
    expect(cloud.libraryAudio).toBeUndefined()
    expect(cloud.ensureAudioNode).toBeUndefined()
  })

  it('RFC 0058 2.2: offers shots locally as one lasting object, and nothing on a hosted project', async () => {
    const { host, conn, call } = fixture()
    const build = (conn: SpaceConnection) => timelineEditorHost({ conn, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    // Canvas events rebuild the host; unsaved labels in the editor hang on this object staying the same
    expect(build(conn).shots).toBe(host.shots)
    call.mockResolvedValueOnce({ labels: [] } as never)
    expect(await host.shots!.labels('clip')).toEqual([])
    expect(call).toHaveBeenCalledWith('media.shotLabels', { assetVersionId: 'clip' })
    expect(build({ ...conn, mediaUrl: (id: string) => `https://cloud.example.com/${id}` } as unknown as SpaceConnection).shots).toBeUndefined()
  })

  it('edit-perf Phase 2: scrub proxies come from the local route only; a hosted project has no scrub source', async () => {
    const { conn, call } = fixture()
    const proxy = { file: '0-8000-540-h264_nvenc-r1-ab12cd34.mp4', rangeStartMs: 0, rangeEndMs: 8000, firstMs: 0, offsetMs: 0, height: 540 }
    call.mockImplementation(async () => ({ clips: [{ state: 'slow', proxy }, { state: 'fast' }] }) as never)
    const local = timelineEditorHost({ conn, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    const clips = [{ assetVersionId: 'v/1', fromMs: 0, toMs: 4000, height: 1080 }, { assetVersionId: 'w', fromMs: 0, toMs: 1000, height: 1080 }]
    expect(await local.scrub!(clips)).toEqual([{ state: 'slow', proxy: { ...proxy, url: `/scrub/project/v%2F1/${proxy.file}?t=token` } }, { state: 'fast' }])
    expect(call).toHaveBeenCalledWith('media.scrub', { clips })
    expect(local).not.toHaveProperty('scrubUrl')
    const hosted = { ...conn, mediaUrl: (id: string) => `https://cloud.example.com/${id}` } as unknown as SpaceConnection
    const cloud = timelineEditorHost({ conn: hosted, node, nodes: [node], actions: {} as CanvasActions, locale: 'en', close: vi.fn(), focus: vi.fn(), upload: vi.fn() })
    expect(cloud.scrub).toBeUndefined()
  })

  it('review P1 #2/#3: concurrent library adds share one node creation across host rebuilds and remove it when unused', async () => {
    const h = libraryHarness()
    let releaseCreate!: () => void
    h.gates.create = new Promise<void>(resolve => { releaseCreate = resolve })
    // A drop and a click from two hosts: the editor rebuilds its host on every canvas event
    const drop = h.build().ensureAudioNode!(h.item)
    const click = h.build().ensureAudioNode!(h.item)
    releaseCreate()
    const [first, second] = await Promise.all([drop, click])
    expect([first.nodeId, second.nodeId]).toEqual(['node-1', 'node-1'])
    expect(h.creates()).toBe(1)
    expect(h.refreshNodes).toHaveBeenCalledWith(['node-1'])
    // One placed a clip: the node stays even though the other was refused, and a later add reuses it
    first.release!(false)
    second.release!(true)
    const again = await h.build().ensureAudioNode!(h.item)
    expect(again).toMatchObject({ nodeId: 'node-1' })
    expect(again.release).toBeUndefined()
    expect(h.deleted).toEqual([])
    // A creation whose every holder placed nothing is removed again (refused late)
    h.forget('node-1')
    const lone = await h.build().ensureAudioNode!(h.item)
    expect(lone.nodeId).toBe('node-2')
    lone.release!(false)
    lone.release!(false)
    await vi.waitFor(() => expect(h.deleted).toEqual(['node-2']))
    expect(h.deleteDescriptions()).toEqual(['Remove unused library audio'])
  })
  it('round 2: a node edited after node.create, before the editor saw it, is never deleted by refusal cleanup', async () => {
    const h = libraryHarness()
    const lone = await h.build().ensureAudioNode!(h.item)
    // Renamed on the server right after creation (layout revision 1 -> 2); the baseline comes from the create response
    h.server.set('node-1', { ...h.server.get('node-1')!, title: 'Renamed', layoutRevision: 2 })
    lone.release!(false)
    // The next add waits for that cleanup, then reuses the kept node
    expect((await h.build().ensureAudioNode!(h.item)).nodeId).toBe('node-1')
    expect(h.deleted).toEqual([])
    // A moved node and a node with a newer slot revision are kept the same way
    for (const [id, change] of [['node-2', { x: 99, layoutRevision: 2 }], ['node-3', { slots: [{ ...h.server.get('node-1')!.slots[0]!, slotId: 'node-3-main', revision: 2 }] }]] as const) {
      h.forget(h.creates() ? `node-${h.creates()}` : '')
      const created = await h.build().ensureAudioNode!(h.item)
      expect(created.nodeId).toBe(id)
      h.server.set(id, { ...h.server.get(id)!, ...change } as NodeView)
      created.release!(false)
      await h.build().ensureAudioNode!(h.item)
    }
    expect(h.deleted).toEqual([])
  })
  it('round 2: a retry racing refusal cleanup waits for it and never receives the node being deleted', async () => {
    const h = libraryHarness()
    const lone = await h.build().ensureAudioNode!(h.item)
    let releaseRead!: () => void
    h.gates.read = new Promise<void>(resolve => { releaseRead = resolve })
    lone.release!(false)
    // The retry starts while cleanup still reads the canvas; it must neither join nor reuse node-1 nor create yet
    let settled = false
    const retry = h.build().ensureAudioNode!(h.item).then(source => { settled = true; return source })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    expect(h.creates()).toBe(1)
    releaseRead()
    // node-1 is deleted on the server while the view still lists it (its delete event has not arrived)
    const fresh = await retry
    expect(h.deleted).toEqual(['node-1'])
    expect(h.view.state.nodes.has('node-1')).toBe(true)
    expect(fresh.nodeId).toBe('node-2')
    fresh.release!(true)
  })
  it('round 2: a timeline that pins the node while cleanup runs keeps it, and the retry reuses it', async () => {
    const h = libraryHarness()
    const lone = await h.build().ensureAudioNode!(h.item)
    let releaseRead!: () => void
    h.gates.read = new Promise<void>(resolve => { releaseRead = resolve })
    lone.release!(false)
    const retry = h.build().ensureAudioNode!(h.item)
    // Another editor saves a timeline whose clip pins node-1 before the fresh read
    const clip = { id: 'c', source: { nodeId: 'node-1', assetVersionId: 'av-song-2' }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0 }
    h.server.set('other-cut', { ...node, nodeId: 'other-cut', inputs: ['node-1'], slots: [{ slotId: 'o', slotKey: 'main', contentType: 'timeline', revision: 2, content: { type: 'timeline', doc: { version: 1, tracks: [{ id: 'm', kind: 'audio', muted: false, volume: 1, clips: [clip] }] } } }] })
    releaseRead()
    expect((await retry).nodeId).toBe('node-1')
    expect(h.deleted).toEqual([])
    expect(h.creates()).toBe(1)
  })
  it('review P1 #2: a failed creation is forgotten so the next add tries again', async () => {
    const h = libraryHarness()
    h.gates.fail = true
    await expect(h.build().ensureAudioNode!(h.item)).rejects.toThrow('offline')
    h.gates.fail = false
    expect((await h.build().ensureAudioNode!(h.item)).nodeId).toBe('node-1')
  })
  it('round 2: only an untouched node that nothing pins counts as unused', () => {
    const created = { nodeId: 'n', title: 'Song', placement: { x: 0, y: 0, w: 1, h: 1 }, slotRevisions: { s: 1 } }
    const live: NodeView = { nodeId: 'n', kind: 'audio', x: 0, y: 0, w: 1, h: 1, z: 1, layoutRevision: 1, title: 'Song', slots: [{ slotId: 's', slotKey: 'main', contentType: 'audio', revision: 1, content: { type: 'asset', assetVersionId: 'av', mime: 'audio/wav' } }] }
    expect(unusedLibraryNode([live], created)).toBe(true)
    expect(unusedLibraryNode([], created)).toBe(false)
    expect(unusedLibraryNode([{ ...live, layoutRevision: 2 }], created)).toBe(false)
    expect(unusedLibraryNode([{ ...live, title: 'Renamed' }], created)).toBe(false)
    expect(unusedLibraryNode([{ ...live, y: 5 }], created)).toBe(false)
    expect(unusedLibraryNode([{ ...live, slots: [{ ...live.slots[0]!, revision: 2 }] }], created)).toBe(false)
    expect(unusedLibraryNode([live, { ...node, nodeId: 'cut', inputs: ['n'] }], created)).toBe(false)
    const pinned: NodeView = { ...node, slots: [{ slotId: 'main', slotKey: 'main', contentType: 'timeline', revision: 5, content: { type: 'timeline', doc: { version: 1, tracks: [{ id: 'm', kind: 'audio', muted: false, volume: 1, clips: [{ id: 'c', source: { nodeId: 'n', assetVersionId: 'av' }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0 }] }] } } }] }
    expect(unusedLibraryNode([live, pinned], created)).toBe(false)
  })
})

it('forwards an Auto transcription refresh for the pinned clip', async () => {
  const { host, call } = fixture()
  const source = { nodeId: node.nodeId, assetVersionId: 'audio' }
  const options = { engine: 'auto' as const, range: { startMs: 0, endMs: 500 }, refresh: true }
  await host.transcribe!(source, options)
  expect(call).toHaveBeenCalledWith('media.transcribe', { ...source, slotId: 'main', ...options })
})
