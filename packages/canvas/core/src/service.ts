import { type CanvasDeliveryPort, type DeliveryOutcome, VisError } from '@vis/domain'
import type { CanvasOp, MethodParams, MethodResult } from '@vis/protocol'
import { runIdempotent, type SpaceDb, type SpaceTx } from '@vis/storage'
import { type Actor, applyOps } from './apply'
import { agentOperations, changeHistory, revertOperation } from './undo'
import { applyDelegateEdit, type Delegate, type DelegateEditInput } from './delegate'
import { deliverOutput, releasePlaceholders, reservePlaceholder } from './delivery'
import { readNodes, readSlotHistory, readSnapshotNodes } from './views'
import { planOrganize } from '@vis/canvas-layout'
import { applyOrganize } from './organize'

export type HistoryCaller = { userId?: string | undefined }

export interface CanvasService extends Required<CanvasDeliveryPort<SpaceTx>> {
  organize(params: MethodParams<'canvas.organize'>): MethodResult<'canvas.organize'>
  /** caller.userId comes from the host's authenticated user (collaboration contract); local single-author projects omit it. */
  undo(params: MethodParams<'canvas.undo'>, caller?: HistoryCaller): MethodResult<'canvas.undo'>
  redo(params: MethodParams<'canvas.redo'>, caller?: HistoryCaller): MethodResult<'canvas.redo'>
  /** C019 §7.3: caller is the reverting editor; a revert lands on that editor's Undo stack. */
  revertOperation(params: MethodParams<'canvas.revertOperation'>, caller?: HistoryCaller): MethodResult<'canvas.revertOperation'>
  agentOperations(params: MethodParams<'canvas.agentOperations'>): MethodResult<'canvas.agentOperations'>
  /**
   * C019 §7.2: a hosted delegate write. requestId must already be namespaced by the host (sha256 of ['mcp', grantId, requestId]),
   * so it can never replay or collide with a person's request.
   */
  applyDelegate(delegate: Delegate, input: DelegateEditInput, opts?: { maxEditNodes?: number }): MethodResult<'canvas.apply'>
  /**
   * Gateway checks and stamps run inside the write transaction after idempotency replay, for new requests only.
   * Returning ops replaces the request's ops; replay still uses the original request fingerprint.
   */
  apply(actor: Actor, params: MethodParams<'canvas.apply'>, prepare?: (tx: SpaceTx) => CanvasOp[] | void): MethodResult<'canvas.apply'>
  /** `snapshot: 'turn'` requires the calling turn's input snapshot */
  get(params: MethodParams<'canvas.get'>, ctx?: { inputSnapshotId: string | null }): MethodResult<'canvas.get'>
  history(params: MethodParams<'slot.history'>): MethodResult<'slot.history'>
}

export function createCanvasService(deps: { db: SpaceDb; now?: () => number; onChanged?: (tx: SpaceTx) => void }): CanvasService {
  const { db } = deps
  const now = deps.now ?? Date.now
  return {
    organize(params) {
      return runIdempotent(db, { requestId: params.requestId, method: 'canvas.organize', params }, tx => {
        const plan = planOrganize({ ...params, nodes: readNodes(tx) })
        const result = applyOrganize(tx, params, plan, now())
        deps.onChanged?.(tx)
        return result
      }, now)
    },
    undo(params, caller) {
      return runIdempotent(db, { requestId: params.requestId, method: 'canvas.undo', params }, tx => { const result = changeHistory(tx, 'undo', params.requestId, now(), caller?.userId ?? null); deps.onChanged?.(tx); return result }, now)
    },
    redo(params, caller) {
      return runIdempotent(db, { requestId: params.requestId, method: 'canvas.redo', params }, tx => { const result = changeHistory(tx, 'redo', params.requestId, now(), caller?.userId ?? null); deps.onChanged?.(tx); return result }, now)
    },
    revertOperation(params, caller) {
      return runIdempotent(db, { requestId: params.requestId, method: 'canvas.revertOperation', params }, tx => { const result = revertOperation(tx, params, now(), caller?.userId ?? null); deps.onChanged?.(tx); return result }, now)
    },
    agentOperations(params) {
      return db.transaction(tx => agentOperations(tx, params))
    },
    applyDelegate(delegate, input, opts) {
      // A method name of its own: even a colliding ID could never replay a person's canvas.apply result
      return runIdempotent(db, { requestId: input.requestId, method: 'cloud.canvas_edit', params: { grantId: delegate.grantId, description: input.description, ops: input.ops } }, tx => {
        const result = applyDelegateEdit(tx, delegate, input, now(), opts)
        deps.onChanged?.(tx)
        return result
      }, now)
    },
    apply(actor, params, prepare) {
      return runIdempotent(db, { requestId: params.requestId, method: 'canvas.apply', params }, tx => {
        const ops = prepare?.(tx)
        const result = applyOps(tx, actor, ops ? { ...params, ops } : params, now())
        deps.onChanged?.(tx)
        return result
      }, now)
    },
    get(params, ctx) {
      if (params.snapshot !== 'turn') return { nodes: db.transaction(tx => readNodes(tx, params.nodeIds)) }
      if (ctx === undefined) throw VisError.of('forbidden', 'canvas.turn_snapshot_required', {}, 'Turn snapshots can only be read within an Agent turn')
      // The snapshot is empty when the turn references no assets
      if (ctx.inputSnapshotId === null) return { nodes: [] }
      const snapshotId = ctx.inputSnapshotId
      return { nodes: db.transaction(tx => readSnapshotNodes(tx, snapshotId, params.nodeIds)) }
    },
    history(params) {
      return db.transaction(tx => readSlotHistory(tx, params))
    },
    deliverOutput(tx, input): DeliveryOutcome {
      return deliverOutput(tx, input, now())
    },
    reservePlaceholder(tx, input) {
      reservePlaceholder(tx, input, now())
    },
    releasePlaceholders(tx, input) {
      releasePlaceholders(tx, input, now())
    },
  }
}
