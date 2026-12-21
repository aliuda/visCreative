// C019 C2a (RFC §6.2 Layer C, §7): the write path of a delegated external agent on a hosted project. The host has already
// authorized the grant and namespaced the request ID; everything here runs inside its write transaction, and any refusal
// throws so the whole batch rolls back. Existing work is never changed: new nodes may be added, and a content slot may
// change only while it is empty and never written, or while this grant owns its current revision (invariant I8).
import { VisError } from '@vis/domain'
import {
  CONTENT_SLOT_KEYS, MCP_CREATE_KINDS, MCP_GRANT_ID_RE, PROMPT_SLOT_KEY, isMediaKind, parseMcpCanvasEdit,
  type CanvasOp, type McpCanvasOp, type McpOpRefusal, type MethodResult, type NodeKind,
} from '@vis/protocol'
import { and, asc, eq, gt, inArray, isNull, lt, spaceSchema as s, sql, type SpaceDb, type SpaceTx } from '@vis/storage'
import { applyOps } from './apply'
import type { SpaceRole } from './roles'
import type { Rect } from './placement'
import type { UndoStep } from './undo'
import { agentLane } from './write'

export const DELEGATE_LIMITS = {
  // Capacity guard on apply work only; correctness never depends on project size
  maxEditNodes: 5000,
  frames: 32,
  inputEdges: 1024,
  historySteps: 500,
} as const

export type Delegate = { userId: string; grantId: string }
export type DelegateEditInput = { requestId: string; description?: string | undefined; ops: McpCanvasOp[] }

const HINT = 'This belongs to a person or to another agent. Suggest the change with comment_create anchored to this node.'

function params(refusal: McpOpRefusal): Record<string, string | number> {
  return Object.fromEntries(Object.entries(refusal).filter(([, value]) => value !== undefined)) as Record<string, string | number>
}
export const opForbidden = (refusal: McpOpRefusal) =>
  VisError.of('forbidden', 'cloud.op_forbidden', params(refusal), `${refusal.op} is not allowed here${refusal.reason ? ` (${refusal.reason})` : ''}. ${HINT}`)
const contentProtected = (rule: 'ownership' | 'effects', ids: { nodeId?: string; slotId?: string }) =>
  VisError.of('forbidden', 'cloud.content_protected', { rule, ...ids }, `The change would touch existing work. ${HINT}`)

type SlotOwnership = {
  slotId: string; nodeId: string; nodeKind: string; slotKey: string; contentType: NodeKind; currentRevision: number
  slotDeleted: boolean; nodeDeleted: boolean; revisionOperationId: string | null; lane: string | null
  // C3b: the node is a timeline export's output, which no delegate may write, the grant that exported it included
  exportOutput: boolean
}

/**
 * I8 for the target slots only: slots ⟕ current slot_revisions ⟕ undo_entries of that revision's operation. A slot is
 * writable when (a) it was never written (revision 0, no revision row) or (b) its current revision's operation is in this
 * grant's lane. A person's write or clear, another grant, a local or imported agent, the system, and a pruned or reverted
 * lane entry all fail closed.
 */
export function slotOwnership(tx: SpaceTx, slotIds: string[]): Map<string, SlotOwnership> {
  if (!slotIds.length) return new Map()
  const rows = tx.select({
    slotId: s.slots.id, nodeId: s.slots.nodeId, nodeKind: s.nodes.kind, slotKey: s.slots.slotKey, contentType: s.slots.contentType,
    currentRevision: s.slots.currentRevision, slotDeletedAt: s.slots.deletedAt, nodeDeletedAt: s.nodes.deletedAt,
    revisionOperationId: s.slotRevisions.operationId, lane: s.undoEntries.actorUserId, exportOf: s.nodes.exportOf,
  }).from(s.slots)
    .innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
    .leftJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
    .leftJoin(s.undoEntries, eq(s.undoEntries.id, s.slotRevisions.operationId))
    .where(inArray(s.slots.id, slotIds)).all()
  return new Map(rows.map(row => [row.slotId, {
    slotId: row.slotId, nodeId: row.nodeId, nodeKind: row.nodeKind, slotKey: row.slotKey, contentType: row.contentType, currentRevision: row.currentRevision,
    slotDeleted: row.slotDeletedAt !== null, nodeDeleted: row.nodeDeletedAt !== null, revisionOperationId: row.revisionOperationId ?? null, lane: row.lane ?? null,
    exportOutput: row.exportOf !== null,
  }]))
}

export function isWritableBy(slot: SlotOwnership, grantId: string): boolean {
  if (slot.exportOutput) return false
  return (slot.currentRevision === 0 && slot.revisionOperationId === null) || slot.lane === agentLane(grantId)
}

/** The rows an operation may never change, read before applyOps: bounded before they are loaded (RFC §6.2 rule 5). */
export type AffectedPlan = { nodeIds: string[]; createdRects: Rect[] }
export type AffectedSnapshot = { nodeIds: string[]; digest: string }

export function captureAffected(tx: SpaceTx, plan: AffectedPlan): AffectedSnapshot {
  const frames = new Set<string>()
  for (const rect of plan.createdRects) {
    const hits = tx.select({ id: s.nodes.id }).from(s.nodes).where(and(eq(s.nodes.kind, 'frame'), isNull(s.nodes.deletedAt),
      lt(s.nodes.x, rect.x + rect.w), gt(sql`${s.nodes.x} + ${s.nodes.w}`, rect.x), lt(s.nodes.y, rect.y + rect.h), gt(sql`${s.nodes.y} + ${s.nodes.h}`, rect.y)))
      .limit(DELEGATE_LIMITS.frames + 1).all()
    for (const hit of hits) frames.add(hit.id)
    if (frames.size > DELEGATE_LIMITS.frames) throw opForbidden({ op: 'node.create', reason: 'crowded_region' })
  }
  const nodeIds = [...new Set([...plan.nodeIds, ...frames])].sort()
  return { nodeIds, digest: affectedDigest(tx, nodeIds) }
}

function affectedDigest(tx: SpaceTx, nodeIds: string[]): string {
  if (!nodeIds.length) return '[]'
  const rows = tx.select({ id: s.nodes.id, x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h, z: s.nodes.z, frameId: s.nodes.frameId, deletedAt: s.nodes.deletedAt })
    .from(s.nodes).where(inArray(s.nodes.id, nodeIds)).orderBy(asc(s.nodes.id)).all()
  // Each captured node's own input list; edges pointing at it belong to their consumers and may grow
  const edges = tx.select({ nodeId: s.nodeInputs.nodeId, ordinal: s.nodeInputs.ordinal, inputNodeId: s.nodeInputs.inputNodeId }).from(s.nodeInputs)
    .where(inArray(s.nodeInputs.nodeId, nodeIds)).orderBy(asc(s.nodeInputs.nodeId), asc(s.nodeInputs.ordinal)).limit(DELEGATE_LIMITS.inputEdges + 1).all()
  if (edges.length > DELEGATE_LIMITS.inputEdges) throw opForbidden({ op: 'canvas_edit', reason: 'too_many_edges' })
  return JSON.stringify([rows, edges])
}

/**
 * The operation's own change record (the history steps applyOps emitted) may touch only nodes it created and slots that
 * passed the ownership rule or belong to a created node. Every applyOps mutation path emits a step (delegate.test.ts).
 */
export function checkChangeRecord(steps: UndoStep[], created: ReadonlySet<string>, allowedSlots: ReadonlySet<string>): void {
  if (steps.length > DELEGATE_LIMITS.historySteps) throw opForbidden({ op: 'canvas_edit', reason: 'too_many_steps' })
  for (const step of steps) {
    if (step.kind === 'slot') {
      if (!allowedSlots.has(step.slotId) && !created.has(step.nodeId)) throw contentProtected('effects', { nodeId: step.nodeId, slotId: step.slotId })
      continue
    }
    const nodeIds = step.kind === 'frameMove' ? [step.nodeId, ...step.positions.map(position => position.nodeId)] : [step.nodeId]
    const touched = nodeIds.find(nodeId => !created.has(nodeId))
    if (touched) throw contentProtected('effects', { nodeId: touched })
  }
}

const TEMP_SLOT = /^(tmp-[A-Za-z0-9_-]{1,32}):main$/

/** The created nodes' rectangles in create order (node IDs differ between runs, tempIds do not). */
function createdRects(tx: SpaceTx, idMap: Record<string, string>): Rect[] {
  const ids = Object.values(idMap)
  if (!ids.length) return []
  const rows = new Map(tx.select({ id: s.nodes.id, x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h }).from(s.nodes).where(inArray(s.nodes.id, ids)).all()
    .map(({ id, x, y, w, h }) => [id, { x, y, w, h }]))
  return ids.map(id => rows.get(id)!)
}

// The host's write transaction; nesting one gives the savepoint a dry run needs
type DelegateTx = SpaceTx & Partial<Pick<SpaceDb, 'transaction'>>

class DryRun extends Error {
  constructor(readonly rects: Rect[]) { super('dry run') }
}

/**
 * Where the creates will actually land: media height follows the asset, and placement may move a node off an occupied
 * spot. Applying once in a savepoint that always rolls back yields those rectangles exactly, so the frames captured
 * before the real apply are the ones its nodes meet, and nothing about the canvas is guessed.
 */
function placedRects(tx: DelegateTx, run: (tx: SpaceTx) => MethodResult<'canvas.apply'>): Rect[] {
  try {
    if (!tx.transaction) throw new Error('A delegate edit requires a SQLite transaction')
    tx.transaction(inner => { throw new DryRun(createdRects(inner, run(inner).idMap)) })
  } catch (error) {
    if (error instanceof DryRun) return error.rects
    throw error
  }
  throw new Error('A dry run must roll back')
}

/**
 * Runs one canvas_edit as the delegate (RFC §6.2 Layer C). Must run inside the host's write transaction, under the
 * host's namespaced request ID; every throw rolls the batch back with no event pumped.
 */
export function applyDelegateEdit(tx: DelegateTx, role: SpaceRole, delegate: Delegate, input: DelegateEditInput, now: number, opts: { maxEditNodes?: number } = {}): MethodResult<'canvas.apply'> {
  if (!MCP_GRANT_ID_RE.test(delegate.grantId)) throw VisError.of('invalid_params', 'canvas.invalid_grant_id', {}, 'grantId is not a grant ID')
  // Layers A and B again: the host may have parsed already, but nothing reaches applyOps unchecked
  const parsed = parseMcpCanvasEdit({ ...(input.description !== undefined ? { description: input.description } : {}), ops: input.ops })
  if (!parsed.ok) throw opForbidden(parsed.refusal)
  const ops = parsed.data.ops

  // 1. Size gate
  const live = tx.select({ count: sql<number>`count(*)` }).from(s.nodes).where(isNull(s.nodes.deletedAt)).get()!.count
  if (live > (opts.maxEditNodes ?? DELEGATE_LIMITS.maxEditNodes)) throw VisError.of('unavailable', 'cloud.capacity', { reason: 'project_too_large' }, 'The project is too large for agent edits')

  const creates = ops.filter((op): op is Extract<McpCanvasOp, { op: 'node.create' }> => op.op === 'node.create')
  const slotOps = ops.filter((op): op is Exclude<McpCanvasOp, { op: 'node.create' }> => op.op !== 'node.create')

  // 2. Alias collision: a tempId never names an existing node, deleted ones included
  const tempIds = creates.map(op => op.tempId)
  const taken = tempIds.length ? tx.select({ id: s.nodes.id }).from(s.nodes).where(inArray(s.nodes.id, tempIds)).get() : undefined
  if (taken) throw opForbidden({ op: 'node.create', field: 'tempId', reason: 'temp_id_taken' })

  // 3. References exist in this project
  const assetIds = [...new Set([...creates.flatMap(op => op.content && 'assetVersionId' in op.content ? [op.content.assetVersionId] : []),
    ...slotOps.flatMap(op => op.op === 'slot.setAsset' ? [op.assetVersionId] : [])])]
  const media = new Map(assetIds.length ? tx.select({ id: s.assetVersions.id, width: s.assetVersions.width, height: s.assetVersions.height }).from(s.assetVersions)
    .where(inArray(s.assetVersions.id, assetIds)).all().map(row => [row.id, row]) : [])
  const missingAsset = assetIds.find(id => !media.has(id))
  if (missingAsset) throw VisError.of('not_found', 'canvas.asset_version_not_found', { assetVersionId: missingAsset }, `Asset version ${missingAsset} does not exist`)
  const inputIds = [...new Set(creates.flatMap(op => (op.inputNodeIds ?? []).filter(id => !tempIds.includes(id))))]
  const liveInputs = new Set(inputIds.length ? tx.select({ id: s.nodes.id }).from(s.nodes).where(and(inArray(s.nodes.id, inputIds), isNull(s.nodes.deletedAt))).all().map(row => row.id) : [])
  const missingInput = inputIds.find(id => !liveInputs.has(id))
  if (missingInput) throw VisError.of('not_found', 'canvas.input_node_not_found', { nodeId: missingInput }, `Input node ${missingInput} does not exist or has been deleted`)

  // 4. Ownership (I8) and content slot keys, loading only the target slots
  // Only a slot of this batch's own create is an alias; a durable ID that merely looks like one is checked like any other
  const isAlias = (slotId: string) => tempIds.includes(TEMP_SLOT.exec(slotId)?.[1] ?? '')
  const targetIds = [...new Set(slotOps.map(op => op.slotId).filter(id => !isAlias(id)))]
  const owned = slotOwnership(tx, targetIds)
  for (const op of slotOps) {
    if (isAlias(op.slotId)) continue
    const slot = owned.get(op.slotId)
    if (!slot || slot.slotDeleted || slot.nodeDeleted) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: op.slotId }, `Slot ${op.slotId} does not exist or has been deleted`)
    // C3b: an export's output belongs to people even though the exporting grant's lane created it, whatever the op
    if (slot.exportOutput) throw contentProtected('ownership', { nodeId: slot.nodeId, slotId: slot.slotId })
    const content = slot.slotKey !== PROMPT_SLOT_KEY && slot.slotKey === CONTENT_SLOT_KEYS[slot.nodeKind as NodeKind]
    const fits = op.op === 'slot.setText' ? slot.contentType === 'text'
      : op.op === 'slot.setAsset' ? isMediaKind(slot.contentType)
      : (MCP_CREATE_KINDS as readonly string[]).includes(slot.contentType)
    if (!content || !fits) throw opForbidden({ op: op.op, field: 'slotId', reason: slot.slotKey === PROMPT_SLOT_KEY ? 'prompt_slot' : 'slot_key' })
    if (!isWritableBy(slot, delegate.grantId)) throw contentProtected('ownership', { nodeId: slot.nodeId, slotId: slot.slotId })
  }

  // 5. Bounded affected set before applying, then the change record and the same rows after
  const canvasOps: CanvasOp[] = ops
  const run = (target: SpaceTx) => applyOps(target, { ...role, actor: { kind: 'agent', delegate } }, { requestId: input.requestId, ...(input.description !== undefined ? { description: input.description } : {}), ops: canvasOps }, now)
  const rects = creates.length ? placedRects(tx, run) : []
  const captured = captureAffected(tx, {
    nodeIds: [...new Set([...[...owned.values()].map(slot => slot.nodeId), ...inputIds])],
    createdRects: rects,
  })
  const result = run(tx)
  // Placement reads only rows this transaction holds, so it repeats; anything else means the capture missed a frame
  if (JSON.stringify(createdRects(tx, result.idMap)) !== JSON.stringify(rects)) throw contentProtected('effects', {})
  const entry = tx.select({ inverse: s.undoEntries.inverse, lane: s.undoEntries.actorUserId }).from(s.undoEntries).where(eq(s.undoEntries.id, result.operationId)).get()
  if (entry?.lane !== agentLane(delegate.grantId)) throw new Error('A delegate write must record its grant lane entry')
  checkChangeRecord((entry.inverse as { steps: UndoStep[] }).steps, new Set(Object.values(result.idMap)), new Set(targetIds))
  if (affectedDigest(tx, captured.nodeIds) !== captured.digest) throw contentProtected('effects', {})
  return result
}
