import { ORGANIZE_LIMITS, type CanvasOp, type NodeView, type OrganizeColumns, type OrganizeFacts, type OrganizeGroupSpec, type OrganizeMode, type PipelinePlan } from '@vis/protocol'
import { planPipelineOrganize } from './pipeline'
import { readingOrder } from './reading-order'
import { FRAME_MIN_SIZE, indexFrameMembers, innermostFrameId, NODE_GAP, growFrames, FRAME_PADDING as PADDING, FRAME_HEADER as HEADER } from './frames'
export { readingOrder } from './reading-order'
export { planPipelineOrganize, computeOrganizeReviewToken } from './pipeline'
export * from './frames'

type Rect = { x: number, y: number, w: number, h: number }
export type OrganizePlan = Partial<Omit<PipelinePlan, 'ops' | 'groups' | 'removedFrames' | 'untouched' | 'tooLarge'>> & {
  ops: CanvasOp[]
  groups: (Rect & { title: string; frameId: string | null; nodeIds: string[] })[]
  removedFrames: { nodeId: string; title: string }[]
  untouched: string[]
  insufficientSelection?: true
  tooLarge?: { count: number; limit: number } | undefined
}
export type OrganizeInput = {
  nodes: NodeView[]
  mode: OrganizeMode
  facts?: OrganizeFacts
  nodeIds?: string[] | undefined
  groups?: OrganizeGroupSpec[] | undefined
  columns?: OrganizeColumns | undefined
  removeEmptyFrames: boolean
  titles: { uncategorized: string; untitledScript: string }
}

// Unified widths would stretch media; scale their height with the width instead. Clamp like fitNodeToAsset.
export const fittedHeight = (node: NodeView, width: number) => node.kind === 'image' || node.kind === 'video'
  ? Math.max(80, Math.min(4 * width, Math.round(node.h * width / node.w)))
  : node.h
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w + NODE_GAP && b.x < a.x + a.w + NODE_GAP
  && a.y < b.y + b.h + NODE_GAP && b.y < a.y + a.h + NODE_GAP

/** Sort by name within strongly connected components, keeping upstream components first outside cycles. */
function categoryOrder(categories: string[], dependencies: Map<string, Set<string>>) {
  const indices = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const active = new Set<string>()
  const ordered: string[] = []
  let index = 0
  const visit = (category: string) => {
    indices.set(category, index)
    low.set(category, index++)
    stack.push(category)
    active.add(category)
    for (const source of [...dependencies.get(category)!].sort(compare)) {
      if (!indices.has(source)) {
        visit(source)
        low.set(category, Math.min(low.get(category)!, low.get(source)!))
      } else if (active.has(source)) low.set(category, Math.min(low.get(category)!, indices.get(source)!))
    }
    if (low.get(category) !== indices.get(category)) return
    const component: string[] = []
    let member: string
    do {
      member = stack.pop()!
      active.delete(member)
      component.push(member)
    } while (member !== category)
    ordered.push(...component.sort(compare))
  }
  for (const category of categories.sort(compare)) if (!indices.has(category)) visit(category)
  return ordered
}

const media = (node: NodeView) => node.kind === 'image' || node.kind === 'video'
function sizes(members: NodeView[]) {
  const width = Math.ceil(Math.max(320, ...members.filter(media).map(node => node.w)))
  return members.map(node => ({ w: media(node) ? width : node.w, h: fittedHeight(node, width) }))
}

function offsets(values: number[]) {
  let next = 0
  return values.map(value => {
    const offset = next
    next = next + value + NODE_GAP
    return offset
  })
}

function grid(members: NodeView[], columns: number) {
  const dimensions = sizes(members)
  const widths = Array.from({ length: columns }, (_, column) => Math.max(0, ...dimensions.filter((_, index) => index % columns === column).map(size => size.w)))
  const heights = Array.from({ length: Math.ceil(members.length / columns) }, (_, row) => Math.max(...dimensions.slice(row * columns, (row + 1) * columns).map(size => size.h)))
  const xs = offsets(widths)
  const ys = offsets(heights)
  return {
    columns,
    w: widths.reduce((sum, value) => sum + value, 0) + (columns - 1) * NODE_GAP,
    h: heights.reduce((sum, value) => sum + value, 0) + (heights.length - 1) * NODE_GAP,
    cells: dimensions.map((size, index) => ({ ...size, x: xs[index % columns]!, y: ys[Math.floor(index / columns)]! })),
  }
}

export function organizeGrid(members: NodeView[], columns: OrganizeColumns = 'auto') {
  if (columns !== 'auto') return grid(members, Math.min(columns, members.length))
  let best = grid(members, 1)
  const distance = (box: Rect | { w: number; h: number }) => Math.abs(Math.log(box.w / box.h) - Math.log(4 / 3))
  for (let count = 2; count <= Math.min(ORGANIZE_LIMITS.columns, members.length); count++) {
    const candidate = grid(members, count)
    if (distance(candidate) < distance(best) - 1e-12) best = candidate
  }
  return best
}

export function organizeChangedCount(plan: OrganizePlan) {
  return new Set(plan.ops.map(op => op.op === 'frame.create' ? op.tempId : 'nodeId' in op ? op.nodeId : '')).size
}

function bounded(plan: OrganizePlan): OrganizePlan {
  const count = organizeChangedCount(plan)
  return count > ORGANIZE_LIMITS.nodes ? { ...plan, tooLarge: { count, limit: ORGANIZE_LIMITS.nodes } } : plan
}

/** Canonical tuples keep the digest independent of object insertion order in either runtime. */
export function organizePlanDigest(plan: OrganizePlan) {
  const serialized = JSON.stringify(plan.ops.map(op => {
    switch (op.op) {
      case 'frame.create': return [op.op, op.tempId, op.title, op.x, op.y, op.w, op.h]
      case 'node.layout': return [op.op, op.nodeId, op.x ?? null, op.y ?? null, op.w ?? null, op.h ?? null, op.z ?? null]
      case 'node.delete': return [op.op, op.nodeId]
      default: throw new Error('Unexpected organize operation')
    }
  }))
  let hash = 0x811c9dc5
  for (let index = 0; index < serialized.length; index++) hash = Math.imul(hash ^ serialized.charCodeAt(index), 0x01000193)
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

export function planOrganize(input: OrganizeInput): OrganizePlan {
  if (input.mode === 'pipeline') {
    if (!input.facts) throw new Error('Pipeline layout needs complete Library facts')
    return planPipelineOrganize({ nodes: input.nodes, facts: input.facts })
  }
  if (input.mode === 'inPlace') return bounded(inPlace(input))
  return bounded(partitions(input))
}

function scriptGrid(members: NodeView[], script: NodeView) {
  const content = script.slots.find(slot => slot.slotKey === 'main')?.content
  const shots = content?.type === 'script' ? content.doc.shots.map(shot => shot.id) : []
  const memberShots = new Map<string, Map<string, number[]>>()
  const memberRoles = new Set<string>()
  for (const [index, node] of members.entries()) {
    const { shotId, role } = node.shot!
    const row = memberShots.get(shotId) ?? new Map<string, number[]>()
    const indices = row.get(role) ?? []
    indices.push(index)
    row.set(role, indices)
    memberShots.set(shotId, row)
    memberRoles.add(role)
  }
  const documentedShots = new Set(shots)
  const rows = [...shots.filter(id => memberShots.has(id)), ...[...memberShots.keys()].filter(id => !documentedShots.has(id)).sort(compare)]
  const roles = (['first', 'last', 'video', 'previz'] as const).filter(role => memberRoles.has(role))
  const dimensions = sizes(members)
  const cells = rows.map(shot => roles.map(role => memberShots.get(shot)!.get(role) ?? []))
  const widths = roles.map((_, column) => Math.max(0, ...cells.map(row => {
    const indices = row[column]!
    return indices.reduce((sum, index) => sum + dimensions[index]!.w, 0) + Math.max(0, indices.length - 1) * NODE_GAP
  })))
  const heights = cells.map(row => Math.max(0, ...row.flat().map(index => dimensions[index]!.h)))
  const xs = offsets(widths)
  const ys = offsets(heights)
  const positions = new Map<number, Rect>()
  for (const [row, columns] of cells.entries()) for (const [column, indices] of columns.entries()) {
    let x = xs[column]!
    for (const index of indices) {
      positions.set(index, { x, y: ys[row]!, ...dimensions[index]! })
      x += dimensions[index]!.w + NODE_GAP
    }
  }
  return { w: widths.reduce((sum, value) => sum + value, 0) + Math.max(0, widths.length - 1) * NODE_GAP,
    h: heights.reduce((sum, value) => sum + value, 0) + Math.max(0, heights.length - 1) * NODE_GAP,
    cells: members.map((_, index) => positions.get(index)!) }
}

function packRows(nodes: NodeView[], cells: Rect[], x: number, y: number, obstacles: Rect[], placements: Map<string, Rect>) {
  const rows = new Map<number, number[]>()
  for (const [index, cell] of cells.entries()) {
    const row = rows.get(cell.y) ?? []
    row.push(index)
    rows.set(cell.y, row)
  }
  let bottom = y
  let shift = 0
  for (const [, indices] of [...rows].sort(([a], [b]) => a - b)) {
    const positions = indices.map(index => {
      const cell = cells[index]!
      return { ...cell, x: x + cell.x, y: y + cell.y + shift }
    })
    for (;;) {
      const collisions = obstacles.filter(obstacle => positions.some(position => overlaps(position, obstacle)))
      if (!collisions.length) break
      const nextY = Math.ceil(Math.max(...collisions.map(rect => rect.y + rect.h + NODE_GAP)))
      const delta = nextY - positions[0]!.y
      shift += delta
      for (const position of positions) position.y += delta
    }
    for (const [index, position] of positions.entries()) {
      placements.set(nodes[indices[index]!]!.nodeId, position)
      obstacles.push(position)
      bottom = Math.max(bottom, position.y + position.h)
    }
  }
  return { bottom, shift }
}

function partitions({ nodes, mode, nodeIds, groups: requestedGroups, columns, removeEmptyFrames, titles }: OrganizeInput): OrganizePlan {
  const scripts = new Map(nodes.filter(node => node.kind === 'script').map(node => [node.nodeId, node]))
  const tree = indexFrameMembers(nodes)
  const categoryOf = (node: NodeView) => mode === 'script' ? node.shot!.scriptNodeId : node.category ?? titles.uncategorized
  // These aliases only recognize persisted titles; every emitted title comes from the caller.
  const otherUncategorized = titles.uncategorized === 'Uncategorized' ? '\u672a\u5206\u7c7b' : 'Uncategorized'
  const visible = nodes.filter(node => node.purpose !== 'working')
  const byId = new Map(visible.map(node => [node.nodeId, node]))
  let selected: Set<string> | undefined
  let items: NodeView[]
  let untouched: string[]
  let orderedGroups: { key: string; title: string; members: NodeView[]; script?: NodeView | undefined }[]
  if (mode === 'groups') {
    const seen = new Set<string>()
    orderedGroups = []
    for (const [index, spec] of (requestedGroups ?? []).entries()) {
      const title = spec.title.trim()
      if (!title) continue
      const members: NodeView[] = []
      for (const id of spec.nodeIds) {
        if (seen.has(id)) continue
        const node = byId.get(id)
        if (!node || node.kind === 'frame') continue
        seen.add(id)
        members.push(node)
      }
      if (members.length) orderedGroups.push({ key: `group-${index}`, title, members })
    }
    items = orderedGroups.flatMap(group => group.members)
    // Keep an explicit (possibly empty) scope set so an all-deleted groups proposal never falls back to global scope and deletes unrelated empty frames.
    selected = seen
    untouched = []
  } else {
    selected = nodeIds?.length ? new Set(nodeIds) : undefined
    const candidates = visible.filter(node => node.kind !== 'frame' && (!selected || selected.has(node.nodeId)))
    items = []
    untouched = []
    const byCategory = new Map<string, NodeView[]>()
    for (const node of candidates) {
      if (mode === 'script' && (!node.shot || !scripts.has(node.shot.scriptNodeId))) {
        untouched.push(node.nodeId)
        continue
      }
      items.push(node)
      const category = categoryOf(node)
      const members = byCategory.get(category) ?? []
      members.push(node)
      byCategory.set(category, members)
    }
    untouched.sort(compare)
    const dependencies = new Map([...byCategory.keys()].map(category => [category, new Set<string>()]))
    for (const node of items) {
      for (const id of [...(node.inputs ?? []), ...node.slots.flatMap(slot => slot.source?.inputNodeIds ?? [])]) {
        const source = byId.get(id)
        if (!source || source.kind === 'frame') continue
        if (mode === 'script') continue
        const category = categoryOf(source)
        if (category !== categoryOf(node) && byCategory.has(category)) dependencies.get(categoryOf(node))!.add(category)
      }
    }
    orderedGroups = categoryOrder([...byCategory.keys()], dependencies).map(category => {
      const script = mode === 'script' ? scripts.get(category) : undefined
      return {
        key: category,
        title: script ? script.title || titles.untitledScript : category,
        members: readingOrder(byCategory.get(category)!),
        script,
      }
    })
  }
  const hasOtherUncategorized = mode === 'category' && orderedGroups.some(group => group.key === otherUncategorized)
  const frames = visible.filter(node => node.kind === 'frame').sort((a, b) => compare(a.nodeId, b.nodeId))
  const available = new Map<string, Set<NodeView>>()
  for (const frame of frames) {
    if (!frame.frame) continue
    const matches = available.get(frame.frame.title) ?? new Set()
    matches.add(frame)
    available.set(frame.frame.title, matches)
  }
  const usedIds = new Set(nodes.map(node => node.nodeId))
  let frameIndex = 0
  const newFrameId = () => {
    let frameId: string
    do { frameId = `organize-frame-${frameIndex++}` } while (usedIds.has(frameId))
    usedIds.add(frameId)
    return frameId
  }
  const groups = orderedGroups.map(({ key, title, members, script }) => {
    // After switching languages, reuse the other language's uncategorized frame without claiming a frame assigned to an existing category.
    const matches = available.get(title)
    let frame: NodeView | undefined
    if (matches?.size && (script || mode === 'groups')) for (const member of members) {
      const parent = member.frameId ? byId.get(member.frameId) : undefined
      if (parent && matches.has(parent) && (!frame || compare(parent.nodeId, frame.nodeId) < 0)) frame = parent
    }
    frame ??= matches?.values().next().value
    if (!frame && mode === 'category' && key === titles.uncategorized && !hasOtherUncategorized) {
      frame = available.get(otherUncategorized)?.values().next().value
    }
    if (frame) available.get(frame.frame!.title)!.delete(frame)
    const layout = script ? scriptGrid(members, script) : organizeGrid(members, columns)
    const w = Math.max(frame?.w ?? FRAME_MIN_SIZE.w, layout.w + 2 * PADDING)
    return {
      category: title, members, frame, layout,
      frameId: frame?.nodeId ?? newFrameId(),
      anchored: !!selected && !!frame && tree.descendants(frame.nodeId).some(node => !selected.has(node.nodeId)),
      w,
      h: Math.max(frame?.h ?? FRAME_MIN_SIZE.h, HEADER + layout.h + PADDING),
    }
  })
  const targets = new Set(groups.map(group => group.frameId))
  const itemIds = new Set(items.map(node => node.nodeId))
  const movingTargets = new Set(groups.filter(group => !group.anchored).map(group => group.frameId))
  const removable = new Map<string, boolean>()
  const emptied = (frameId: string, visiting = new Set<string>()): boolean => {
    if (targets.has(frameId) || visiting.has(frameId)) return false
    if (removable.has(frameId)) return removable.get(frameId)!
    const path = new Set([...visiting, frameId])
    const members = tree.descendants(frameId)
    const moved = members.some(node => itemIds.has(node.nodeId) || movingTargets.has(node.nodeId))
    const empty = (!selected || moved) && members.every(node => itemIds.has(node.nodeId)
      || node.kind === 'frame' && node.purpose !== 'working' && (movingTargets.has(node.nodeId) || emptied(node.nodeId, path)))
    removable.set(frameId, empty)
    return empty
  }
  const removedFrames = frames.filter(frame => emptied(frame.nodeId)).map(frame => ({ nodeId: frame.nodeId, title: frame.frame?.title ?? frame.nodeId }))
  const removals: CanvasOp[] = removeEmptyFrames ? removedFrames.map(frame => ({ op: 'node.delete', nodeId: frame.nodeId })) : []
  if (!groups.length) {
    return { ops: removals, groups: [], removedFrames, untouched }
  }

  const movableFrames = new Set(groups.filter(group => !group.anchored).map(group => group.frameId))
  const deleted = new Set(removals.map(op => 'nodeId' in op ? op.nodeId : ''))
  const fixed = visible.filter(node => !deleted.has(node.nodeId) && (node.kind === 'frame' ? !movableFrames.has(node.nodeId) : !itemIds.has(node.nodeId)))
  const origin = {
    x: Math.round(Math.min(...items.map(node => node.x), ...groups.flatMap(group => group.frame ? [group.frame.x] : []))),
    y: Math.round(Math.min(...items.map(node => node.y), ...groups.flatMap(group => group.frame ? [group.frame.y] : []))),
  }
  const placements = new Map<string, Rect>()
  const layouts = new Map<string, Rect>()
  const ancestors = (frame: NodeView) => {
    const ids = new Set<string>()
    let id = frame.frameId
    while (id && !ids.has(id) && id !== frame.nodeId) {
      ids.add(id)
      id = byId.get(id)?.frameId
    }
    return ids
  }
  const pack = (group: typeof groups[number], x: number, y: number, obstacles: Rect[]) => {
    const { bottom } = packRows(group.members, group.layout.cells, x + PADDING, y + HEADER, obstacles, placements)
    layouts.set(group.frameId, { x, y, w: group.w, h: Math.max(group.h, bottom + PADDING - y) })
  }
  // With partial selection, original frames cannot take unselected members along; arrange them in place first, then find space for other partitions.
  // The server reassigns every live node to the innermost frame around its center, hidden working documents included,
  // so a reused frame that grows must not take in anything the run leaves alone. Such a partition gets a new frame of
  // its own instead, and the rest are packed again: a shared ancestor may no longer need to grow.
  const frameRects = nodes.filter(node => node.kind === 'frame').map(node => ({ ...node, id: node.nodeId }))
  const parentBefore = new Map(nodes.map(node => [node.nodeId, innermostFrameId({ ...node, id: node.nodeId }, frameRects)]))
  for (;;) {
    const anchored = groups.filter(group => group.anchored)
    placements.clear()
    layouts.clear()
    for (const group of anchored) {
      const parents = ancestors(group.frame!)
      pack(group, group.frame!.x, group.frame!.y, [
        ...fixed.filter(node => node.nodeId !== group.frameId && !parents.has(node.nodeId)),
        ...[...layouts].filter(([id]) => !parents.has(id)).map(([, rect]) => rect), ...placements.values(),
      ])
    }
    const affectedParents = new Set(anchored.flatMap(group => [...ancestors(group.frame!)]))
    if (affectedParents.size) {
      const membership = new Map(anchored.flatMap(group => group.members.map(node => [node.nodeId, group.frameId] as const)))
      const prospective = visible.map(node => ({ ...node, ...layouts.get(node.nodeId), ...placements.get(node.nodeId), frameId: membership.get(node.nodeId) ?? node.frameId }))
      for (const op of growFrames(prospective)) if (affectedParents.has(op.nodeId)) {
        layouts.set(op.nodeId, { x: op.x!, y: op.y!, w: op.w!, h: op.h! })
      }
    }
    if (!layouts.size) break
    // Frames that move to a new place later are left out: they avoid every visible node there.
    const finalFrames = frameRects.filter(frame => !movableFrames.has(frame.id)).map(frame => ({ ...frame, ...layouts.get(frame.id) }))
    const blamed = new Set<string>()
    for (const node of nodes) {
      if (itemIds.has(node.nodeId) || movableFrames.has(node.nodeId) || layouts.has(node.nodeId)) continue
      const before = parentBefore.get(node.nodeId) ?? null
      const after = innermostFrameId({ ...node, id: node.nodeId }, finalFrames)
      if (after === before) continue
      for (const id of [before, after]) if (id && layouts.has(id)) blamed.add(id)
    }
    const unsafe = anchored.filter(group => blamed.has(group.frameId) || [...ancestors(group.frame!)].some(id => blamed.has(id)))
    if (!unsafe.length) break
    for (const group of unsafe) {
      targets.delete(group.frameId)
      Object.assign(group, { frame: undefined, anchored: false, frameId: newFrameId(),
        w: Math.max(FRAME_MIN_SIZE.w, group.layout.w + 2 * PADDING), h: Math.max(FRAME_MIN_SIZE.h, HEADER + group.layout.h + PADDING) })
      targets.add(group.frameId)
    }
  }
  // In a scoped run hidden working documents stay put, so a new frame keeps clear of their centers.
  const workingCenters: Rect[] = selected ? nodes.filter(node => node.purpose === 'working' && !deleted.has(node.nodeId))
    .map(node => ({ x: node.x + node.w / 2, y: node.y + node.h / 2, w: 0, h: 0 })) : []
  let cursor = origin.x
  for (const group of groups.filter(group => !group.anchored)) {
    const bounds = { x: cursor, y: origin.y, w: group.w, h: group.h }
    const obstacles = [...fixed, ...layouts.values(), ...workingCenters]
    for (;;) {
      const collisions = obstacles.filter(obstacle => overlaps(bounds, obstacle))
      if (!collisions.length) break
      bounds.x = Math.ceil(Math.max(...collisions.map(rect => rect.x + rect.w + NODE_GAP)))
    }
    pack(group, bounds.x, bounds.y, [])
    cursor = bounds.x + bounds.w + NODE_GAP
  }
  const ops: CanvasOp[] = []
  for (const group of groups) {
    const rect = layouts.get(group.frameId)!
    if (!group.frame) ops.push({ op: 'frame.create', tempId: group.frameId, title: group.category, ...rect })
    else if (['x', 'y', 'w', 'h'].some(key => rect[key as keyof Rect] !== group.frame![key as keyof Rect])) {
      ops.push({ op: 'node.layout', nodeId: group.frameId, ...rect })
    }
  }
  for (const node of frames) {
    if (targets.has(node.nodeId)) continue
    const rect = layouts.get(node.nodeId)
    if (rect) ops.push({ op: 'node.layout', nodeId: node.nodeId, ...rect })
  }
  // Place frames first and write node positions last; the server computes frameId from final center points.
  for (const group of groups) for (const node of group.members) {
    const { x, y, w, h } = placements.get(node.nodeId)!
    if (node.x !== x || node.y !== y || node.w !== w || node.h !== h) ops.push({ op: 'node.layout', nodeId: node.nodeId, x, y, w, ...(node.h !== h ? { h } : {}) })
  }
  ops.push(...removals)
  return { ops, removedFrames, untouched, groups: groups.map(group => ({ title: group.category, frameId: group.frameId,
    nodeIds: group.members.map(node => node.nodeId), ...layouts.get(group.frameId)! })) }
}

function inPlace({ nodes, nodeIds, columns }: OrganizeInput): OrganizePlan {
  const selected = new Set(nodeIds)
  const items = nodes.filter(node => selected.has(node.nodeId) && node.kind !== 'frame' && node.purpose !== 'working')
  const plan: OrganizePlan = { ops: [], groups: [], removedFrames: [], untouched: [] }
  if (items.length < 2) return { ...plan, insufficientSelection: true }
  const byId = new Map(nodes.map(node => [node.nodeId, node]))
  const tree = indexFrameMembers(nodes)
  const partitions = new Map<string | null, NodeView[]>()
  for (const node of items) {
    const id = node.frameId ?? null
    const members = partitions.get(id) ?? []
    members.push(node)
    partitions.set(id, members)
  }
  const placements = new Map<string, Rect>()
  const pack = (frameId: string | null, members: NodeView[], fixed: Rect[]) => {
    const ordered = readingOrder(members)
    const layout = organizeGrid(ordered, columns)
    const frame = frameId ? byId.get(frameId) : undefined
    const x = Math.round(Math.max(frame ? frame.x + PADDING : -Infinity, Math.min(...members.map(node => node.x))))
    let y = Math.round(Math.max(frame ? frame.y + HEADER : -Infinity, Math.min(...members.map(node => node.y))))
    if (!frame) {
      const bounds = { x, y, w: layout.w, h: layout.h }
      for (;;) {
        const collisions = fixed.filter(node => overlaps(bounds, node))
        if (!collisions.length) break
        bounds.y = Math.ceil(Math.max(...collisions.map(node => node.y + node.h + NODE_GAP)))
      }
      y = bounds.y
    }
    const obstacles: Rect[] = frame ? tree.descendants(frame.nodeId)
      .filter(node => node.kind === 'frame' || node.purpose === 'working' || !selected.has(node.nodeId)) : []
    const { shift } = packRows(ordered, layout.cells, x, y, obstacles, placements)
    plan.groups.push({ title: frame?.frame?.title ?? '', frameId, nodeIds: ordered.map(node => node.nodeId), x, y, w: layout.w, h: layout.h + shift })
  }
  const frames = nodes.filter(node => node.kind === 'frame').map(node => ({ ...node, id: node.nodeId }))
  const stale = new Set<string>()
  const protectedFrames = new Set<string>()
  const ancestors = (id: string | null | undefined) => {
    const chain = new Set<string>()
    while (id && !chain.has(id)) {
      chain.add(id)
      id = byId.get(id)?.frameId
    }
    return chain
  }
  for (const node of nodes) {
    const parent = innermostFrameId({ ...node, id: node.nodeId }, frames)
    if (parent !== (node.frameId ?? null)) {
      stale.add(node.nodeId)
      for (const id of ancestors(node.frameId)) stale.add(id)
      for (const id of ancestors(parent)) stale.add(id)
    }
    if (node.purpose === 'working') {
      if (node.kind === 'frame') protectedFrames.add(node.nodeId)
      for (const id of ancestors(node.frameId)) protectedFrames.add(id)
    }
  }
  const chains = new Map<string, Set<string>>()
  const open = partitions.get(null) ?? []
  const openIds = new Set(open.map(node => node.nodeId))
  if (open.some(node => stale.has(node.nodeId))) {
    plan.untouched.push(...openIds)
    openIds.clear()
  }
  for (const frameId of [...partitions.keys()].filter(id => id !== null).sort(compare)) {
    const members = partitions.get(frameId)!
    const chain = ancestors(frameId)
    if ([...chain].some(id => stale.has(id) || byId.get(id)?.kind !== 'frame')) {
      plan.untouched.push(...members.map(node => node.nodeId))
      continue
    }
    chains.set(frameId, chain)
    pack(frameId, members, [])
  }

  // A frame resize recomputes every live parent, even for distant bystanders. Reproject after
  // dropping unsafe partitions because a shared ancestor may no longer need to grow.
  let projected = nodes
  while (plan.groups.length) {
    const affected = new Set([...chains.values()].flatMap(chain => [...chain]))
    const prospective = nodes.map(node => ({ ...node, ...placements.get(node.nodeId) }))
    const growth = growFrames(prospective).filter(op => affected.has(op.nodeId))
    const bounds = new Map(growth.map(op => [op.nodeId, { x: op.x!, y: op.y!, w: op.w!, h: op.h! }]))
    const finalFrames = frames.map(frame => ({ ...frame, ...bounds.get(frame.id) }))
    projected = prospective.map(node => ({ ...node, ...bounds.get(node.nodeId) }))
    const blocked = new Set<string>()
    for (const id of bounds.keys()) if (stale.size || protectedFrames.has(id)) blocked.add(id)
    for (const node of projected) {
      // Open members pack last against the final frame and child rectangles.
      if (openIds.has(node.nodeId) || stale.has(node.nodeId)) continue
      const parent = innermostFrameId({ ...node, id: node.nodeId }, finalFrames)
      if (parent === (node.frameId ?? null)) continue
      if (placements.has(node.nodeId) && node.frameId) blocked.add(node.frameId)
      if (bounds.has(node.nodeId)) blocked.add(node.nodeId)
      if (parent && bounds.has(parent)) blocked.add(parent)
      if (node.frameId && bounds.has(node.frameId)) blocked.add(node.frameId)
    }
    if (!blocked.size) {
      plan.ops.push(...growth)
      for (const group of plan.groups) {
        const { x, y, w, h } = bounds.get(group.frameId!) ?? byId.get(group.frameId!)!
        Object.assign(group, { x, y, w, h })
      }
      break
    }
    plan.groups = plan.groups.filter(group => {
      const id = group.frameId!
      if (![...chains.get(id)!].some(parent => blocked.has(parent))) return true
      chains.delete(id)
      plan.untouched.push(...group.nodeIds)
      for (const member of group.nodeIds) placements.delete(member)
      return false
    })
    projected = nodes
  }
  if (openIds.size) pack(null, open, projected.filter(node => !openIds.has(node.nodeId)))
  plan.untouched.sort(compare)
  for (const group of plan.groups) for (const id of group.nodeIds) {
    const node = byId.get(id)!
    const rect = placements.get(id)!
    if (node.x !== rect.x || node.y !== rect.y || node.w !== rect.w || node.h !== rect.h) plan.ops.push({ op: 'node.layout', nodeId: id, ...rect })
  }
  return plan
}
