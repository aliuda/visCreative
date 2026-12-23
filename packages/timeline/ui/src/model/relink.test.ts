import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaKind, MediaProxyView, MediaSourceView, NodeView, RelinkCandidate, RelinkMatch, TimelineDoc } from '@vis/protocol'
import { LocaleProvider, messagesFor } from '@vis/ui-kit'
import { RELINK_DOC } from '../../../../protocol/src/relink-vectors'
import { createTimelineDraft } from '../draft'
import { hasProxy, ProxyBadge } from '../SourceRelink'
import { relinkMessages } from '../relink-messages'
import type { TimelineEditorHost, TimelineRelinkHost } from '../types'
import { applyRelink, candidateKey, clipVersions, createProxyStore, createSourceWatch, newRelinkSession, pastedPaths, pickedCandidate, scanSources, type RelinkChoice, type RelinkContext } from './relink'
import { changesLockedTrack } from './tracks'

const source = (id: string, extra: Partial<MediaSourceView> = {}): MediaSourceView => ({ assetVersionId: id, state: 'missing', kind: 'video', name: `${id}.mov`, durationMs: 10_000, ...extra })
const file = (path: string, extra: Partial<RelinkCandidate> = {}): RelinkCandidate =>
  ({ candidateId: path, kind: 'video', name: path.split('/').pop()!, durationMs: 10_000, from: { type: 'file', path }, matched: ['name', 'duration'], conflicts: [], ...extra })
const version = (id: string, nodeId?: string): RelinkCandidate => ({ ...file(id), from: { type: 'version', assetVersionId: id, ...(nodeId ? { nodeId } : {}) } })
const exact = (path: string) => file(path, { matched: ['content', 'duration'] })
const match = (state: RelinkMatch['state'], ...candidates: RelinkCandidate[]): RelinkMatch => ({ assetVersionId: 'gone', state, candidates })
const mediaNode = (nodeId: string, assetVersionId: string): NodeView => ({ nodeId, kind: 'video', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1,
  slots: [{ slotId: nodeId, slotKey: 'main', revision: 1, contentType: 'video', content: { type: 'asset', assetVersionId, mime: 'video/mp4' } }] })
async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve() }
afterEach(() => { vi.useRealTimers() })

/** A real draft over a fake host, so commits and undo steps are counted where they happen */
function fixture(doc: TimelineDoc = RELINK_DOC) {
  const order: string[] = []
  const commit = vi.fn(async (_doc: TimelineDoc, _revision: number): Promise<'ok' | 'conflict'> => { order.push('commit'); return 'ok' })
  const node: NodeView = { nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc } }] }
  const editorHost = { node, nodes: [], commit } as unknown as TimelineEditorHost
  const controller = createTimelineDraft(editorHost)
  const nodes: NodeView[] = []
  let locked: ReadonlySet<string> = new Set()
  controller.setGuard((before, after) => changesLockedTrack(before, after, locked) ? 'locked' : undefined)
  const relink = {
    status: vi.fn(async () => []), scan: vi.fn(), pickFolder: vi.fn(), proxies: vi.fn(), clearProxies: vi.fn(), subscribe: vi.fn(() => () => {}),
    restore: vi.fn(async (id: string, _path: string) => { order.push(`restore ${id}`); return [id] }),
    importFile: vi.fn(async (path: string): Promise<{ assetVersionId: string; kind: MediaKind; durationMs?: number }> => { order.push(`import ${path}`); return { assetVersionId: `v:${path}`, kind: 'video', durationMs: 10_000 } }),
    place: vi.fn(async (items: readonly { assetVersionId: string }[]) => { order.push(`place ${items.length}`); return items.map(item => `n:${item.assetVersionId}`) }),
  } satisfies TimelineRelinkHost
  let cancelled = false
  const ctx: RelinkContext = { relink, session: newRelinkSession(), draft: () => controller.getSnapshot(), locked: () => locked, nodes: () => nodes, cancelled: () => cancelled }
  return { order, commit, controller, editorHost, relink, ctx, nodes, node, lock: (...ids: string[]) => { locked = new Set(ids) }, cancel: () => { cancelled = true }, doc: () => controller.getSnapshot().doc }
}
const swaps = (): RelinkChoice[] => [{ source: source('gone'), candidate: file('/new/a.mov') }, { source: source('kept'), candidate: file('/new/b.mov') }]
const pins = (doc: TimelineDoc) => doc.tracks.flatMap(track => track.clips.map(clip => `${clip.id} ${clip.source.nodeId} ${clip.source.assetVersionId}`))

describe('relink choices', () => {
  it('preselects exact and unique only; ambiguous always waits for the author', () => {
    const [a, b] = [file('/a'), file('/b')]
    expect(pickedCandidate(match('exact', a, b), new Map())).toBe(a)
    expect(pickedCandidate(match('unique', a, b), new Map())).toBe(a)
    expect(pickedCandidate(match('ambiguous', a), new Map())).toBeUndefined()
    expect(pickedCandidate(match('none'), new Map())).toBeUndefined()
    expect(pickedCandidate(undefined, new Map())).toBeUndefined()
  })
  it('keeps the choice of the author across scans, leaving offline included', () => {
    const picks = new Map([['gone', candidateKey(file('/b'))]])
    expect(pickedCandidate(match('ambiguous', file('/a'), file('/b', { candidateId: 'other id' })), picks)?.candidateId).toBe('other id')
    expect(pickedCandidate(match('ambiguous', file('/a')), picks)).toBeUndefined()
    expect(pickedCandidate(match('exact', file('/a')), new Map([['gone', null]]))).toBeUndefined()
  })
  it('reads copied paths, one per line and without quotes', () => {
    expect(pastedPaths(' "/a b/c.mov"\r\n/d\n\n\'/e\'\n/d')).toEqual(['/a b/c.mov', '/d', '/e'])
    expect(pastedPaths("/it's/here")).toEqual(["/it's/here"])
  })
  it('asks a pending scan again and stops once nobody waits', async () => {
    const ready = { status: 'ready' as const, matches: [], files: 2, truncated: false }
    const scan = vi.fn().mockResolvedValueOnce({ status: 'pending', retryAfterMs: 1 }).mockResolvedValue(ready)
    const wait = vi.fn(async () => {})
    expect(await scanSources({ scan }, ['gone'], ['/a'], () => false, wait)).toBe(ready)
    expect(wait).toHaveBeenCalledExactlyOnceWith(250)
    expect(scan.mock.calls).toEqual([[['gone'], ['/a']], [['gone'], ['/a']]])
    let cancelled = false
    const endless = vi.fn(async () => { cancelled = true; return { status: 'pending' as const, retryAfterMs: 1 } })
    expect(await scanSources({ scan: endless }, ['gone'], [], () => cancelled, wait)).toBeUndefined()
    expect(endless).toHaveBeenCalledTimes(1)
  })
})

describe('applying a relink', () => {
  it('relinks several sources on several tracks with exactly one commit and one undo step', async () => {
    const { ctx, commit, controller, doc, order, relink } = fixture()
    expect(await applyRelink(swaps(), ctx)).toEqual({ status: 'done', restored: [], relinked: ['gone', 'kept'], clips: 4, placed: 2 })
    await settle()
    expect(order).toEqual(['import /new/a.mov', 'import /new/b.mov', 'place 2', 'commit'])
    expect(relink.place).toHaveBeenCalledExactlyOnceWith([{ assetVersionId: 'v:/new/a.mov', kind: 'video', title: 'a.mov' }, { assetVersionId: 'v:/new/b.mov', kind: 'video', title: 'b.mov' }])
    expect(commit).toHaveBeenCalledExactlyOnceWith(doc(), 1)
    expect(controller.getSnapshot()).toMatchObject({ undoDepth: 1, saveState: 'saved', baseRevision: 2 })
    expect(pins(doc())).toEqual(['c1 n:v:/new/a.mov v:/new/a.mov', 'c2 n:v:/new/b.mov v:/new/b.mov', 'c3 n:v:/new/a.mov v:/new/a.mov', 'c4 n:v:/new/a.mov v:/new/a.mov'])
    // Everything but the source stays as it was
    const bare = (value: TimelineDoc) => value.tracks.map(track => track.clips.map(({ source: _source, ...clip }) => clip))
    expect(bare(doc())).toEqual(bare(RELINK_DOC))
    controller.getSnapshot().undo()
    expect(doc()).toEqual(RELINK_DOC)
    expect(controller.getSnapshot().canUndo).toBe(false)
  })
  it('restores exact matches first, and restoring alone never touches the timeline', async () => {
    const mixed = fixture()
    expect(await applyRelink([swaps()[1]!, { source: source('gone'), candidate: exact('/old/x.mov') }], mixed.ctx)).toMatchObject({ status: 'done', restored: ['gone'], relinked: ['kept'], clips: 1 })
    await settle()
    expect(mixed.order).toEqual(['restore gone', 'import /new/b.mov', 'place 1', 'commit'])
    const only = fixture()
    only.relink.restore.mockResolvedValue(['gone', 'twin'])
    expect(await applyRelink([{ source: source('gone'), candidate: exact('/x') }, { source: source('twin'), candidate: exact('/x') }], only.ctx)).toEqual({ status: 'done', restored: ['gone', 'twin'], relinked: [], clips: 0, placed: 0 })
    expect(only.relink.restore).toHaveBeenCalledTimes(1)
    expect(only.commit).not.toHaveBeenCalled()
    expect(only.controller.getSnapshot().canUndo).toBe(false)
  })
  it('uses the node that already shows a version and places only what has none', async () => {
    const { ctx, nodes, relink, doc } = fixture()
    nodes.push(mediaNode('shown', 'v1'))
    // A node deleted since the scan is no place for a clip
    await applyRelink([{ source: source('gone'), candidate: version('v1', 'shown') }, { source: source('kept'), candidate: version('v2', 'deleted') }], ctx)
    expect(relink.importFile).not.toHaveBeenCalled()
    expect(relink.place.mock.calls.map(([items]) => items.map(item => item.assetVersionId))).toEqual([['v2']])
    expect(pins(doc()).slice(0, 2)).toEqual(['c1 shown v1', 'c2 n:v2 v2'])
  })
  it('imports a file chosen for two sources once', async () => {
    const { ctx, relink } = fixture()
    expect(await applyRelink([{ source: source('gone'), candidate: file('/a') }, { source: source('kept'), candidate: file('/a') }], ctx)).toMatchObject({ status: 'done', placed: 1, clips: 4 })
    expect(relink.importFile).toHaveBeenCalledTimes(1)
  })
  it('refuses a locked track before anything is restored, imported or placed', async () => {
    const { ctx, lock, order, doc } = fixture()
    lock('over', 'sound')
    expect(await applyRelink([...swaps(), { source: source('x'), candidate: exact('/x') }], ctx)).toEqual({ status: 'locked', trackIds: ['over'], restored: [] })
    expect(order).toEqual([])
    expect(doc()).toBe(RELINK_DOC)
  })
  it('refuses an open conflict before importing', async () => {
    const { ctx, controller, editorHost, node, order, commit } = fixture()
    commit.mockResolvedValue('conflict')
    controller.getSnapshot().edit({ ...RELINK_DOC, output: { width: 640, height: 360, fps: 24 } }, { immediate: true })
    await settle()
    controller.updateHost({ ...editorHost, node: { ...node, slots: [{ ...node.slots[0]!, revision: 5 }] } })
    expect(controller.getSnapshot().conflict).not.toBeNull()
    expect(await applyRelink(swaps(), ctx)).toEqual({ status: 'conflict', restored: [] })
    expect(order).toEqual([])
  })
  it('names every clip a short file cannot fill, with needed and available time, and imports nothing', async () => {
    const { ctx, order, doc } = fixture()
    const short = { source: source('gone'), candidate: file('/short', { durationMs: 2000 }) }
    const issue = (clipId: string, needMs: number) => ({ clipId, fromAssetVersionId: 'gone', reason: 'source_too_short', needMs, haveMs: 2000 })
    expect(await applyRelink([short, swaps()[1]!], ctx)).toEqual({ status: 'refused', restored: [], issues: [issue('c1', 4000), issue('c3', 9000), issue('c4', 4000)] })
    expect(order).toEqual([])
    expect(doc()).toBe(RELINK_DOC)
    // Leaving that source offline lets the others through
    expect(await applyRelink([swaps()[1]!], ctx)).toMatchObject({ status: 'done', relinked: ['kept'] })
  })
  it('judges a length the scan could not read after the import, before anything reaches the canvas', async () => {
    const { ctx, relink, commit } = fixture()
    relink.importFile.mockResolvedValue({ assetVersionId: 'v', kind: 'video', durationMs: 2000 })
    const { durationMs: _unknown, ...candidate } = file('/short')
    expect(await applyRelink([{ source: source('gone'), candidate }], ctx)).toMatchObject({ status: 'refused' })
    expect(relink.importFile).toHaveBeenCalledTimes(1)
    expect(relink.place).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
  })
  it('a retry reuses what was imported and placed', async () => {
    const { ctx, relink, commit, order } = fixture()
    const failure = new Error('disk')
    relink.importFile.mockImplementationOnce(async path => ({ assetVersionId: `v:${path}`, kind: 'video' as const, durationMs: 10_000 })).mockRejectedValueOnce(failure)
    expect(await applyRelink(swaps(), ctx)).toEqual({ status: 'failed', error: failure, name: 'b.mov', restored: [] })
    relink.place.mockRejectedValueOnce(failure)
    expect(await applyRelink(swaps(), ctx)).toEqual({ status: 'failed', error: failure, restored: [] })
    expect(commit).not.toHaveBeenCalled()
    expect(await applyRelink(swaps(), ctx)).toMatchObject({ status: 'done', placed: 2 })
    expect(relink.importFile.mock.calls.map(([path]) => path)).toEqual(['/new/a.mov', '/new/b.mov', '/new/b.mov'])
    // The same dialog relinks once more after an undo: nothing is imported or placed again
    ctx.draft().undo()
    order.length = 0
    expect(await applyRelink(swaps(), ctx)).toMatchObject({ status: 'done', placed: 0, clips: 4 })
    expect(order.filter(step => step !== 'commit')).toEqual([])
  })
  it('imports a file again once a scan finds another length at its path', async () => {
    const { ctx, relink } = fixture()
    await applyRelink([{ source: source('gone'), candidate: file('/a') }], ctx)
    await applyRelink([{ source: source('kept'), candidate: file('/a', { durationMs: 20_000 }) }], ctx)
    expect(relink.importFile).toHaveBeenCalledTimes(2)
  })
  it('works on the newest document, so an edit made during the import is kept', async () => {
    const { ctx, relink, controller, doc } = fixture()
    relink.place.mockImplementationOnce(async items => {
      controller.getSnapshot().edit({ ...doc(), output: { width: 640, height: 360, fps: 24 } }, { immediate: true })
      return items.map(item => `n:${item.assetVersionId}`)
    })
    expect(await applyRelink(swaps(), ctx)).toMatchObject({ status: 'done' })
    expect(doc().output).toEqual({ width: 640, height: 360, fps: 24 })
    controller.getSnapshot().undo()
    expect(doc()).toEqual({ ...RELINK_DOC, output: { width: 640, height: 360, fps: 24 } })
  })
  it('stops between files without changing the timeline', async () => {
    const { ctx, relink, cancel, commit } = fixture()
    relink.importFile.mockImplementationOnce(async path => { cancel(); return { assetVersionId: path, kind: 'video', durationMs: 10_000 } })
    expect(await applyRelink(swaps(), ctx)).toEqual({ status: 'cancelled', restored: [] })
    expect([relink.importFile.mock.calls.length, relink.place.mock.calls.length, commit.mock.calls.length]).toEqual([1, 0, 0])
  })
})

describe('offline sources of the cut', () => {
  it('checks on opening, when versions change and when a file of the cut comes back', async () => {
    let restored: (ids: readonly string[]) => void = () => {}
    const stop = vi.fn()
    const status = vi.fn(async (ids: readonly string[]) => ids.map(id => source(id, { state: id === 'gone' ? 'missing' : id === 'bad' ? 'damaged' : 'online' })))
    const changed = vi.fn()
    const watch = createSourceWatch({ status, subscribe: (listener: typeof restored) => { restored = listener; return stop } } as unknown as TimelineRelinkHost, sources => changed(sources.map(item => item.assetVersionId)))
    watch.update(clipVersions(RELINK_DOC))
    await settle()
    watch.update(clipVersions(RELINK_DOC))
    watch.update(['kept', 'bad'])
    await settle()
    restored(['unrelated'])
    restored(['bad'])
    await settle()
    expect(status.mock.calls.map(([ids]) => ids)).toEqual([['gone', 'kept'], ['kept', 'bad'], ['kept', 'bad']])
    expect(changed.mock.calls.map(([ids]) => ids)).toEqual([['gone'], ['bad'], ['bad']])
    watch.update([])
    expect(changed).toHaveBeenLastCalledWith([])
    watch.dispose()
    expect(stop).toHaveBeenCalledTimes(1)
  })
  it('ignores an answer for an older cut and asks again after a lost connection', async () => {
    vi.useFakeTimers()
    let answer: (sources: MediaSourceView[]) => void = () => {}
    const status = vi.fn().mockImplementationOnce(() => new Promise(resolve => { answer = resolve })).mockRejectedValueOnce({ code: 'unavailable' }).mockResolvedValue([source('b')])
    const changed = vi.fn()
    const watch = createSourceWatch({ status, subscribe: () => () => {} } as unknown as TimelineRelinkHost, changed)
    watch.update(['a'])
    watch.update(['b'])
    answer([source('a')])
    await vi.advanceTimersByTimeAsync(9_000)
    expect(changed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(changed).toHaveBeenCalledExactlyOnceWith([source('b')])
    watch.dispose()
  })
})

describe('preview proxies', () => {
  const proxy = (assetVersionId: string, state: MediaProxyView['state'], bytes = 0): MediaProxyView => ({ assetVersionId, state, bytes, ranges: [] })
  it('shares one read between panels, follows an encode and updates after a clear', async () => {
    vi.useFakeTimers()
    const proxies = vi.fn().mockResolvedValueOnce([proxy('a', 'generating')]).mockResolvedValueOnce([proxy('a', 'ready', 5)]).mockResolvedValue([proxy('a', 'none')])
    const clearProxies = vi.fn(async () => ({ freedBytes: 5 }))
    const store = createProxyStore({ proxies, clearProxies })
    const changed = vi.fn()
    store.subscribe(changed)
    const [bin, monitor] = [store.watch(['a']), store.watch(['a'])]
    await vi.advanceTimersByTimeAsync(0)
    expect(proxies).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(store.snapshot().get('a')?.state).toBe('ready')
    expect(await store.clear(['a'])).toBe(5)
    expect(clearProxies).toHaveBeenCalledExactlyOnceWith(['a'])
    expect(store.snapshot().get('a')?.state).toBe('none')
    // An unchanged answer renders nothing
    await vi.advanceTimersByTimeAsync(10_000)
    expect([proxies.mock.calls.length, changed.mock.calls.length]).toEqual([4, 3])
    bin()
    monitor()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(proxies).toHaveBeenCalledTimes(4)
  })
  it.each([['queued', 'Making…'], ['generating', 'Making…'], ['ready', 'Proxy']] as const)('marks the state %s in words', (state, words) => {
    expect(hasProxy(proxy('a', state))).toBe(true)
    const element: ReactElement = createElement(ProxyBadge, { proxy: proxy('a', state) })
    expect(renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: element }))).toContain(words)
  })
  it('leaves footage without a proxy unmarked', () => {
    expect([hasProxy(proxy('a', 'none')), hasProxy(undefined)]).toEqual([false, false])
  })
  it('says in both languages that exports use the original and that new nodes stay after an undo', () => {
    expect([messagesFor(relinkMessages, 'en').exportOriginal, messagesFor(relinkMessages, 'zh-CN').exportOriginal]).toEqual(['Exports always use the original.', '导出始终使用原文件。'])
    expect(messagesFor(relinkMessages, 'en').nodesStay).toContain('stay there if you undo')
    expect(messagesFor(relinkMessages, 'zh-CN').nodesStay).toContain('仍会保留')
  })
})
