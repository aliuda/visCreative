import { ORGANIZE_LIMITS, type NodeView, type OrganizeColumns, type OrganizeGroupSpec, type OrganizeMode, type OrganizeProposal } from '@vis/protocol'

export type OrganizeReview = { proposal: OrganizeProposal; detached: boolean }
export type EditableOrganizeGroup = { id: string; title: string; nodeIds: string[] }

export function sameOrganizeGroups(a?: readonly OrganizeGroupSpec[] | null, b?: readonly OrganizeGroupSpec[] | null): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((group, index) => {
    const other = right[index]!
    return group.title === other.title && group.nodeIds.length === other.nodeIds.length
      && group.nodeIds.every((id, memberIndex) => id === other.nodeIds[memberIndex])
  })
}

/** Only a change of layout strategy or columns requires a separate author layout. */
export function editOrganizeReview(
  review: OrganizeReview | null,
  mode: OrganizeMode,
  columns: OrganizeColumns,
): OrganizeReview | null {
  if (!review || review.detached) return review
  if (review.proposal.mode === mode && review.proposal.columns === columns) return review
  return { ...review, detached: true }
}

export function editableGroupsFromSpecs(specs: readonly OrganizeGroupSpec[]): EditableOrganizeGroup[] {
  return specs.map((spec, index) => ({ id: `group-${index + 1}`, title: spec.title, nodeIds: [...spec.nodeIds] }))
}

/** Seed editable groups when the author switches to custom-groups mode manually, capped at ORGANIZE_LIMITS.groups. */
export function seedOrganizeGroups(nodes: readonly NodeView[], nodeIds: readonly string[] | undefined, fallbackTitle: string): EditableOrganizeGroup[] {
  const selection = nodeIds?.length ? new Set(nodeIds) : null
  const artifacts = nodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working' && (!selection || selection.has(node.nodeId)))
  if (!artifacts.length) return []
  const byTitle = new Map<string, string[]>()
  const frames = new Map(nodes.filter(node => node.kind === 'frame').map(node => [node.nodeId, node.frame?.title ?? '']))
  const fallback = fallbackTitle.trim().slice(0, ORGANIZE_LIMITS.groupTitle) || 'Uncategorized'
  for (const node of artifacts) {
    const raw = (node.frameId ? frames.get(node.frameId) : '')?.trim() || node.category?.trim() || fallback
    const title = raw.slice(0, ORGANIZE_LIMITS.groupTitle).trim() || fallback
    byTitle.set(title, [...(byTitle.get(title) ?? []), node.nodeId])
  }
  const entries = [...byTitle.entries()]
  if (entries.length > ORGANIZE_LIMITS.groups) {
    const kept = entries.slice(0, ORGANIZE_LIMITS.groups - 1)
    const overflowIds = entries.slice(ORGANIZE_LIMITS.groups - 1).flatMap(([, ids]) => ids)
    const existingFallback = kept.find(([title]) => title === fallback)
    if (existingFallback) existingFallback[1].push(...overflowIds)
    else kept.push([fallback, overflowIds])
    return kept.map(([title, ids], index) => ({ id: `group-${index + 1}`, title, nodeIds: ids }))
  }
  return entries.map(([title, ids], index) => ({ id: `group-${index + 1}`, title, nodeIds: ids }))
}

/** Convert editable groups to valid protocol specs, skipping deleted/non-artifact nodes and empty groups. */
export function sanitizeOrganizeGroups(groups: readonly EditableOrganizeGroup[], nodes: readonly NodeView[]): OrganizeGroupSpec[] {
  const valid = new Set(nodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working').map(node => node.nodeId))
  const seen = new Set<string>()
  const result: OrganizeGroupSpec[] = []
  for (const group of groups) {
    const title = group.title.trim()
    if (!title) continue
    const ids: string[] = []
    for (const id of group.nodeIds) {
      if (!valid.has(id) || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    if (ids.length) result.push({ title, nodeIds: ids })
  }
  return result
}
