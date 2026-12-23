import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterAdaptation } from '@vis/protocol'
import { appSchema as a, openAppDb, openSqliteFile } from '@vis/storage'
import { createSpaceRegistry } from './space-host'
import { createWritingPins, limitShots } from './writing-pins'
import { createWork } from './writing-work'

let dir: string
let db: ReturnType<typeof openAppDb>
let registry: ReturnType<typeof createSpaceRegistry>
let pins: ReturnType<typeof createWritingPins>
let workId: string
let chapterIds: string[]
let serial = 0
const rid = () => `adaptations-${++serial}`
const role = { spaceKind: 'project' as const, actor: { kind: 'user' as const } }
const user = { kind: 'user' as const }
const hostOptions = { runtimes: {}, providers: [], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } }

const start = () => {
  registry = createSpaceRegistry({ appDb: db, dataDir: dir, host: hostOptions })
  pins = createWritingPins({ appDb: db, spaces: registry })
}
/** Every project is closed again, as after a daemon restart; only the work is opened. */
const restart = async () => { await registry.closeAll(); start(); registry.get(workId) }
const file = (spaceId: string) => join(dir, 'spaces', spaceId, 'space.db')
const opened = () => registry.opened().map(host => host.spaceId)
const list = (chapterId = chapterIds[0]!) => pins.adaptations(registry.get(workId)!, { chapterId }).copies
const indexed = () => db.select().from(a.workPinIndex).all().map(row => row.nodeId).sort()

function project(name: string) {
  const spaceId = registry.create(name).spaceId
  pins.attach({ projectSpaceId: spaceId, workId })
  return spaceId
}
const pin = (spaceId: string, chapterId = chapterIds[0]!) => pins.pinChapter(registry.get(spaceId)!, role, { requestId: rid(), workId, chapterId, revision: 1 }).nodeId
function script(spaceId: string, title: string | null, shots: { nodeId: string; quote: string }[]) {
  const canvas = registry.get(spaceId)!.canvas
  const nodeId = canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 's', kind: 'script', ...(title ? { title } : {}) }] }).idMap.s!
  const slotId = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots.find(slot => slot.slotKey === 'main')!.slotId
  // Inserted before the first shot, so the last one listed goes in first
  for (const source of [...shots].reverse()) {
    canvas.apply(user, { requestId: rid(), ops: [{ op: 'script.patch', slotId, ops: [{ kind: 'shot.insert', tempId: 'n', afterShotId: null, shot: { description: source.quote, source } }] }] })
  }
  return nodeId
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-adaptations-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  db = openAppDb(join(dir, 'app.db'))
  start()
  const work = createWork(db, registry, { requestId: rid(), name: 'Letters', source: { kind: 'file', fileName: 'a.md', body: '# One\n\nOne. Two. Three.\n\n# Two\n\nFour.' }, split: { level: 1, chapters: [{ index: 0, title: 'One' }, { index: 1, title: 'Two' }] } })
  workId = work.workId
  chapterIds = work.chapterIds
})
afterEach(async () => {
  await registry.closeAll()
  db.$client.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('writing.adaptations', () => {
  it('lists the shots of open and closed projects in order, and leaves a closed project closed and unchanged', async () => {
    const closed = project('Alpha'), live = project('Beta')
    const closedCopy = pin(closed), liveCopy = pin(live)
    const other = pin(closed, chapterIds[1])
    const closedScript = script(closed, 'Pilot', [{ nodeId: closedCopy, quote: 'Two.' }, { nodeId: other, quote: 'Four.' }, { nodeId: closedCopy, quote: 'Three.' }])
    const liveScript = script(live, null, [{ nodeId: liveCopy, quote: 'One.' }])
    await restart()
    registry.get(live)
    const before = readFileSync(file(closed))
    expect(list()).toEqual([
      { projectSpaceId: closed, projectName: 'Alpha', nodeId: closedCopy, sourceRevision: 1, shots: [
        expect.objectContaining({ scriptNodeId: closedScript, scriptTitle: 'Pilot', shotNumber: 1, quote: 'Two.' }),
        expect.objectContaining({ scriptNodeId: closedScript, scriptTitle: 'Pilot', shotNumber: 3, quote: 'Three.' }),
      ] },
      { projectSpaceId: live, projectName: 'Beta', nodeId: liveCopy, sourceRevision: 1, shots: [
        expect.objectContaining({ scriptNodeId: liveScript, scriptTitle: null, shotNumber: 1, quote: 'One.' }),
      ] },
    ])
    expect(opened()).not.toContain(closed)
    expect(readFileSync(file(closed)).equals(before)).toBe(true)
  })

  it('reads each project once however many copies it holds, and lists a copy no shot quotes', async () => {
    const spaceId = project('Alpha')
    const copies = [pin(spaceId), pin(spaceId)].sort()
    await restart()
    const read = vi.spyOn(registry, 'readSpace')
    expect(list().map(copy => [copy.nodeId, copy.shots])).toEqual(copies.map(nodeId => [nodeId, []]))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps the index and reports an unmigrated or missing project as unreadable', async () => {
    const old = project('Alpha'), gone = project('Beta')
    const oldCopy = pin(old), goneCopy = pin(gone)
    await restart()
    // A database from before source copies existed: the column this read needs is absent
    const raw = openSqliteFile(file(old))
    raw.exec('ALTER TABLE nodes RENAME COLUMN source_revision TO not_yet_migrated')
    raw.close()
    renameSync(file(gone), `${file(gone)}.away`)
    const before = readFileSync(file(old))
    expect(list()).toEqual([
      { projectSpaceId: old, projectName: 'Alpha', nodeId: oldCopy, sourceRevision: 1, shotsUnavailable: true },
      { projectSpaceId: gone, projectName: 'Beta', nodeId: goneCopy, sourceRevision: 1, shotsUnavailable: true },
    ])
    expect(indexed()).toEqual([oldCopy, goneCopy].sort())
    expect(readFileSync(file(old)).equals(before)).toBe(true)
    expect(opened()).toEqual([workId])
    expect(() => registry.readSpace(gone, () => null)).toThrow(expect.objectContaining({ code: 'unavailable', details: expect.objectContaining({ reason: 'space.database_missing' }) }))
  })

  it('drops only the stale index rows of a closed project, and reconciles an open one', async () => {
    const closed = project('Alpha'), live = project('Beta')
    const deleted = pin(closed), kept = pin(closed), liveDeleted = pin(live)
    registry.get(closed)!.canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: deleted }] })
    registry.get(live)!.canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: liveDeleted }] })
    await restart()
    registry.get(live)
    expect(indexed()).toEqual([deleted, kept, liveDeleted].sort())
    expect(list().map(copy => copy.nodeId)).toEqual([kept])
    expect(indexed()).toEqual([kept])
    expect(opened()).not.toContain(closed)
  })

  it('refuses to read a deleted project', async () => {
    const spaceId = project('Alpha')
    await registry.delete({ requestId: rid(), spaceId })
    expect(() => registry.readSpace(spaceId, () => null)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'space.deleted' }) }))
  })
})

describe('limitShots', () => {
  const copy = (nodeId: string, quotes: string[]): ChapterAdaptation => ({ projectSpaceId: 'p', projectName: 'P', nodeId, sourceRevision: 1,
    shots: quotes.map((quote, index) => ({ scriptNodeId: 's', scriptTitle: null, shotId: `${nodeId}-${index}`, shotNumber: index + 1, quote })) })
  const summary = (copies: ChapterAdaptation[]) => copies.map(item => [item.shots?.map(shot => shot.quote), item.shotsOmitted])

  it('counts shots across copies and omits every later one', () => {
    expect(summary(limitShots([copy('a', ['1', '2']), copy('b', ['3', '4']), copy('c', ['5'])], { shots: 3, quoteUnits: 100 })))
      .toEqual([[['1', '2'], undefined], [['3'], 1], [[], 1]])
  })

  it('never cuts a quote, and a shorter later quote does not slip in after the limit', () => {
    expect(summary(limitShots([copy('a', ['12345', '678901', 'x'])], { shots: 10, quoteUnits: 10 }))).toEqual([[['12345'], 2]])
    expect(summary(limitShots([copy('a', ['12345', '67890'])], { shots: 10, quoteUnits: 10 }))).toEqual([[['12345', '67890'], undefined]])
  })

  it('passes unreadable copies through', () => {
    const unreadable: ChapterAdaptation = { projectSpaceId: 'p', projectName: 'P', nodeId: 'n', sourceRevision: 1, shotsUnavailable: true }
    expect(limitShots([unreadable])).toEqual([unreadable])
  })
})
