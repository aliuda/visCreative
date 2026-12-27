import type { CanvasOp, NodeView } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { controlMessages } from './messages'
import type { OrganizePlan } from '@vis/canvas-layout'

const PREVIEW_SAMPLE_LIMIT = 4

function compactLabel(text: string, maxChars: number) {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text
}

export function OrganizationPreview({ groups, ops, nodes }: {
  groups: OrganizePlan['groups']
  ops: CanvasOp[]
  nodes: NodeView[]
}) {
  const m = useMessages(controlMessages)
  const format = useFormat()
  if (!groups.length) return <p>{m.noOrganizationNodes}</p>
  const left = Math.min(...groups.map(group => group.x)) - 20
  const top = Math.min(...groups.map(group => group.y)) - 20
  const width = Math.max(...groups.map(group => group.x + group.w)) - left + 20
  const height = Math.max(...groups.map(group => group.y + group.h)) - top + 20
  const ids = new Set(groups.flatMap(group => group.nodeIds))
  const byId = new Map(nodes.map(node => [node.nodeId, node]))
  const layouts = new Map(ops.filter(op => op.op === 'node.layout').map(op => [op.nodeId, op]))
  const arranged = nodes.filter(node => ids.has(node.nodeId)).map(node => {
    const layout = layouts.get(node.nodeId)
    return { ...node, x: layout?.x ?? node.x, y: layout?.y ?? node.y, w: layout?.w ?? node.w, h: layout?.h ?? node.h }
  })
  const labelOf = (group: OrganizePlan['groups'][number]) => group.title || m.organizationOpenCanvas
  const nodeLabel = (node: NodeView) => [node.title || node.nodeId, node.category].filter(Boolean).join(' · ')
  const displayName = (node: NodeView) => node.title?.trim() || `${m.previewNodeKind(node.kind)} · ${node.nodeId.slice(-6)}`
  const showInlineLabels = arranged.length <= 48
  const frameFontSize = Math.round(Math.max(18, Math.min(40, width / 55)))
  const nodeFontSize = Math.round(Math.max(14, Math.min(30, width / 70)))
  return <div className="vis-organization-preview" aria-label={m.organizationPreview}>
    <svg viewBox={`${left} ${top} ${width} ${height}`} role="img" aria-label={m.organizationPreviewImage}>
      {groups.map((group, index) => {
        const frameTitle = nodes.find(node => node.nodeId === group.frameId)?.frame?.title ?? group.title
        const maxTitleChars = Math.max(8, Math.floor((group.w - 48) / Math.max(10, frameFontSize * 0.6)))
        return <g key={group.frameId ?? index}>{group.frameId ? <><rect x={group.x} y={group.y} width={group.w} height={group.h} rx={12} className="vis-preview-frame"><title>{frameTitle}</title></rect><text x={group.x + 24} y={group.y + Math.max(32, frameFontSize + 14)} style={{ fontSize: `${frameFontSize}px` }}>{compactLabel(frameTitle, maxTitleChars)}</text></> : null}</g>
      })}
      {arranged.flatMap(node => [...new Set([...(node.inputs ?? []), ...node.slots.flatMap(slot => slot.source?.inputNodeIds ?? [])])].flatMap(id => {
        const source = arranged.find(node => node.nodeId === id)
        return source ? [<line key={`${id}-${node.nodeId}`} x1={source.x + source.w} y1={source.y + source.h / 2} x2={node.x} y2={node.y + node.h / 2} />] : []
      }))}
      {arranged.map(node => <g key={node.nodeId}>
        <rect x={node.x} y={node.y} width={node.w} height={node.h} rx={8} className={`vis-preview-node is-${node.kind}`}><title>{nodeLabel(node)}</title></rect>
        {showInlineLabels && node.w >= 140 && node.h >= 72 ? <text x={node.x + 14} y={node.y + Math.min(34, Math.round(node.h / 2) + 6)} className="vis-preview-node-label" style={{ fontSize: `${nodeFontSize}px` }}>{compactLabel(node.title?.trim() || m.previewNodeKind(node.kind), Math.max(6, Math.floor((node.w - 28) / Math.max(10, nodeFontSize * 0.65))))}</text> : null}
      </g>)}
    </svg>
    <p>{groups.map(group => m.organizationGroupCount(labelOf(group), format.number(group.nodeIds.length))).join(' · ')}</p>
    <ul className="vis-preview-groups" aria-label={m.organizationGroupSummary}>
      {groups.map((group, index) => {
        const members = group.nodeIds.map(id => byId.get(id)).filter((node): node is NodeView => Boolean(node))
        const kinds = new Map<NodeView['kind'], number>()
        for (const member of members) kinds.set(member.kind, (kinds.get(member.kind) ?? 0) + 1)
        const kindSummary = [...kinds.entries()].map(([kind, count]) => m.previewKindCount(m.previewNodeKind(kind), format.number(count))).join(' · ')
        const sample = members.slice(0, PREVIEW_SAMPLE_LIMIT).map(displayName)
        const rest = members.length - sample.length
        return <li key={group.frameId ?? index}>
          <strong>{labelOf(group)}</strong>
          <span> ({format.number(group.nodeIds.length)}{kindSummary ? ` · ${kindSummary}` : ''})</span>
          {sample.length ? <small>{sample.join(', ')}{rest > 0 ? m.previewMoreNodes(format.number(rest)) : ''}</small> : null}
        </li>
      })}
    </ul>
  </div>
}
