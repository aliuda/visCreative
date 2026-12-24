import type { MethodResult, TimelineAgentEdit, TimelineProposalView } from '@vis/protocol'
import type { TimelineReviewHost } from '@vis/timeline-ui'
import type { TimelineReviewImages, TimelineReviewImageSource } from '@vis/workbench-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SpaceConnection } from './space'

// RFC 0058 1.3: anything that can change a proposal's state or an Agent edit's availability
const REVIEW_EVENTS = new Set(['timeline.proposalChanged', 'node.created', 'node.updated', 'node.deleted', 'slot.revised'])

/** Coalesces a burst of events into one reread, and never runs two reads at once */
function coalesced(read: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading = false
  let dirty = false
  const run = async () => {
    if (reading) { dirty = true; return }
    reading = true
    try {
      do { dirty = false; await read() } while (dirty)
    } catch {} finally { reading = false }
  }
  return {
    now: () => void run(),
    soon: () => { clearTimeout(timer); timer = setTimeout(() => void run(), 120) },
    cancel: () => clearTimeout(timer),
  }
}

const seams = new WeakMap<SpaceConnection, Map<string, TimelineReviewHost>>()

/** One timeline slot's review seam, kept per project and slot so the editor keeps it while canvas events rebuild the host */
export function timelineReviewHost(conn: SpaceConnection, spaceId: string, nodeId: string, slotId: string, assertProject: () => void): TimelineReviewHost {
  const cache = seams.get(conn) ?? new Map<string, TimelineReviewHost>()
  seams.set(conn, cache)
  const key = `${spaceId}:${slotId}`
  const cached = cache.get(key)
  if (cached) return cached
  const call = async <T>(method: string, params: Record<string, unknown>) => { assertProject(); return conn.rpc.call<T>(method, params) }
  // The written revision reaches the canvas view (and so the editor's draft) without waiting for the event
  const refresh = async () => { try { await conn.refreshNodes([nodeId]) } catch {} }
  const seam: TimelineReviewHost = {
    async list() {
      const [proposals, edits] = await Promise.all([
        call<MethodResult<'timeline.proposal.list'>>('timeline.proposal.list', { slotId, open: true }),
        call<MethodResult<'timeline.agentEdits'>>('timeline.agentEdits', { slotId }),
      ])
      return { proposals: proposals.proposals, edits: edits.edits }
    },
    proposal: proposalId => call<MethodResult<'timeline.proposal.get'>>('timeline.proposal.get', { proposalId }),
    async accept(proposalId, input) {
      const result = await call<MethodResult<'timeline.proposal.resolve'>>('timeline.proposal.resolve', { requestId: `timeline-review-${crypto.randomUUID()}`, proposalId, action: 'accept', ...input })
      await refresh()
      return { revision: result.revision }
    },
    async reject(proposalId) {
      await call<MethodResult<'timeline.proposal.resolve'>>('timeline.proposal.resolve', { requestId: `timeline-review-${crypto.randomUUID()}`, proposalId, action: 'reject' })
    },
    async revert(operationId, input) {
      const result = await call<MethodResult<'timeline.revertAgentEdit'>>('timeline.revertAgentEdit', { requestId: `timeline-revert-${crypto.randomUUID()}`, slotId, operationId, ...input })
      await refresh()
      return result
    },
    sessionTitle: sessionId => sessionId ? conn.getView().state.sessions.get(sessionId)?.title ?? undefined : undefined,
    subscribe(listener) {
      const queue = coalesced(async () => listener())
      const unsubscribe = conn.onEvent?.(event => {
        if (conn.getView().space?.spaceId === spaceId && REVIEW_EVENTS.has(event.type)) queue.soon()
      })
      return () => { queue.cancel(); unsubscribe?.() }
    },
  }
  cache.set(key, seam)
  return seam
}

/** The project's open timeline proposals and Agent timeline edits, for the session cards */
export function useTimelineReview(conn: SpaceConnection, spaceId: string | undefined, ready: boolean) {
  const [state, setState] = useState<{ proposals: TimelineProposalView[]; edits: TimelineAgentEdit[] }>({ proposals: [], edits: [] })
  const reread = useRef<() => void>(undefined)
  useEffect(() => {
    setState({ proposals: [], edits: [] })
    if (!ready || !spaceId) return
    let active = true
    const queue = coalesced(async () => {
      const [proposals, edits] = await Promise.all([
        conn.rpc.call<MethodResult<'timeline.proposal.list'>>('timeline.proposal.list', { open: true }),
        conn.rpc.call<MethodResult<'timeline.agentEdits'>>('timeline.agentEdits', {}),
      ])
      if (!active || conn.getView().space?.spaceId !== spaceId) return
      const next = { proposals: proposals.proposals, edits: edits.edits }
      // Most canvas events change neither list; keeping the state spares the whole app a render
      setState(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
    })
    const unsubscribe = conn.onEvent?.(event => { if (REVIEW_EVENTS.has(event.type)) queue.soon() })
    queue.now()
    reread.current = queue.now
    return () => { active = false; reread.current = undefined; queue.cancel(); unsubscribe?.() }
  }, [conn, spaceId, ready])
  // Hiding is a view preference and emits no event, so the list is read again here
  const hide = useCallback(async (edit: TimelineAgentEdit) => {
    await conn.rpc.call('timeline.hideAgentEdit', { slotId: edit.slotId, operationId: edit.operationId })
    reread.current?.()
  }, [conn])
  const bySession = useMemo(() => {
    const proposals = new Map<string, TimelineProposalView[]>()
    const edits = new Map<string, TimelineAgentEdit[]>()
    for (const proposal of state.proposals) if (proposal.sessionId) proposals.set(proposal.sessionId, [...(proposals.get(proposal.sessionId) ?? []), proposal])
    for (const edit of state.edits) if (edit.sessionId) edits.set(edit.sessionId, [...(edits.get(edit.sessionId) ?? []), edit])
    return { proposals, edits }
  }, [state])
  const images = useReviewImages(conn, spaceId)
  return { ...state, bySession, images, hide }
}

/**
 * timeline.reviewImages as image URLs: 8-tile contact sheets behind opaque handles served by /local-images. A ready
 * answer is cached per source (a revision or a proposal never changes); `fresh` asks again after a handle died.
 */
function useReviewImages(conn: SpaceConnection, spaceId: string | undefined) {
  const cache = useMemo(() => new Map<string, Promise<TimelineReviewImages>>(), [conn, spaceId])
  return useCallback((source: TimelineReviewImageSource, fresh = false): Promise<TimelineReviewImages> => {
    if (!spaceId) return Promise.reject(new Error('No project is open'))
    const key = 'proposalId' in source ? `proposal:${source.proposalId}` : `slot:${source.slotId}:${source.revision}`
    const cached = !fresh && cache.get(key)
    if (cached) return cached
    const url = (handle: string) => `/local-images/${encodeURIComponent(spaceId)}/${encodeURIComponent(handle)}?t=${encodeURIComponent(conn.token)}`
    const request = conn.rpc.call<MethodResult<'timeline.reviewImages'>>('timeline.reviewImages', { ...source, mode: 'sheet', count: 8, waitMs: 8000 })
      .then((result): TimelineReviewImages => result.status === 'ready'
        ? { status: 'ready', urls: (result.images ?? []).map(image => url(image.handle)) }
        : { status: 'pending', retryAfterMs: result.retryAfterMs ?? 1000 })
    cache.set(key, request)
    // Only a ready answer is worth keeping
    request.then(result => { if (result.status !== 'ready') cache.delete(key) }, () => cache.delete(key))
    return request
  }, [conn, spaceId, cache])
}
