import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { METHODS, WORK_IMPORT_LIMITS, type CanvasOp, type GatherPin, type MethodParams } from '@vis/protocol'
import { appSchema as a, currentSeq, eq, openAppDb, openSpaceDbAtMigration, openSpaceDbReadOnly, openSqliteFile, spaceSchema as s } from '@vis/storage'
import { createSpaceRegistry } from './space-host'
import { createWork, previewSeries } from './writing-work'

let dir: string
let db: ReturnType<typeof openAppDb>
let registry: ReturnType<typeof createSpaceRegistry>
let seriesId: string
let serial = 0
const rid = () => `gather-${++serial}`
const user = { kind: 'user' as const }
const reason = (value: string, params?: object) => expect.objectContaining({ details: expect.objectContaining({ reason: value, ...(params ? { params } : {}) }) })

const start = () => { registry = createSpaceRegistry({ appDb: db, dataDir: dir, host: { runtimes: {}, providers: [], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } } }) }
/** Every episode is closed again, as after a daemon restart. */
const restart = async () => { await registry.closeAll(); start() }
const file = (spaceId: string) => join(dir, 'spaces', spaceId, 'space.db')
const opened = () => registry.opened().map(host => host.spaceId)
const works = () => registry.list().filter(space => space.kind === 'work')

type Text = { title?: string; body: string; extra?: Partial<Extract<CanvasOp, { op: 'node.create' }>> }
function episode(name: string, texts: Text[], number?: number) {
  const { spaceId } = registry.create({ requestId: rid(), name, series: { seriesId }, ...(number ? { episode: number } : {}) })
  const { canvas } = registry.get(spaceId)!
  const nodeIds = texts.map(({ title, body, extra }) => canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 't', kind: 'text', format: 'markdown', ...(title ? { title } : {}), content: { text: body }, ...extra } as CanvasOp] }).idMap.t!)
  return { spaceId, nodeIds }
}
function edit(spaceId: string, nodeId: string, body: string) {
  const canvas = registry.get(spaceId)!.canvas
  const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: slot.slotId, expectedRevision: slot.revision, body }] })
}
// Parsed through the contract, so a result the gateway would refuse or strip fails here
const preview = () => METHODS['writing.seriesPreview'].result.parse(previewSeries(registry, { seriesId }))
const pinsOf = (keep: (text: ReturnType<typeof preview>['episodes'][number]['texts'][number]) => boolean = () => true): GatherPin[] =>
  preview().episodes.flatMap(item => item.texts.filter(keep).map(({ nodeId, revision, title }) => ({ spaceId: item.spaceId, nodeId, revision, title })))
const request = (chapters: GatherPin[], requestId = rid()): MethodParams<'writing.createWork'> => ({ requestId, name: 'Letters', source: { kind: 'series', seriesId, chapters } })
const create = (params: MethodParams<'writing.createWork'>) => createWork(db, registry, params)
function chaptersOf(workId: string, chapterIds: string[]) {
  const nodes = registry.get(workId)!.canvas.get({ nodeIds: chapterIds }).nodes
  return chapterIds.map(id => {
    const node = nodes.find(item => item.nodeId === id)!
    const content = node.slots[0]!.content
    return [node.title, content.type === 'text' ? content.body : null]
  })
}
const fingerprintOf = (spaceId: string) => {
  const space = openSpaceDbReadOnly(file(spaceId))
  try { return { hash: createHash('sha256').update(readFileSync(file(spaceId))).digest('hex'), seq: currentSeq(space) } } finally { space.$client.close() }
}
const pendingKeys = (requestId: string) => db.select().from(a.idempotencyKeys).all().filter(row => row.requestId === requestId || row.requestId.startsWith('writing-work-'))

/** Rebuild a closed episode as a build at migration 43 left it, with the same rows. */
function downgrade(spaceId: string) {
  const current = file(spaceId)
  const old = join(dir, 'old.db')
  openSpaceDbAtMigration(old, 43).$client.close()
  const sqlite = openSqliteFile(old)
  try {
    sqlite.pragma('foreign_keys = OFF')
    sqlite.prepare('ATTACH ? AS source').run(current)
    for (const table of ['operations', 'nodes', 'slots', 'slot_revisions', 'events']) {
      const columns = (sqlite.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[]).map(name => `"${name}"`).join(', ')
      sqlite.exec(`DELETE FROM "${table}"; INSERT INTO "${table}" (${columns}) SELECT ${columns} FROM source."${table}"`)
    }
    expect(sqlite.prepare("SELECT count(*) FROM pragma_table_info('nodes') WHERE name = 'source_work_id'").pluck().get()).toBe(0)
    sqlite.exec('DETACH source')
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } finally { sqlite.close() }
  renameSync(old, current)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-gather-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  db = openAppDb(join(dir, 'app.db'))
  start()
  seriesId = registry.series.create({ requestId: rid(), name: 'Fog' }).seriesId
})
afterEach(async () => {
  vi.restoreAllMocks()
  await registry.closeAll()
  db.$client.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('RFC 0059 D3 gather series', () => {
  it('lists episode texts in order and creates chapters in request order, never opening or writing an episode', async () => {
    const long = `The harbor ${'x'.repeat(80)}`
    const second = episode('Second', [{ body: '# Two\n\nBeta.' }], 2)
    // writing.split cuts the node title at 60 units; the full heading is still in the body
    const first = episode(long, [{ title: long.slice(0, 60), body: `# ${long}\n\nAlpha.` }, { title: 'Epilogue', body: 'Omega.' }], 1)
    episode('Board only', [], 3)
    episode('Filtered', [{ body: 'const x = 1', extra: { format: 'code' } }, { body: 'notes', extra: { purpose: 'working' } }], 4)
    await restart()
    const before = [first, second].map(item => fingerprintOf(item.spaceId))

    const listed = preview()
    expect(listed).toMatchObject({ seriesId, name: 'Fog' })
    expect(listed.episodes.map(item => [item.episode, item.name, item.texts.map(text => [text.nodeId, text.title, text.revision])])).toEqual([
      [1, long, [[first.nodeIds[0], long, 1], [first.nodeIds[1], 'Epilogue', 1]]], [2, 'Second', [[second.nodeIds[0], 'Two', 1]]], [3, 'Board only', []], [4, 'Filtered', []],
    ])
    expect(listed.episodes.every(item => item.unavailable === undefined)).toBe(true)
    expect(listed.episodes[1]!.texts[0]).toMatchObject({ words: 2, units: 12 })
    expect(JSON.stringify(listed)).not.toContain('Alpha')

    const pins = pinsOf()
    const read = vi.spyOn(registry, 'readSpace')
    // The author's order wins over episode order, and the two texts of one episode share one read
    const { workId, chapterIds } = create(request([pins[1]!, pins[2]!, pins[0]!]))
    expect(read.mock.calls.map(call => call[0])).toEqual([first.spaceId, second.spaceId])
    // Each heading became the title, so it leaves the body and an export prints it once
    expect(chaptersOf(workId, chapterIds)).toEqual([['Epilogue', 'Omega.'], ['Two', 'Beta.'], [long, 'Alpha.']])
    expect(opened()).toEqual([workId])
    expect([first, second].map(item => fingerprintOf(item.spaceId))).toEqual(before)
  })

  it('keeps the heading in the body when the author retitles a chapter', () => {
    episode('One', [{ body: '# One\n\nText' }])
    const { workId, chapterIds } = create(request(pinsOf().map(pin => ({ ...pin, title: 'Renamed' }))))
    expect(chaptersOf(workId, chapterIds)).toEqual([['Renamed', '# One\n\nText']])
  })

  it('copies: neither side changes the other, and gathering again makes another work', () => {
    const one = episode('One', [{ body: 'Original' }])
    const first = create(request(pinsOf()))
    edit(first.workId, first.chapterIds[0]!, 'Edited in the work')
    expect(preview().episodes[0]!.texts[0]!.revision).toBe(1)
    edit(one.spaceId, one.nodeIds[0]!, 'Edited in the episode')
    expect(chaptersOf(first.workId, first.chapterIds)).toEqual([['One', 'Edited in the work']])
    const second = create(request(pinsOf()))
    expect(second.workId).not.toBe(first.workId)
    expect(chaptersOf(second.workId, second.chapterIds)).toEqual([['One', 'Edited in the episode']])
  })

  it('marks source copies, and treats nothing as one in an episode last opened at migration 43', async () => {
    const copy = episode('Copy', [{ body: 'Pinned' }])
    const source = { workId: 'space_work', chapterId: 'node_chapter', revision: 2 }
    registry.get(copy.spaceId)!.db.update(s.nodes).set({ sourceWorkId: source.workId, sourceChapterId: source.chapterId, sourceRevision: source.revision }).where(eq(s.nodes.id, copy.nodeIds[0]!)).run()
    const old = episode('Old', [{ body: '# Old\n\nKept' }])
    await restart()
    downgrade(old.spaceId)
    const before = fingerprintOf(old.spaceId)
    const [marked, plain] = preview().episodes
    expect(marked!.texts[0]!.source).toEqual(source)
    expect(plain).toEqual({ spaceId: old.spaceId, name: 'Old', episode: 2, texts: [{ nodeId: old.nodeIds[0], revision: 1, title: 'Old', words: 2, units: 11 }] })
    const { workId, chapterIds } = create(request(pinsOf(text => !text.source)))
    expect(chaptersOf(workId, chapterIds)).toEqual([['Old', 'Kept']])
    // Read at its own schema: not migrated, not written
    expect(fingerprintOf(old.spaceId)).toEqual(before)
  })

  it('reports a missing or damaged episode as unavailable without hiding the others', async () => {
    const missing = episode('Missing', [{ body: 'A' }])
    const damaged = episode('Damaged', [{ body: 'B' }])
    episode('Fine', [{ body: 'C' }])
    await restart()
    const pins = pinsOf()
    renameSync(file(missing.spaceId), `${file(missing.spaceId)}.gone`)
    writeFileSync(file(damaged.spaceId), 'not a database')
    expect(preview().episodes.map(item => [item.name, item.texts.length, item.unavailable])).toEqual([['Missing', 0, true], ['Damaged', 0, true], ['Fine', 1, undefined]])
    expect(() => create(request([pins[2]!, pins[0]!]))).toThrow(reason('writing.gather_unavailable', { name: 'Missing' }))
    expect(() => create(request([pins[1]!]))).toThrow(reason('writing.gather_unavailable', { name: 'Damaged' }))
    expect(works()).toEqual([])
  })

  it('refuses a stale preview before any work or receipt exists, naming the episode', async () => {
    const left = episode('Left', [{ body: 'A' }])
    const deleted = episode('Deleted', [{ body: 'B' }])
    const kept = episode('Kept', [{ body: 'C' }, { body: 'code', extra: { format: 'code' } }])
    const work = create({ requestId: rid(), name: 'Existing', source: { kind: 'file', fileName: 'a.md', body: 'prose' } })
    const pins = pinsOf()
    registry.series.setSeries({ requestId: rid(), spaceId: left.spaceId, series: null })
    await registry.delete({ requestId: rid(), spaceId: deleted.spaceId })
    const good = pins[2]!
    const cases: [GatherPin, string][] = [
      [pins[0]!, 'Left'], [pins[1]!, 'Deleted'], [{ ...good, revision: 9 }, 'Kept'], [{ ...good, nodeId: 'node_missing' }, 'Kept'], [{ ...good, nodeId: kept.nodeIds[1]! }, 'Kept'],
      [{ ...good, spaceId: work.workId, nodeId: work.chapterIds[0]! }, 'Existing'], [{ ...good, spaceId: 'space_missing' }, ''],
    ]
    for (const [pin, name] of cases) {
      const params = request([...(pin.spaceId === good.spaceId ? [] : [good]), pin])
      const keys = pendingKeys(params.requestId).length
      // A retry repeats the refusal rather than finding a half-made work
      for (let attempt = 0; attempt < 2; attempt++) expect(() => create(params), name).toThrow(reason('writing.gather_unavailable', { name }))
      expect(pendingKeys(params.requestId)).toHaveLength(keys)
    }
    expect(works().map(item => item.name)).toEqual(['Existing'])
  })

  it('resumes after a crash with the pinned text, needs no source once written, and keeps prose out of app.db', async () => {
    const one = episode('One', [{ body: 'Secret original prose' }])
    const params = request(pinsOf(), 'gather-crash')
    // Crash after the space exists and before its chapters
    const real = registry.get.bind(registry)
    const get = vi.spyOn(registry, 'get').mockImplementation(() => undefined)
    expect(() => create(params)).toThrow(reason('space.missing_id'))
    get.mockRestore()
    expect(works()).toHaveLength(1)
    expect(db.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()!.result).toEqual({ state: 'pending' })
    // The episode changes and leaves the series before the retry; the pinned revision still resolves
    edit(one.spaceId, one.nodeIds[0]!, 'Rewritten')
    registry.series.setSeries({ requestId: rid(), spaceId: one.spaceId, series: null })
    const result = create(params)
    expect(chaptersOf(result.workId, result.chapterIds)).toEqual([['One', 'Secret original prose']])
    expect(works()).toHaveLength(1)

    // Crash after the chapters were written, with the episode gone since: the receipt in the work answers
    db.update(a.idempotencyKeys).set({ result: { state: 'pending' } }).where(eq(a.idempotencyKeys.requestId, params.requestId)).run()
    await registry.delete({ requestId: rid(), spaceId: one.spaceId })
    const read = vi.spyOn(registry, 'readSpace')
    expect(create(params)).toEqual(result)
    expect(read).not.toHaveBeenCalled()
    expect(create(params)).toEqual(result)
    expect(real(result.workId)!.db.select().from(s.chapters).all()).toHaveLength(1)
    expect(works()).toHaveLength(1)

    for (const row of db.select().from(a.idempotencyKeys).all()) expect(JSON.stringify(row)).not.toContain('prose')
    db.$client.pragma('wal_checkpoint(TRUNCATE)')
    expect(readFileSync(join(dir, 'app.db')).includes('Secret original prose')).toBe(false)
    expect(() => create({ ...params, name: 'Other' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  })

  it('fails a retry whose episode was deleted after the crash, and finishes it once the episode is restored', async () => {
    const one = episode('One', [{ body: 'Text' }])
    const params = request(pinsOf())
    const get = vi.spyOn(registry, 'get').mockImplementation(() => undefined)
    expect(() => create(params)).toThrow()
    get.mockRestore()
    await registry.delete({ requestId: rid(), spaceId: one.spaceId })
    expect(() => create(params)).toThrow(reason('writing.gather_unavailable', { name: 'One' }))
    await registry.restore({ requestId: rid(), spaceId: one.spaceId })
    const { workId, chapterIds } = create(params)
    expect(chaptersOf(workId, chapterIds)).toEqual([['One', 'Text']])
    expect(works()).toHaveLength(1)
  })

  it('counts titles and bodies against the import limit', () => {
    const one = episode('One', [{ body: 'x' }])
    const [pin] = pinsOf()
    const { maxTotalUnits } = WORK_IMPORT_LIMITS
    const body = 'x'.repeat(maxTotalUnits - pin!.title.length)
    // The limit exceeds what one manuscript may hold, so the stored revision is written directly
    const store = (text: string) => registry.get(one.spaceId)!.db.update(s.slotRevisions).set({ textBody: text }).run()
    store(`${body}x`)
    expect(() => create(request([pin!]))).toThrow(reason('writing.work_import_too_large', { limit: maxTotalUnits }))
    expect(works()).toEqual([])
    store(body)
    expect(create(request([pin!])).chapterIds).toHaveLength(1)
  })

  it('refuses to preview a series that does not exist', () => {
    expect(() => previewSeries(registry, { seriesId: 'series_missing' })).toThrow(reason('series.not_found'))
  })
})
