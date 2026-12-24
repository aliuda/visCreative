import { and, appendEvent, appSchema, type AppDb, desc, eq, isNull, min, max, ne, runIdempotent, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { randomUUID } from 'node:crypto'
import { VisError } from '@vis/domain'
import type { MethodParams, MethodResult, TimelineDoc } from '@vis/protocol'
import { applyOps, revertGuard, timelineReviewState, validateTimelineRequest, validateTimeline } from '@vis/canvas-core'
import { requireAgentWriteSession } from '@vis/library-core'
import { issueEvidenceImages } from './local-images'
import { requireCitedComments } from './timeline-comments'
import type { SpaceHost } from './space-host'

const liveSlot = (tx: SpaceTx, slotId: string) => tx.select().from(s.slots).where(and(eq(s.slots.id, slotId), isNull(s.slots.deletedAt))).get()
const view = (row: any, nodeId: string, currentRevision: number) => ({ id: row.id, slotId: row.slotId, nodeId, sessionId: row.sessionId, baseRevision: row.baseRevision, summary: row.summary, status: row.status === 'pending' && row.baseRevision !== currentRevision ? 'stale' : row.status, createdAt: row.createdAt, resolvedAt: row.resolvedAt ?? null, operationId: row.operationId ?? null, commentThreadIds: row.commentThreadIds })

function pruneResolved(tx: SpaceTx, slotId: string) {
  const rows = tx.select({ id: s.timelineProposals.id }).from(s.timelineProposals)
    .where(and(eq(s.timelineProposals.slotId, slotId), ne(s.timelineProposals.status, 'pending')))
    .orderBy(desc(s.timelineProposals.createdAt), desc(s.timelineProposals.id)).all()
  for (const row of rows.slice(20)) tx.delete(s.timelineProposals).where(eq(s.timelineProposals.id, row.id)).run()
}

function changed(tx: SpaceTx, row: { id: string; slotId: string; status: string }, now: number) {
  tx.insert(s.events).values({ type: 'timeline.proposalChanged', entityType: 'timelineProposal', entityId: row.id, payload: { proposalId: row.id, slotId: row.slotId, status: row.status }, operationId: null, createdAt: now }).run()
}

export function proposeTimeline(host: SpaceHost, sessionId: string, p: MethodParams<'timeline.propose'>): MethodResult<'timeline.propose'> {
  return runIdempotent(host.db, { requestId: p.requestId, method: 'timeline.propose', params: { ...p, sessionId } }, tx => {
    requireAgentWriteSession(tx, sessionId)
    const slot = liveSlot(tx, p.slotId)
    if (!slot || slot.contentType !== 'timeline') throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: p.slotId }, 'The timeline slot does not exist or has been deleted')
    if (slot.currentRevision !== p.baseRevision) throw VisError.of('revision_conflict', 'revision_conflict', { expectedRevision: p.baseRevision, currentRevision: slot.currentRevision }, 'The timeline changed since it was read')
    // Structural validation remains writable for proposals even when the Agent direct-write guard requires review.
    const checked = validateTimelineRequest(tx, { slotId: p.slotId, returnDoc: true, ...(p.doc !== undefined ? { doc: p.doc } : { ops: p.ops, linkCaptions: p.linkCaptions }) } as any, {}, 'ui')
    if (!checked.writable || !checked.doc) throw VisError.of('invalid_params', 'timeline.proposal_invalid', { issues: checked.issues.length }, 'The proposed timeline is not writable')
    const pending = tx.select().from(s.timelineProposals).where(and(eq(s.timelineProposals.slotId, p.slotId), eq(s.timelineProposals.sessionId, sessionId), eq(s.timelineProposals.status, 'pending'))).all()
    const others = tx.select({ id: s.timelineProposals.id }).from(s.timelineProposals).where(and(eq(s.timelineProposals.slotId, p.slotId), eq(s.timelineProposals.status, 'pending'))).all()
    if (others.length >= 20 && pending.length === 0) throw VisError.of('invalid_params', 'timeline.proposal_limit', {}, 'This timeline already has 20 pending proposals')
    const commentThreadIds = requireCitedComments(tx, p.slotId, p.commentThreadIds ?? [])
    const now = Date.now()
    for (const row of pending) {
      tx.update(s.timelineProposals).set({ status: 'superseded', resolvedAt: now }).where(eq(s.timelineProposals.id, row.id)).run()
      changed(tx, { ...row, status: 'superseded' }, now)
    }
    const id = `timelineProposal_${randomUUID()}`
    tx.insert(s.timelineProposals).values({ id, slotId: p.slotId, sessionId, baseRevision: p.baseRevision, summary: p.summary, timelineDoc: checked.doc as TimelineDoc, status: 'pending', createdAt: now, resolvedAt: null, operationId: null, commentThreadIds }).run()
    changed(tx, { id, slotId: p.slotId, status: 'pending' }, now)
    pruneResolved(tx, p.slotId)
    return { proposalId: id, baseRevision: p.baseRevision, ...(pending[0] ? { supersededProposalId: pending[0].id } : {}), issues: checked.issues, summary: checked.summary! }
  })
}

export function listTimelineProposals(host: SpaceHost, p: MethodParams<'timeline.proposal.list'>): MethodResult<'timeline.proposal.list'> {
  return host.db.transaction(tx => {
    // Filter before the limit, so older matches are never hidden behind other timelines' or sessions' proposals
    const rows = tx.select().from(s.timelineProposals)
      .where(and(p.slotId ? eq(s.timelineProposals.slotId, p.slotId) : undefined, p.sessionId ? eq(s.timelineProposals.sessionId, p.sessionId) : undefined, p.open ? eq(s.timelineProposals.status, 'pending') : undefined))
      .orderBy(desc(s.timelineProposals.createdAt), desc(s.timelineProposals.id)).limit(200).all()
    return { proposals: rows.map((r: any) => { const slot = liveSlot(tx, r.slotId); return slot ? view(r, slot.nodeId, slot.currentRevision) : null }).filter(Boolean) as any }
  })
}

/** UI only: the candidate document for the editor compare, against the live slot revision. */
export function getTimelineProposal(host: SpaceHost, p: MethodParams<'timeline.proposal.get'>): MethodResult<'timeline.proposal.get'> {
  return host.db.transaction(tx => {
    const row = tx.select().from(s.timelineProposals).where(eq(s.timelineProposals.id, p.proposalId)).get()
    const slot = row && liveSlot(tx, row.slotId)
    if (!row || !slot || slot.contentType !== 'timeline') throw VisError.of('not_found', 'timeline.proposal_not_found', { proposalId: p.proposalId }, 'The timeline proposal does not exist or its timeline was deleted')
    return { proposal: view(row, slot.nodeId, slot.currentRevision), doc: row.timelineDoc as TimelineDoc, currentRevision: slot.currentRevision }
  })
}

/** A candidate that no longer validates is the proposal's problem: report it as one bounded issue under proposal_invalid */
function asProposalInvalid<T>(write: () => T): T {
  try {
    return write()
  } catch (error) {
    const reason = error instanceof VisError && error.code === 'invalid_params' ? String(error.details?.reason ?? '') : ''
    if (!reason.startsWith('timeline.')) throw error
    const params = Object.fromEntries(Object.entries((error as VisError).details?.params ?? {}).filter(([, value]) => typeof value === 'string' || typeof value === 'number')) as Record<string, string | number>
    throw VisError.of('invalid_params', 'timeline.proposal_invalid', { ...params, issues: 1, issue: reason }, `The proposed timeline is no longer valid: ${(error as VisError).message}`)
  }
}

export function resolveTimelineProposal(host: SpaceHost, p: MethodParams<'timeline.proposal.resolve'>, userId?: string): MethodResult<'timeline.proposal.resolve'> {
  return runIdempotent(host.db, { requestId: p.requestId, method: 'timeline.proposal.resolve', params: p }, tx => {
    const row = tx.select().from(s.timelineProposals).where(eq(s.timelineProposals.id, p.proposalId)).get() as any
    if (!row || row.status !== 'pending') throw VisError.of('revision_conflict', 'timeline.proposal_resolved', { status: row?.status ?? 'missing' }, 'The proposal is already resolved')
    const slot = liveSlot(tx, row.slotId)
    if (!slot || slot.contentType !== 'timeline') throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: row.slotId }, 'The timeline slot does not exist or has been deleted')
    const now = Date.now()
    if (p.action === 'reject') {
      tx.update(s.timelineProposals).set({ status: 'rejected', resolvedAt: now }).where(eq(s.timelineProposals.id, row.id)).run()
      changed(tx, { ...row, status: 'rejected' }, now)
      pruneResolved(tx, row.slotId)
      return { proposal: view({ ...row, status: 'rejected', resolvedAt: now }, slot.nodeId, slot.currentRevision) }
    }
    if (p.expectedRevision === undefined || p.expectedRevision !== slot.currentRevision) throw VisError.of('revision_conflict', 'revision_conflict', { expectedRevision: p.expectedRevision ?? 0, currentRevision: slot.currentRevision }, 'The timeline changed since it was read')
    if (row.baseRevision !== slot.currentRevision && !p.overwrite) throw VisError.of('revision_conflict', 'timeline.proposal_stale', { baseRevision: row.baseRevision, currentRevision: slot.currentRevision }, 'The proposal is stale; confirm overwrite to replace the current timeline')
    // Re-check the live revision after stale confirmation, immediately before the single user write.
    const live = liveSlot(tx, row.slotId)
    if (!live || live.currentRevision !== p.expectedRevision) throw VisError.of('revision_conflict', 'revision_conflict', { expectedRevision: p.expectedRevision, currentRevision: live?.currentRevision ?? 0 }, 'The timeline changed since it was read')
    // Sources may have gone since the proposal. Both checks throw inside the transaction, so nothing is written and the
    // proposal stays pending; validateTimeline returns inputs, not the doc.
    const result = asProposalInvalid(() => {
      validateTimeline(tx, row.timelineDoc, live.nodeId)
      return applyOps(tx, { spaceKind: 'project', actor: { kind: 'user', ...(userId ? { userId } : {}) } }, { requestId: p.requestId, description: 'Accept timeline proposal', ops: [{ op: 'timeline.set', slotId: row.slotId, expectedRevision: live.currentRevision, doc: row.timelineDoc as TimelineDoc }] } as any, now)
    })
    tx.update(s.timelineProposals).set({ status: 'accepted', resolvedAt: now, operationId: result.operationId }).where(eq(s.timelineProposals.id, row.id)).run()
    changed(tx, { ...row, status: 'accepted' }, now)
    pruneResolved(tx, row.slotId)
    const revision = result.slotRevisions[row.slotId]
    return { proposal: view({ ...row, status: 'accepted', resolvedAt: now, operationId: result.operationId }, live.nodeId, revision ?? live.currentRevision + 1), revision }
  })
}

type AgentEditRow = { operationId: string; sessionId: string | null; slotId: string; nodeId: string; firstRevision: number; lastRevision: number; currentRevision: number; createdAt: number }

function predecessorDoc(tx: SpaceTx, slotId: string, revision: number): TimelineDoc | undefined {
  return tx.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, slotId), eq(s.slotRevisions.revision, revision))).get()?.doc ?? undefined
}

function editView(tx: SpaceTx, row: AgentEditRow) {
  const predecessor = row.firstRevision > 1 ? predecessorDoc(tx, row.slotId, row.firstRevision - 1) : undefined
  let status: 'available' | 'overwrite' | 'unavailable' = 'available'
  let reason: 'author_edited' | 'history_missing' | 'changed_since' | 'already_reverted' | undefined
  const review = timelineReviewState(tx, row.slotId)
  if (row.firstRevision === 1) {
    if (review) { status = 'unavailable'; reason = review }
  } else if (!predecessor) {
    status = 'unavailable'; reason = 'history_missing'
  } else {
    const current = predecessorDoc(tx, row.slotId, row.currentRevision)
    if (!current) { status = 'unavailable'; reason = 'history_missing' }
    else if (JSON.stringify(current) === JSON.stringify(predecessor)) { status = 'unavailable'; reason = 'already_reverted' }
    else if (row.currentRevision > row.lastRevision) status = 'overwrite'
  }
  const baseline = tx.select({ seq: s.events.seq }).from(s.events).where(and(eq(s.events.operationId, row.operationId), eq(s.events.entityType, 'node'), eq(s.events.entityId, row.nodeId))).get()
  if (!baseline && !reason) { status = 'unavailable'; reason = 'history_missing' }
  if (!reason) {
    try { revertGuard(tx, { operationId: row.operationId, slotId: row.slotId, nodeId: row.nodeId, firstRevision: row.firstRevision, lastRevision: row.lastRevision, expectedRevision: row.currentRevision }) }
    catch (error) {
      const why = error instanceof VisError ? error.details?.params as { reason?: string } | undefined : undefined
      status = 'unavailable'; reason = why?.reason === 'history_missing' ? 'history_missing' : 'changed_since'
    }
  }
  return { operationId: row.operationId, sessionId: row.sessionId, slotId: row.slotId, nodeId: row.nodeId, firstRevision: row.firstRevision, lastRevision: row.lastRevision, createdAt: row.createdAt,
    revert: { status, ...(reason ? { reason } : {}), removesTimeline: row.firstRevision === 1, laterRevisions: Math.max(0, row.currentRevision - row.lastRevision) } }
}

// Closed session cards are a view preference: they live in app.db settings, so they outlast a browser origin whose port
// changes at every start, and never travel with the project or enter its history.
const HIDDEN_EDITS_MAX = 200
const hiddenEditsKey = (host: SpaceHost) => `ui.hiddenTimelineEdits:${host.spaceId}`
const hiddenEditId = (edit: { operationId: string; slotId: string }) => `${edit.operationId}:${edit.slotId}`
function hiddenEdits(db: Pick<AppDb, 'select'>, host: SpaceHost): string[] {
  const value = db.select().from(appSchema.settings).where(eq(appSchema.settings.key, hiddenEditsKey(host))).get()?.value
  return Array.isArray(value) ? value.filter(id => typeof id === 'string') : []
}

export function hideTimelineAgentEdit(host: SpaceHost, p: MethodParams<'timeline.hideAgentEdit'>, appDb: AppDb): MethodResult<'timeline.hideAgentEdit'> {
  const edit = host.db.select({ id: s.operations.id }).from(s.slotRevisions).innerJoin(s.operations, eq(s.operations.id, s.slotRevisions.operationId))
    .where(and(eq(s.slotRevisions.slotId, p.slotId), eq(s.slotRevisions.operationId, p.operationId), eq(s.operations.actorKind, 'agent'))).get()
  if (!edit) throw VisError.of('not_found', 'timeline.revert_unavailable', { reason: 'not_agent' }, 'The Agent operation does not exist')
  appDb.transaction(tx => {
    const id = hiddenEditId(p)
    const value = [...hiddenEdits(tx, host).filter(other => other !== id), id].slice(-HIDDEN_EDITS_MAX)
    tx.insert(appSchema.settings).values({ key: hiddenEditsKey(host), value })
      .onConflictDoUpdate({ target: appSchema.settings.key, set: { value } }).run()
  }, { behavior: 'immediate' })
  return { ok: true }
}

export function listTimelineAgentEdits(host: SpaceHost, p: MethodParams<'timeline.agentEdits'>, appDb: AppDb): MethodResult<'timeline.agentEdits'> {
  const hidden = new Set(hiddenEdits(appDb, host))
  return host.db.transaction(tx => {
    const rows = tx.select({ operationId: s.slotRevisions.operationId, sessionId: s.operations.actorSessionId, slotId: s.slotRevisions.slotId, nodeId: s.slots.nodeId,
      firstRevision: min(s.slotRevisions.revision), lastRevision: max(s.slotRevisions.revision), currentRevision: s.slots.currentRevision, createdAt: s.operations.createdAt })
      .from(s.slotRevisions).innerJoin(s.operations, eq(s.operations.id, s.slotRevisions.operationId)).innerJoin(s.slots, eq(s.slots.id, s.slotRevisions.slotId)).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
      .where(and(eq(s.operations.actorKind, 'agent'), eq(s.slots.contentType, 'timeline'), isNull(s.slots.deletedAt), isNull(s.nodes.deletedAt), p.slotId ? eq(s.slotRevisions.slotId, p.slotId) : undefined, p.sessionId ? eq(s.operations.actorSessionId, p.sessionId) : undefined))
      .groupBy(s.slotRevisions.operationId, s.slotRevisions.slotId).orderBy(desc(s.operations.createdAt), desc(s.slotRevisions.operationId)).limit(50).all() as AgentEditRow[]
    return { edits: rows.map(row => ({ ...editView(tx, row), ...(hidden.has(hiddenEditId(row)) ? { hidden: true } : {}) })) as any }
  })
}

export function revertTimelineAgentEdit(host: SpaceHost, p: MethodParams<'timeline.revertAgentEdit'>): MethodResult<'timeline.revertAgentEdit'> {
  return runIdempotent(host.db, { requestId: p.requestId, method: 'timeline.revertAgentEdit', params: p }, tx => {
    const slot = liveSlot(tx, p.slotId)
    if (!slot || slot.contentType !== 'timeline') throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: p.slotId }, 'The timeline slot does not exist or has been deleted')
    const operation = tx.select().from(s.operations).where(eq(s.operations.id, p.operationId)).get()
    if (!operation || operation.actorKind !== 'agent') throw VisError.of('not_found', 'timeline.revert_unavailable', { reason: 'not_agent' }, 'The Agent operation does not exist')
    const range = tx.select({ first: min(s.slotRevisions.revision), last: max(s.slotRevisions.revision) }).from(s.slotRevisions)
      .where(and(eq(s.slotRevisions.slotId, p.slotId), eq(s.slotRevisions.operationId, p.operationId))).get()
    if (!range?.first || !range.last) throw VisError.of('not_found', 'timeline.revert_unavailable', {}, 'The Agent operation did not change this timeline')
    const first = Number(range.first), last = Number(range.last), current = slot.currentRevision
    if (current !== p.expectedRevision) throw VisError.of('revision_conflict', 'revision_conflict', { expectedRevision: p.expectedRevision, currentRevision: current }, 'The timeline changed since it was read', [{ slotId: p.slotId, expectedRevision: p.expectedRevision, currentRevision: current }])
    if (current > last && !p.overwrite) throw VisError.of('revision_conflict', 'timeline.revert_needs_overwrite', { lastRevision: last, currentRevision: current }, 'Later revisions exist; confirm overwrite to discard them')
    const review = timelineReviewState(tx, p.slotId)
    if (first === 1 && review) throw VisError.of('revision_conflict', 'timeline.revert_unavailable', { reason: review }, 'This timeline has crossed an author cut and cannot be removed safely')
    const predecessor = first > 1 ? predecessorDoc(tx, p.slotId, first - 1) : undefined
    if (first > 1 && !predecessor) throw VisError.of('revision_conflict', 'timeline.revert_unavailable', { reason: 'history_missing' }, 'The predecessor revision is unavailable')
    if (predecessor) {
      const currentDoc = predecessorDoc(tx, p.slotId, current)
      if (currentDoc && JSON.stringify(currentDoc) === JSON.stringify(predecessor)) throw VisError.of('revision_conflict', 'timeline.revert_unavailable', { reason: 'already_reverted' }, 'This Agent edit has already been reverted')
    }
    revertGuard(tx, { operationId: p.operationId, slotId: p.slotId, nodeId: slot.nodeId, firstRevision: first, lastRevision: last, expectedRevision: current })
    const result = first === 1
      ? applyOps(tx, { spaceKind: 'project', actor: { kind: 'user' } }, { requestId: p.requestId, description: 'Undo Agent edit', ops: [{ op: 'node.delete', nodeId: slot.nodeId }] } as any, Date.now())
      : applyOps(tx, { spaceKind: 'project', actor: { kind: 'user' } }, { requestId: p.requestId, description: 'Undo Agent edit', ops: [{ op: 'timeline.set', slotId: p.slotId, expectedRevision: current, doc: predecessor }] } as any, Date.now())
    // The revert's lineage: its own events, and those of an author undo or redo of it, are not later author changes
    appendEvent(tx, { type: 'timeline.agentEditReverted', entityType: 'timelineAgentEdit', entityId: p.operationId, payload: { operationId: p.operationId, slotId: p.slotId, nodeId: slot.nodeId }, operationId: result.operationId }, Date.now())
    return first === 1 ? { removedNodeId: slot.nodeId } : { revision: result.slotRevisions[p.slotId] }
  })
}

/** caller: the UI connection's render owner and lifetime, so closing it cancels this render unless someone else waits */
export async function timelineReviewImages(host: SpaceHost, p: MethodParams<'timeline.reviewImages'>, caller: { owner: string; signal: AbortSignal }): Promise<MethodResult<'timeline.reviewImages'>> {
  let request: any
  if (p.proposalId !== undefined) {
    // Like timeline.proposal.get: a proposal whose timeline was deleted has nothing left to review
    const doc = host.db.transaction(tx => {
      const row = tx.select().from(s.timelineProposals).where(eq(s.timelineProposals.id, p.proposalId!)).get()
      const slot = row && liveSlot(tx, row.slotId)
      const node = slot && tx.select({ id: s.nodes.id }).from(s.nodes).where(and(eq(s.nodes.id, slot.nodeId), isNull(s.nodes.deletedAt))).get()
      if (!row || !slot || slot.contentType !== 'timeline' || !node) throw VisError.of('not_found', 'timeline.proposal_not_found', { proposalId: p.proposalId! }, 'The timeline proposal does not exist or its timeline was deleted')
      return row.timelineDoc
    })
    request = { doc, mode: p.mode, ...(p.mode === 'frames' ? { atMs: p.atMs } : { count: p.count }), ...(p.waitMs !== undefined ? { waitMs: p.waitMs } : {}) }
  } else {
    const slot = host.db.select().from(s.slots).where(and(eq(s.slots.id, p.slotId!), isNull(s.slots.deletedAt))).get()
    if (!slot || slot.contentType !== 'timeline') throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: p.slotId! }, 'The timeline slot does not exist or has been deleted')
    request = { nodeId: slot.nodeId, slotId: slot.id, revision: p.revision, mode: p.mode, ...(p.mode === 'frames' ? { atMs: p.atMs } : { count: p.count }), ...(p.waitMs !== undefined ? { waitMs: p.waitMs } : {}) }
  }
  const rendered: any = await host.inspect.inspect(request, caller)
  if (rendered.status === 'pending') return { status: 'pending', retryAfterMs: rendered.retryAfterMs }
  const files = rendered.mode === 'frames'
    ? rendered.frames.map((frame: any) => ({ path: frame.path, mime: 'image/jpeg' as const, atMs: [frame.atMs] }))
    : [{ path: rendered.path, mime: 'image/jpeg' as const, atMs: rendered.tiles.map((tile: any) => tile.atMs) }]
  return { status: 'ready', images: issueEvidenceImages(host, files) }
}
