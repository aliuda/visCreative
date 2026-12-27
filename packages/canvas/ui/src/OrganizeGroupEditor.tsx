import { ORGANIZE_LIMITS, type NodeView } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import { controlMessages, messages } from './messages'
import type { EditableOrganizeGroup } from './organize-proposal'

export function OrganizeGroupEditor({ groups, nodes, disabled, onChange }: {
  groups: readonly EditableOrganizeGroup[]
  nodes: readonly NodeView[]
  disabled: boolean
  onChange(next: EditableOrganizeGroup[]): void
}) {
  const m = useMessages(messages)
  const cm = useMessages(controlMessages)
  const format = useFormat()
  const [defaultOpen] = useState(() => groups.length <= 4)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [addTarget, setAddTarget] = useState<Record<string, string>>({})
  const artifacts = nodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working')
  const byId = new Map(artifacts.map(node => [node.nodeId, node]))
  const assigned = new Set(groups.flatMap(group => group.nodeIds.filter(id => byId.has(id))))
  const unassigned = artifacts.filter(node => !assigned.has(node.nodeId))
  const unassignedIds = new Set(unassigned.map(node => node.nodeId))

  const labelOf = (nodeId: string) => {
    const node = byId.get(nodeId)
    if (!node) return nodeId
    return node.title?.trim() || `${cm.previewNodeKind(node.kind)} · ${node.nodeId.slice(-6)}`
  }
  const update = (next: EditableOrganizeGroup[]) => onChange(next)
  const rename = (id: string, title: string) => update(groups.map(group => group.id === id ? { ...group, title } : group))
  const moveGroup = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= groups.length) return
    const next = [...groups]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item!)
    update(next)
  }
  const removeGroup = (id: string) => update(groups.filter(group => group.id !== id))
  const addGroup = () => {
    if (groups.length >= ORGANIZE_LIMITS.groups) return
    const nextIndex = groups.length + 1
    let suffix = nextIndex
    let id = `group-${suffix}`
    while (groups.some(group => group.id === id)) id = `group-${++suffix}`
    update([...groups, { id, title: m.organizeNewGroupName(format.number(nextIndex)), nodeIds: [] }])
    setExpanded(prev => ({ ...prev, [id]: true }))
  }
  const moveMember = (groupId: string, nodeId: string, delta: -1 | 1) => {
    update(groups.map(group => {
      if (group.id !== groupId) return group
      const index = group.nodeIds.indexOf(nodeId)
      const target = index + delta
      if (index < 0 || target < 0 || target >= group.nodeIds.length) return group
      const ids = [...group.nodeIds]
      const [item] = ids.splice(index, 1)
      ids.splice(target, 0, item!)
      return { ...group, nodeIds: ids }
    }))
  }
  const transferMember = (fromGroupId: string, nodeId: string, toGroupId: string) => {
    if (fromGroupId === toGroupId) return
    update(groups.map(group => {
      if (group.id === fromGroupId) return { ...group, nodeIds: group.nodeIds.filter(id => id !== nodeId) }
      if (group.id === toGroupId) return { ...group, nodeIds: [...group.nodeIds.filter(id => id !== nodeId), nodeId] }
      return group
    }))
  }
  const removeMember = (groupId: string, nodeId: string) => {
    update(groups.map(group => group.id === groupId ? { ...group, nodeIds: group.nodeIds.filter(id => id !== nodeId) } : group))
  }
  const addOutsideNode = (groupId: string) => {
    const selectedTarget = addTarget[groupId]
    const picked = (selectedTarget && unassignedIds.has(selectedTarget) ? selectedTarget : unassigned[0]?.nodeId)
    if (!picked || !unassignedIds.has(picked)) return
    update(groups.map(group => group.id === groupId ? { ...group, nodeIds: [...group.nodeIds, picked] } : group))
    setAddTarget(prev => ({ ...prev, [groupId]: '' }))
  }

  return <section className="vis-organize-group-editor" aria-label={m.organizeGroupsEditor}>
    <div className="vis-organize-group-editor-head">
      <span>{m.organizeGroupsHint}</span>
      <button type="button" disabled={disabled || groups.length >= ORGANIZE_LIMITS.groups} onClick={addGroup}>{m.organizeAddGroup}</button>
    </div>
    <ul className="vis-organize-group-list">
      {groups.map((group, index) => {
        const liveIds = group.nodeIds.filter(id => byId.has(id))
        const isOpen = expanded[group.id] ?? defaultOpen
        const titleMissing = liveIds.length > 0 && !group.title.trim()
        const currentAdd = addTarget[group.id] && unassignedIds.has(addTarget[group.id]!) ? addTarget[group.id]! : (unassigned[0]?.nodeId ?? '')
        return <li key={group.id} className="vis-organize-group-item">
          <div className="vis-organize-group-row">
            <input type="text" maxLength={ORGANIZE_LIMITS.groupTitle} disabled={disabled} value={group.title}
              aria-label={m.organizeGroupTitle(format.number(index + 1))}
              aria-invalid={titleMissing || undefined}
              placeholder={m.organizeGroupTitlePlaceholder}
              onChange={event => rename(group.id, event.target.value)} />
            <span className="vis-organize-group-count">{m.organizeGroupMembers(format.number(liveIds.length))}</span>
            <button type="button" className="vis-organize-icon-btn" disabled={disabled || index === 0} aria-label={m.organizeMoveGroupUp(group.title || format.number(index + 1))} onClick={() => moveGroup(index, -1)}>↑</button>
            <button type="button" className="vis-organize-icon-btn" disabled={disabled || index === groups.length - 1} aria-label={m.organizeMoveGroupDown(group.title || format.number(index + 1))} onClick={() => moveGroup(index, 1)}>↓</button>
            <button type="button" disabled={disabled} aria-expanded={isOpen} onClick={() => setExpanded(prev => ({ ...prev, [group.id]: !isOpen }))}>{isOpen ? m.organizeHideMembers : m.organizeEditMembers}</button>
            <button type="button" disabled={disabled || groups.length <= 1} aria-label={m.organizeRemoveGroup(group.title || format.number(index + 1))} onClick={() => removeGroup(group.id)}>{m.organizeRemoveGroupAction}</button>
          </div>
          {titleMissing ? <p className="vis-organize-group-error" role="alert">{m.organizeGroupTitleRequired}</p> : null}
          {isOpen ? <div className="vis-organize-member-box">
            {liveIds.length ? <ul className="vis-organize-member-list">
              {liveIds.map((nodeId, memberIndex) => {
                const node = byId.get(nodeId)!
                const name = labelOf(nodeId)
                return <li key={nodeId} className="vis-organize-member-row">
                  <span className={`vis-organize-kind-dot is-${node.kind}`} aria-hidden="true" />
                  <span className="vis-organize-member-name" title={name}>{name}</span>
                  <small className="vis-organize-member-kind">{cm.previewNodeKind(node.kind)}</small>
                  {groups.length > 1 ? <select aria-label={m.organizeMoveNodeToGroup(name)} disabled={disabled} value={group.id}
                    onChange={event => transferMember(group.id, nodeId, event.target.value)}>
                    {groups.map((target, targetIndex) => <option key={target.id} value={target.id}>{target.title.trim() || m.organizeNewGroupName(format.number(targetIndex + 1))}</option>)}
                  </select> : null}
                  <button type="button" className="vis-organize-icon-btn" disabled={disabled || memberIndex === 0} aria-label={m.organizeMoveNodeUp(name)} onClick={() => moveMember(group.id, nodeId, -1)}>↑</button>
                  <button type="button" className="vis-organize-icon-btn" disabled={disabled || memberIndex === liveIds.length - 1} aria-label={m.organizeMoveNodeDown(name)} onClick={() => moveMember(group.id, nodeId, 1)}>↓</button>
                  <button type="button" className="vis-organize-icon-btn" disabled={disabled} aria-label={m.organizeRemoveNodeFromGroup(name)} onClick={() => removeMember(group.id, nodeId)}>×</button>
                </li>
              })}
            </ul> : <p className="vis-organize-member-empty">{m.organizeGroupEmpty}</p>}
            {unassigned.length ? <div className="vis-organize-add-member">
              <select aria-label={m.organizePickOutsideNode(group.title || format.number(index + 1))} disabled={disabled}
                value={currentAdd}
                onChange={event => setAddTarget(prev => ({ ...prev, [group.id]: event.target.value }))}>
                {unassigned.map(node => <option key={node.nodeId} value={node.nodeId}>{labelOf(node.nodeId)} ({cm.previewNodeKind(node.kind)})</option>)}
              </select>
              <button type="button" disabled={disabled} onClick={() => addOutsideNode(group.id)}>{m.organizeAddNodeToGroup}</button>
            </div> : null}
          </div> : null}
        </li>
      })}
    </ul>
  </section>
}
