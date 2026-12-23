import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyShotLabelOps, SHOT_REFERENCE, type MediaSearchHit, type NodeView, type ShotLabel, type ShotLabelOp, type ShotView, type ShotsReady, type TimelineDoc } from '@vis/protocol'
import type { TimelineShotsHost } from '../types'
import { captionTime, createFootageSearch, createShotLibrary, createShotStore, flagValues, hitSource, labelKey, newLabelKey, SEARCH_DELAY_MS, shotRows, validLabel, type FootageResults } from './shots'

const source = { nodeId: 'node', assetVersionId: 'v' }
const shot = (startMs: number, endMs: number, over: Partial<ShotView> = {}): ShotView =>
  ({ startMs, endMs, keyframeMs: startMs, blackMs: 0, blur: 5, shakePercent: 0, flags: [], ...over })
const page = (shots: ShotView[], over: Partial<ShotsReady> = {}): ShotsReady => ({
  status: 'ready', operation: 'video.shots', assetVersionId: 'v', durationMs: 10_000, truncated: false, reference: { ...SHOT_REFERENCE }, unavailable: [], shots, labels: [], ...over,
})
const label = (labelId: string, startMs: number, endMs: number, over: Partial<ShotLabel> = {}): ShotLabel =>
  ({ labelId, assetVersionId: 'v', startMs, endMs, text: labelId, editedBy: 'agent', revision: 1, updatedAt: 1, ...over })
const refusal = (reason: string) => Object.assign(new Error(reason), { data: { reason } })

/** Applies the frozen write rule, so conflicts and ownership are the contract's and not this test's idea of them */
function fakeHost(initial: ShotLabel[] = []) {
  let stored = initial
  let serial = 0
  const listeners = new Set<(assetVersionId: string) => void>()
  const put = (actor: 'user' | 'agent', ops: ShotLabelOp[]) => {
    const result = applyShotLabelOps(stored, ops, { assetVersionId: 'v', actor, now: 2, newId: () => `new${++serial}`, durationMs: 10_000 })
    if (!result.ok) throw refusal(result.reason)
    stored = result.labels
    listeners.forEach(listener => listener('v'))
    return { labels: stored.filter(item => result.written.includes(item.labelId)), deletedLabelIds: result.deleted }
  }
  const host = {
    analyze: vi.fn<TimelineShotsHost['analyze']>(async () => page([shot(0, 2000), shot(2000, 5000)])),
    labels: vi.fn<TimelineShotsHost['labels']>(async () => stored),
    write: vi.fn<TimelineShotsHost['write']>(async (_id, ops) => put('user', ops)),
    search: vi.fn<TimelineShotsHost['search']>(async () => ({ hits: [], truncated: false })),
    subscribe: vi.fn<TimelineShotsHost['subscribe']>(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }),
  }
  return { host, stored: () => stored, agent: (ops: ShotLabelOp[]) => put('agent', ops), elsewhere: (ops: ShotLabelOp[]) => put('user', ops), listeners }
}
async function opened(initial: ShotLabel[] = []) {
  const fake = fakeHost(initial)
  const store = createShotStore(() => fake.host, { ...source })
  await store.refresh()
  return { ...fake, store }
}
const texts = (store: ReturnType<typeof createShotStore>) => store.state().labels.map(item => `${item.text} ${item.editedBy}`)

describe('shot detection', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('reads labels without detecting, and detects only when asked', async () => {
    const { store, host } = await opened([label('pier', 0, 1000)])
    expect(host.analyze).not.toHaveBeenCalled()
    expect(store.state().detection).toEqual({ status: 'idle' })
    await store.detect()
    expect(host.analyze).toHaveBeenCalledExactlyOnceWith(source, undefined)
    expect(store.state().detection).toEqual({ status: 'ready', reference: SHOT_REFERENCE, unavailable: [], truncated: false })
  })
  it('asks again after retryAfterMs while the analysis runs, never faster than the floor', async () => {
    const { store, host } = await opened()
    host.analyze.mockResolvedValueOnce({ status: 'pending', retryAfterMs: 5000 }).mockResolvedValueOnce({ status: 'pending', retryAfterMs: 0 })
    const done = store.detect()
    void store.detect()
    await vi.advanceTimersByTimeAsync(4999)
    expect(host.analyze).toHaveBeenCalledTimes(1)
    expect(store.state().detection.status).toBe('detecting')
    await vi.advanceTimersByTimeAsync(1)
    expect(host.analyze).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(249)
    expect(host.analyze).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(host.analyze).toHaveBeenCalledTimes(3)
    expect(store.state().shots).toHaveLength(2)
  })
  it('stops polling when the editor closes, and can start over', async () => {
    const { store, host } = await opened()
    host.analyze.mockResolvedValueOnce({ status: 'pending', retryAfterMs: 5000 })
    const done = store.detect()
    await vi.advanceTimersByTimeAsync(10)
    store.stop()
    await done
    await vi.advanceTimersByTimeAsync(60_000)
    expect(host.analyze).toHaveBeenCalledTimes(1)
    expect(store.state().detection.status).toBe('idle')
    await store.detect()
    expect(store.state().detection.status).toBe('ready')
  })
  it('keeps the failure for the author and detects again on request', async () => {
    const { store, host } = await opened()
    const failure = refusal('media.inspect_failed')
    host.analyze.mockRejectedValueOnce(failure)
    await store.detect()
    expect(store.state().detection).toEqual({ status: 'failed', error: failure })
    await store.detect()
    expect(store.state().detection.status).toBe('ready')
  })
  it('loads further pages, reports a failed one, and starts over when the cursor is stale', async () => {
    const { store, host } = await opened()
    host.analyze.mockResolvedValueOnce(page([shot(0, 1000)], { nextCursor: 'v.1', unavailable: ['blur'], truncated: true }))
    await store.detect()
    expect(store.state().detection).toMatchObject({ unavailable: ['blur'], truncated: true })
    host.analyze.mockRejectedValueOnce(new Error('offline'))
    await store.more()
    expect(store.state()).toMatchObject({ loadingMore: false, moreError: new Error('offline'), nextCursor: 'v.1' })
    host.analyze.mockResolvedValueOnce(page([shot(1000, 2000)], { nextCursor: 'v.2' }))
    await store.more()
    expect(host.analyze).toHaveBeenLastCalledWith(source, 'v.1')
    expect(store.state().shots.map(item => item.startMs)).toEqual([0, 1000])
    expect(store.state().moreError).toBeUndefined()
    host.analyze.mockRejectedValueOnce(refusal('media.cursor_stale'))
    await store.more()
    expect(store.state().shots.map(item => item.startMs)).toEqual([0, 2000])
    expect(store.state().nextCursor).toBeUndefined()
    const calls = host.analyze.mock.calls.length
    await store.more()
    expect(host.analyze).toHaveBeenCalledTimes(calls)
  })
})

describe('shot labels', () => {
  it('adds, edits and deletes, and Undo adds the words again as the author’s', async () => {
    const { store, host } = await opened([label('gulls', 0, 1000)])
    const key = store.startAdd({ startMs: 2000, endMs: 5000 })
    store.type(key, '  harbour wall ')
    expect(await store.save(key)).toBe(true)
    expect(host.write).toHaveBeenLastCalledWith('v', [{ op: 'add', startMs: 2000, endMs: 5000, text: 'harbour wall' }])
    expect(texts(store)).toEqual(['gulls agent', 'harbour wall user'])
    expect(store.state().drafts.size).toBe(0)

    const edit = store.startEdit(store.state().labels[0]!)
    expect(store.state().drafts.get(edit)).toMatchObject({ text: 'gulls', agent: true })
    store.type(edit, 'gulls over the pier')
    await store.save(edit)
    expect(texts(store)).toEqual(['gulls over the pier user', 'harbour wall user'])

    await store.remove(store.state().labels[0]!)
    await store.remove(store.state().labels[0]!)
    expect(texts(store)).toEqual([])
    expect(store.state().removed.map(item => item.text)).toEqual(['gulls over the pier', 'harbour wall'])
    await store.undoRemove()
    expect(host.write).toHaveBeenLastCalledWith('v', [{ op: 'add', startMs: 2000, endMs: 5000, text: 'harbour wall' }])
    await store.undoRemove()
    expect(texts(store)).toEqual(['gulls over the pier user', 'harbour wall user'])
    expect(await store.undoRemove()).toBe(false)
  })
  it('does not take an Agent label over when its words did not change, and refuses empty or oversized text', async () => {
    const { store, host } = await opened([label('gulls', 0, 1000)])
    const key = store.startEdit(store.state().labels[0]!)
    store.type(key, 'gulls ')
    expect(await store.save(key)).toBe(true)
    store.startEdit(store.state().labels[0]!)
    store.type(key, '   ')
    expect(await store.save(key)).toBe(false)
    expect(host.write).not.toHaveBeenCalled()
    expect(texts(store)).toEqual(['gulls agent'])
    expect([validLabel('x'.repeat(500)), validLabel('x'.repeat(501)), validLabel(' ')]).toEqual([true, false, false])
  })
  it('rereads after a revision conflict and keeps the typed text until the author decides', async () => {
    const { store, host, agent, stored } = await opened([label('gulls', 0, 1000)])
    const key = store.startEdit(store.state().labels[0]!)
    store.type(key, 'my words')
    // No event reached this editor, so only the refused write tells
    agent([{ op: 'update', labelId: 'gulls', expectedRevision: 1, text: 'agent words' }])
    expect(await store.save(key)).toBe(false)
    expect(store.state().labels[0]!.text).toBe('agent words')
    expect(store.state().drafts.get(key)).toMatchObject({ text: 'my words', theirs: 'agent words', revision: 2, busy: false })
    expect(store.state().drafts.get(key)).not.toHaveProperty('error')
    expect(stored()[0]!.text).toBe('agent words')
    expect(await store.save(key)).toBe(true)
    expect(host.write).toHaveBeenLastCalledWith('v', [{ op: 'update', labelId: 'gulls', expectedRevision: 2, text: 'my words' }])
    expect(texts(store)).toEqual(['my words user'])
  })
  it('shows a change made elsewhere under the open field, and turns a deleted label into a new one', async () => {
    const fake = fakeHost([label('gulls', 0, 1000), label('boats', 2000, 3000)])
    const library = createShotLibrary(() => fake.host)
    const stop = library.start()
    const store = library.of(source)
    await store.refresh()
    const [gulls, boats] = store.state().labels.map(item => store.startEdit(item))
    store.type(gulls!, 'my gulls')
    store.type(boats!, 'my boats')
    fake.agent([{ op: 'update', labelId: 'gulls', expectedRevision: 1, text: 'theirs' }, { op: 'delete', labelId: 'boats', expectedRevision: 1 }])
    await vi.waitFor(() => expect(store.state().drafts.get(gulls!)).toMatchObject({ text: 'my gulls', theirs: 'theirs' }))
    const orphan = store.state().drafts.get(boats!)!
    expect(orphan).toMatchObject({ text: 'my boats', gone: true })
    expect(orphan).not.toHaveProperty('labelId')
    // Its text still has a row of its own
    expect(shotRows(store.state()).flatMap(row => row.entries.map(entry => entry.draft?.text))).toEqual(['my gulls', 'my boats'])
    await store.save(boats!)
    expect(fake.host.write).toHaveBeenLastCalledWith('v', [{ op: 'add', startMs: 2000, endMs: 3000, text: 'my boats' }])
    stop()
    expect(fake.listeners.size).toBe(0)
  })
  it('keeps the text and its explanation when a save fails for another reason', async () => {
    const { store, host } = await opened()
    const key = store.startAdd({ startMs: 0, endMs: 1000 })
    expect(key).toBe(newLabelKey({ startMs: 0, endMs: 1000 }))
    store.type(key, 'words')
    const failure = refusal('media.label_limit')
    host.write.mockRejectedValueOnce(failure)
    expect(await store.save(key)).toBe(false)
    expect(store.state().drafts.get(key)).toMatchObject({ text: 'words', busy: false, error: failure })
    // Opening the field again does not empty it
    store.startAdd({ startMs: 0, endMs: 1000 })
    expect(store.state().drafts.get(key)!.text).toBe('words')
    store.cancel(key)
    expect(store.state().drafts.size).toBe(0)
  })
  it('does not delete a label that changed since the author saw it', async () => {
    const { store, agent } = await opened([label('gulls', 0, 1000)])
    const seen = store.state().labels[0]!
    agent([{ op: 'update', labelId: 'gulls', expectedRevision: 1, text: 'newer' }])
    expect(await store.remove(seen)).toBe(false)
    expect(store.state()).toMatchObject({ problem: 'changed', removed: [] })
    expect(texts(store)).toEqual(['newer agent'])
    expect(store.state().removing.size).toBe(0)
    expect(await store.remove(store.state().labels[0]!)).toBe(true)
    expect(store.state().problem).toBeUndefined()
  })
  it('keeps the deleted text for another Undo when adding it again fails', async () => {
    const { store, host } = await opened([label('gulls', 0, 1000)])
    await store.remove(store.state().labels[0]!)
    host.write.mockRejectedValueOnce(new Error('offline'))
    expect(await store.undoRemove()).toBe(false)
    expect(store.state()).toMatchObject({ problem: { error: new Error('offline') }, restoring: false })
    expect(await store.undoRemove()).toBe(true)
    expect(texts(store)).toEqual(['gulls user'])
  })
  it('reads again when labels change during a read, so an older answer never shows', async () => {
    const { store, host } = await opened()
    let answer!: (labels: ShotLabel[]) => void
    host.labels.mockImplementationOnce(() => new Promise(resolve => { answer = resolve })).mockResolvedValueOnce([label('new', 0, 1000)])
    const first = store.refresh()
    void store.refresh()
    const seen: string[][] = []
    store.subscribe(() => seen.push(store.state().labels.map(item => item.text)))
    answer([label('old', 0, 1000)])
    await first
    expect(seen.flat()).not.toContain('old')
    expect(store.state().labels.map(item => item.text)).toEqual(['new'])
  })
  it('reports unreadable labels without losing the ones on screen', async () => {
    const { store, host } = await opened([label('gulls', 0, 1000)])
    host.labels.mockRejectedValueOnce(new Error('offline'))
    await store.refresh()
    expect(store.state()).toMatchObject({ labelsError: new Error('offline') })
    expect(texts(store)).toEqual(['gulls agent'])
    await store.refresh()
    expect(store.state().labelsError).toBeUndefined()
  })
  it('keeps one store per version, so unsaved text survives opening another source', () => {
    const library = createShotLibrary(() => fakeHost().host)
    const store = library.of(source)
    store.type(store.startAdd({ startMs: 0, endMs: 1000 }), 'unsaved')
    expect(library.of({ nodeId: 'other', assetVersionId: 'w' })).not.toBe(store)
    // The version opened from another node is analyzed through that node
    expect(library.of({ nodeId: 'copy', assetVersionId: 'v' })).toBe(store)
    expect(store.source.nodeId).toBe('copy')
    expect(store.state().drafts.get('add:0-1000')!.text).toBe('unsaved')
  })
})

describe('shot rows', () => {
  it('shows every label once: in the shot it starts in, or on its own', () => {
    const labels = [label('a', 0, 2000), label('long', 1500, 5000), label('far', 8000, 9000)]
    const rows = shotRows({ shots: [shot(0, 2000), shot(2000, 5000)], labels, drafts: new Map() })
    expect(rows.map(row => [row.key, row.entries.map(entry => entry.key)])).toEqual([
      ['shot:0', [labelKey('a'), labelKey('long')]], ['shot:2000', []], [`own:${labelKey('far')}`, [labelKey('far')]],
    ])
    expect(shotRows({ shots: [], labels, drafts: new Map() }).map(row => row.startMs)).toEqual([0, 1500, 8000])
  })
  it('states the measured value of each flag and never invents one', () => {
    expect(flagValues(shot(0, 2000, { blackMs: 1500, blur: 14.25, shakePercent: 2, flags: ['black', 'blurry', 'shaky'] })))
      .toEqual([{ flag: 'black', value: 75 }, { flag: 'blurry', value: 14.25 }, { flag: 'shaky', value: 2 }])
    expect(flagValues(shot(0, 2000, { blur: 30 }))).toEqual([])
    expect(flagValues(shot(0, 2000, { blur: null, flags: ['blurry'] }))).toEqual([])
  })
})

describe('footage search', () => {
  const hit: MediaSearchHit = { kind: 'label', startMs: 1000, endMs: 2000, snippet: 'gulls', assetVersionId: 'v', nodeId: 'node', labelId: 'l', editedBy: 'user' }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('waits for a pause, drops late answers and clears with the box', async () => {
    const answers = new Map<string, (found: { hits: MediaSearchHit[]; truncated: boolean }) => void>()
    const search = vi.fn((query: string) => new Promise<{ hits: MediaSearchHit[]; truncated: boolean }>(resolve => { answers.set(query, resolve) }))
    const seen: (FootageResults | null)[] = []
    const footage = createFootageSearch(search, results => seen.push(results))
    footage.update('g')
    footage.update('gu')
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS)
    expect(search.mock.calls).toEqual([['gu']])
    footage.update('gulls')
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS)
    answers.get('gulls')!({ hits: [hit], truncated: true })
    answers.get('gu')!({ hits: [], truncated: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(seen.at(-1)).toEqual({ status: 'ready', hits: [hit], truncated: true })
    // The previous hits stay while the next query runs, and only spaces are no new query
    footage.update(' gulls ')
    expect(seen.at(-1)!.status).toBe('ready')
    footage.update('gulls fly')
    expect(seen.at(-1)).toMatchObject({ status: 'searching', hits: [hit] })
    footage.update('  ')
    expect(seen.at(-1)).toBeNull()
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS * 2)
    expect(search).toHaveBeenCalledTimes(2)
  })
  it('caps the query, reports a failure and repeats after a label change', async () => {
    const search = vi.fn(async () => ({ hits: [hit], truncated: false }))
    const seen: (FootageResults | null)[] = []
    const footage = createFootageSearch(search, results => seen.push(results))
    footage.again()
    search.mockRejectedValueOnce(new Error('offline'))
    footage.update('x'.repeat(300))
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS)
    expect(search).toHaveBeenLastCalledWith('x'.repeat(200))
    expect(seen.at(-1)).toMatchObject({ status: 'failed', error: new Error('offline') })
    footage.again()
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS)
    expect(seen.at(-1)).toMatchObject({ status: 'ready', hits: [hit] })
    footage.again()
    footage.dispose()
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS)
    expect(search).toHaveBeenCalledTimes(2)
  })
  it('opens the pinned version from its node, or from another that holds it', () => {
    const node = (nodeId: string, kind: NodeView['kind'], assetVersionId: string) => ({ nodeId, kind, x: 0, y: 0, w: 1, h: 1, z: 1, layoutRevision: 1,
      slots: [{ slotId: `${nodeId}-main`, slotKey: 'main', contentType: kind, revision: 1, content: { type: 'asset', assetVersionId, mime: '' } }] }) as unknown as NodeView
    // The node has a newer version now; the hit still opens the one its times belong to
    expect(hitSource([node('node', 'video', 'v2')], hit)).toEqual({ nodeId: 'node', assetVersionId: 'v', kind: 'video' })
    expect(hitSource([node('copy', 'audio', 'v')], hit)).toEqual({ nodeId: 'copy', assetVersionId: 'v', kind: 'audio' })
    expect(hitSource([node('node', 'image', 'v')], hit)).toBeNull()
    expect(hitSource([], { ...hit, nodeId: undefined })).toBeNull()
  })
  it('follows a caption that moved in the draft since the search', () => {
    const caption = { kind: 'caption', startMs: 1000, endMs: 2000, snippet: 'x', nodeId: 'cut', slotId: 's', revision: 1, clipId: 'c' } as const
    const doc: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 't', hidden: false, clips: [{ id: 'c', startMs: 4000, durationMs: 1000, text: 'x', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }] }
    expect(captionTime(doc, caption)).toBe(4000)
    expect(captionTime({ version: 1, tracks: [] }, caption)).toBe(1000)
  })
})
