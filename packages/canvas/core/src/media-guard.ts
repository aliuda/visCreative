// RFC 0061: Agents add versions to any media node, but the author's media nodes and the author's running work are protected
import { VisError } from '@vis/domain'
import { LOCAL_OPERATION_OUTPUT, MediaKind, type CanvasOp, type LocalOperation, type NodeView, type PrevizPanel, type ShotLink } from '@vis/protocol'
import { and, asc, eq, inArray, isNotNull, isNull, or, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { readNodes } from './views'

const producing = (output: 'replace' | 'new_nodes') => (Object.keys(LOCAL_OPERATION_OUTPUT) as LocalOperation[]).filter(operation => LOCAL_OPERATION_OUTPUT[operation] === output)
const REPLACING = producing('replace')
// A split or extraction links its results to the source when it finishes, so the source has to be there, in any version
const NEEDING_SOURCE = producing('new_nodes')

/**
 * The author's own generation, crop, trim or speed change will still write this slot; any other write would abort it.
 * removing: the media is about to go, which also aborts a split or extraction the author has running on it.
 */
export function authorWorkPending(tx: SpaceTx, slotId: string, removing = false): boolean {
  const job = tx.select({ id: s.generationJobs.id }).from(s.slots)
    .innerJoin(s.deliveryBindings, eq(s.deliveryBindings.id, s.slots.acceptedBindingId))
    .innerJoin(s.generationJobs, eq(s.generationJobs.id, s.deliveryBindings.jobId))
    .where(and(eq(s.slots.id, slotId), eq(s.deliveryBindings.status, 'pending'), eq(s.deliveryBindings.expectedContentRevision, s.slots.currentRevision),
      isNull(s.generationJobs.sessionId), inArray(s.generationJobs.status, ['queued', 'running', 'finalizing']))).get()
  if (job) return true
  return tx.select({ id: s.mediaTasks.id }).from(s.mediaTasks).innerJoin(s.slots, eq(s.slots.id, s.mediaTasks.slotId))
    .where(and(eq(s.mediaTasks.slotId, slotId), inArray(s.mediaTasks.status, ['queued', 'running']), isNull(s.mediaTasks.sessionId),
      or(and(inArray(s.mediaTasks.operation, REPLACING), eq(s.mediaTasks.expectedRevision, s.slots.currentRevision)),
        removing ? inArray(s.mediaTasks.operation, NEEDING_SOURCE) : undefined))).get() !== undefined
}

/** Nodes holding, now or earlier, a version the author chose. A version whose origin is no longer recorded counts too. */
function withAuthorVersion(tx: SpaceTx, nodeIds: string[]): Set<string> {
  const byAgent = sql`(${s.operations.actorKind} = 'agent' OR (${s.operations.actorKind} = 'system' AND ${s.generationJobs.sessionId} IS NOT NULL))`
  const rows = tx.select({
    nodeId: s.slots.nodeId, current: s.slots.currentRevision, kept: sql<number>`count(${s.slotRevisions.revision})`,
    author: sql<number>`coalesce(sum(${s.slotRevisions.assetVersionId} IS NOT NULL AND NOT ${byAgent}), 0)`,
  }).from(s.slots)
    .leftJoin(s.slotRevisions, eq(s.slotRevisions.slotId, s.slots.id))
    .leftJoin(s.operations, eq(s.operations.id, s.slotRevisions.operationId))
    .leftJoin(s.deliveryBindings, eq(s.deliveryBindings.deliveredOperationId, s.slotRevisions.operationId))
    .leftJoin(s.generationJobs, eq(s.generationJobs.id, s.deliveryBindings.jobId))
    .where(and(inArray(s.slots.nodeId, nodeIds), inArray(s.slots.contentType, MediaKind.options))).groupBy(s.slots.id).all()
  return new Set(rows.filter(row => row.author > 0 || row.kept < row.current).map(row => row.nodeId))
}

/**
 * Which of these media nodes are the author's: made by them, brought back by undoing a deletion, or holding a version they
 * chose. Unknown origin counts as theirs. Pass a whole batch at once: events has no index on the entity, so every call scans it.
 */
export function authorMedia(tx: SpaceTx, nodeIds: string[]): Set<string> {
  const ids = [...new Set(nodeIds)]
  const mine = withAuthorVersion(tx, ids)
  const rest = ids.filter(id => !mine.has(id))
  if (!rest.length) return mine
  // A result node is created by the system; its job says whose it is
  const sessions = new Map(tx.select({ id: s.deliveryBindings.createdNodeId, sessionId: s.generationJobs.sessionId }).from(s.deliveryBindings)
    .innerJoin(s.generationJobs, eq(s.generationJobs.id, s.deliveryBindings.jobId)).where(inArray(s.deliveryBindings.createdNodeId, rest)).all().map(row => [row.id!, row.sessionId]))
  // Undoing a deletion emits node.created again, as the author's operation
  const created = tx.select({ id: s.events.entityId, actor: s.operations.actorKind }).from(s.events).innerJoin(s.operations, eq(s.operations.id, s.events.operationId))
    .where(and(eq(s.events.type, 'node.created'), inArray(s.events.entityId, rest))).orderBy(asc(s.events.seq)).all()
  const agents = new Set<string>()
  for (const { id, actor } of created) {
    if (actor === 'agent' || (actor === 'system' && sessions.get(id))) agents.add(id)
    else mine.add(id)
  }
  for (const id of rest) if (!agents.has(id)) mine.add(id)
  return mine
}

function refuse(reason: string, params: Record<string, string>, message: string, hint: string): never {
  throw VisError.of('forbidden', reason, params, `${message} ${hint}`, undefined, undefined, { hint })
}

/** Before an Agent writes or removes a slot's media: a new version is fine, but not while the author's own work depends on it. */
export function assertAgentMediaWrite(tx: SpaceTx, slotId: string, removing = false): void {
  if (authorWorkPending(tx, slotId, removing)) refuse('canvas.author_work_pending', { slotId }, 'The author is generating or editing this node right now.', 'Wait until that has finished, or work in a new node.')
}

/** Emptying a slot takes the media away and adds nothing, so it is held to the same rule as deleting the node. */
export function assertAgentMediaClear(tx: SpaceTx, slot: { id: string; nodeId: string; contentType: string }, isAuthors: (nodeId: string) => boolean): void {
  if (!MediaKind.safeParse(slot.contentType).success) return
  assertAgentMediaWrite(tx, slot.id, true)
  if (isAuthors(slot.nodeId)) refuse('canvas.media_clear_protected', { slotId: slot.id, nodeId: slot.nodeId }, 'This media node is the author\'s, so only they can empty it.', 'Add a new version instead. If they asked you to remove the node, call text.requestDelete.')
}

export function assertAgentMediaDelete(tx: SpaceTx, node: { id: string; kind: string }, isAuthors: (nodeId: string) => boolean): void {
  if (!MediaKind.safeParse(node.kind).success) return
  const slots = tx.select({ id: s.slots.id }).from(s.slots).where(and(eq(s.slots.nodeId, node.id), isNull(s.slots.deletedAt))).all()
  for (const slot of slots) assertAgentMediaWrite(tx, slot.id, true)
  if (isAuthors(node.id)) refuse('canvas.media_delete_protected', { nodeId: node.id }, 'This media node is the author\'s.', 'If they asked you to delete it, call text.requestDelete with this node and its main slot revision; they get an approval card.')
}

const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')
const picture = (node: NodeView) => {
  const content = main(node)?.content
  return content?.type === 'asset' ? content.assetVersionId : undefined
}
const shotKey = ({ scriptNodeId, shotId, role }: ShotLink) => JSON.stringify([scriptNodeId, shotId, role])

/** The node a batch uses for each shot and role: the newest one linked to it. Pass nodes in canvas order, which settles a tie. */
function shotPicks(nodes: readonly NodeView[]): Map<string, NodeView> {
  const picks = new Map<string, NodeView>()
  const created = (node: NodeView) => node.nodeId.slice(5, 15)
  for (const node of nodes) {
    if (!node.shot) continue
    const key = shotKey(node.shot), newest = picks.get(key)
    if (!newest || created(node) >= created(newest)) picks.set(key, node)
  }
  return picks
}
export const currentShotNode = (nodes: readonly NodeView[], scriptNodeId: string, shotId: string, role: ShotLink['role']): NodeView | undefined =>
  shotPicks(nodes).get(shotKey({ scriptNodeId, shotId, role }))

/** The node a shot uses, if the author set its picture or clip there. */
export function authorSetShot(tx: SpaceTx, shot: ShotLink): string | undefined {
  const linked = tx.select({ id: s.nodes.id, shot: s.nodes.shot }).from(s.nodes).where(and(isNull(s.nodes.deletedAt), isNotNull(s.nodes.shot))).all().filter(node => shotKey(node.shot!) === shotKey(shot))
  const pick = shotPicks(readNodes(tx, linked.map(node => node.id))).get(shotKey(shot))
  return pick && authorShotNodes(tx, [pick]).has(pick.nodeId) ? pick.nodeId : undefined
}

/** The frame storyboards offer each shot and role: the first panel with a picture holds the place, and offers it if marked as a frame. */
export function frameOffers(nodes: readonly NodeView[]): Map<string, { node: NodeView; panel: PrevizPanel }> {
  const first = new Map<string, { node: NodeView; panel: PrevizPanel }>()
  for (const node of nodes) {
    const content = main(node)?.content
    for (const panel of content?.type === 'previz' ? content.doc.panels : []) {
      if (!panel.image || !panel.shot) continue
      const key = shotKey({ ...panel.shot, role: panel.use === 'frame' && panel.frameRole === 'last' ? 'last' : 'first' })
      if (!first.has(key)) first.set(key, { node, panel })
    }
  }
  return new Map([...first].filter(([, { panel }]) => panel.use === 'frame'))
}

/** Which of these shot nodes hold a picture or clip the author set, or will hold one they are making right now. */
export function authorShotNodes(tx: SpaceTx, nodes: readonly NodeView[]): Set<string> {
  const authors = authorMedia(tx, nodes.filter(picture).map(node => node.nodeId))
  return new Set(nodes.filter(node => authors.has(node.nodeId) || authorWorkPending(tx, main(node)?.slotId ?? '')).map(node => node.nodeId))
}

/**
 * Call before an Agent batch. The check it returns, run afterwards, refuses a batch that moved a shot off the author's picture:
 * another node is linked last, or the storyboards offer another picture, which the author's next batch would take.
 */
export function watchShots(tx: SpaceTx, ops: readonly CanvasOp[]): () => void {
  // Stacking order settles which panel comes first, and which of two links made in one millisecond is newer
  if (!ops.some(op => op.op === 'previz.set' || ('shot' in op && op.shot !== undefined) || (op.op === 'node.layout' && op.z !== undefined))) return () => {}
  const read = () => {
    const nodes = readNodes(tx, tx.select({ id: s.nodes.id }).from(s.nodes).where(and(isNull(s.nodes.deletedAt), or(isNotNull(s.nodes.shot), eq(s.nodes.kind, 'previz')))).all().map(node => node.id))
    return { picks: shotPicks(nodes), offers: frameOffers(nodes) }
  }
  const before = read()
  return () => {
    const after = read()
    const moved = [...before.picks].filter(([key, node]) => {
      const was = before.offers.get(key)?.panel.image, offered = after.offers.get(key)?.panel.image
      const sameOffer = offered === was || (offered && offered === picture(node))
      // Batches never read the previz role: the newest blockout wins there, whoever made it
      return node.shot!.role !== 'previz' && (after.picks.get(key)?.nodeId !== node.nodeId || !sameOffer)
    }).map(([, node]) => node)
    // The picture as it was before the batch: one an Agent only now puts into an empty node was not the author's
    const authors = authorShotNodes(tx, moved)
    const lost = moved.find(node => authors.has(node.nodeId))
    if (lost) refuse('canvas.shot_protected', { nodeId: lost.nodeId, shotId: lost.shot!.shotId }, 'The author set the picture for this shot, so you cannot change which node is linked to it or which picture the storyboards offer it.', 'To offer another picture, add it to that node as a new version, or leave the new node or panel unlinked and tell the author.')
  }
}
