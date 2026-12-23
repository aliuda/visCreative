// RFC 0058 2.4: which timeline sources are offline, what can stand in for them, and putting lost bytes back. The
// timeline itself is changed only by the author's own timeline.set, built with relinkTimeline in the editor.
import { createHash } from 'node:crypto'
import { closeSync, openSync, rmSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { findMediaFiles, hashFile, mimeOf, readSourceFacts, type AssetStore, type FoundFile, type MediaTools } from '@vis/assets'
import { VisError } from '@vis/domain'
import { matchRelinkSources, RELINK_LIMITS, SourceTimecode, StoredTimecode, type MediaKind, type MediaSourceState, type MethodParams, type MethodResult, type RelinkFound, type RelinkTarget } from '@vis/protocol'
import { and, appendEvent, asc, eq, inArray, isNull, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { fileNotFound, readSource } from './media'
import type { OwnedFlights } from './owned-flights'

const DEFAULT_WAIT_MS = 20_000
const SCAN_TIMEOUT_MS = 5 * 60_000
/** A finished scan waits this long for the poll that collects it; once collected, asking again looks again */
const SCAN_MEMO_MS = 60_000
const RETRY_AFTER_MS = 1000
/** Versions whose timecode one status call reads in the background */
const BACKFILL_VERSIONS = 8
const PROBE_TIMEOUT_MS = 30_000
const CONCURRENCY = 4
const MEDIA_KINDS = ['image', 'video', 'audio'] as const satisfies readonly MediaKind[]

type Scan = Omit<Extract<MethodResult<'media.relinkScan'>, { status: 'ready' }>, 'status'>
type Settled = { ok: true; scan: Scan } | { ok: false; error: unknown }

const interrupted = () => VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
const mismatch = () => VisError.of('invalid_params', 'media.restore_mismatch', {}, 'The file does not have the content of this version')
const requireAbsolute = (path: string) => {
  if (!isAbsolute(path)) throw VisError.of('invalid_params', 'asset.absolute_path_required', {}, 'path must be absolute')
}
/** The comparison matchRelinkSources makes, used only to choose what is read first */
const stem = (name: string) => name.normalize('NFC').toLowerCase().replace(/\.[^.]*$/, '')
const stableId = (prefix: string, value: string) => `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 32)}`

async function mapLimited<T, R>(items: readonly T[], signal: AbortSignal | undefined, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      signal?.throwIfAborted()
      const index = next++
      results[index] = await work(items[index]!)
    }
  }))
  signal?.throwIfAborted()
  return results
}

export function createSourceRelinkService({ db, assets, flights, tools, now = Date.now }: { db: SpaceDb; assets: AssetStore; flights: OwnedFlights; tools?: MediaTools['paths']; now?: () => number }) {
  const controller = new AbortController()
  const scans = new Map<string, { settled: Settled; until: number }>()
  /** Counts restores: a scan that overlapped one describes sources that are no longer offline */
  let restores = 0
  const backfilling = new Set<string>()
  /** Files whose timecode could not be read are not tried again in this run, so they never hold back the others */
  const unreadable = new Set<string>()
  let backfills: Promise<void> = Promise.resolve()
  const restoring = new Map<string, Promise<unknown>>()

  const query = (tx: SpaceTx) => tx.select({
    id: s.assetVersions.id, hash: s.assetVersions.blobHash, bytes: s.blobs.byteSize, mime: s.assetVersions.mime, kind: s.assets.kind,
    file: s.assetVersions.sourceFilename, displayName: s.assets.displayName, durationMs: s.assetVersions.durationMs,
    fps: s.assetVersions.fps, timecode: s.assetVersions.startTimecode,
  }).from(s.assetVersions).innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId)).innerJoin(s.blobs, eq(s.blobs.hash, s.assetVersions.blobHash))
  type Row = ReturnType<ReturnType<typeof query>['all']>[number]
  type MediaRow = Row & { kind: MediaKind }
  const isMedia = (row: Row): row is MediaRow => (MEDIA_KINDS as readonly string[]).includes(row.kind)

  /** Media versions in the order asked, without repeats, unknown ids or other kinds */
  function mediaVersions(ids: readonly string[]): MediaRow[] {
    const unique = [...new Set(ids)]
    const rows = new Map(query(db).where(inArray(s.assetVersions.id, unique)).all().map(row => [row.id, row]))
    return unique.flatMap(id => { const row = rows.get(id); return row && isMedia(row) ? [row] : [] })
  }
  const stateOf = (info: { isFile(): boolean; size: number } | undefined, bytes: number): MediaSourceState =>
    !info ? 'missing' : info.isFile() && info.size === bytes ? 'online' : 'damaged'
  const readState = async (row: Pick<Row, 'hash' | 'bytes'>) => stateOf(await stat(assets.blobPath(row.hash)).catch(() => undefined), row.bytes)
  const readStateSync = (row: Pick<Row, 'hash' | 'bytes'>) => {
    let info
    try { info = statSync(assets.blobPath(row.hash)) } catch { /* missing */ }
    return stateOf(info, row.bytes)
  }

  function factsOf(row: MediaRow) {
    // Versions from before 0046 have no file name; what the author sees them called stands in for it
    const name = (row.file || row.displayName || '').slice(0, RELINK_LIMITS.filename)
    const timecode = SourceTimecode.safeParse(row.timecode).data
    return {
      kind: row.kind, ...(name ? { name } : {}), ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
      ...(timecode ? { startTimecode: timecode } : {}), ...(row.fps ? { fps: row.fps } : {}),
    }
  }

  function backfill(rows: readonly MediaRow[]) {
    if (controller.signal.aborted) return
    const chosen = new Map<string, MediaRow>()
    for (const row of rows) {
      if (row.timecode !== null || row.kind === 'image' || backfilling.has(row.hash) || unreadable.has(row.hash)) continue
      chosen.set(row.hash, row)
      if (chosen.size === BACKFILL_VERSIONS) break
    }
    for (const row of chosen.values()) {
      backfilling.add(row.hash)
      // One after another: this is upkeep and must not compete with previews for the disk
      backfills = backfills.then(async () => {
        if (controller.signal.aborted) return
        const facts = await readSourceFacts(assets.blobPath(row.hash), {
          ...(tools ? { tools } : {}), expectedMime: row.mime, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
        })
        const startTimecode = StoredTimecode.parse(facts.startTimecode)
        db.update(s.assetVersions).set({ startTimecode }).where(and(eq(s.assetVersions.blobHash, row.hash), isNull(s.assetVersions.startTimecode))).run()
      }).catch(() => { unreadable.add(row.hash) }).finally(() => { backfilling.delete(row.hash) })
    }
  }

  /** Project versions that are online, with the live node that shows exactly this version when there is one */
  async function versionCandidates(targets: readonly RelinkTarget[], excluded: ReadonlySet<string>, signal: AbortSignal): Promise<RelinkFound[]> {
    const kinds = new Set(targets.map(target => target.kind))
    const names = new Set(targets.flatMap(target => target.name ? [stem(target.name)] : []))
    // Other bytes are listed only by name, or by duration and timecode together; nothing else needs a look at the disk
    const rows = query(db).where(inArray(s.assets.kind, [...kinds])).orderBy(asc(s.assetVersions.createdAt), asc(s.assetVersions.id)).all().filter(isMedia)
      .map(row => ({ row, facts: factsOf(row) }))
      .filter(({ row, facts }) => !excluded.has(row.hash) && (facts.startTimecode !== undefined || (facts.name !== undefined && names.has(stem(facts.name)))))
    const shown = new Map<string, string>()
    for (const { nodeId, version } of db.select({ nodeId: s.nodes.id, version: s.slotRevisions.assetVersionId }).from(s.nodes)
      .innerJoin(s.slots, eq(s.slots.nodeId, s.nodes.id))
      .innerJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
      .where(and(isNull(s.nodes.deletedAt), isNull(s.slots.deletedAt), inArray(s.nodes.kind, [...MEDIA_KINDS])))
      .orderBy(asc(s.nodes.createdAt), asc(s.nodes.id)).all()) if (version && !shown.has(version)) shown.set(version, nodeId)
    const states = await mapLimited(rows, signal, ({ row }) => readState(row))
    return rows.filter((_, i) => states[i] === 'online').map(({ row, facts }) => {
      const nodeId = shown.get(row.id)
      return { candidateId: stableId('version', row.id), ...facts, from: { type: 'version', assetVersionId: row.id, ...(nodeId ? { nodeId } : {}) } }
    })
  }

  async function fileCandidates(paths: readonly string[], offline: readonly MediaRow[], targets: readonly RelinkTarget[], signal: AbortSignal) {
    const found = await findMediaFiles(paths, {
      maxEntries: RELINK_LIMITS.entries, maxDepth: RELINK_LIMITS.depth, signal,
      // The project's own copies and derived files are not footage
      skip: [assets.blobsDir, join(dirname(assets.blobsDir), 'cache')],
    })
    signal.throwIfAborted()
    // Chosen folders can overlap; one file listed twice would look like two candidates
    const files = [...new Map(found.files.map(file => [file.path, file])).values()]

    const byHash = new Map(targets.map(target => [target.contentHash, target]))
    const sizes = new Set(offline.map(row => row.bytes))
    const same = new Map<FoundFile, RelinkTarget>()
    for (const file of files) {
      if (!sizes.has(file.size)) continue
      signal.throwIfAborted()
      const target = byHash.get(await hashFile(file.path, signal).catch(() => { signal.throwIfAborted(); return '' }))
      if (target) same.set(file, target)
    }

    const kinds = new Set(targets.map(target => target.kind))
    const names = new Set(targets.flatMap(target => target.name ? [stem(target.name)] : []))
    // A picture extension always means a picture, so such files never use up the probes of a search for footage
    const possible = files.filter(file => {
      if (same.has(file)) return false
      const mime = mimeOf(file.path)
      return !mime || (mime.startsWith('image/') ? kinds.has('image') : kinds.has('video') || kinds.has('audio'))
    })
    const named = possible.filter(file => names.has(stem(file.name)))
    const ordered = [...named, ...possible.filter(file => !names.has(stem(file.name)))]
    const probed = new Map<FoundFile, RelinkFound>()
    const candidate = (file: FoundFile) => ({ candidateId: stableId('file', file.path), name: file.name.slice(0, RELINK_LIMITS.filename), from: { type: 'file' as const, path: file.path } })
    await mapLimited(ordered.slice(0, RELINK_LIMITS.probes), signal, async file => {
      try {
        const mime = mimeOf(file.path)
        const facts = await readSourceFacts(file.path, { ...(tools ? { tools } : {}), ...(mime ? { expectedMime: mime } : {}), signal })
        // A tag that is no timecode says nothing, as on import; it must not read as a contradiction
        const startTimecode = SourceTimecode.safeParse(facts.startTimecode).data
        probed.set(file, {
          ...candidate(file), kind: facts.kind, ...(facts.durationMs !== undefined ? { durationMs: facts.durationMs } : {}),
          ...(facts.fps ? { fps: facts.fps } : {}), ...(startTimecode ? { startTimecode } : {}),
        })
      } catch {
        // One broken file is no candidate; an aborted scan is not a result
        signal.throwIfAborted()
      }
    })
    return {
      files: files.length,
      truncated: found.truncated || ordered.length > RELINK_LIMITS.probes,
      candidates: files.flatMap((file): RelinkFound[] => {
        const target = same.get(file)
        // Identical bytes have the registered facts, so they need no probe and cannot fall behind its limit
        if (target) {
          const { assetVersionId: _version, name: _name, ...facts } = target
          return [{ ...facts, ...candidate(file) }]
        }
        const other = probed.get(file)
        return other ? [other] : []
      }),
    }
  }

  async function runScan(ids: readonly string[], paths: readonly string[], signal: AbortSignal): Promise<Scan> {
    const rows = mediaVersions(ids)
    const states = await mapLimited(rows, signal, readState)
    const offline = rows.filter((_, i) => states[i] !== 'online')
    if (!offline.length) return { matches: [], files: 0, truncated: false }
    const targets = offline.map((row): RelinkTarget => ({ assetVersionId: row.id, contentHash: row.hash, ...factsOf(row) }))
    const versions = await versionCandidates(targets, new Set(offline.map(row => row.hash)), signal)
    const disk = paths.length ? await fileCandidates(paths, offline, targets, signal) : { files: 0, truncated: false, candidates: [] }
    signal.throwIfAborted()
    return { matches: matchRelinkSources(targets, [...versions, ...disk.candidates]), files: disk.files, truncated: disk.truncated }
  }

  const sharing = (tx: SpaceTx, hash: string) => tx.select({ id: s.assetVersions.id }).from(s.assetVersions).where(eq(s.assetVersions.blobHash, hash))
    .orderBy(asc(s.assetVersions.createdAt), asc(s.assetVersions.id)).all().map(row => row.id)

  async function restoreBytes(p: MethodParams<'media.restoreSource'>, version: Pick<Row, 'hash' | 'bytes'>): Promise<MethodResult<'media.restoreSource'>> {
    const commit = (restored: boolean) => runIdempotent(db, { requestId: p.requestId, method: 'media.restoreSource', params: p }, tx => {
      const assetVersionIds = sharing(tx, version.hash)
      if (restored) appendEvent(tx, { type: 'media.sourceRestored', entityType: 'assetVersion', entityId: p.assetVersionId, payload: { assetVersionIds } }, now())
      return { assetVersionIds }
    }, now)
    if (controller.signal.aborted) throw interrupted()
    if (readStateSync(version) === 'online') return commit(false)
    requireAbsolute(p.path)
    const check = () => {
      const info = readSource(p.path, () => statSync(p.path), 'author')
      if (!info.isFile()) throw fileNotFound(p.path)
      closeSync(readSource(p.path, () => openSync(p.path, 'r'), 'author'))
      return info
    }
    /** A file that vanished while it was read is reported like one that was never there */
    const reading = async <T>(work: () => Promise<T>) => {
      try { return await work() } catch (error) {
        if (controller.signal.aborted) throw interrupted()
        check()
        throw error
      }
    }
    // Everything that can refuse the file comes before the damaged one is touched
    if (check().size !== version.bytes || await reading(() => hashFile(p.path, controller.signal)) !== version.hash) throw mismatch()
    if (controller.signal.aborted) throw interrupted()
    // An import of the same bytes can have brought the file back meanwhile
    if (readStateSync(version) === 'online') return commit(false)
    // stageFile keeps whatever sits at the target and then refuses its size. This also clears a dangling link.
    rmSync(assets.blobPath(version.hash), { force: true, recursive: true })
    const staged = await reading(() => assets.stageFile(p.path))
    try {
      if (staged.hash !== version.hash) throw mismatch()
      restores++
      scans.clear()
      return commit(true)
    } finally {
      // The restored blob is registered, so this only ends the lease; other content that arrived instead is removed
      assets.discardStaged(db, staged)
    }
  }

  return {
    async status(p: MethodParams<'media.sourceStatus'>): Promise<MethodResult<'media.sourceStatus'>> {
      const rows = mediaVersions(p.assetVersionIds)
      const states = await mapLimited(rows, undefined, readState)
      backfill(rows.filter((_, i) => states[i] === 'online'))
      return { sources: rows.map((row, i) => ({ assetVersionId: row.id, state: states[i]!, ...factsOf(row) })) }
    },
    /** owner and signal are the UI connection's, so closing it stops a scan nobody else waits for */
    async scan(p: MethodParams<'media.relinkScan'>, caller: { owner: string; signal: AbortSignal }): Promise<MethodResult<'media.relinkScan'>> {
      p.paths.forEach(requireAbsolute)
      const ids = [...new Set(p.assetVersionIds)].sort()
      const paths = [...new Set(p.paths)].sort()
      const key = `relink:${JSON.stringify([ids, paths])}`
      for (const [old, { until }] of scans) if (until <= now()) scans.delete(old)
      let settled = scans.get(key)?.settled
      if (!settled) {
        const flight = await flights.run(key, caller.owner, async (signal): Promise<Settled> => {
          const started = restores
          let result: Settled
          try { result = { ok: true, scan: await runScan(ids, paths, signal) } } catch (error) {
            signal.throwIfAborted()
            // Kept as a value: flights repeat a failure for a minute, but a mistyped folder can be fixed at once
            result = { ok: false, error }
          }
          if (started === restores) scans.set(key, { settled: result, until: now() + SCAN_MEMO_MS })
          return result
        }, { waitMs: p.waitMs ?? DEFAULT_WAIT_MS, timeoutMs: SCAN_TIMEOUT_MS, signal: caller.signal })
        if (flight.status === 'pending') return { status: 'pending', retryAfterMs: RETRY_AFTER_MS }
        settled = flight.value
      }
      // Handed out once. The author searches the same folder again because its files changed, not to see the old answer
      scans.delete(key)
      if (!settled.ok) throw settled.error
      // The scan is shared by callers that may list the same sources in another order
      const byVersion = new Map(settled.scan.matches.map(match => [match.assetVersionId, match]))
      return { status: 'ready', ...settled.scan, matches: [...new Set(p.assetVersionIds)].flatMap(id => byVersion.get(id) ?? []) }
    },
    async restore(p: MethodParams<'media.restoreSource'>): Promise<MethodResult<'media.restoreSource'>> {
      if (controller.signal.aborted) throw interrupted()
      const version = query(db).where(eq(s.assetVersions.id, p.assetVersionId)).get()
      if (!version) throw VisError.of('not_found', 'asset.version_not_found', { assetVersionId: p.assetVersionId }, `Asset version ${p.assetVersionId} does not exist`)
      // One at a time per content, or a second restore could remove the file the first one just put back
      const before = restoring.get(version.hash)
      const run = (async () => { await before?.catch(() => {}); return restoreBytes(p, version) })()
      restoring.set(version.hash, run)
      try { return await run } finally { if (restoring.get(version.hash) === run) restoring.delete(version.hash) }
    },
    /** Waits for background timecode reads and restores, so nothing touches the database after it closes */
    async close(): Promise<void> {
      controller.abort(interrupted())
      await Promise.allSettled([backfills, ...restoring.values()])
    },
  }
}

export type SourceRelinkService = ReturnType<typeof createSourceRelinkService>
