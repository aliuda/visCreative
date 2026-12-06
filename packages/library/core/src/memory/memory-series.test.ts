import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isMemoryForgotten, type MemoryAnchorSnapshot, type MemoryEntryView, type MemoryForgotten } from '@vis/protocol'
import { eq, openSpaceDb, seriesSchema, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { detachSeriesEntities } from '../series-entities'
import { createSeriesLibrary } from '../series-library'
import { remapRejectedAnchors } from './series'
import { createMemoryService, type MemoryService } from './service'

let serial = 0
const rid = () => `memory-series-${++serial}`
let dir: string
let libraries: ReturnType<typeof createSeriesLibrary>
let projects: ReturnType<typeof project>[]
let member = true
// Projects that left series_one for series_two
let moved = new Set<string>()

function project(id: string) {
  const db: SpaceDb = openSpaceDb(':memory:')
  const hooks: { afterSeriesWrite?: () => void } = {}
  const memory: MemoryService = createMemoryService({ db, now: () => 1000 + serial, series: {
    libraries, spaceId: id, series: () => member ? { seriesId: moved.has(id) ? 'series_two' : 'series_one', name: 'Series', episode: 1 } : null,
    afterSeriesWrite: () => hooks.afterSeriesWrite?.(),
  } })
  db.insert(s.nodes).values([{ id: 'red_ref', kind: 'text', title: 'Red reference', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }, { id: 'gray_ref', kind: 'text', title: 'Gray reference', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }]).run()
  return { id, db, memory, hooks }
}
function live<T>(result: T): Exclude<T, MemoryForgotten> {
  if (isMemoryForgotten(result)) throw new Error('unexpected forget tombstone')
  return result as Exclude<T, MemoryForgotten>
}
const reason = (value: string) => expect.objectContaining({ details: expect.objectContaining({ reason: value }) })
const content = (row: MemoryEntryView) => ({ kind: row.kind, title: row.title, statement: row.statement, rationale: row.rationale, rejectedOptions: row.rejectedOptions, scopeTags: row.scopeTags })

beforeEach(() => {
  member = true
  moved = new Set()
  dir = mkdtempSync(join(tmpdir(), 'vis-memory-series-'))
  libraries = createSeriesLibrary({ dataDir: dir })
  projects = [project('space_one'), project('space_two')]
})
afterEach(() => {
  for (const p of projects) p.db.$client.close()
  libraries.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

/** Episode one writes a rule and publishes it as series revision 1. */
function published() {
  const [one] = projects
  const entry = live(one!.memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Hero coat', statement: 'Always the blue coat', rationale: 'Recognizable',
    rejectedOptions: [{ label: 'Red coat', reason: 'Too loud' }], scopeTags: ['hero'] } }))
  const result = live(one!.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
  return { entry: result.entry, seriesMemoryId: result.seriesMemoryId }
}

describe('series memory (RFC 0057 Phase 3)', () => {
  it('publishes an entry as a series revision and pins the copy to it, with series metadata on UI views', () => {
    const { entry, seriesMemoryId } = published()
    expect(entry.series).toEqual({ seriesMemoryId, seriesRevision: 1, seriesBaseRevision: entry.revision, latestSeriesRevision: 1, modifiedLocally: false })
    // The publish marks the entry's history
    expect(entry.revision).toBe(2)
    const listed = projects[1]!.memory.seriesList({})
    expect(listed).toMatchObject({ series: { seriesId: 'series_one', name: 'Series' }, items: [{ seriesMemoryId, kind: 'decision_log', latest: { revision: 1, title: 'Hero coat' } }] })
    expect(listed.items[0]!.linkedEntryId).toBeUndefined()
    expect(projects[1]!.memory.seriesList({ query: 'nothing like it' }).items).toEqual([])
    expect(projects[1]!.memory.seriesList({ kind: 'do_not' }).items).toEqual([])
  })

  it('links a copy into another episode once, then counts newer revisions until the author updates it', () => {
    const { entry, seriesMemoryId } = published()
    const two = projects[1]!
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    expect(content(copy)).toEqual(content(entry))
    expect(copy).toMatchObject({ status: 'active', origin: 'author', series: { seriesMemoryId, seriesRevision: 1, modifiedLocally: false } })
    expect(live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId })).entryId).toBe(copy.entryId)
    expect(two.memory.seriesList({}).items[0]).toMatchObject({ linkedEntryId: copy.entryId, linkedRevision: 1 })

    // Episode one moves the series on; episode two only sees the count
    const one = projects[0]!
    const edited = live(one.memory.update({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, edits: { statement: 'Always the navy coat' } }))
    live(one.memory.publish({ requestId: rid(), entryId: edited.entryId, expectedRevision: edited.revision }))
    const waiting = two.memory.get({ entryId: copy.entryId }, 'ui').entry
    expect(waiting).toMatchObject({ statement: 'Always the blue coat', series: { seriesRevision: 1, latestSeriesRevision: 2 } })
    const diff = two.memory.seriesDiff({ entryId: copy.entryId })
    expect(diff).toMatchObject({ pinned: { revision: 1, statement: 'Always the blue coat' }, latest: { revision: 2, statement: 'Always the navy coat' } })

    const updated = live(two.memory.updateFromSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, expectedSeriesRevision: diff.latest.revision }))
    expect(updated).toMatchObject({ statement: 'Always the navy coat', series: { seriesRevision: 2, latestSeriesRevision: 2, modifiedLocally: false } })
    expect(() => two.memory.updateFromSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, expectedSeriesRevision: diff.latest.revision })).toThrow(expect.objectContaining({ code: 'revision_conflict' }))
  })

  it('marks a local content edit as modified, resets it to the pinned revision, and ignores status changes', () => {
    const { seriesMemoryId } = published()
    const two = projects[1]!
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    const pinned = live(two.memory.setStatus({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, status: 'pinned' }))
    expect(pinned.series?.modifiedLocally).toBe(false)
    const local = live(two.memory.update({ requestId: rid(), entryId: copy.entryId, expectedRevision: pinned.revision, edits: { statement: 'Blue coat, torn sleeve' } }))
    expect(local.series).toMatchObject({ seriesRevision: 1, modifiedLocally: true })
    const reset = live(two.memory.resetToSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: local.revision }))
    expect(reset).toMatchObject({ statement: 'Always the blue coat', status: 'pinned', series: { seriesRevision: 1, modifiedLocally: false } })
  })

  it('refuses a publish over a newer series revision unless the author chooses overwrite or takeSeries', () => {
    const { entry, seriesMemoryId } = published()
    const two = projects[1]!
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    const one = projects[0]!
    live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    const local = live(two.memory.update({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, edits: { statement: 'Green coat' } }))

    let error: unknown
    try { two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: local.revision }) } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'revision_conflict', details: { reason: 'memory.series_moved', params: { seriesRevision: 2 } } })

    const taken = live(two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: local.revision, resolve: 'takeSeries', seriesMemoryId }))
    expect(taken).toMatchObject({ seriesRevision: 2, entry: { statement: 'Always the blue coat', series: { seriesRevision: 2, modifiedLocally: false } } })
    expect(libraries.memoryLatest('series_one')[0]!.latest.revision).toBe(2)

    const again = live(two.memory.update({ requestId: rid(), entryId: taken.entry.entryId, expectedRevision: taken.entry.revision, edits: { statement: 'Green coat' } }))
    live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: one.memory.get({ entryId: entry.entryId }, 'ui').entry.revision }))
    const overwritten = live(two.memory.publish({ requestId: rid(), entryId: again.entryId, expectedRevision: again.revision, resolve: 'overwrite', seriesMemoryId }))
    expect(overwritten).toMatchObject({ seriesRevision: 4, entry: { statement: 'Green coat', series: { seriesRevision: 4 } } })
    expect(libraries.memoryRevision('series_one', seriesMemoryId)).toMatchObject({ revision: 4, statement: 'Green coat', publishedFromSpaceId: 'space_two' })
  })

  it('retries a publish after the project write failed without a second series revision, and refuses a changed payload', () => {
    const one = projects[0]!
    const entry = live(one.memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No rain', statement: 'Never rain in act one' } }))
    one.hooks.afterSeriesWrite = () => { throw new Error('crash between the two databases') }
    const requestId = rid()
    expect(() => one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision })).toThrow('crash between')
    // The series revision landed; the project copy did not
    expect(libraries.memoryLatest('series_one')).toHaveLength(1)
    expect(one.memory.get({ entryId: entry.entryId }, 'ui').entry.series).toBeUndefined()
    delete one.hooks.afterSeriesWrite

    expect(() => one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision, resolve: 'overwrite' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    const retried = live(one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision }))
    expect(retried).toMatchObject({ seriesRevision: 1, entry: { series: { seriesRevision: 1 } } })
    expect(libraries.open('series_one').db.select().from(seriesSchema.seriesMemoryRevisions).all()).toHaveLength(1)
    expect(live(one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision }))).toEqual(retried)
  })

  it('refuses series methods on unlinked entries and outside a series', () => {
    const one = projects[0]!
    const entry = live(one.memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No rain', statement: 'Dry' } }))
    // An unlinked entry has no series copy to diff, update or reset
    expect(() => one.memory.seriesDiff({ entryId: entry.entryId })).toThrow(reason('memory.series_required'))
    expect(() => one.memory.updateFromSeries({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, expectedSeriesRevision: 1 })).toThrow(reason('memory.series_required'))
    expect(() => one.memory.resetToSeries({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision })).toThrow(reason('memory.series_required'))
    member = false
    expect(one.memory.seriesList({})).toEqual({ series: null, items: [] })
    expect(() => one.memory.seriesDiff({ entryId: entry.entryId })).toThrow(reason('series.project_required'))
    expect(() => one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision })).toThrow(reason('series.project_required'))
    expect(() => one.memory.linkSeries({ requestId: rid(), seriesMemoryId: 'seriesMemory_x' })).toThrow(reason('series.project_required'))
    expect(libraries.memoryLatest('series_one')).toEqual([])
  })

  it('forgets only the local copy, and leaving the series keeps content while dropping every pin', () => {
    const { entry, seriesMemoryId } = published()
    const two = projects[1]!
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    two.memory.forget({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision })
    expect(libraries.memoryLatest('series_one').map(row => row.entry.id)).toEqual([seriesMemoryId])
    expect(two.memory.seriesList({}).items[0]!.linkedEntryId).toBeUndefined()

    const one = projects[0]!
    detachSeriesEntities(one.db, 5000)
    member = false
    const kept = one.memory.get({ entryId: entry.entryId }, 'ui').entry
    expect(kept).toMatchObject({ statement: 'Always the blue coat' })
    expect(kept.series).toBeUndefined()
    expect(one.db.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, entry.entryId)).get()).toMatchObject({ seriesMemoryId: null, seriesRevision: null, seriesBaseRevision: null })
  })

  it('keeps series metadata out of Agent views', () => {
    const { entry } = published()
    const agentView = projects[0]!.memory.get({ entryId: entry.entryId }, 'agent').entry
    expect(agentView).not.toHaveProperty('series')
  })
})

describe('series memory review fixes (RFC 0057 Phase 3)', () => {
  /** Episode two holds a locally edited copy while episode one has published v2, so a plain publish conflicts. */
  function conflicted() {
    const { entry, seriesMemoryId } = published()
    const [one, two] = [projects[0]!, projects[1]!]
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    const local = live(two.memory.update({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, edits: { statement: 'Green coat' } }))
    expect(() => two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: local.revision })).toThrow(reason('memory.series_moved'))
    return { two, local, seriesMemoryId }
  }

  it('refuses a pending publish choice after the project moved to another series, which stays empty', () => {
    const { two, local, seriesMemoryId } = conflicted()
    // The project leaves series one for series two while the choice is still on screen
    detachSeriesEntities(two.db, 5000)
    moved.add(two.id)
    for (const resolve of ['takeSeries', 'overwrite'] as const) {
      expect(() => two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: local.revision, resolve, seriesMemoryId })).toThrow(expect.objectContaining({ code: 'revision_conflict' }))
    }
    // Even at the current revision a choice needs the pin it answers, so it can never become a first publish
    const current = two.memory.get({ entryId: local.entryId }, 'ui').entry
    expect(current.revision).toBeGreaterThan(local.revision)
    for (const resolve of ['takeSeries', 'overwrite'] as const) {
      expect(() => two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: current.revision, resolve, seriesMemoryId })).toThrow(reason('memory.series_required'))
    }
    expect(libraries.memoryLatest('series_two')).toEqual([])
    expect(two.memory.get({ entryId: local.entryId }, 'ui').entry).toMatchObject({ statement: 'Green coat' })
  })

  it('binds a publish choice to the series memory it was shown for', () => {
    const { two, local } = conflicted()
    for (const seriesMemoryId of [undefined, 'seriesMemory_other']) {
      expect(() => two.memory.publish({ requestId: rid(), entryId: local.entryId, expectedRevision: local.revision, resolve: 'overwrite', ...(seriesMemoryId ? { seriesMemoryId } : {}) }))
        .toThrow(reason('memory.series_required'))
    }
    expect(libraries.memoryLatest('series_one')[0]!.latest.revision).toBe(2)
  })

  it('refuses to apply a newer series revision than the one the author compared', () => {
    const { entry, seriesMemoryId } = published()
    const [one, two] = [projects[0]!, projects[1]!]
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    const publishFromOne = (statement: string) => {
      const current = one.memory.get({ entryId: entry.entryId }, 'ui').entry
      const edited = live(one.memory.update({ requestId: rid(), entryId: current.entryId, expectedRevision: current.revision, edits: { statement } }))
      live(one.memory.publish({ requestId: rid(), entryId: edited.entryId, expectedRevision: edited.revision }))
    }
    publishFromOne('Navy coat')
    const shown = two.memory.seriesDiff({ entryId: copy.entryId })
    expect(shown.latest).toMatchObject({ revision: 2, statement: 'Navy coat' })
    publishFromOne('Black coat')
    let error: unknown
    try { two.memory.updateFromSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: shown.entry.revision, expectedSeriesRevision: shown.latest.revision }) } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'revision_conflict', details: { reason: 'memory.series_moved', params: { seriesRevision: 3 } } })
    expect(two.memory.get({ entryId: copy.entryId }, 'ui').entry).toMatchObject({ statement: 'Always the blue coat', series: { seriesRevision: 1 } })
    // Omitting the compared revision is not a way around the check: the request is invalid and nothing changes
    expect(() => two.memory.updateFromSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: shown.entry.revision } as never)).toThrow()
    expect(two.memory.get({ entryId: copy.entryId }, 'ui').entry).toMatchObject({ statement: 'Always the blue coat', series: { seriesRevision: 1 } })
    const fresh = two.memory.seriesDiff({ entryId: copy.entryId })
    const updated = live(two.memory.updateFromSeries({ requestId: rid(), entryId: copy.entryId, expectedRevision: fresh.entry.revision, expectedSeriesRevision: fresh.latest.revision }))
    expect(updated).toMatchObject({ statement: 'Black coat', series: { seriesRevision: 3 } })
  })

  it('moves rejected-option evidence with its option and drops it when the option is gone or ambiguous', () => {
    const anchor = (optionIndex: number, targetId: string): MemoryAnchorSnapshot => ({ role: 'rejected', optionIndex, targetKind: 'node', targetId, pinnedRevision: null, quote: null, frozen: { label: targetId } })
    const subject: MemoryAnchorSnapshot = { role: 'subject', optionIndex: null, targetKind: 'node', targetId: 'n', pinnedRevision: null, quote: null, frozen: { label: 'n' } }
    const red = { label: 'Red coat', reason: 'Too loud' }
    const gray = { label: 'Gray coat', reason: 'Too dull' }
    const green = { label: 'Green coat', reason: 'Too odd' }
    const anchors = [subject, anchor(0, 'red'), anchor(1, 'gray')]
    const remap = (after: { label: string; reason: string }[]) => remapRejectedAnchors(anchors, [red, gray], after).map(item => [item.targetId, item.optionIndex])
    // Removal: the red evidence goes, the gray evidence follows its option to index 0
    expect(remap([gray])).toEqual([['n', null], ['gray', 0]])
    // Insertion before both
    expect(remap([green, red, gray])).toEqual([['n', null], ['red', 1], ['gray', 2]])
    // Reordering
    expect(remap([gray, red])).toEqual([['n', null], ['red', 1], ['gray', 0]])
    // A reworded reason still matches by its unique label; a duplicated label is ambiguous and dropped
    expect(remap([{ label: 'Red coat', reason: 'Clashes with the neon' }, gray])).toEqual([['n', null], ['red', 0], ['gray', 1]])
    expect(remap([{ label: 'Gray coat', reason: 'A' }, { label: 'Gray coat', reason: 'B' }])).toEqual([['n', null]])
    // No options left (for example a kind change): every rejected anchor goes, other roles stay
    expect(remap([])).toEqual([['n', null]])
    // Two identically worded old options keep separate evidence; when the series keeps one, neither may claim it
    const twins = [subject, anchor(0, 'first'), anchor(1, 'second')]
    expect(remapRejectedAnchors(twins, [gray, gray], [gray]).map(item => item.targetId)).toEqual(['n'])
    expect(remapRejectedAnchors(twins, [gray, { ...gray, reason: 'Other' }], [{ ...gray, reason: 'New' }]).map(item => item.targetId)).toEqual(['n'])
  })

  it('drops the evidence of two identically worded options when the series keeps only one of them', () => {
    const [one, two] = [projects[0]!, projects[1]!]
    const twin = { label: 'Gray coat', reason: 'Too dull' }
    const entry = live(one.memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Coat', statement: 'Blue coat', rationale: '',
      rejectedOptions: [twin, twin],
      anchors: [{ role: 'rejected', optionIndex: 0, targetKind: 'node', targetId: 'red_ref' }, { role: 'rejected', optionIndex: 1, targetKind: 'node', targetId: 'gray_ref' }] } }))
    const { seriesMemoryId, entry: pinned } = live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    const edited = live(two.memory.update({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, edits: { rejectedOptions: [twin] } }))
    live(two.memory.publish({ requestId: rid(), entryId: edited.entryId, expectedRevision: edited.revision }))
    const updated = live(one.memory.updateFromSeries({ requestId: rid(), entryId: pinned.entryId, expectedRevision: pinned.revision, expectedSeriesRevision: 2 }))
    expect(updated.rejectedOptions).toEqual([twin])
    expect(updated.anchors.filter(anchor => anchor.role === 'rejected')).toEqual([])
  })

  it('updates a copy whose series removed an option without moving that option\'s evidence onto another', () => {
    const [one, two] = [projects[0]!, projects[1]!]
    const entry = live(one.memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Coat', statement: 'Blue coat', rationale: '',
      rejectedOptions: [{ label: 'Red coat', reason: 'Too loud' }, { label: 'Gray coat', reason: 'Too dull' }],
      anchors: [{ role: 'rejected', optionIndex: 0, targetKind: 'node', targetId: 'red_ref' }, { role: 'rejected', optionIndex: 1, targetKind: 'node', targetId: 'gray_ref' }] } }))
    const { seriesMemoryId, entry: pinned } = live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId }))
    const edited = live(two.memory.update({ requestId: rid(), entryId: copy.entryId, expectedRevision: copy.revision, edits: { rejectedOptions: [{ label: 'Gray coat', reason: 'Too dull' }] } }))
    live(two.memory.publish({ requestId: rid(), entryId: edited.entryId, expectedRevision: edited.revision }))
    const updated = live(one.memory.updateFromSeries({ requestId: rid(), entryId: pinned.entryId, expectedRevision: pinned.revision, expectedSeriesRevision: 2 }))
    expect(updated.rejectedOptions).toEqual([{ label: 'Gray coat', reason: 'Too dull' }])
    expect(updated.anchors.map(anchor => [anchor.role, anchor.optionIndex, anchor.targetId])).toEqual([['rejected', 0, 'gray_ref']])
  })

  it('recovers an interrupted first publish under a fresh requestId instead of creating a second series memory', () => {
    const one = projects[0]!
    const entry = live(one.memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No rain', statement: 'Never rain in act one' } }))
    one.hooks.afterSeriesWrite = () => { throw new Error('crash between the two databases') }
    const requestId = rid()
    expect(() => one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision })).toThrow('crash between')
    delete one.hooks.afterSeriesWrite
    // A changed revision under the original requestId is that request's conflict, reported before the revision check
    expect(() => one.memory.publish({ requestId, entryId: entry.entryId, expectedRevision: entry.revision + 5 })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    // The dialog was closed and reopened: a new requestId for the same entry revision
    const recovered = live(one.memory.publish({ requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    expect(recovered).toMatchObject({ seriesRevision: 1, entry: { series: { seriesRevision: 1 } } })
    expect(libraries.memoryLatest('series_one')).toHaveLength(1)
    expect(libraries.memoryLatest('series_one')[0]!.entry.id).toBe(recovered.seriesMemoryId)
    expect(libraries.open('series_one').db.select().from(seriesSchema.seriesMemoryRevisions).all()).toHaveLength(1)
  })

  it('never reads an ordinary request receipt as another entry\'s first-publish provenance', () => {
    const one = projects[0]!
    const first = live(one.memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No rain', statement: 'Never rain in act one' } }))
    const second = live(one.memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No snow', statement: 'Never snow in act two' } }))
    // Entry 1 publishes under a caller-chosen requestId that equals entry 2's provenance key
    const collided = live(one.memory.publish({ requestId: `memory-first:${one.id}:${second.entryId}:${second.revision}`, entryId: first.entryId, expectedRevision: first.revision }))
    const own = live(one.memory.publish({ requestId: rid(), entryId: second.entryId, expectedRevision: second.revision }))
    expect(own.seriesMemoryId).not.toBe(collided.seriesMemoryId)
    expect(own.entry).toMatchObject({ statement: 'Never snow in act two', series: { seriesMemoryId: own.seriesMemoryId, seriesRevision: 1 } })
    const latest = new Map(libraries.memoryLatest('series_one').map(row => [row.entry.id, row.latest.statement]))
    expect(latest).toEqual(new Map([[collided.seriesMemoryId, 'Never rain in act one'], [own.seriesMemoryId, 'Never snow in act two']]))
    // Entry 1 stays pinned to its own series memory
    expect(one.memory.get({ entryId: first.entryId }, 'ui').entry.series).toMatchObject({ seriesMemoryId: collided.seriesMemoryId, seriesRevision: 1 })
  })

  it('confirms a native project\'s memory on its first series link, so Agents see the copy, and keeps imports gated', () => {
    const { seriesMemoryId } = published()
    const two = projects[1]!
    const copy = live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId, status: 'pinned' }))
    expect(two.memory.list({ limit: 10 }, 'ui').state.confirmed).toBe(true)
    const agent = two.memory.list({ limit: 10 }, 'agent')
    expect(agent.items.map(item => item.entryId)).toEqual([copy.entryId])
    // Admission counts the copy: the always-loaded block is no longer reported as hidden
    expect(agent.state.prefix.tokens).toBeGreaterThan(agent.state.prefix.reserve)
    expect(two.memory.get({ entryId: copy.entryId }, 'agent').entry.title).toBe('Hero coat')

    // A project whose imported memory still waits for confirmation stays unconfirmed after a link
    const one = projects[0]!
    const other = live(one.memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Rain motif', statement: 'Rain on glass' } }))
    const second = live(one.memory.publish({ requestId: rid(), entryId: other.entryId, expectedRevision: other.revision }))
    two.db.update(s.memoryState).set({ confirmedAt: null }).run()
    live(two.memory.linkSeries({ requestId: rid(), seriesMemoryId: second.seriesMemoryId }))
    expect(two.memory.list({ limit: 10 }, 'ui').state.confirmed).toBe(false)
    expect(two.memory.list({ limit: 10 }, 'agent').items).toEqual([])
  })
})
