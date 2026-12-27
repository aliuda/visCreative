import { ORGANIZE_LIMITS, type NodeView, type OrganizeFacts, type PipelinePlan } from '@vis/protocol'
import { indexFrameMembers, innermostFrameId, type FrameBounds } from './frames'
import { byId, pipelineGraph, type PipelineGraph } from './pipeline-graph'
import { firstFree, union } from './pipeline-pack'
import { pipelineZones } from './pipeline-zones'

function fixedGeometry(nodes: NodeView[], graph: PipelineGraph) {
  const frames = nodes.filter(n => n.kind === 'frame').map(n => ({ ...n, id: n.nodeId }))
  const tree = indexFrameMembers(nodes)
  // A loose card with a stale geometric parent would acquire it on Undo. Pin it too.
  const loose = nodes.filter(n => n.kind !== 'frame' && !n.frameId && n.purpose !== 'working'
    && !innermostFrameId({ ...n, id: n.nodeId }, frames))
  const eligible = new Set(loose.map(n => n.nodeId))
  const obstacles: FrameBounds[] = []
  const included = new Set<string>()
  const roots = []
  for (const frame of frames) {
    if (frame.frameId) continue
    const members = [frame, ...tree.descendants(frame.nodeId)]
    const bounds = union(members)
    let links = 0
    for (const node of members) {
      included.add(node.nodeId)
      for (const target of graph.typed.get(node.nodeId) ?? []) if (eligible.has(target)) links++
    }
    obstacles.push(bounds)
    if (links) roots.push({ frame, links, bounds })
  }
  const untouched = nodes.filter(n => !eligible.has(n.nodeId))
  // Orphans and cycles have no root. Every persisted member still blocks placement.
  for (const node of untouched) if (!included.has(node.nodeId)) obstacles.push(node)
  obstacles.sort((a, b) => a.y - b.y)
  const anchor = roots.sort((a, b) => b.links - a.links || b.frame.w * b.frame.h - a.frame.w * a.frame.h || byId(a.frame, b.frame))[0]
  const pinnedFrames = frames.map(({ nodeId, frameId }) => ({
    nodeId, frameId: frameId ?? null, memberCount: tree.children.get(nodeId)?.length ?? 0,
  }))
  return { frames, anchor, obstacles, pinnedFrames, loose, untouched: untouched.map(n => n.nodeId) }
}

export function planPipelineOrganize(input: { nodes: NodeView[], facts: OrganizeFacts }): PipelinePlan {
  if (input.facts.version !== 1 || input.facts.truncated) throw new Error('Pipeline layout needs complete Library facts')
  const nodes = [...input.nodes].sort(byId)
  const graph = pipelineGraph(nodes, input.facts)
  const { loose, frames, obstacles, anchor, pinnedFrames, untouched } = fixedGeometry(nodes, graph)
  const { zones, unclassifiedMediaNodeIds, inferredNodeIds } = pipelineZones(loose, graph)
  const plan: PipelinePlan = {
    ops: [], groups: [], removedFrames: [], untouched, zones: [], bounds: null, pinnedFrames,
    unclassifiedMediaNodeIds, inferredNodeIds, brokenRefs: graph.brokenRefs,
  }
  if (!loose.length) return plan

  function place(left: number, top: number) {
    let x = left
    let assetBottom = top
    let right = left
    return zones.map(({ key, block }) => {
      const asset = key === 'characters' || key === 'props_scenes' || key === 'other_assets'
      if (!asset) x = right
      const rect = { x, y: asset ? assetBottom : top, w: block.w, h: block.h }
      rect.y = firstFree(rect, obstacles)
      if (asset) assetBottom = rect.y + rect.h + 160
      right = Math.max(right, x + block.w + 240)
      if (!asset) x = right
      return { key, block, rect }
    })
  }

  const original = union(loose)
  let placed = place(Math.round(original.x), Math.round(original.y))
  if (anchor) {
    // Measure from the first feasible origin, not the pre-scan y which can change on the second pass.
    const origin = union(placed.map(zone => zone.rect))
    const x = Math.round(anchor.frame.x)
    const y = Math.round(anchor.bounds.y + anchor.bounds.h + 160)
    if (Math.hypot(x - origin.x, y - origin.y) <= 4800) placed = place(x, y)
  }
  const remaining = new Set(loose.map(n => n.nodeId))
  for (const { key, block, rect } of placed) {
    const nodeIds: string[] = []
    for (const { node, x: dx, y: dy } of block.cards) {
      const { nodeId } = node
      const x = rect.x + dx
      const y = rect.y + dy
      if (!remaining.delete(nodeId) || innermostFrameId({ ...node, id: nodeId, x, y }, frames)) {
        throw new Error('Invalid pipeline placement')
      }
      nodeIds.push(nodeId)
      if (node.x !== x || node.y !== y) plan.ops.push({ op: 'node.layout', nodeId, x, y })
    }
    plan.zones.push({ key, rect, frameId: null, nodeIds, rows: block.rows.filter(row => row.nodeIds.length) })
  }
  if (remaining.size) throw new Error('Incomplete pipeline placement')
  plan.bounds = union(plan.zones.map(zone => zone.rect))
  if (plan.ops.length > ORGANIZE_LIMITS.nodes) plan.tooLarge = { count: plan.ops.length, limit: ORGANIZE_LIMITS.nodes }
  return plan
}

/** A deterministic stale-review check, independent of unrelated project events and JSON property insertion order. */
export function computeOrganizeReviewToken(nodes: NodeView[], facts: OrganizeFacts, plan: PipelinePlan) {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  function include(value: unknown) {
    const data = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)
    for (let i = 0; i < data.length; i++) {
      a = Math.imul(a ^ data.charCodeAt(i), 2654435761)
      b = Math.imul(b ^ data.charCodeAt(i), 1597334677)
    }
  }
  for (const node of [...nodes].sort(byId)) include(node)
  include(facts)
  include(plan)
  return 'pipeline-v1-' + (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}
