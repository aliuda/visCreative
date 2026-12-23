import { extensionPosition } from '@vis/canvas-ui'
import { RELINK_LIMITS, type CanvasOp, type MediaKind, type MethodResult, type NodeView } from '@vis/protocol'
import type { TimelineRelinkHost } from '@vis/timeline-ui'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { pickDirectory } from './desktop-bridge'
import { actionMessages } from './messages'
import { RpcError } from './rpc'
import type { SpaceConnection } from './space'

const rid = () => `web-${crypto.randomUUID()}`
/** Sizes new media nodes get everywhere on the canvas; the next node of one batch has to avoid the ones before it */
const SIZES: Record<MediaKind, { w: number; h: number }> = { video: { w: 320, h: 180 }, image: { w: 320, h: 320 }, audio: { w: 360, h: 140 } }
/** node.create titles are at most this long (NodeTitle) */
const TITLE_CHARS = 60
/** canvas.apply takes this many operations at once */
const OPS_PER_CALL = 200

const chunks = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
const isMedia = (kind: string): kind is MediaKind => kind in SIZES

// One seam per project, timeline and locale: the editor keeps what it knows for as long as this object stays the same,
// while canvas events rebuild the host around it
const seams = new WeakMap<SpaceConnection, Map<string, TimelineRelinkHost>>()

/** RFC 0058 2.4: offline sources, relinking and preview proxies of the local studiod */
export function timelineRelinkHost(conn: SpaceConnection, spaceId: string, node: NodeView, assertProject: () => void, locale: Locale): TimelineRelinkHost {
  const cache = seams.get(conn) ?? new Map<string, TimelineRelinkHost>()
  seams.set(conn, cache)
  const key = `${spaceId}:${node.nodeId}:${locale}`
  const cached = cache.get(key)
  if (cached) return cached
  // Async, so a project switch rejects like any RPC failure instead of throwing into the caller's effect
  const call = async <T>(method: string, params: Record<string, unknown>) => { assertProject(); return conn.rpc.call<T>(method, params) }
  // A write whose answer was lost may have happened. Repeating it under its first requestId returns that result instead
  // of a second import or a second set of nodes; any other failure wrote nothing, so the next try is a new request.
  const unanswered = new Map<string, Record<string, unknown>>()
  const write = async <T>(method: string, identity: string, build: () => Record<string, unknown>): Promise<T> => {
    const request = `${method}:${identity}`
    const params = unanswered.get(request) ?? { requestId: rid(), ...build() }
    unanswered.set(request, params)
    try {
      const result = await call<T>(method, params)
      unanswered.delete(request)
      return result
    } catch (error) {
      if (!(error instanceof RpcError) || (error.code !== 'unavailable' && error.code !== 'timeout')) unanswered.delete(request)
      throw error
    }
  }
  // Batches of a placement that failed later on; the repeated call takes them from here
  const placedBatches = new Map<string, string[]>()
  const seam: TimelineRelinkHost = {
    async status(assetVersionIds) {
      const parts = await Promise.all(chunks(assetVersionIds, RELINK_LIMITS.sources).map(ids => call<MethodResult<'media.sourceStatus'>>('media.sourceStatus', { assetVersionIds: ids })))
      return parts.flatMap(part => part.sources)
    },
    // Never split: a file that fits two sources is ambiguous only when both are compared in one call
    scan: (assetVersionIds, paths) => call<MethodResult<'media.relinkScan'>>('media.relinkScan', { assetVersionIds: [...assetVersionIds], paths: [...paths] }),
    async restore(assetVersionId, path) {
      return (await write<MethodResult<'media.restoreSource'>>('media.restoreSource', JSON.stringify([assetVersionId, path]), () => ({ assetVersionId, path }))).assetVersionIds
    },
    async importFile(path) {
      const asset = await write<MethodResult<'asset.import'>>('asset.import', path, () => ({ path }))
      if (!isMedia(asset.kind)) throw new Error('The file is not video, audio or an image')
      return { assetVersionId: asset.assetVersionId, kind: asset.kind, ...(asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}) }
    },
    async place(items) {
      const placed: string[] = []
      for (const part of chunks(items, OPS_PER_CALL)) {
        const batch = JSON.stringify(part.map(item => item.assetVersionId))
        const before = placedBatches.get(batch)
        if (before) { placed.push(...before); continue }
        const result = await write<MethodResult<'canvas.apply'>>('canvas.apply', batch, () => {
          const nodes = [...conn.getView().state.nodes.values()]
          const timeline = conn.getView().state.nodes.get(node.nodeId) ?? node
          const ops = part.map((item, index): CanvasOp => {
            const size = SIZES[item.kind]
            const at = extensionPosition(timeline, item.kind, nodes)
            nodes.push({ nodeId: `relink-${index}`, kind: item.kind, ...at, ...size, z: 0, layoutRevision: 0, slots: [] })
            const title = item.title.trim().slice(0, TITLE_CHARS).trim()
            return { op: 'node.create', tempId: `relink-${index}`, kind: item.kind, ...(title ? { title } : {}), ...at, ...size, content: { assetVersionId: item.assetVersionId } }
          })
          return { ops, description: messagesFor(actionMessages, locale).addRelinkedMedia }
        })
        const nodeIds = part.map((_, index) => result.idMap[`relink-${index}`])
        if (nodeIds.some(id => !id)) throw new Error('A media node was not created')
        placedBatches.set(batch, nodeIds as string[])
        placed.push(...nodeIds as string[])
      }
      placedBatches.clear()
      // The nodes exist now; a failed reread only delays their titles and must not make a retry add them again
      await conn.refreshNodes(placed).catch(() => {})
      return placed
    },
    async pickFolder() {
      assertProject()
      const result = await pickDirectory(conn.rpc)
      if (result.unsupported) return { unsupported: true }
      return result.cancelled ? undefined : result.path
    },
    async proxies(assetVersionIds) {
      const parts = await Promise.all(chunks(assetVersionIds, RELINK_LIMITS.sources).map(ids => call<MethodResult<'media.proxyStatus'>>('media.proxyStatus', { assetVersionIds: ids })))
      return parts.flatMap(part => part.proxies)
    },
    async clearProxies(assetVersionIds) {
      const parts = assetVersionIds ? chunks(assetVersionIds, RELINK_LIMITS.sources).map(ids => ({ assetVersionIds: ids })) : [{}]
      const results = await Promise.all(parts.map(params => call<MethodResult<'media.proxyClear'>>('media.proxyClear', params)))
      return { freedBytes: results.reduce((sum, result) => sum + result.freedBytes, 0) }
    },
    subscribe(listener) {
      return conn.onEvent?.(event => {
        if (event.type !== 'media.sourceRestored' || conn.getView().space?.spaceId !== spaceId) return
        const assetVersionIds = (event.payload as { assetVersionIds?: string[] } | undefined)?.assetVersionIds
        if (assetVersionIds?.length) listener(assetVersionIds)
      }) ?? (() => {})
    },
  }
  cache.set(key, seam)
  return seam
}
