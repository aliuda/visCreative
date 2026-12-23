import { useEffect, useSyncExternalStore } from 'react'
import type { MediaPreview } from '@vis/protocol'
import type { TimelineEditorHost } from '../types'
import { retryableError } from './errors'

export type AssetInfo = Awaited<ReturnType<TimelineEditorHost['assetInfo']>>
export function createResources(host: TimelineEditorHost) {
  let version = 0
  const listeners = new Set<() => void>()
  const info = new Map<string, AssetInfo>()
  const decoded = new Map<string, { width: number; height: number }>()
  const previews = new Map<string, MediaPreview>()
  const pending = new Map<string, Promise<void>>()
  const errors = new Map<string, unknown>()
  const expires = new Map<string, number>()
  let offline: ReadonlySet<string> = new Set()
  const emit = () => { version++; listeners.forEach(listener => listener()) }
  const failed = (key: string, error: unknown) => {
    errors.set(key, error)
    if (retryableError(error)) expires.set(key, Date.now() + 10_000)
  }
  const cachedError = (key: string) => {
    const until = expires.get(key)
    if (until !== undefined && Date.now() >= until) { errors.delete(key); expires.delete(key) }
    return errors.has(key)
  }
  return {
    host, users: 0, info, previews, errors,
    resolvedInfo(id: string): AssetInfo | undefined {
      const stored = info.get(id)
      const size = decoded.get(id)
      return size ? { ...stored, ...size } : stored
    },
    decodedSize(id: string, size: { width: number; height: number }) {
      const previous = decoded.get(id) ?? info.get(id)
      decoded.set(id, size)
      if (previous?.width !== size.width || previous.height !== size.height) emit()
    },
    version: () => version,
    /** RFC 0058 2.4: versions whose file is missing or damaged. Metadata comes from the database, so it loads without them */
    offline: (id: string) => offline.has(id),
    /** Previews of a version that came back are asked for again */
    setOffline(ids: ReadonlySet<string>) {
      const back = [...offline].filter(id => !ids.has(id))
      if (!back.length && ids.size === offline.size) return
      offline = new Set(ids)
      for (const id of back) for (const key of [`info:${id}`, `peaks:${id}`, `filmstrip:${id}`, `beats:${id}`]) { errors.delete(key); expires.delete(key) }
      emit()
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    metadata(id: string): Promise<void> {
      const key = `info:${id}`
      if (pending.has(key)) return pending.get(key)!
      if (info.has(id) || cachedError(key)) return Promise.resolve()
      const promise = this.host.assetInfo(id).then(result => { info.set(id, result) }, error => failed(key, error))
        .then(() => { pending.delete(key); emit() })
      pending.set(key, promise)
      return promise
    },
    /** Issue #28: beats share the preview map under `beats:<id>`; hosts without detectBeats never get here */
    beats(id: string): Promise<void> {
      const key = `beats:${id}`
      const detect = this.host.detectBeats
      if (!detect) return Promise.resolve()
      if (pending.has(key)) return pending.get(key)!
      // A failure is dropped when asked again, so the author can retry at once after fixing the cause
      errors.delete(key); expires.delete(key)
      if (previews.has(key)) return Promise.resolve()
      const promise = detect.call(this.host, id).then(result => { previews.set(key, result) }, error => failed(key, error))
        .then(() => { pending.delete(key); emit() })
      pending.set(key, promise)
      emit()
      return promise
    },
    pendingKey: (key: string) => pending.has(key),
    preview(id: string, kind: 'peaks' | 'filmstrip'): Promise<void> {
      const key = `${kind}:${id}`
      if (pending.has(key)) return pending.get(key)!
      if (previews.has(key) || cachedError(key)) return Promise.resolve()
      const promise = this.host.preview(id, kind).then(result => { previews.set(key, result) }, error => failed(key, error))
        .then(() => { pending.delete(key); emit() })
      pending.set(key, promise)
      return promise
    },
  }
}
const editors = new Map<string, ReturnType<typeof createResources>>()

/** Panels share requests; the last unmount releases the editor's metadata and preview cache. */
export function useMediaResources(host: TimelineEditorHost, assetIds: readonly string[] = []) {
  const key = host.node.nodeId
  let resources = editors.get(key)
  if (!resources) { resources = createResources(host); editors.set(key, resources) }
  resources.host = host
  const cache = resources
  useSyncExternalStore(cache.subscribe, cache.version, cache.version)
  const ids = [...new Set(assetIds)].sort().join('\n')
  useEffect(() => {
    for (const id of ids.split('\n').filter(Boolean)) void cache.metadata(id)
  }, [cache, ids])
  useEffect(() => {
    cache.users++
    return () => { cache.users--; queueMicrotask(() => { if (cache.users === 0 && editors.get(key) === cache) editors.delete(key) }) }
  }, [cache, key])
  return cache
}
