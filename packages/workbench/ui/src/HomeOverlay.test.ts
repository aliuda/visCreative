import type { JobView, NodeView, WorkItemView, WorkSlotsView } from '@vis/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildHomeItems, canvasCover, homeMatch, isHomeShortcut, neighborRow, readVisits, searchHome, type HomeProject } from './HomeOverlay'

const project = (spaceId: string, name: string, extra: Partial<HomeProject> = {}): HomeProject => ({ spaceId, name, rootPath: `/projects/${spaceId}`, kind: 'project', createdAt: 100, ...extra })
const workItem = (spaceId: string, extra: Partial<WorkItemView> = {}) => ({ workItemId: `${spaceId}-item`, spaceId, status: 'todo', reviewBy: 'user', archivedAt: null, createdAt: 200, statusChangedAt: 200, sessions: [], ...extra }) as unknown as WorkItemView
const slots = (used: Record<string, number>): WorkSlotsView => ({ used: 0, limit: 6, queue: [], bySpace: Object.entries(used).map(([spaceId, used]) => ({ spaceId, used, limit: null })) })
const job = (spaceId: string, extra: Partial<JobView> = {}): JobView => ({ jobId: `${spaceId}-job`, spaceId, status: 'succeeded', createdAt: 300, outputs: [], targets: [], ...extra })
const build = (input: Partial<Parameters<typeof buildHomeItems>[0]>) => buildHomeItems({ projects: [], projectId: null, workItems: [], slots: null, jobs: [], visits: {}, now: 1000, ...input })

describe('Home items', () => {
  it('orders by the later of the last opening and the last recorded activity, and says which one it is', () => {
    const items = build({
      projects: [project('created', 'Created'), project('opened', 'Opened'), project('active', 'Active'), project('current', 'Current')],
      projectId: 'current', visits: { opened: { at: 500 }, active: { at: 400 } }, workItems: [workItem('active', { statusChangedAt: 600 })],
    })
    expect(items.map(item => [item.name, item.at, item.atKind])).toEqual([['Current', 1000, 'opened'], ['Active', 600, 'updated'], ['Opened', 500, 'opened'], ['Created', 100, 'created']])
    expect(items.filter(item => item.current).map(item => item.name)).toEqual(['Current'])
  })

  it('keeps the backend’s last-opened order for projects this browser has not opened', () => {
    const projects = [project('a', 'A', { createdAt: 10 }), project('b', 'B', { createdAt: 90 }), project('c', 'C', { createdAt: 50 })]
    expect(build({ projects }).map(item => item.name)).toEqual(['A', 'B', 'C'])
    expect(build({ projects, visits: { c: { at: 500 } } }).map(item => item.name)).toEqual(['C', 'A', 'B'])
    // The estimate only orders; the card still tells the truth
    expect(build({ projects })[0]).toMatchObject({ at: 10, atKind: 'created' })
  })

  it('counts running turns and jobs, and only the reviews that wait for the author', () => {
    const [item] = build({
      projects: [project('a', 'A')], slots: slots({ a: 1, b: 4 }), jobs: [job('a', { status: 'running' }), job('a'), job('b', { status: 'queued' })],
      workItems: [workItem('a', { status: 'in_review' }), workItem('a', { status: 'in_review', reviewBy: 'parent' }), workItem('a', { status: 'in_review', archivedAt: 5 }), workItem('b', { status: 'in_review' })],
    })
    expect(item).toMatchObject({ running: 2, review: 1 })
    // The open project knows its free jobs too, and its own count replaces the paid list instead of adding to it
    expect(build({ projects: [project('a', 'A')], projectId: 'a', currentJobs: 3, slots: slots({ a: 1 }), jobs: [job('a', { status: 'running' })] })[0]).toMatchObject({ running: 4 })
  })

  it('uses the remembered cover, then today’s newest visual output, then none', () => {
    const outputs: JobView['outputs'] = [{ outputIndex: 0, assetVersionId: 'song', mime: 'audio/mpeg', delivery: { status: 'delivered' } }, { outputIndex: 1, assetVersionId: 'clip', mime: 'video/mp4', delivery: { status: 'delivered' } }]
    const items = build({ projects: [project('a', 'A'), project('b', 'B'), project('c', 'C')], jobs: [job('a', { outputs }), job('b', { outputs })], visits: { a: { at: 900, cover: { assetVersionId: 'still', kind: 'image' } } } })
    expect(Object.fromEntries(items.map(item => [item.name, item.covers.map(({ cover }) => cover)]))).toEqual({ A: [{ assetVersionId: 'still', kind: 'image' }], B: [{ assetVersionId: 'clip', kind: 'video' }], C: [] })
  })

  it('adds one series entry that sums its episodes and opens the most recent one', () => {
    const series = (episode: number) => ({ seriesId: 's', name: 'Harbor', episode })
    const items = build({
      projects: [project('e1', 'Arrival', { series: series(1) }), project('e2', 'Storm', { series: series(2) }), project('w', 'Letters', { kind: 'work' })],
      visits: { e1: { at: 400 }, e2: { at: 700 } }, slots: slots({ e1: 1, e2: 2 }),
    })
    expect(items.find(item => item.kind === 'series')).toMatchObject({ name: 'Harbor', spaceId: 'e2', episodes: 2, running: 3, at: 700, current: false })
    expect(searchHome(items, '', 'project').map(item => item.name)).toEqual(['Storm', 'Arrival'])
    expect(searchHome(items, '', 'work').map(item => item.name)).toEqual(['Letters'])
    expect(searchHome(items, '', 'series').map(item => item.name)).toEqual(['Harbor'])
  })

  it('takes the topmost image or video as a cover and skips empty nodes', () => {
    const node = (kind: string, content: object) => ({ kind, slots: [{ slotKey: 'main', content }] }) as unknown as NodeView
    expect(canvasCover([node('image', { type: 'asset', assetVersionId: 'a' }), node('audio', { type: 'asset', assetVersionId: 'b' }), node('video', { type: 'empty' })])).toEqual({ assetVersionId: 'a', kind: 'image' })
    expect(canvasCover([node('text', { type: 'text', body: 'x' })])).toBeUndefined()
  })
})

describe('Home search', () => {
  it('ranks a name start over a later word, initials, inner text and the series', () => {
    const score = (query: string, name: string, series?: string) => homeMatch(query, { name, ...(series ? { series: { name: series, episode: 1 } } : {}) })
    expect(score('mid', 'Midnight Neon')).toBe(0)
    expect(score('neo', 'Midnight Neon')).toBe(1)
    expect(score('mn', 'Midnight Neon')).toBe(2)
    expect(score('igh', 'Midnight Neon')).toBe(3)
    expect(score('harbor', 'Storm', 'South Harbor')).toBe(4)
    expect(score('来信', '雾中来信')).toBe(3)
    expect(score('cafe', 'Café')).toBe(0)
    expect(score('zzz', 'Midnight Neon')).toBeNull()
  })

  it('keeps recency between equal matches', () => {
    const items = build({ projects: [project('old', 'Aurora one'), project('new', 'Aurora two')], visits: { old: { at: 1 }, new: { at: 2 } } })
    expect(searchHome(items, 'aur', 'all').map(item => item.name)).toEqual(['Aurora two', 'Aurora one'])
  })
})

describe('Home keys', () => {
  it('moves to the closest option of the next row and stays at the ends', () => {
    const card = (column: number, row: number) => ({ left: column * 110, top: row * 110, width: 100, height: 100 })
    // Three columns, a short second row, then a full-width list row
    const boxes = [card(0, 0), card(1, 0), card(2, 0), card(0, 1), card(1, 1), { left: 0, top: 220, width: 320, height: 40 }]
    expect(neighborRow(boxes, 1, 1)).toBe(4)
    expect(neighborRow(boxes, 2, 1)).toBe(4)
    expect(neighborRow(boxes, 3, 1)).toBe(5)
    expect(neighborRow(boxes, 5, 1)).toBe(5)
    expect(neighborRow(boxes, 4, -1)).toBe(1)
    expect(neighborRow(boxes, 0, -1)).toBe(0)
  })

  it('recognizes the shortcut by letter, and by position only on layouts without Latin letters', () => {
    const press = (extra: object) => isHomeShortcut({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, key: 'O', code: 'KeyO', ...extra })
    expect(press({})).toBe(true)
    expect(press({ metaKey: false, ctrlKey: true })).toBe(true)
    expect(press({ key: 'Щ' })).toBe(true)
    expect(press({ key: 'R' })).toBe(false)
    expect(press({ shiftKey: false })).toBe(false)
    expect(press({ altKey: true })).toBe(false)
  })
})

describe('remembered openings', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('ignores damaged or unavailable storage', () => {
    const store = (value: string | null) => vi.stubGlobal('localStorage', { getItem: () => value })
    store('{"a":{"at":5,"cover":{"assetVersionId":"x","kind":"image"}},"b":{"at":"soon"},"c":null,"d":{"at":6,"cover":{"kind":"image"}}}')
    expect(readVisits()).toEqual({ a: { at: 5, cover: { assetVersionId: 'x', kind: 'image' } }, d: { at: 6 } })
    store('not json')
    expect(readVisits()).toEqual({})
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied') } })
    expect(readVisits()).toEqual({})
  })
})
