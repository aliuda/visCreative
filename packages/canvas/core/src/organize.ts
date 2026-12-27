import { computeOrganizeReviewToken, organizeChangedCount, organizePlanDigest, planPipelineOrganize, type OrganizePlan } from '@vis/canvas-layout'
import { readOrganizeFacts } from '@vis/library-core'
import { VisError } from '@vis/domain'
import { ORGANIZE_LIMITS, type MethodParams, type MethodResult, type NodeView } from '@vis/protocol'
import { currentSeq, type SpaceTx } from '@vis/storage'
import { readNodes } from './views'
import { applyOps } from './apply'
import type { SpaceRole } from './roles'

export function previewPipeline(tx: SpaceTx, nodes = readNodes(tx)): MethodResult<'canvas.organize.preview'> {
  const facts = readOrganizeFacts(tx, nodes)
  const plan = planPipelineOrganize({ nodes, facts })
  const { zones, pinnedFrames, unclassifiedMediaNodeIds, inferredNodeIds, brokenRefs } = plan
  return { plan, facts, zones, pinnedFrames, unclassifiedMediaNodeIds, inferredNodeIds, brokenRefs,
    planDigest: organizePlanDigest(plan), reviewToken: computeOrganizeReviewToken(nodes, facts, plan),
    snapshotVersion: 1, eventSeq: currentSeq(tx) }
}

export function reviewedPipeline(tx: SpaceTx, nodes: NodeView[], params: Extract<MethodParams<'canvas.organize'>, { mode: 'pipeline' }>) {
  const { plan, planDigest, reviewToken } = previewPipeline(tx, nodes)
  if (params.reviewToken !== reviewToken || params.planDigest !== planDigest) {
    throw VisError.of('revision_conflict', 'canvas.organize_plan_changed', {}, 'The canvas or its settings changed after the preview')
  }
  const byId = new Map(nodes.map(node => [node.nodeId, node]))
  for (const op of plan.ops) {
    const node = byId.get(op.nodeId)
    if (op.op !== 'node.layout' || !node || node.kind === 'frame' || node.frameId || node.purpose === 'working'
      || 'w' in op || 'h' in op || 'z' in op) throw new Error('Unsafe pipeline operation')
  }
  if (plan.ops.length > ORGANIZE_LIMITS.nodes) throw VisError.of('invalid_params', 'canvas.organize_too_large',
    { count: plan.ops.length, limit: ORGANIZE_LIMITS.nodes }, 'The organize plan exceeds the node limit')
  return plan
}

export function assertOrganizePlan(plan: OrganizePlan): void {
  if (plan.insufficientSelection || !plan.ops.length) throw VisError.of('invalid_params', 'canvas.organize_nothing', {}, 'There is nothing to organize')
  if (plan.tooLarge) throw VisError.of('invalid_params', 'canvas.organize_too_large', plan.tooLarge, 'The organize plan exceeds the node limit')
}

/** Both direct Organize and accepted proposals are author writes with the same preview and undo guarantees. */
export function applyOrganize(tx: SpaceTx, role: SpaceRole, params: Pick<MethodParams<'canvas.organize'>, 'requestId' | 'description' | 'planDigest'>, plan: OrganizePlan, at: number) {
  assertOrganizePlan(plan)
  if (organizePlanDigest(plan) !== params.planDigest) throw VisError.of('revision_conflict', 'canvas.organize_plan_changed', {}, 'The canvas changed after the preview')
  // The planner bounds affected nodes; the public canvas.apply schema still caps untrusted batches at 200 ops.
  const { operationId, idMap, eventSeq } = applyOps(tx, { ...role, actor: { kind: 'user' } }, { requestId: params.requestId, description: params.description, ops: plan.ops }, at, { organize: true, pipeline: !!plan.zones })
  return { operationId, idMap, eventSeq, changed: organizeChangedCount(plan) }
}
