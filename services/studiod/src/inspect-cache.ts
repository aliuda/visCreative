import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { VisError } from '@vis/domain'
import { fingerprint } from '@vis/storage'

// RFC 0058 1.1: inspection artifacts (frames, sheets, mix overviews) live in cache/inspect, one directory per content
// key. Responses point at these files, so an entry a caller was just given is never evicted within the hour.

/** Bump when an artifact's content or meaning changes; every key includes it */
export const INSPECT_VERSION = 1
const MAX_BYTES = 512 * 1024 ** 2
const MAX_AGE_MS = 7 * 24 * 3600_000
const MIN_AGE_MS = 3600_000
const META = 'meta.json'
const FFMPEG = 'ffmpeg.txt'
const KEY = /^[a-f0-9]{64}$/
// Artifact files sit directly in their entry, which keeps size accounting and paths simple
const FILE = /^[\w-]+(\.[\w-]+)*$/

/** The files an artifact holds, relative to its directory, plus whatever the runner needs to answer from it */
export type ArtifactMeta = { files: string[] } & Record<string, unknown>
export type CachedArtifact<M extends ArtifactMeta = ArtifactMeta> = { dir: string; meta: M }

export type InspectCache = {
  lookup<M extends ArtifactMeta>(key: string): Promise<CachedArtifact<M> | undefined>
  /**
   * Store an artifact written by write into a fresh directory. meta.json is written last and the directory renamed into
   * place, so a reader sees a complete entry or none. If a complete entry already exists, that one is kept. Fails with
   * media.inspect_cache_full when the artifact cannot fit without evicting entries younger than an hour.
   */
  publish<M extends ArtifactMeta>(key: string, write: (dir: string) => Promise<M>): Promise<CachedArtifact<M>>
  /** Clear the cache when the FFmpeg that rendered it changed, so FFmpeg stays out of every key */
  useFfmpeg(version: string): Promise<void>
}

export function artifactKey(...parts: unknown[]): string {
  return fingerprint('timeline.inspect', [INSPECT_VERSION, ...parts])
}

export function createInspectCache(deps: { dir: string; maxBytes?: number; maxAgeMs?: number; minAgeMs?: number; now?: () => number }): InspectCache {
  const { dir } = deps
  const now = deps.now ?? Date.now
  const maxBytes = deps.maxBytes ?? MAX_BYTES
  const maxAgeMs = deps.maxAgeMs ?? MAX_AGE_MS
  const minAgeMs = deps.minAgeMs ?? MIN_AGE_MS
  // Serialize hits with changes so a path cannot be evicted while it is being handed out.
  const entries = new Map<string, { usedAt: number; bytes: number }>()
  let total = 0
  let scanned = false
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task)
    queue = next.catch(() => {})
    return next
  }

  async function complete<M extends ArtifactMeta>(entry: string): Promise<M | undefined> {
    const meta = await readFile(join(entry, META), 'utf8').then(text => JSON.parse(text) as M).catch(() => undefined)
    if (!meta || !Array.isArray(meta.files) || meta.files.some(file => typeof file !== 'string' || !FILE.test(file))) return undefined
    for (const file of meta.files) if (!(await stat(join(entry, file)).catch(() => undefined))?.isFile()) return undefined
    return meta
  }

  async function size(entry: string) {
    let total = 0
    for (const file of await readdir(entry).catch(() => [])) total += (await stat(join(entry, file)).catch(() => undefined))?.size ?? 0
    return total
  }

  /** Every entry with its last use; drops expired entries and temporaries a crashed run left behind */
  async function scan() {
    entries.clear()
    total = 0
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name)
      if (name === FFMPEG) continue
      const info = await stat(path).catch(() => undefined)
      if (!info?.isDirectory()) continue
      if (!KEY.test(name)) {
        if (now() - info.mtimeMs > minAgeMs) await rm(path, { recursive: true, force: true })
        continue
      }
      const usedAt = (await stat(join(path, META)).catch(() => undefined))?.mtimeMs ?? info.mtimeMs
      if (now() - usedAt > maxAgeMs) { await rm(path, { recursive: true, force: true }); continue }
      const bytes = await size(path)
      entries.set(path, { usedAt, bytes })
      total += bytes
    }
    scanned = true
  }

  async function remove(path: string) {
    await rm(path, { recursive: true, force: true })
    total -= entries.get(path)?.bytes ?? 0
    entries.delete(path)
  }

  async function admit(bytes: number) {
    if (!scanned) await scan()
    if (total + bytes <= maxBytes) return
    for (const [path, entry] of [...entries].sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (now() - entry.usedAt < minAgeMs) break
      await remove(path)
      if (total + bytes <= maxBytes) return
    }
    throw VisError.of('unavailable', 'media.inspect_cache_full', {}, 'The inspection cache is full of recent results; try again later')
  }

  async function live<M extends ArtifactMeta>(entry: string) {
    const info = await stat(join(entry, META)).catch(() => undefined)
    if (!info) return undefined
    if (now() - info.mtimeMs > maxAgeMs) {
      await remove(entry)
      return undefined
    }
    const meta = await complete<M>(entry)
    if (!meta) return undefined
    const at = new Date(now())
    await utimes(join(entry, META), at, at).catch(() => {})
    const indexed = entries.get(entry)
    if (indexed) indexed.usedAt = at.getTime()
    return { dir: entry, meta }
  }

  const entryDir = (key: string) => {
    if (!KEY.test(key)) throw new Error('Invalid inspection cache key')
    return join(dir, key)
  }

  return {
    async lookup<M extends ArtifactMeta>(key: string) {
      const entry = entryDir(key)
      return serial(() => live<M>(entry))
    },
    async publish<M extends ArtifactMeta>(key: string, write: (dir: string) => Promise<M>) {
      const entry = entryDir(key)
      const temp = join(dir, `${key}.tmp-${randomUUID()}`)
      await mkdir(temp, { recursive: true })
      try {
        const meta = await write(temp)
        await writeFile(join(temp, META), JSON.stringify(meta))
        if (!(await complete(temp))) throw new Error('An inspection artifact names a file it did not write')
        const bytes = await size(temp)
        return await serial(async () => {
          const existing = await live<M>(entry)
          if (existing) return existing
          await remove(entry)
          await admit(bytes)
          await rename(temp, entry)
          entries.set(entry, { usedAt: now(), bytes })
          total += bytes
          return { dir: entry, meta }
        })
      } finally {
        await rm(temp, { recursive: true, force: true })
      }
    },
    useFfmpeg(version) {
      return serial(async () => {
        const recorded = await readFile(join(dir, FFMPEG), 'utf8').catch(() => undefined)
        if (recorded === version) return
        await rm(dir, { recursive: true, force: true })
        entries.clear()
        total = 0
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, FFMPEG), version)
      })
    },
  }
}
