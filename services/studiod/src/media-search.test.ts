// RFC 0058 2.2: the derived media index. Sources live in space.db; the index must always equal them.
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService } from '@vis/canvas-core'
import { MEDIA_SEARCH_LIMITS, METHODS, type MethodParams, type TimelineDoc } from '@vis/protocol'
import { openSpaceDb, openSqliteFile, type SpaceDb, type SqliteClient } from '@vis/storage'
import { createMediaSearch, MEDIA_INDEX_FILE, mediaIndexFiles, removeMediaIndex, type MediaSearch } from './media-search'
import { createShotLabelService } from './shot-labels'
import { upsert } from './transcript-store'

// Windows refuses to delete a file that SQLite still has open. rmSync does the same here on every platform, so a handle
// left open before removeMediaIndex fails everywhere and not only in Windows CI.
const opened = vi.hoisted(() => [] as SqliteClient[])
vi.mock('@vis/storage', async original => {
  const storage = await original<typeof import('@vis/storage')>()
  return { ...storage, openSqliteFile: (...args: Parameters<typeof storage.openSqliteFile>) => {
    const client = storage.openSqliteFile(...args)
    opened.push(client)
    return client
  } }
})
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, rmSync: (...[path, options]: Parameters<typeof fs.rmSync>) => {
    const held = opened.some(client => client.open && [client.name, `${client.name}-wal`, `${client.name}-shm`].includes(String(path)))
    if (held) throw Object.assign(new Error(`EPERM, Permission denied: '${path}'`), { code: 'EPERM' })
    fs.rmSync(path, options)
  } }
})

let dir: string
let db: SpaceDb
let index: MediaSearch
let canvas: ReturnType<typeof createCanvasService>
let labels: ReturnType<typeof createShotLabelService>
let req = 0
const rid = () => `req_${++req}`
const user = { kind: 'user' } as const

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-media-search-'))
  db = openSpaceDb(join(dir, 'space.db'))
  index = createMediaSearch({ dir, space: db })
  canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  labels = createShotLabelService(db)
})
afterEach(() => {
  vi.useRealTimers()
  index.close()
  if (db.$client.open) db.$client.close()
  expect(opened.splice(0).filter(client => client.open)).toEqual([])
  rmSync(dir, { recursive: true, force: true })
})

const search = (query: string, extra: Partial<MethodParams<'media.search'>> = {}) => {
  const result = index.search(METHODS['media.search'].params.parse({ query, ...extra }))
  return METHODS['media.search'].result.parse(result)
}
const snippets = (query: string, extra: Partial<MethodParams<'media.search'>> = {}) => search(query, extra).hits.map(hit => hit.snippet)
async function video(name: string) {
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
  return assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from(name)), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 600_000 })
}
const speech = (assetVersionId: string, texts: string[], over: { startMs?: number; engine?: 'local' | 'openai' } = {}) => {
  const startMs = over.startMs ?? 0
  return upsert(db, { assetVersionId, startMs, endMs: 600_000, engine: over.engine ?? 'local', languageHint: '', truncated: false,
    transcript: { engine: over.engine ?? 'local', durationMs: 600_000 - startMs, segments: texts.map((text, i) => ({ startMs: i * 1000, endMs: (i + 1) * 1000, text })) } })
}
const label = (assetVersionId: string, startMs: number, text: string) => labels.write({ requestId: rid(), assetVersionId, ops: [{ op: 'add', startMs, endMs: startMs + 1000, text }] }, user).labels[0]!
const captions = (...texts: string[]): TimelineDoc => ({ version: 1, tracks: [], textTracks: [{ id: 't', hidden: false, clips: texts.map((text, i) => ({
  id: `c${i}`, startMs: i * 1000, durationMs: 1000, text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })) }] }) as TimelineDoc
function timeline(...texts: string[]) {
  const nodeId = canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', title: 'Rough cut' }] }).idMap.tl!
  const slot = () => canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
  const set = (...next: string[]) => canvas.apply(user, { requestId: rid(), ops: [{ op: 'timeline.set', slotId: slot().slotId, expectedRevision: slot().revision, doc: captions(...next) }] })
  set(...texts)
  return { nodeId, slotId: slot().slotId, slot, set }
}

it('finds one hit of each kind with where to cut or seek', async () => {
  const { assetVersionId } = await video('harbor')
  const nodeId = canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'video', title: 'Harbor take', content: { assetVersionId } }] }).idMap.n!
  const { slotId } = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
  speech(assetVersionId, ['Quiet', 'The LIGHTHOUSE keeper speaks'])
  const written = label(assetVersionId, 5000, 'A lighthouse at dawn')
  const cut = timeline('Nothing here', 'Lighthouse, 1931')
  expect(search('lighthouse')).toEqual({ status: 'ready', truncated: false, hits: [
    { kind: 'label', startMs: 5000, endMs: 6000, snippet: 'A lighthouse at dawn', assetVersionId, nodeId, slotId, title: 'Harbor take', labelId: written.labelId, editedBy: 'user' },
    { kind: 'transcript', startMs: 1000, endMs: 2000, snippet: 'The LIGHTHOUSE keeper speaks', assetVersionId, nodeId, slotId, title: 'Harbor take' },
    { kind: 'caption', startMs: 1000, endMs: 2000, snippet: 'Lighthouse, 1931', nodeId: cut.nodeId, slotId: cut.slotId, title: 'Rough cut', revision: cut.slot().revision, clipId: 'c1' },
  ] })
  expect(search('lighthouse', { kinds: ['caption', 'transcript'] }).hits.map(hit => hit.kind)).toEqual(['transcript', 'caption'])
  // Naming a version leaves captions out: they belong to a timeline
  expect(search('lighthouse', { assetVersionId }).hits.map(hit => hit.kind)).toEqual(['label', 'transcript'])
  expect(search('lighthouse', { assetVersionId: 'another' }).hits).toEqual([])
})

it('names a slot that holds the version now before one that held it, and none when no live slot does', async () => {
  const [first, second] = [(await video('one')).assetVersionId, (await video('two')).assetVersionId]
  const create = (title: string, assetVersionId: string) => canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'video', title, content: { assetVersionId } }] }).idMap.n!
  const held = create('Held it', first)
  const slot = canvas.get({ nodeIds: [held] }).nodes[0]!.slots[0]!
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: slot.slotId, expectedRevision: slot.revision, assetVersionId: second }] })
  label(first, 0, 'red umbrella')
  expect(search('umbrella').hits).toMatchObject([{ nodeId: held, title: 'Held it' }])
  const holds = create('Holds it', first)
  expect(search('umbrella').hits).toMatchObject([{ nodeId: holds, title: 'Holds it' }])
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: held }, { op: 'node.delete', nodeId: holds }] })
  const [orphan] = search('umbrella').hits
  expect(orphan).toMatchObject({ kind: 'label', assetVersionId: first })
  expect(orphan).not.toHaveProperty('nodeId')
  expect(orphan).not.toHaveProperty('slotId')
})

it('scans for one and two characters and matches longer Chinese text through trigrams', async () => {
  const { assetVersionId } = await video('zh')
  speech(assetVersionId, ['清晨的码头雾气很重', '夜景 AB'])
  expect(snippets('码头雾')).toEqual(['清晨的码头雾气很重'])
  expect(snippets('码头')).toEqual(['清晨的码头雾气很重'])
  expect(snippets('雾')).toEqual(['清晨的码头雾气很重'])
  expect(snippets('ab')).toEqual(['夜景 AB'])
  expect(snippets('%')).toEqual([])
  expect(snippets('a" OR "b')).toEqual([])
})

it('follows ids and revisions when the clock moves backwards', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(2_000_000_000_000)
  const { assetVersionId } = await video('clock')
  speech(assetVersionId, ['first reading'])
  const old = label(assetVersionId, 0, 'copper kettle')
  const cut = timeline('opening words')
  expect([snippets('reading'), snippets('kettle'), snippets('opening')]).toEqual([['first reading'], ['copper kettle'], ['opening words']])
  vi.setSystemTime(1_000_000_000_000)
  speech(assetVersionId, ['second reading'])
  labels.write({ requestId: rid(), assetVersionId, ops: [{ op: 'update', labelId: old.labelId, expectedRevision: 1, text: 'brass kettle' }] }, user)
  cut.set('closing words')
  expect([snippets('reading'), snippets('kettle'), snippets('words')]).toEqual([['second reading'], ['brass kettle'], ['closing words']])
})

it('drops text that was deleted, undone or put in the trash', async () => {
  const { assetVersionId } = await video('gone')
  const written = label(assetVersionId, 0, 'paper lantern')
  expect(snippets('lantern')).toHaveLength(1)
  labels.write({ requestId: rid(), assetVersionId, ops: [{ op: 'delete', labelId: written.labelId, expectedRevision: 1 }] }, user)
  expect(snippets('lantern')).toEqual([])
  const cut = timeline('kept line')
  cut.set('regretted line')
  expect(snippets('regretted')).toHaveLength(1)
  canvas.undo({ requestId: rid() })
  expect([snippets('regretted'), snippets('kept line')]).toEqual([[], ['kept line']])
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: cut.nodeId }] })
  expect(snippets('kept line')).toEqual([])
})

it('reports a segment that two transcripts share once', async () => {
  const { assetVersionId } = await video('twice')
  speech(assetVersionId, ['same words', 'local only'])
  speech(assetVersionId, ['same words'], { engine: 'openai' })
  expect(search('same words', { limit: 1 })).toMatchObject({ hits: [{ startMs: 0 }], truncated: false })
})

it('caps hits, snippets and bytes, and says when it did', async () => {
  const { assetVersionId } = await video('many')
  speech(assetVersionId, Array.from({ length: 60 }, (_, i) => `${'雨'.repeat(400)} rain ${i} ${'雪'.repeat(400)}`))
  expect(search('rain', { limit: 5 })).toMatchObject({ truncated: true, hits: { length: 5 } })
  const full = search('rain', { limit: 50 })
  expect(full.truncated).toBe(true)
  expect(full.hits.length).toBeLessThan(50)
  expect(Buffer.byteLength(JSON.stringify(full.hits))).toBeLessThanOrEqual(MEDIA_SEARCH_LIMITS.bytes + full.hits.length + 2)
  for (const hit of full.hits) {
    expect(hit.snippet.length).toBeLessThanOrEqual(MEDIA_SEARCH_LIMITS.snippet)
    expect(hit.snippet).toContain('rain')
  }
})

it('rebuilds a missing, damaged or foreign index and answers the same', async () => {
  const { assetVersionId } = await video('rebuild')
  label(assetVersionId, 0, 'cold key light')
  const file = join(dir, MEDIA_INDEX_FILE)
  const before = search('key light')
  expect(before.hits).toHaveLength(1)
  const spoil: (() => void)[] = [
    () => {},
    () => writeFileSync(file, 'not a database, just bytes that are long enough to look like a header'),
    () => writeFileSync(file, ''),
    () => { const other = openSqliteFile(file); other.exec('create view docs as select 1 as body; pragma user_version = 1'); other.close() },
    () => { const other = openSqliteFile(file); other.exec('create table docs(body); create table entries(doc); create table sources(ref, tag); pragma user_version = 1'); other.close() },
    () => { const other = openSqliteFile(file); other.exec('create table anything(x); pragma user_version = 9'); other.close() },
  ]
  for (const damage of spoil) {
    index.close()
    removeMediaIndex(dir)
    damage()
    index = createMediaSearch({ dir, space: db })
    expect(search('key light')).toEqual(before)
    expect(search('key light')).toEqual(before)
    expect(existsSync(file)).toBe(true)
    expect(opened.filter(client => client.open)).toHaveLength(1)
  }
})

it('closes the open index before removing it when a search finds it damaged', async () => {
  const { assetVersionId } = await video('damaged')
  label(assetVersionId, 0, 'cold key light')
  const before = search('key light')
  const [stale] = opened
  const prepare = vi.spyOn(stale!, 'prepare').mockImplementationOnce(() => { throw Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' }) })
  expect(search('key light')).toEqual(before)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(opened.map(client => client.open)).toEqual([false, true])
})

// Windows does not let anyone delete the file while it is open, so this can only happen elsewhere
it.skipIf(process.platform === 'win32')('rebuilds an index that something else deleted while it was open', async () => {
  const { assetVersionId } = await video('deleted')
  label(assetVersionId, 0, 'cold key light')
  const before = search('key light')
  expect(before.hits).toHaveLength(1)
  unlinkSync(join(dir, MEDIA_INDEX_FILE))
  expect(search('key light')).toEqual(before)
  expect(existsSync(join(dir, MEDIA_INDEX_FILE))).toBe(true)
  expect(opened.map(client => client.open)).toEqual([false, true])
})

it('leaves no index behind once closed, and an error of the project itself is not hidden', async () => {
  const { assetVersionId } = await video('closed')
  label(assetVersionId, 0, 'last frame')
  expect(snippets('last frame')).toHaveLength(1)
  index.close()
  removeMediaIndex(dir)
  expect(() => search('last frame')).toThrow(expect.objectContaining({ code: 'unavailable' }))
  expect(mediaIndexFiles(dir).filter(existsSync)).toEqual([])
  index = createMediaSearch({ dir, space: db })
  db.$client.close()
  expect(() => search('last frame')).toThrow()
  expect(mediaIndexFiles(dir).filter(existsSync)).toEqual([])
  // Nothing portable: the index is a sibling of space.db, never part of it
  expect(readFileSync(join(dir, 'space.db')).includes(Buffer.from('entries_ref'))).toBe(false)
})
