import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, statfs, utimes, writeFile } from 'node:fs/promises'
import { constants, setPriority } from 'node:os'
import { join } from 'node:path'
import {
  checkScrubProxy, classifyScrub, detectVideoEncoder, isHdr, probeScrubPackets, probeScrubStream, proxyable, runMedia, scrubEncodeArgs,
  scrubEstimateBytes, scrubLut, scrubLutName, scrubSize, SCRUB_KEY_LOOKAHEAD_S, SCRUB_RECIPE, type AssetStore, type MediaTools, type ScrubStream, type VideoEncoder,
} from '@vis/assets'
import { VisError } from '@vis/domain'
import { RELINK_LIMITS, type MethodParams, type MethodResult, type ScrubProxy } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'
import { createMediaLimiter, MediaScheduler } from './media-tasks'

/** Provisional (edit-perf Phase 2 measurements): total across open projects, and free space always left on the disk */
export const SCRUB_CAP_BYTES = 10e9
export const SCRUB_FLOOR_BYTES = 2e9
/** A file served this recently is never evicted */
const RECENT_MS = 5 * 60_000
/** Handle on each side of the used range, so small trims reuse the file */
const HANDLE_MS = 2000
/** The byte guard can overshoot by a packet and the trailer; reserve this on top of it */
const OVERSHOOT_BYTES = 32 * 1024 ** 2
/** A hung encode would hold the one global slot: a minute plus ten times the range, far above the slowest measured 0.54x */
const ENCODE_TIMEOUT_MS = 60_000
/** Last-access times reach the sidecar at most this often; memory has the exact value */
const PERSIST_ACCESS_MS = 60_000

/** One encode at a time across studiod, separate from the preview and export slots */
const scheduler = new MediaScheduler(1)
const interrupted = () => VisError.of('unavailable', 'media.interrupted', {}, 'Scrub proxy generation was interrupted')

type Ready = ScrubProxy & { assetVersionId: string; path: string; sidecar: string; bytes: number; accessedAt: number; persistedAt: number }
type Job = { key: string; assetVersionId: string; source: string; stream: ScrubStream; rangeStartMs: number; rangeEndMs: number; width: number; height: number; requested: number }

/** Every open project's ready files, for the total cap and least-recently-used eviction */
const index = new Set<{ file: Ready; evict(): Promise<unknown> }>()
let stamp = 0

const sidecarOf = (path: string) => path.replace(/\.mp4$/, '.json')
const versionDir = (id: string) => `${id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`
const FILE = new RegExp(`^(\\d+)-(\\d+)-(\\d+)-[\\w]+-r${SCRUB_RECIPE}-[0-9a-f]{8}\\.mp4$`)

/**
 * Scrub proxies of one project (edit-perf Phase 2, RFC 0024). media.scrub is a read plus a request; a slow clip without
 * a covering file is queued, latest request first. Files live under `cache/scrub`, are never assets, never enter
 * packages or revisions and are absent from Agent interfaces.
 */
export function createScrubProxyService(deps: {
  db: SpaceDb; assets: AssetStore; dir: string; paths?: MediaTools['paths']
  capBytes?: number; floorBytes?: number; hdr?: boolean; now?: () => number
  freeBytes?: (dir: string) => Promise<number>; encoder?: (output: { width: number; height: number }) => Promise<VideoEncoder>
}) {
  const now = deps.now ?? Date.now
  const owner = {}
  let closed = false
  const controller = new AbortController()
  const limiter = createMediaLimiter(scheduler, owner, () => closed, interrupted)
  const probe = { ...deps.paths?.ffmpegPath ? { ffmpegPath: deps.paths.ffmpegPath } : {}, ...deps.paths?.ffprobePath ? { ffprobePath: deps.paths.ffprobePath } : {}, signal: controller.signal }
  const ready = new Map<string, Ready[]>()
  const entries = new Map<Ready, { file: Ready; evict(): Promise<unknown> }>()
  /** The stream probe per version, and the verdict per version and used range: keyframe spacing can change along a file */
  const streams = new Map<string, Promise<ScrubStream | undefined>>()
  const verdicts = new Map<string, Promise<{ state: 'fast' | 'slow' | 'excluded'; stream?: ScrubStream }>>()
  const pending = new Map<string, Job>()
  const running = new Set<string>()
  /** Jobs whose output failed the check stay on the original for this session instead of encoding again */
  const failed = new Set<string>()
  const freeBytes = deps.freeBytes ?? (async (dir: string) => { const fs = await statfs(dir); return Number(fs.bavail) * Number(fs.bsize) })
  const encoder = deps.encoder ?? (output => detectVideoEncoder({ intra: true, output: { ...output, fps: 30 }, ...deps.paths?.ffmpegPath ? { ffmpegPath: deps.paths.ffmpegPath } : {} }))

  const add = (file: Ready) => {
    const list = ready.get(file.assetVersionId) ?? []
    ready.set(file.assetVersionId, [...list, file])
    const entry = { file, evict: () => remove(file) }
    entries.set(file, entry)
    index.add(entry)
  }
  /** Never served again at once; its bytes stay in the index until the removal succeeds, because a file held open
   * (EBUSY on Windows) still occupies the disk, and a later eviction retries it. False when another removal was first. */
  async function remove(file: Ready) {
    ready.set(file.assetVersionId, (ready.get(file.assetVersionId) ?? []).filter(other => other !== file))
    await rm(file.sidecar, { force: true })
    await rm(file.path, { force: true })
    const entry = entries.get(file)
    if (entry) index.delete(entry)
    return entries.delete(file)
  }
  const touch = (file: Ready) => {
    file.accessedAt = now()
    if (file.accessedAt - file.persistedAt < PERSIST_ACCESS_MS) return
    file.persistedAt = file.accessedAt
    const at = new Date(file.accessedAt)
    void utimes(file.sidecar, at, at).catch(() => {})
  }

  /** Index what an earlier run left: temporaries, files without a sidecar and other recipes are removed */
  const indexed = (async () => {
    const dirs = await readdir(deps.dir, { withFileTypes: true }).catch(() => [])
    for (const dir of dirs) {
      const base = join(deps.dir, dir.name)
      if (!dir.isDirectory()) { await rm(base, { force: true, recursive: true }).catch(() => {}); continue }
      const names = await readdir(base).catch(() => [] as string[])
      const keep = new Set<string>()
      for (const name of names.filter(name => FILE.test(name))) {
        try {
          const path = join(base, name)
          const sidecar = sidecarOf(path)
          const meta = JSON.parse(await readFile(sidecar, 'utf8')) as Ready & { recipe: number }
          const [info, side] = await Promise.all([stat(path), stat(sidecar)])
          if (meta.recipe !== SCRUB_RECIPE || meta.file !== name || info.size !== meta.bytes || versionDir(meta.assetVersionId) !== dir.name) continue
          const { recipe: _recipe, ...file } = meta
          add({ ...file, path, sidecar, accessedAt: side.mtimeMs, persistedAt: side.mtimeMs })
          keep.add(name).add(sidecarOf(name))
        } catch {}
      }
      // A leftover another process holds (EBUSY, EPERM on Windows) stays until a later sweep; it never fails the index
      for (const name of names) if (!keep.has(name) && !name.endsWith('.cube')) await rm(join(base, name), { force: true, recursive: true }).catch(() => {})
    }
  })().catch(() => {})

  function covering(assetVersionId: string, fromMs: number, toMs: number, height: number) {
    return (ready.get(assetVersionId) ?? []).filter(file => file.height >= height && file.rangeStartMs <= fromMs && file.rangeEndMs >= toMs)
      .sort((a, b) => a.height - b.height || b.accessedAt - a.accessedAt)[0]
  }

  /** The file if it is still on disk; one removed behind our back leaves the index */
  async function present(file: Ready | undefined) {
    if (!file || await stat(file.path).then(() => true, () => false)) return file
    await remove(file).catch(() => {})
    return undefined
  }

  /** Caches a probe; one that failed (a stopping project, a vanished blob) is asked again next time */
  function cached<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
    let value = map.get(key)
    if (!value) {
      value = load()
      value.catch(() => { if (map.get(key) === value) map.delete(key) })
      map.set(key, value)
    }
    return value
  }
  function classify(assetVersionId: string, source: string, fromMs: number, toMs: number) {
    return cached(verdicts, `${assetVersionId}/${fromMs}-${toMs}`, async () => {
      const stream = await cached(streams, assetVersionId, () => probeScrubStream(source, probe))
      if (!stream || !proxyable(stream, { hdr: !!deps.hdr })) return { state: 'excluded' as const }
      const packets = await probeScrubPackets(source, stream, fromMs / 1000, toMs / 1000 + SCRUB_KEY_LOOKAHEAD_S, probe)
      return { state: classifyScrub(packets, fromMs / 1000, toMs / 1000, stream.height), stream }
    })
  }

  /** Make room for `bytes` under the total cap and above the free-space floor, evicting least recently used files */
  async function room(bytes: number) {
    await mkdir(deps.dir, { recursive: true })
    const cap = deps.capBytes ?? SCRUB_CAP_BYTES
    const floor = deps.floorBytes ?? SCRUB_FLOOR_BYTES
    const total = () => [...index].reduce((sum, entry) => sum + entry.file.bytes, 0)
    const old = (entry: Parameters<typeof index.add>[0]) => index.has(entry) && now() - entry.file.accessedAt >= RECENT_MS
    const fits = async () => total() + bytes <= cap && await freeBytes(deps.dir) - bytes >= floor
    if (await fits()) return true
    // A job that could not fit even after evicting every old file evicts nothing: the clip just uses the original
    const evictable = [...index].filter(old).reduce((sum, entry) => sum + entry.file.bytes, 0)
    if (total() - evictable + bytes > cap || await freeBytes(deps.dir) + evictable - bytes < floor) return false
    const oldest = [...index].filter(old).sort((a, b) => a.file.accessedAt - b.file.accessedAt)
    for (const entry of oldest) {
      // Each removal awaits; a file served meanwhile, or removed by another project, is skipped. A file that could not be
      // removed (held open on Windows) freed nothing, so this job stops
      if (!old(entry)) continue
      if (!await entry.evict().then(() => true, () => false)) return false
      if (await fits()) return true
    }
    return false
  }

  async function run(job: Job) {
    let output
    // No encoder passing the intra trial is remembered for this key, so drags do not repeat the trial
    try { output = await encoder({ width: job.width, height: job.height }) } catch (error) { if (!closed) failed.add(job.key); throw error }
    const estimate = scrubEstimateBytes(output.name, job.height, job.rangeEndMs - job.rangeStartMs)
    // Generation stops when nothing can be evicted; the drag uses the original and a later request tries again
    if (closed || !await room(2 * estimate + OVERSHOOT_BYTES)) return
    const dir = join(deps.dir, versionDir(job.assetVersionId))
    await mkdir(dir, { recursive: true })
    if (isHdr(job.stream)) {
      const lut = join(dir, scrubLutName(job.stream.transfer as 'smpte2084'))
      if (!await stat(lut).catch(() => undefined)) await writeFile(lut, scrubLut(job.stream.transfer as 'smpte2084'))
    }
    // A new name on every publication, so the immutable route never serves changed bytes under one URL
    const file = `${job.rangeStartMs}-${job.rangeEndMs}-${job.height}-${output.name.replace(/\W/g, '_')}-r${SCRUB_RECIPE}-${randomUUID().slice(0, 8)}.mp4`
    const path = join(dir, file)
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      const original = await probeScrubPackets(job.source, job.stream, job.rangeStartMs / 1000, job.rangeEndMs / 1000 + 1, probe)
      await runMedia(deps.paths?.ffmpegPath ?? 'ffmpeg', scrubEncodeArgs(
        { path: job.source, stream: job.stream, rangeStartMs: job.rangeStartMs, rangeEndMs: job.rangeEndMs },
        { path: temp, width: job.width, height: job.height, maxBytes: 2 * estimate }, output,
      ), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(ENCODE_TIMEOUT_MS + 10 * (job.rangeEndMs - job.rangeStartMs))]), cwd: dir, onSpawn: child => { try { if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL) } catch {} } })
      const packets = await probeScrubPackets(temp, { index: 0 }, 0, (job.rangeEndMs - job.rangeStartMs) / 1000 + 10, probe)
      const checked = checkScrubProxy(packets, original, job.rangeStartMs, job.rangeEndMs)
      if (!checked) { failed.add(job.key); return }
      if (closed) return
      const bytes = (await stat(temp)).size
      const meta = { file, assetVersionId: job.assetVersionId, rangeStartMs: job.rangeStartMs, rangeEndMs: job.rangeEndMs, height: job.height, ...checked, bytes }
      await rename(temp, path)
      // The sidecar is written last: a file without one is an orphan the next sweep removes
      await writeFile(`${sidecarOf(path)}.tmp`, JSON.stringify({ ...meta, recipe: SCRUB_RECIPE }))
      await rename(`${sidecarOf(path)}.tmp`, sidecarOf(path))
      add({ ...meta, path, sidecar: sidecarOf(path), accessedAt: now(), persistedAt: now() })
    } catch (error) {
      if (!closed) failed.add(job.key)
      throw error
    } finally {
      await rm(temp, { force: true })
    }
  }

  /** One dispatch per queued job; each takes this project's most recent request when its turn comes */
  function dispatch() {
    void limiter.enqueue(async () => {
      const job = [...pending.values()].sort((a, b) => b.requested - a.requested)[0]
      if (!job || closed) return
      pending.delete(job.key)
      running.add(job.key)
      try { await run(job) } catch {} finally { running.delete(job.key) }
    })
  }

  return {
    async request(p: MethodParams<'media.scrub'>): Promise<MethodResult<'media.scrub'>> {
      if (closed) throw interrupted()
      await indexed
      const clips = await Promise.all(p.clips.map(async clip => {
        // Stamped on receipt, in request order: a slower probe must not make an older request look newer
        const requested = ++stamp
        const version = deps.assets.getVersion(deps.db, clip.assetVersionId)
        if (version?.kind !== 'video') return { state: 'excluded' as const }
        const source = deps.assets.blobPath(version.blobHash)
        let verdict
        try { verdict = await classify(version.id, source, clip.fromMs, clip.toMs) } catch { return { state: 'excluded' as const } }
        if (verdict.state !== 'slow' || !verdict.stream) return { state: verdict.state }
        const size = scrubSize(verdict.stream, clip.height)
        // A container can outlast its video stream (audio past the last frame); proxies end with the stream
        const file = await present(covering(version.id, clip.fromMs, Math.min(clip.toMs, Math.ceil(verdict.stream.endMs)), size.height))
        if (file) {
          touch(file)
          const { file: name, rangeStartMs, rangeEndMs, firstMs, offsetMs, height } = file
          return { state: 'slow' as const, proxy: { file: name, rangeStartMs, rangeEndMs, firstMs, offsetMs, height } }
        }
        const rangeStartMs = Math.max(0, Math.floor(clip.fromMs / 1000) * 1000 - HANDLE_MS)
        const rangeEndMs = Math.min(Math.ceil(verdict.stream.endMs), Math.ceil(clip.toMs / 1000) * 1000 + HANDLE_MS)
        const key = `${version.id}/${rangeStartMs}-${rangeEndMs}-${size.height}`
        if (rangeEndMs <= rangeStartMs || failed.has(key)) return { state: 'slow' as const }
        // Later clips in a call are more urgent; an identical key in flight is joined, never encoded twice
        const job = pending.get(key)
        if (job) job.requested = Math.max(job.requested, requested)
        else if (!running.has(key)) {
          pending.set(key, { key, assetVersionId: version.id, source, stream: verdict.stream, rangeStartMs, rangeEndMs, ...size, requested })
          dispatch()
        }
        return { state: 'slow' as const }
      }))
      return { clips }
    },
    async file(p: MethodParams<'media.scrubFile'>): Promise<MethodResult<'media.scrubFile'>> {
      await indexed
      const file = await present((ready.get(p.assetVersionId) ?? []).find(file => file.file === p.file))
      if (!file) throw VisError.of('not_found', 'media.scrub_not_found', {}, 'The scrub proxy does not exist')
      touch(file)
      return { path: file.path }
    },
    /** RFC 0058 2.4: proxies as derived files of their original. A read: nothing is probed or queued for it. */
    async status(p: MethodParams<'media.proxyStatus'>): Promise<MethodResult<'media.proxyStatus'>> {
      await indexed
      return { proxies: p.assetVersionIds.map(assetVersionId => {
        // A file whose removal failed still takes up space but is never served again, so it counts only as bytes
        const files = ready.get(assetVersionId) ?? []
        const held = [...entries.keys()].filter(file => file.assetVersionId === assetVersionId)
        const has = (jobs: Iterable<string>) => [...jobs].some(key => key.startsWith(`${assetVersionId}/`))
        const state = has(running) ? 'generating' as const : has(pending.keys()) ? 'queued' as const : files.length ? 'ready' as const : 'none' as const
        return {
          assetVersionId, state, bytes: held.reduce((sum, file) => sum + file.bytes, 0),
          ranges: files.map(file => ({ startMs: file.rangeStartMs, endMs: file.rangeEndMs, height: file.height }))
            .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.height - b.height).slice(0, RELINK_LIMITS.proxyRanges),
        }
      }) }
    },
    /** RFC 0058 2.4: the author's own clear. A file that is held open stays indexed for a later eviction and is not counted. */
    async clearFor(p: MethodParams<'media.proxyClear'>): Promise<MethodResult<'media.proxyClear'>> {
      await indexed
      let freedBytes = 0
      for (const file of [...entries.keys()]) {
        if (p.assetVersionIds && !p.assetVersionIds.includes(file.assetVersionId)) continue
        if (await remove(file).catch(() => false)) freedBytes += file.bytes
      }
      return { freedBytes }
    },
    /** Removes every proxy of this project; call after close */
    async clear() {
      await rm(deps.dir, { recursive: true, force: true })
    },
    /** Aborts the running encode and drains the queue, so nothing publishes after a delete clears the directory */
    async close() {
      closed = true
      pending.clear()
      controller.abort()
      await limiter.drain()
      await indexed
      for (const entry of entries.values()) index.delete(entry)
    },
  }
}

export type ScrubProxyService = ReturnType<typeof createScrubProxyService>
