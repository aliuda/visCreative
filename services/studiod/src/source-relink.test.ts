// RFC 0058 2.4 in the daemon: offline sources, the scan for stand-ins and putting bytes back. The three file readers are
// stubbed, so no media tools run; the blob store, the database and the shared flights are real.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAssetStore, findMediaFiles, hashFile, readSourceFacts, type AssetStore, type FoundFile, type RegisterVersionInput, type SourceFacts } from '@vis/assets'
import { VisError } from '@vis/domain'
import { METHODS, RELINK_LIMITS } from '@vis/protocol'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createOwnedFlights, type OwnedFlights } from './owned-flights'
import { createSourceRelinkService, type SourceRelinkService } from './source-relink'

vi.mock('@vis/assets', async original => ({
  ...await original<typeof import('@vis/assets')>(), findMediaFiles: vi.fn(), readSourceFacts: vi.fn(), hashFile: vi.fn(),
}))
const find = vi.mocked(findMediaFiles)
const probe = vi.mocked(readSourceFacts)
const hash = vi.mocked(hashFile)

let dir: string
let db: SpaceDb
let assets: AssetStore
let flights: OwnedFlights
let service: SourceRelinkService
let clock: number
let req = 0
const rid = () => `req_${++req}`
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const footage = () => join(dir, 'footage')
const shot = { sourceFilename: 'A001.mov', durationMs: 10_000, fps: 25, startTimecode: '01:00:00:00' }
const facts = (extra: Partial<SourceFacts> = {}): SourceFacts => ({ kind: 'video', durationMs: 10_000, fps: 25, startTimecode: '01:00:00:00', ...extra })
const caller = (owner = 'ui') => ({ owner, signal: new AbortController().signal })
const gate = () => { let open!: () => void; const wait = new Promise<void>(resolve => { open = resolve }); return { open, wait } }

async function version(bytes: string, extra: Partial<RegisterVersionInput> = {}) {
  return assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from(bytes)), kind: 'video', mime: 'video/quicktime', origin: 'import', ...extra }).assetVersionId
}
const blob = (bytes: string) => assets.blobPath(sha(bytes))
const lose = (bytes: string) => rmSync(blob(bytes))
/** A file on the author's disk */
function disk(name: string, bytes: string): FoundFile {
  const path = join(footage(), name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  return { path, name: name.split('/').pop()!, size: Buffer.byteLength(bytes) }
}
const finds = (files: FoundFile[], truncated = false) => { find.mockResolvedValue({ files, truncated }) }
async function scan(assetVersionIds: string[], paths = [footage()], waitMs = 5000) {
  const result = METHODS['media.relinkScan'].result.parse(await service.scan({ assetVersionIds, paths, waitMs }, caller()))
  if (result.status !== 'ready') throw new Error('Expected a finished scan')
  return result
}
const status = async (...assetVersionIds: string[]) => METHODS['media.sourceStatus'].result.parse(await service.status({ assetVersionIds })).sources
const timecodes = () => Object.fromEntries(db.select().from(s.assetVersions).all().map(row => [row.id, row.startTimecode]))
const restored = () => readEventsAfter(db, 0).filter(event => event.type === 'media.sourceRestored')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis relink '))
  mkdirSync(footage())
  clock = 1_000_000
  db = openSpaceDb(':memory:')
  assets = createAssetStore({ blobsDir: join(dir, 'space', 'blobs') })
  flights = createOwnedFlights()
  service = createSourceRelinkService({ db, assets, flights, now: () => clock })
  find.mockReset().mockResolvedValue({ files: [], truncated: false })
  probe.mockReset().mockResolvedValue(facts())
  hash.mockReset().mockImplementation(async path => sha(readFileSync(path)))
})
afterEach(async () => {
  await flights.close()
  await service.close()
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('source status', () => {
  it('tells online, missing and damaged apart and leaves out unknown ids and fonts', async () => {
    const [online, missing, damaged] = [await version('on', shot), await version('gone', shot), await version('whole', shot)]
    const font = await version('font', { kind: 'font', mime: 'font/ttf' })
    lose('gone')
    writeFileSync(blob('whole'), 'who')
    const known = { kind: 'video', name: 'A001.mov', durationMs: 10_000, fps: 25, startTimecode: '01:00:00:00' }
    expect(await status(damaged, online, 'nobody', font, missing, online)).toEqual([
      { assetVersionId: damaged, state: 'damaged', ...known }, { assetVersionId: online, state: 'online', ...known }, { assetVersionId: missing, state: 'missing', ...known },
    ])
  })

  it('uses the display name of versions from before file names were stored', async () => {
    const old = await version('old', { displayName: `${'n'.repeat(300)}.mov`, startTimecode: '' })
    expect(await status(old)).toEqual([{ assetVersionId: old, state: 'online', kind: 'video', name: 'n'.repeat(255) }])
  })

  it('answers before the background timecode reads and stores what they find', async () => {
    const hold = gate()
    probe.mockImplementation(async () => { await hold.wait; return facts({ startTimecode: '' }) })
    const old = await version('old')
    expect(await status(old)).toMatchObject([{ state: 'online' }])
    await expect.poll(() => probe.mock.calls.length).toBe(1)
    expect(probe.mock.calls[0]).toMatchObject([blob('old'), { expectedMime: 'video/quicktime' }])
    expect(timecodes()).toEqual({ [old]: null })
    // Asked again while the read runs, it is not read twice
    await status(old)
    hold.open()
    await expect.poll(timecodes).toEqual({ [old]: '' })
    // '' says the file states none, so nobody looks again
    await status(old)
    await service.close()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('reads at most 8 online video or audio versions per call and moves past files it cannot read', async () => {
    const ids: string[] = []
    for (let i = 0; i < 10; i++) ids.push(await version(`take ${i}`))
    const missing = await version('gone')
    lose('gone')
    const still = await version('still', { kind: 'image', mime: 'image/png' })
    const known = await version('known', shot)
    probe.mockImplementation(async path => { if (path === blob('take 0')) throw new Error('broken'); return facts() })
    await status(missing, still, known, ...ids)
    const read = () => Object.values(timecodes()).filter(value => value !== null).length
    await expect.poll(read).toBe(1 + 7)
    expect(probe).toHaveBeenCalledTimes(8)
    await status(missing, still, known, ...ids)
    await expect.poll(read).toBe(1 + 9)
    expect(probe).toHaveBeenCalledTimes(10)
    expect(timecodes()).toMatchObject({ [ids[0]!]: null, [missing]: null, [still]: null })
  })

  it('stops and waits for background reads on close, and starts none after it', async () => {
    const hold = gate()
    let signal: AbortSignal | undefined
    probe.mockImplementation(async (_path, opts) => { signal = opts.signal; await hold.wait; return facts() })
    const [first, second] = [await version('first'), await version('second')]
    await status(first, second)
    await expect.poll(() => signal).toBeDefined()
    let closed = false
    const closing = service.close().then(() => { closed = true })
    expect(signal!.aborted).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closed).toBe(false)
    hold.open()
    await closing
    await status(second)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(timecodes()[second]).toBeNull()
  })
})

describe('relink scan', () => {
  it('finds the same file under another name by content, without probing it', async () => {
    const lost = await version('take', shot)
    lose('take')
    const [other, copy] = [disk('B002.mov', 'other bytes'), disk('copy (2).mov', 'take')]
    finds([other, copy])
    probe.mockResolvedValue(facts({ durationMs: 3000 }))
    expect(await scan([lost])).toEqual({ status: 'ready', files: 2, truncated: false, matches: [{ assetVersionId: lost, state: 'exact', candidates: [
      { candidateId: expect.any(String), kind: 'video', name: 'copy (2).mov', durationMs: 10_000, fps: 25, startTimecode: '01:00:00:00', from: { type: 'file', path: copy.path }, matched: ['content', 'duration', 'timecode'], conflicts: ['name'] },
    ] }] })
    // Only a file of the lost blob's size can hold its bytes
    expect(hash.mock.calls.map(([path]) => path)).toEqual([copy.path])
    expect(probe.mock.calls.map(([path]) => path)).toEqual([other.path])
  })

  it('finds a damaged source too, by its registered size', async () => {
    const lost = await version('take', shot)
    writeFileSync(blob('take'), 'ta')
    finds([disk('ta.mov', 'ta'), disk('copy.mov', 'take')])
    probe.mockResolvedValue(facts({ durationMs: 3000 }))
    expect((await scan([lost])).matches).toMatchObject([{ state: 'exact', candidates: [{ name: 'copy.mov' }] }])
    expect(hash).toHaveBeenCalledTimes(1)
  })

  it('tells two cards with the same file name apart by timecode, and leaves them to the author without it', async () => {
    const lost = await version('take', shot)
    lose('take')
    const [day1, day2] = [disk('day1/A001.mov', 'transcode one'), disk('day2/A001.mov', 'transcode two')]
    finds([day1, day2])
    probe.mockImplementation(async path => facts({ startTimecode: path === day1.path ? '01:00:00:00' : '09:30:00:00' }))
    expect((await scan([lost])).matches).toMatchObject([{ state: 'unique', candidates: [{ from: { path: day1.path } }, { conflicts: ['timecode'] }] }])
    clock += 60_000
    probe.mockResolvedValue(facts({ startTimecode: '' }))
    const { matches } = await scan([lost])
    expect(matches).toMatchObject([{ state: 'ambiguous' }])
    expect(matches[0]!.candidates.map(candidate => 'startTimecode' in candidate)).toEqual([false, false])
  })

  it('never calls another frame rate or drop-frame spelling a unique match', async () => {
    const lost = await version('take', { ...shot, fps: 29.97, startTimecode: '01:00:00;02' })
    lose('take')
    finds([disk('A001.mov', 'transcode')])
    for (const found of [facts({ fps: 25, startTimecode: '01:00:00;02' }), facts({ fps: 29.97, startTimecode: '01:00:00:02' })]) {
      probe.mockResolvedValue(found)
      expect((await scan([lost])).matches).toMatchObject([{ state: 'ambiguous', candidates: [{ conflicts: ['timecode'] }] }])
      clock += 60_000
    }
  })

  it('does not offer one file as the certain match of two different lost sources', async () => {
    const [a, b] = [await version('a bytes', shot), await version('other b bytes', shot)]
    lose('a bytes')
    lose('other b bytes')
    finds([disk('A001.mov', 'a transcode')])
    expect((await scan([b, a])).matches).toMatchObject([{ assetVersionId: b, state: 'ambiguous' }, { assetVersionId: a, state: 'ambiguous' }])
  })

  it('lists online project versions before files, with the live node that shows them now', async () => {
    const lost = await version('take', { displayName: 'A001.mov', durationMs: 10_000 })
    const [placed, loose] = [await version('take two', shot), await version('take three', shot)]
    // Offline itself, so it can stand in for nothing
    await version('take four', shot)
    lose('take')
    lose('take four')
    db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 1 }).run()
    const node = (id: string, revisions: string[], extra: { deletedAt?: number } = {}) => {
      db.insert(s.nodes).values({ id, kind: 'video', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1, deletedAt: extra.deletedAt ?? null }).run()
      db.insert(s.slots).values({ id: `${id}-slot`, nodeId: id, slotKey: 'main', contentType: 'video', currentRevision: revisions.length }).run()
      revisions.forEach((assetVersionId, i) => db.insert(s.slotRevisions).values({ slotId: `${id}-slot`, revision: i + 1, assetVersionId, operationId: 'op', createdAt: 1 }).run())
    }
    node('deleted', [placed], { deletedAt: 2 })
    // This node moved on from loose, so it no longer shows it
    node('live', [loose, placed])
    const file = disk('A001.mov', 'transcode')
    finds([file])
    expect((await scan([lost])).matches[0]!.candidates.map(candidate => candidate.from)).toEqual([
      { type: 'version', assetVersionId: placed, nodeId: 'live' }, { type: 'version', assetVersionId: loose }, { type: 'file', path: file.path },
    ])
  })

  it('compares only project versions when no path is given', async () => {
    const lost = await version('take', shot)
    const other = await version('again', shot)
    lose('take')
    expect(await scan([lost], [])).toMatchObject({ files: 0, truncated: false, matches: [{ state: 'unique', candidates: [{ from: { type: 'version', assetVersionId: other } }] }] })
    expect(find).not.toHaveBeenCalled()
  })

  it('answers only for offline media and reads nothing when all of it is online', async () => {
    const [online, lost] = [await version('on', shot), await version('take', shot)]
    expect(await scan([online, 'nobody'])).toEqual({ status: 'ready', matches: [], files: 0, truncated: false })
    expect(find).not.toHaveBeenCalled()
    lose('take')
    expect((await scan([online, lost])).matches.map(match => match.assetVersionId)).toEqual([lost])
  })

  it('walks within the limits, past the blobs and cache folders of the project', async () => {
    const lost = await version('take', shot)
    lose('take')
    finds([], true)
    expect(await scan([lost], [join(dir, 'b'), join(dir, 'a'), join(dir, 'a')])).toMatchObject({ truncated: true })
    expect(find.mock.calls).toMatchObject([[[join(dir, 'a'), join(dir, 'b')], {
      maxEntries: RELINK_LIMITS.entries, maxDepth: RELINK_LIMITS.depth, skip: [join(dir, 'space', 'blobs'), join(dir, 'space', 'cache')],
    }]])
  })

  it('probes files with a matching name first, stops at the limit and says so', async () => {
    const lost = await version('take', shot)
    lose('take')
    const filler = Array.from({ length: RELINK_LIMITS.probes }, (_, i): FoundFile => ({ path: join(footage(), `a${i}.mov`), name: `a${i}.mov`, size: 1 }))
    const named = { path: join(footage(), 'z', 'a001.MP4'), name: 'a001.MP4', size: 1 }
    finds([...filler, named])
    const result = await scan([lost])
    expect(result).toMatchObject({ files: RELINK_LIMITS.probes + 1, truncated: true, matches: [{ candidates: [{ from: { path: named.path } }, ...Array(RELINK_LIMITS.candidates - 1).fill({})] }] })
    expect(probe).toHaveBeenCalledTimes(RELINK_LIMITS.probes)
    expect(probe.mock.calls[0]![0]).toBe(named.path)
    // At the limit exactly nothing was left out, and pictures never use up the probes of a search for footage
    clock += 60_000
    finds([...filler, { path: join(footage(), 'still.png'), name: 'still.png', size: 1 }])
    expect(await scan([lost])).toMatchObject({ truncated: false })
  })

  it('finds identical bytes even in a folder with more files than it may probe', async () => {
    const lost = await version('take', shot)
    lose('take')
    finds([...Array.from({ length: RELINK_LIMITS.probes + 1 }, (_, i): FoundFile => ({ path: join(footage(), `a${i}.mov`), name: `a${i}.mov`, size: 1 })), disk('zz.mov', 'take')])
    expect(await scan([lost])).toMatchObject({ truncated: true, matches: [{ state: 'exact', candidates: [{ name: 'zz.mov' }, ...Array(RELINK_LIMITS.candidates - 1).fill({})] }] })
  })

  it('passes over files that cannot be hashed or probed, and lists a file in two chosen folders once', async () => {
    const lost = await version('take', shot)
    lose('take')
    const [vanished, broken, good] = [disk('vanished.mov', 'gone'), disk('b/A001.mov', 'not media'), disk('c/A001.mov', 'transcode')]
    finds([vanished, broken, good, { ...good }])
    hash.mockRejectedValue(new Error('ENOENT'))
    probe.mockImplementation(async path => { if (path !== good.path) throw new Error('Invalid data'); return facts() })
    expect(await scan([lost])).toMatchObject({ files: 3, matches: [{ state: 'unique', candidates: [{ from: { path: good.path } }] }] })
  })

  it('answers pending, then hands a late poll the finished result instead of scanning again', async () => {
    const [a, b] = [await version('a bytes', shot), await version('b bytes long', shot)]
    lose('a bytes')
    lose('b bytes long')
    const hold = gate()
    find.mockImplementation(async () => { await hold.wait; return { files: [], truncated: false } })
    const poll = (ids: string[], paths = [footage(), dir]) => service.scan({ assetVersionIds: ids, paths, waitMs: 0 }, caller())
    expect(await poll([a, b])).toEqual({ status: 'pending', retryAfterMs: expect.any(Number) })
    // The same sources and folders in another order are the same scan
    expect(await poll([b, a], [dir, footage()])).toMatchObject({ status: 'pending' })
    hold.open()
    await new Promise(resolve => setTimeout(resolve, 20))
    clock += 59_999
    expect(await poll([b, a])).toMatchObject({ status: 'ready', matches: [{ assetVersionId: b }, { assetVersionId: a }] })
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('looks again at once when the author searches the same folder again', async () => {
    const lost = await version('take', shot)
    lose('take')
    expect((await scan([lost])).matches).toMatchObject([{ state: 'none' }])
    // The author copied the file into the folder that was just searched
    finds([disk('A001.mov', 'take')])
    expect((await scan([lost])).matches).toMatchObject([{ state: 'exact' }])
  })

  it('treats a tag that is no timecode as unknown, not as a contradiction', async () => {
    const lost = await version('take', shot)
    lose('take')
    finds([disk('A001.mov', 'transcode')])
    probe.mockResolvedValue(facts({ startTimecode: 'reel 4' }))
    const { matches } = await scan([lost])
    expect(matches).toMatchObject([{ state: 'unique', candidates: [{ conflicts: [] }] }])
    expect(matches[0]!.candidates[0]).not.toHaveProperty('startTimecode')
  })

  it('reports a failed scan once, also to a late poll, and then looks again', async () => {
    const lost = await version('take', shot)
    lose('take')
    const refused = VisError.of('not_found', 'asset.file_not_found', { path: footage() }, 'gone')
    const hold = gate()
    find.mockImplementationOnce(async () => { await hold.wait; throw refused })
    const poll = (waitMs: number) => service.scan({ assetVersionIds: [lost], paths: [footage()], waitMs }, caller())
    expect(await poll(0)).toMatchObject({ status: 'pending' })
    hold.open()
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(poll(0)).rejects.toBe(refused)
    expect(find).toHaveBeenCalledTimes(1)
    // The author plugged the disk in
    await expect(poll(5000)).resolves.toMatchObject({ status: 'ready' })
    find.mockRejectedValueOnce(refused)
    clock += 60_000
    await expect(poll(5000)).rejects.toBe(refused)
    await expect(poll(5000)).resolves.toMatchObject({ status: 'ready' })
  })

  it('refuses a relative path before reading anything', async () => {
    await expect(service.scan({ assetVersionIds: ['v'], paths: ['footage'] }, caller())).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'asset.absolute_path_required' } })
    expect(find).not.toHaveBeenCalled()
  })

  it.each(['walk', 'hash', 'probe'] as const)('stops during the %s when the only connection closes, and keeps no result', async step => {
    const lost = await version('take', shot)
    lose('take')
    finds([disk('A001.mov', step === 'hash' ? 'take' : 'transcode'), disk('b.mov', 'more footage')])
    let seen: AbortSignal | undefined
    const hang = (signal: AbortSignal) => { seen = signal; return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }
    if (step === 'walk') find.mockImplementationOnce((_paths, opts) => hang(opts.signal))
    if (step === 'hash') hash.mockImplementationOnce((_path, signal) => hang(signal))
    if (step === 'probe') probe.mockImplementation((_path, opts) => hang(opts.signal))
    const connection = new AbortController()
    const waiting = service.scan({ assetVersionIds: [lost], paths: [footage()] }, { owner: 'tab', signal: connection.signal })
    const refused = expect(waiting).rejects.toBeDefined()
    await expect.poll(() => seen).toBeDefined()
    // What the gateway does when a connection ends
    connection.abort()
    flights.cancelSession('tab')
    await refused
    expect(seen!.aborted).toBe(true)
    const probes = probe.mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(probe).toHaveBeenCalledTimes(probes)
    probe.mockReset().mockResolvedValue(facts())
    const walks = find.mock.calls.length
    await scan([lost])
    expect(find).toHaveBeenCalledTimes(walks + 1)
  })

  it('goes on while another connection still waits for the same scan', async () => {
    const lost = await version('take', shot)
    lose('take')
    const hold = gate()
    let seen: AbortSignal | undefined
    find.mockImplementation(async (_paths, opts) => { seen = opts.signal; await hold.wait; return { files: [], truncated: false } })
    const params = { assetVersionIds: [lost], paths: [footage()] }
    const gone = new AbortController()
    const first = expect(service.scan(params, { owner: 'one', signal: gone.signal })).rejects.toBeDefined()
    const second = service.scan(params, caller('two'))
    await expect.poll(() => seen).toBeDefined()
    gone.abort()
    flights.cancelSession('one')
    await first
    expect(seen!.aborted).toBe(false)
    hold.open()
    expect(await second).toMatchObject({ status: 'ready' })
    expect(find).toHaveBeenCalledTimes(1)
  })
})

describe('restore', () => {
  const restore = (assetVersionId: string, path: string, requestId = rid()) => service.restore({ requestId, assetVersionId, path })
  const mismatch = { code: 'invalid_params', details: { reason: 'media.restore_mismatch' } }
  const tables = () => [s.slotRevisions, s.operations, s.undoEntries, s.nodes].map(table => db.select().from(table).all().length)

  it('puts a missing file back from a renamed copy and names every version that shares the bytes', async () => {
    const [lost, twin, other] = [await version('take', shot), await version('take', { displayName: 'Twin' }), await version('other')]
    lose('take')
    const copy = disk('renamed.mov', 'take')
    const before = tables()
    const result = METHODS['media.restoreSource'].result.parse(await restore(twin, copy.path))
    expect([...result.assetVersionIds].sort()).toEqual([lost, twin].sort())
    expect(restored()).toMatchObject([{ entityId: twin, payload: { assetVersionIds: result.assetVersionIds } }])
    expect(readFileSync(blob('take'), 'utf8')).toBe('take')
    expect((await status(lost, twin, other)).map(source => source.state)).toEqual(['online', 'online', 'online'])
    // No node, revision, operation or undo entry, and no copy left waiting
    expect(tables()).toEqual(before)
    expect(existsSync(copy.path)).toBe(true)
    expect(await assets.findOrphanBlobs(db)).toEqual([])
  })

  it('returns success for an online version without reading the file, staging or an event', async () => {
    const online = await version('take', shot)
    const stage = vi.spyOn(assets, 'stageFile')
    expect(await restore(online, join(dir, 'nowhere.mov'))).toEqual({ assetVersionIds: [online] })
    expect(hash).not.toHaveBeenCalled()
    expect(stage).not.toHaveBeenCalled()
    expect(restored()).toEqual([])
  })

  it('replaces a damaged file only after the chosen file has proved to be the same content', async () => {
    const lost = await version('take', shot)
    writeFileSync(blob('take'), 'ta')
    const copy = disk('copy.mov', 'take')
    hash.mockImplementationOnce(async path => {
      expect(readFileSync(blob('take'), 'utf8')).toBe('ta')
      return sha(readFileSync(path))
    })
    expect(await restore(lost, copy.path)).toEqual({ assetVersionIds: [lost] })
    expect(hash).toHaveBeenCalledTimes(1)
    expect(readFileSync(blob('take'), 'utf8')).toBe('take')
  })

  it.each([['another size', 'something else'], ['the same size', 'fake']])('refuses a different file of %s and changes nothing', async (_name, bytes) => {
    const lost = await version('take', shot)
    writeFileSync(blob('take'), 'ta')
    await expect(restore(lost, disk('wrong.mov', bytes).path)).rejects.toMatchObject(mismatch)
    expect(readFileSync(blob('take'), 'utf8')).toBe('ta')
    expect(existsSync(blob(bytes))).toBe(false)
    expect(restored()).toEqual([])
  })

  it('refuses a file that changed between hashing and staging, and keeps neither copy', async () => {
    const lost = await version('take', shot)
    lose('take')
    const copy = disk('copy.mov', 'take')
    hash.mockImplementationOnce(async path => { const value = sha(readFileSync(path)); writeFileSync(path, 'fake'); return value })
    const requestId = rid()
    await expect(restore(lost, copy.path, requestId)).rejects.toMatchObject(mismatch)
    expect([existsSync(blob('fake')), existsSync(blob('take'))]).toEqual([false, false])
    expect(restored()).toEqual([])
    // A refusal does not use up the request
    writeFileSync(copy.path, 'take')
    expect(await restore(lost, copy.path, requestId)).toEqual({ assetVersionIds: [lost] })
  })

  it('keeps the file of another version when that is what arrived instead', async () => {
    const lost = await version('take', shot)
    const other = await version('fake', shot)
    lose('take')
    const copy = disk('copy.mov', 'take')
    hash.mockImplementationOnce(async path => { const value = sha(readFileSync(path)); writeFileSync(path, 'fake'); return value })
    await expect(restore(lost, copy.path)).rejects.toMatchObject(mismatch)
    expect((await status(other, lost)).map(source => source.state)).toEqual(['online', 'missing'])
  })

  it('answers a repeated request with the first result and one event', async () => {
    const lost = await version('take', shot)
    lose('take')
    const copy = disk('copy.mov', 'take')
    const first = await restore(lost, copy.path, 'again')
    expect(await restore(lost, copy.path, 'again')).toEqual(first)
    await expect(restore(lost, join(dir, 'else.mov'), 'again')).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(restored()).toHaveLength(1)
  })

  it('restores the same content once when two requests overlap', async () => {
    const [lost, twin] = [await version('take', shot), await version('take', shot)]
    writeFileSync(blob('take'), 'ta')
    const copy = disk('copy.mov', 'take')
    const stage = vi.spyOn(assets, 'stageFile')
    const [a, b] = await Promise.all([restore(lost, copy.path), restore(twin, copy.path)])
    expect(a).toEqual(b)
    expect(stage).toHaveBeenCalledTimes(1)
    expect(restored()).toHaveLength(1)
  })

  it('releases the staging lease but keeps the registered file', async () => {
    const lost = await version('take', shot)
    lose('take')
    const discard = vi.spyOn(assets, 'discardStaged')
    await restore(lost, disk('copy.mov', 'take').path)
    expect(discard).toHaveBeenCalledTimes(1)
    expect(existsSync(blob('take'))).toBe(true)
    // With the lease gone, the row alone protects the file
    db.delete(s.assetVersions).where(eq(s.assetVersions.id, lost)).run()
    db.delete(s.blobs).where(eq(s.blobs.hash, sha('take'))).run()
    assets.discardStaged(db, await assets.stageBytes(Buffer.from('take')))
    expect(existsSync(blob('take'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('replaces a link whose target is gone', async () => {
    const lost = await version('take', shot)
    lose('take')
    symlinkSync(join(dir, 'unplugged.mov'), blob('take'))
    await restore(lost, disk('copy.mov', 'take').path)
    expect((await status(lost))[0]!.state).toBe('online')
  })

  it('names what is wrong with the path or the version', async () => {
    const lost = await version('take', shot)
    lose('take')
    await expect(restore(lost, 'copy.mov')).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'asset.absolute_path_required' } })
    await expect(restore(lost, join(dir, 'none.mov'))).rejects.toMatchObject({ code: 'not_found', details: { reason: 'asset.file_not_found' } })
    await expect(restore(lost, footage())).rejects.toMatchObject({ code: 'not_found', details: { reason: 'asset.file_not_found' } })
    await expect(restore('nobody', join(dir, 'none.mov'))).rejects.toMatchObject({ code: 'not_found', details: { reason: 'asset.version_not_found' } })
    const copy = disk('copy.mov', 'take')
    hash.mockImplementationOnce(async path => { rmSync(path); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) })
    await expect(restore(lost, copy.path)).rejects.toMatchObject({ code: 'not_found', details: { reason: 'asset.file_not_found' } })
  })

  it('makes a finished scan look again, since its sources are back', async () => {
    const [lost, still] = [await version('take', shot), await version('gone too', shot)]
    lose('take')
    lose('gone too')
    const copy = disk('copy.mov', 'take')
    finds([copy])
    expect((await scan([lost, still])).matches).toHaveLength(2)
    await restore(lost, copy.path)
    expect((await scan([lost, still])).matches.map(match => match.assetVersionId)).toEqual([still])
  })

  it('is waited for by close and refused after it', async () => {
    const lost = await version('take', shot)
    lose('take')
    const copy = disk('copy.mov', 'take')
    hash.mockImplementationOnce((_path, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
    const running = expect(restore(lost, copy.path)).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'media.interrupted' } })
    await expect.poll(() => hash.mock.calls.length).toBe(1)
    await service.close()
    await running
    await expect(restore(lost, copy.path)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    expect(existsSync(blob('take'))).toBe(false)
  })
})
