import type { CommentAnchor, MethodResult, TimelineCommentThread } from '@vis/protocol'
import type { TimelineCommentsHost } from '@vis/timeline-ui'
import { createRequestIds, withRequestId } from './collaboration'
import type { SpaceConnection } from './space'

// One seam per project and timeline slot, so the editor keeps its list while canvas events rebuild the host around it
const seams = new WeakMap<SpaceConnection, Map<string, TimelineCommentsHost>>()

/** RFC 0058 2.6: review notes of one timeline slot in the local studiod */
export function timelineCommentsHost(conn: SpaceConnection, spaceId: string, slotId: string, assertProject: () => void): TimelineCommentsHost | undefined {
  const cache = seams.get(conn) ?? new Map<string, TimelineCommentsHost>()
  seams.set(conn, cache)
  const key = `${spaceId}:${slotId}`
  const cached = cache.get(key)
  if (cached) return cached
  // Async, so a project switch rejects like any RPC failure instead of throwing into the caller's effect
  const call = async <T>(method: string, params: Record<string, unknown>) => { assertProject(); return conn.rpc.call<T>(method, params) }
  // A write whose answer was lost keeps its request id, so sending the same text again cannot add a second note
  const ids = createRequestIds()
  const write = <T>(method: string, params: Record<string, unknown>) => withRequestId(ids, method, params, requestId => call<T>(method, { requestId, ...params }))
  const seam: TimelineCommentsHost = {
    async list() {
      const threads = new Map<string, TimelineCommentThread>()
      let cursor: string | undefined
      for (;;) {
        const page = await call<MethodResult<'timeline.comment.list'>>('timeline.comment.list', { slotId, includeResolved: true, ...(cursor ? { cursor } : {}) })
        for (const thread of page.threads) threads.set(thread.threadId, thread)
        // The cursor only moves forward; a repeated one would never end
        if (!page.nextCursor || page.nextCursor === cursor) return { threads: [...threads.values()], revision: page.revision }
        cursor = page.nextCursor
      }
    },
    create: async input => (await write<MethodResult<'timeline.comment.create'>>('timeline.comment.create', { slotId, ...input })).thread,
    edit: async (threadId, expectedRevision, body) => (await write<MethodResult<'timeline.comment.edit'>>('timeline.comment.edit', { threadId, expectedRevision, body })).thread,
    setResolved: async (threadId, expectedRevision, resolved) => (await write<MethodResult<'timeline.comment.setResolved'>>('timeline.comment.setResolved', { threadId, expectedRevision, resolved })).thread,
    delete: async (threadId, expectedRevision) => { await write<MethodResult<'timeline.comment.delete'>>('timeline.comment.delete', { threadId, expectedRevision }) },
    subscribe(listener) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const unsubscribe = conn.onEvent?.(event => {
        // A new timeline revision changes no note, but decides which ones predate the cut
        if ((event.type !== 'timeline.commentsChanged' && event.type !== 'slot.revised') || conn.getView().space?.spaceId !== spaceId) return
        if ((event.payload as { slotId?: string } | undefined)?.slotId !== slotId) return
        clearTimeout(timer)
        timer = setTimeout(listener, 80)
      })
      return () => { clearTimeout(timer); unsubscribe?.() }
    },
  }
  cache.set(key, seam)
  return seam
}

/** The time of a hosted comment's anchor as mm:ss.mmm (a range as two), or undefined for an anchor without one */
export function anchorTimecode(anchor: CommentAnchor, number: (value: number) => string = String): string | undefined {
  if (anchor.kind !== 'node') return undefined
  const pad = (value: number, digits: number) => number(value).padStart(digits, number(0))
  // Milliseconds, not frames: the panel does not know the frame rate the timeline resolves to
  const time = (ms: number) => {
    const seconds = Math.floor(ms / 1000)
    const minutes = Math.floor(seconds / 60)
    return `${minutes >= 60 ? `${number(Math.floor(minutes / 60))}:` : ''}${pad(minutes % 60, 2)}:${pad(seconds % 60, 2)}.${pad(ms % 1000, 3)}`
  }
  if (anchor.range) return `${time(anchor.range.startMs)} – ${time(anchor.range.endMs)}`
  return anchor.timeMs === undefined ? undefined : time(anchor.timeMs)
}
