// RFC 0062: what the author reads after a hand-over. Everything is read from what is stored, when it is asked for.
import {
  HAND_OVER_CHANGES_MAX, HAND_OVER_ITEMS_MAX, HAND_OVER_REFUSALS_MAX, MediaKind,
  type HandOverChange, type HandOverLeftAlone, type HandOverMedia, type HandOverRefusal, type HandOverReport, type HandOverWaiting, type NodeView, type ShotLink, type SlotView,
} from '@vis/protocol'
import {
  and, asc, eq, gt, gte, handOverGeneration, handOverLosses, type HandOverRow, inArray, isNotNull, isNull, ne, notInArray, or, spaceSchema as s, sql, type SpaceTx,
} from '@vis/storage'
import { handOverSummary } from '@vis/workbench-core'
import { handOverBatches } from './script-batches'

const CANVAS_EVENTS = ['node.created', 'node.updated', 'node.deleted', 'slot.revised']
const STRANDED = ['conflict', 'target_missing'] as const

const short = (text: string | null | undefined) => text?.replace(/\s+/g, ' ').trim().slice(0, 80) ?? ''
const shotKey = (shot: ShotLink | null) => shot && JSON.stringify([shot.scriptNodeId, shot.shotId, shot.role])

function mediaOf(version: typeof s.assetVersions.$inferSelect, kind: MediaKind, exported: boolean): HandOverMedia {
  return { assetVersionId: version.id, kind, width: version.width, height: version.height, durationMs: version.durationMs, exported, hasAlpha: version.hasAlpha ?? false }
}

/** Suggestions the author has not decided on, by what they are about, oldest first. */
function suggestions(t: SpaceTx, row: HandOverRow, add: (item: Pick<HandOverWaiting, 'proposal' | 'proposalId' | 'nodeId' | 'nodeKind' | 'title'>) => void) {
  // From a session, for as long as it belonged to the hand-over
  const during = (table: { sessionId: unknown; createdAt: unknown }) =>
    or(sql`0`, ...row.sessionIds.map(sessionId => sql`${table.sessionId} = ${sessionId} and ${table.createdAt} between ${row.startedAt} and ${row.departed[sessionId]?.at ?? row.endedAt ?? Number.MAX_SAFE_INTEGER}`))
  for (const [proposal, table, open] of [['text', s.textProposals, 'open'], ['scene', s.sceneProposals, 'open'], ['timeline', s.timelineProposals, 'pending']] as const) {
    const proposals = table as typeof s.textProposals
    for (const { title, ...item } of t.select({ proposalId: proposals.id, nodeId: s.nodes.id, nodeKind: s.nodes.kind, title: s.nodes.title }).from(proposals)
      .innerJoin(s.slots, eq(s.slots.id, proposals.slotId)).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
      .where(and(during(proposals), sql`${proposals.status} = ${open}`, isNull(s.nodes.deletedAt))).orderBy(asc(proposals.createdAt)).all()) add({ proposal, ...item, title: title ?? '' })
  }
  const other = { nodeId: null, nodeKind: null }
  for (const item of t.select().from(s.organizeProposals).where(and(during(s.organizeProposals), eq(s.organizeProposals.status, 'pending'))).orderBy(asc(s.organizeProposals.createdAt)).all()) add({ ...other, proposal: 'organize', proposalId: item.id, title: short(item.reason) })
  for (const item of t.select().from(s.entityProposals).where(and(during(s.entityProposals), eq(s.entityProposals.status, 'pending'))).orderBy(asc(s.entityProposals.createdAt)).all()) add({ ...other, proposal: 'entity', proposalId: item.id, title: item.payload.name })
  for (const item of t.select().from(s.memoryProposals).where(and(during(s.memoryProposals), inArray(s.memoryProposals.status, ['pending', 'conflict']))).orderBy(asc(s.memoryProposals.createdAt)).all()) add({ ...other, proposal: 'memory', proposalId: item.id, title: item.payload.entry?.title ?? short(item.reason) })
}

/** What waits for the author: suggestions, then results that did not reach the canvas. */
function waitingFor(t: SpaceTx, row: HandOverRow, steps: ReturnType<typeof handOverBatches>['unsent']): HandOverWaiting[] {
  const items = new Map<string, HandOverWaiting>()
  const add = (item: Omit<HandOverWaiting, 'count'>, count = 1) => {
    const key = JSON.stringify([item.kind, item.proposal, item.nodeId ?? item.title, item.media?.assetVersionId])
    const same = items.get(key)
    if (same) same.count += count
    else items.set(key, { ...item, count })
  }
  suggestions(t, row, item => add({ kind: 'suggestion', media: null, ...item }))

  // A later result on the same node, or on another node of the same shot, settles a failure, whoever made it
  const filled = t.select({ nodeId: s.nodes.id, shot: s.nodes.shot, at: s.slotRevisions.createdAt }).from(s.slotRevisions)
    .innerJoin(s.slots, and(eq(s.slots.id, s.slotRevisions.slotId), eq(s.slots.currentRevision, s.slotRevisions.revision))).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
    .where(and(eq(s.slots.slotKey, 'main'), isNotNull(s.slotRevisions.assetVersionId), isNull(s.nodes.deletedAt), gte(s.slotRevisions.createdAt, row.startedAt))).all()
  const settled = (since: number, nodeId: string | null, shot: ShotLink | null) => filled.some(result => result.at > since && (result.nodeId === nodeId || (shot && shotKey(result.shot) === shotKey(shot))))
  const generation = { proposal: null, proposalId: null, media: null }
  for (const loss of handOverLosses(t, row.id)) {
    const about = { ...generation, kind: loss.as }
    // Every output has its own binding; whatever has none left has no node to open
    const targets = t.select({ nodeId: s.nodes.id, nodeKind: s.nodes.kind, title: s.nodes.title, shot: s.nodes.shot, deletedAt: s.nodes.deletedAt, version: s.assetVersions }).from(s.deliveryBindings).innerJoin(s.nodes, eq(s.nodes.id, s.deliveryBindings.nodeId))
      .leftJoin(s.generationOutputs, and(eq(s.generationOutputs.jobId, s.deliveryBindings.jobId), eq(s.generationOutputs.outputIndex, s.deliveryBindings.outputIndex))).leftJoin(s.assetVersions, eq(s.assetVersions.id, s.generationOutputs.assetVersionId))
      .where(and(eq(s.deliveryBindings.jobId, loss.jobId), loss.as === 'library' ? inArray(s.deliveryBindings.status, [...STRANDED]) : and(ne(s.deliveryBindings.status, 'delivered'), notInArray(s.deliveryBindings.status, [...STRANDED]))))
      .orderBy(asc(s.deliveryBindings.outputIndex)).limit(loss.count).all()
    for (const { nodeId, nodeKind, title, shot, deletedAt, version } of targets) {
      // An unknown one may have been charged, so it stays until the author has seen it
      if (loss.as === 'failed' && (deletedAt !== null || settled(loss.createdAt, nodeId, shot))) continue
      add({ ...about, nodeId: deletedAt === null ? nodeId : null, nodeKind, title: title || short(loss.prompt), media: loss.as === 'library' && version ? mediaOf(version, loss.kind, false) : null })
    }
    if (loss.count > targets.length) add({ ...about, nodeId: null, nodeKind: null, title: short(loss.prompt) }, loss.count - targets.length)
  }
  // Shots a batch could not even ask for: they have no job, so nothing above knows them
  for (const step of steps) {
    if (step.status === 'cancelled' || settled(step.createdAt, null, step.shot)) continue
    const node = step.nodeId ? t.select({ nodeId: s.nodes.id, nodeKind: s.nodes.kind, title: s.nodes.title }).from(s.nodes).where(and(eq(s.nodes.id, step.nodeId), isNull(s.nodes.deletedAt))).get() : undefined
    add({ ...generation, kind: 'failed', nodeId: node?.nodeId ?? null, nodeKind: node?.nodeKind ?? null, title: node?.title || short(step.prompt) })
  }
  for (const title of row.unstarted) add({ ...generation, kind: 'unstarted', nodeId: null, nodeKind: null, title })
  const order = ['unstarted', 'suggestion', 'failed', 'unknown', 'library']
  return [...items.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
}

function changesOf(t: SpaceTx, row: HandOverRow): { changes: HandOverChange[]; changeCount: number } {
  const operations = new Map(t.select({ id: s.operations.id, sessionId: s.operations.actorSessionId }).from(s.operations).where(inArray(s.operations.actorSessionId, row.sessionIds)).all().map(operation => [operation.id, operation.sessionId!]))
  // Results are written by the system, some of them after the end; the job says whose they are
  const results = t.select({ operationId: s.deliveryBindings.deliveredOperationId, nodeId: s.deliveryBindings.nodeId, made: s.deliveryBindings.createdNodeId, prompt: sql<string | null>`json_extract(${s.generationJobs.params}, '$.prompt')` }).from(s.deliveryBindings)
    .innerJoin(s.generationJobs, eq(s.generationJobs.id, s.deliveryBindings.jobId)).where(eq(s.generationJobs.handOverId, row.id)).all()
  const delivered = new Set(results.map(result => result.operationId))
  // The app itself makes the node a result will fill
  const created = new Set(results.flatMap(result => result.made ?? []))
  const prompts = new Map(results.map(result => [result.nodeId, short(result.prompt)]))
  // Events carry what they wrote, so what the author does with a node later changes nothing here
  const touched = new Map<string, number>(), removed = new Set<string>(), titles = new Map<string, string>(), media = new Map<string, string>()
  for (const event of t.select().from(s.events).where(and(inArray(s.events.type, CANVAS_EVENTS), gt(s.events.seq, row.startSeq))).orderBy(asc(s.events.seq)).all()) {
    if (!event.operationId) continue
    const by = operations.get(event.operationId)
    if (!delivered.has(event.operationId) && !(by && event.seq <= (row.departed[by]?.seq ?? row.endSeq ?? Infinity))) continue
    const payload = event.payload as Partial<NodeView> & { nodeId?: string; slot?: SlotView }
    const nodeId = event.type === 'slot.revised' ? String(payload.nodeId) : event.entityId
    touched.set(nodeId, event.seq)
    if (event.type === 'node.created') { created.add(nodeId); removed.delete(nodeId) }
    if (event.type === 'node.deleted') { removed.add(nodeId); media.delete(nodeId) }
    if (event.type !== 'slot.revised' && payload.title) titles.set(nodeId, payload.title)
    const main = event.type === 'slot.revised' ? payload.slot : event.type === 'node.created' ? payload.slots?.find(slot => slot.slotKey === 'main') : undefined
    if (main?.slotKey !== 'main') continue
    if (main.content.type === 'asset') media.set(nodeId, main.content.assetVersionId)
    else media.delete(nodeId)
  }
  const nodes = new Map(t.select({ id: s.nodes.id, kind: s.nodes.kind, title: s.nodes.title, exportOf: s.nodes.exportOf }).from(s.nodes).all().map(node => [node.id, node]))
  // Made and removed again by the hand-over itself: nothing for the author to look at
  const listed = [...touched].filter(([nodeId]) => nodes.has(nodeId) && !(created.has(nodeId) && removed.has(nodeId))).sort((a, b) => b[1] - a[1])
  const shown = listed.slice(0, HAND_OVER_CHANGES_MAX).map(([nodeId]) => nodes.get(nodeId)!)
  const versions = new Map(t.select().from(s.assetVersions).where(inArray(s.assetVersions.id, shown.flatMap(node => media.get(node.id) ?? []))).all().map(version => [version.id, version]))
  return { changeCount: listed.length, changes: shown.map(node => {
    const version = versions.get(media.get(node.id) ?? '')
    const kind = MediaKind.safeParse(node.kind).data
    return {
      // A result has no title of its own; what it was asked to show says more than "untitled"
      nodeId: node.id, nodeKind: node.kind, title: titles.get(node.id) || (created.has(node.id) && prompts.get(node.id)) || node.title || prompts.get(node.id) || '', change: created.has(node.id) ? 'created' : removed.has(node.id) ? 'deleted' : 'updated',
      media: version && kind ? mediaOf(version, kind, node.exportOf !== null) : null,
    }
  }) }
}

export function readHandOverReport(t: SpaceTx, row: HandOverRow): HandOverReport {
  const batches = handOverBatches(t, row.id)
  const generation = handOverGeneration(t, row.id)
  for (const { kind, status } of batches.unsent) {
    generation[kind].requested++
    generation[kind][status]++
  }
  // Asked for, then not sent because the author had set the shot: it is listed as left alone
  for (const kind of batches.spared) {
    generation[kind].requested--
    generation[kind].cancelled--
  }
  const waiting = waitingFor(t, row, batches.unsent)
  const titles = new Map(t.select({ id: s.nodes.id, title: s.nodes.title }).from(s.nodes).where(inArray(s.nodes.id, batches.leftAlone.map(shot => shot.nodeId))).all().map(node => [node.id, node.title]))
  const leftAlone = batches.leftAlone.map(({ nodeId, shotNumber }): HandOverLeftAlone => ({ nodeId, shotNumber, title: titles.get(nodeId) ?? '' }))
  return {
    ...handOverSummary(t, row), ...changesOf(t, row), generation, refusals: row.refusals, retries: row.retries,
    waiting: waiting.slice(0, HAND_OVER_ITEMS_MAX), waitingCount: waiting.length, leftAlone: leftAlone.slice(0, HAND_OVER_ITEMS_MAX), leftAloneCount: leftAlone.length,
  }
}

/** The node an error is about, as far as it names one. */
function targetOf(t: SpaceTx, params: HandOverRefusal['params']): HandOverRefusal['target'] {
  const nodeId = params?.nodeId ?? (params?.slotId !== undefined ? t.select({ nodeId: s.slots.nodeId }).from(s.slots).where(eq(s.slots.id, String(params.slotId))).get()?.nodeId : undefined)
  const node = nodeId !== undefined ? t.select({ nodeId: s.nodes.id, title: s.nodes.title }).from(s.nodes).where(eq(s.nodes.id, String(nodeId))).get() : undefined
  return node && { nodeId: node.nodeId, title: node.title ?? '' }
}

/** Adds a refusal to the list, or to the count of the same one. */
export function addRefusal(t: SpaceTx, refusals: HandOverRefusal[], next: Pick<HandOverRefusal, 'reason' | 'params' | 'subject' | 'sessionId' | 'lastAt'>): HandOverRefusal[] {
  const { params, ...rest } = next
  const target = targetOf(t, params)
  const same = refusals.find(refusal => refusal.reason === next.reason && refusal.subject === next.subject && refusal.sessionId === next.sessionId && refusal.target?.nodeId === target?.nodeId)
  if (same) return refusals.map(refusal => refusal === same ? { ...refusal, ...(params ? { params } : {}), count: refusal.count + 1, lastAt: next.lastAt } : refusal)
  const list = [...refusals, { ...rest, ...(params ? { params } : {}), ...(target ? { target } : {}), count: 1 }]
  if (list.length <= HAND_OVER_REFUSALS_MAX) return list
  // Full: the oldest one that shares its reason with another goes into that one's count, so the total stays true
  const from = list.find((refusal, index) => list.some((other, later) => later > index && other.reason === refusal.reason)) ?? list[0]!
  const into = list.find(refusal => refusal !== from && refusal.reason === from.reason)
  return list.flatMap(refusal => {
    if (refusal === from) return []
    if (refusal !== into) return [refusal]
    const { target: _target, ...merged } = refusal
    return [{ ...merged, count: refusal.count + from.count }]
  })
}
