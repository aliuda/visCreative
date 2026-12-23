import type { MediaSearchKind, MethodResult, ShotLabelOp, ShotsReady } from '@vis/protocol'
import { MEDIA_SEARCH_LIMITS } from '@vis/protocol'
import type { TimelineShotsHost } from '@vis/timeline-ui'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { actionMessages } from './messages'
import type { SpaceConnection } from './space'

// One seam per project and locale: the editor keeps detections and unsaved labels for as long as this object stays the
// same, while canvas events rebuild the host around it
const seams = new WeakMap<SpaceConnection, Map<string, TimelineShotsHost>>()

/** RFC 0058 2.2: shot detection, shot labels and footage search of the local studiod */
export function timelineShotsHost(conn: SpaceConnection, spaceId: string, assertProject: () => void, locale: Locale): TimelineShotsHost {
  const cache = seams.get(conn) ?? new Map<string, TimelineShotsHost>()
  seams.set(conn, cache)
  const key = `${spaceId}:${locale}`
  const cached = cache.get(key)
  if (cached) return cached
  // Async, so a project switch rejects like any RPC failure instead of throwing into the caller's effect
  const call = async <T>(method: string, params: Record<string, unknown>) => { assertProject(); return conn.rpc.call<T>(method, params) }
  const seam: TimelineShotsHost = {
    async analyze(source, cursor) {
      assertProject()
      const slot = conn.getView().state.nodes.get(source.nodeId)?.slots.find(slot => slot.slotKey === 'main')
      if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
      const result = await call<ShotsReady | { status: 'pending'; retryAfterMs: number }>('media.analyze', {
        operation: 'video.shots', nodeId: source.nodeId, slotId: slot.slotId, assetVersionId: source.assetVersionId, ...(cursor ? { params: { cursor } } : {}),
      })
      return result.status === 'pending' ? { status: 'pending', retryAfterMs: result.retryAfterMs } : result
    },
    async labels(assetVersionId) { return (await call<MethodResult<'media.shotLabels'>>('media.shotLabels', { assetVersionId })).labels },
    write: (assetVersionId: string, ops: ShotLabelOp[]) => call<MethodResult<'media.labelShots'>>('media.labelShots', { requestId: `web-${crypto.randomUUID()}`, assetVersionId, ops }),
    async search(query: string, kinds?: MediaSearchKind[]) {
      const { hits, truncated } = await call<MethodResult<'media.search'>>('media.search', { query, ...(kinds ? { kinds } : {}), limit: MEDIA_SEARCH_LIMITS.hits })
      return { hits, truncated }
    },
    subscribe(listener) {
      return conn.onEvent?.(event => {
        if (event.type !== 'media.labelsChanged' || conn.getView().space?.spaceId !== spaceId) return
        const assetVersionId = (event.payload as { assetVersionId?: string } | undefined)?.assetVersionId
        if (assetVersionId) listener(assetVersionId)
      }) ?? (() => {})
    },
  }
  cache.set(key, seam)
  return seam
}
