import { agentLabel, useAgents } from '../agents'
import { useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { workMessages } from '../messages'
import { AgentIcon } from '../AgentIcon'
import type { WorkItemView, WorkStatus } from '@vis/protocol'
import { useEffect, useRef } from 'react'
import { statusLabels, sessionDoing, workFailureText } from './model'
import { lastActivityAt, rowPreview } from './sessionPanelModel'
import { WorkStatusMark } from './WorkStatusMark'
import type { WorkCardAction } from './WorkCard'
import { WorkCardMenu, type WorkCardMenuHandle } from './WorkCardMenu'
import './work.css'

export type SlimWorkCardProps = {
  item: WorkItemView
  selected?: boolean
  parentTitle?: string | undefined
  queuePosition?: number | undefined
  grabbed?: boolean | undefined
  /** The list's clock, so its rows age together */
  now?: number | undefined
  parentTargets?: readonly WorkItemView[] | undefined
  onSelect: (item: WorkItemView) => void
  onAction?: ((item: WorkItemView, action: WorkCardAction) => void) | undefined
  onMove?: ((item: WorkItemView, status: WorkStatus) => void) | undefined
  onReparent?: ((item: WorkItemView, parentId: string | null) => void) | undefined
}

export function SlimWorkCard(p: SlimWorkCardProps) {
  const { item } = p
  const { locale } = useLocale()
  const agents = useAgents()
  const t = useMessages(workMessages)
  const format = useFormat()
  const statuses = statusLabels(locale)
  const menu = useRef<WorkCardMenuHandle>(null)
  const card = useRef<HTMLElement>(null)
  useEffect(() => {
    if (p.selected) card.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [p.selected])
  const queued = item.waitingSlotSince !== null
  const waiting = item.waitingOn ? t.waitingReplyExcerpt(item.waitingOn.excerpt) : queued ? t.queuePosition(p.queuePosition === undefined ? '…' : format.number(p.queuePosition)) : ''
  const unreported = item.failure?.reason === 'turn_unreported'
  const activity = (unreported ? t.unreportedWarning : item.failure ? workFailureText(item.failure, locale) : '') || waiting || item.sessions.filter(session => !session.archived && session.activeTurnId).map(session => `${agentLabel(agents, session.agentKind)} ${sessionDoing(session.doing, locale) || t.working}`).join(' · ')
  // Three lines at most: a row that also names its parent has no room for the last words
  const last = p.parentTitle ? null : rowPreview(item)
  const preview = last?.from === 'user' ? t.previewFromYou(last.excerpt) : last?.excerpt
  const at = lastActivityAt(item)
  const kinds = [...new Set(item.sessions.map(session => session.agentKind))]
  return <article ref={card} role="listitem" tabIndex={0} aria-grabbed={p.grabbed} className={`vis-work-card vis-slim-card${p.selected ? ' is-selected' : ''}`} aria-label={t.cardLabel(item.title, statuses[item.status], waiting)} onClick={() => p.onSelect(item)} onKeyDown={event => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); p.onSelect(item) }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const bounds = event.currentTarget.getBoundingClientRect()
      menu.current?.open(bounds.right - 210, bounds.top + 28, event.currentTarget)
    }
  }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); menu.current?.openFromContextMenu(event, card.current) }}>
    <div className="vis-work-card-heading">
      <WorkStatusMark item={item} />
      <span className="vis-work-card-title" title={item.title}>{item.title}</span>
      {item.unreadCount > 0 ? <span className="vis-work-unread" aria-label={t.unread(format.number(item.unreadCount))}>{format.number(item.unreadCount)}</span> : null}
      <span className="vis-slim-end">
        <span className="vis-slim-meta">
          <time dateTime={new Date(at).toISOString()} title={format.dateTime(at)}>{format.shortRelativeTime(at, p.now)}</time>
        </span>
        <WorkCardMenu ref={menu} item={item} onAction={p.onAction} onMove={p.onMove} onReparent={p.onReparent} parentTargets={p.parentTargets} />
      </span>
    </div>
    {p.parentTitle ? <div className="vis-work-parent">↳ {p.parentTitle}</div> : null}
    <div className="vis-unit-line">
      {kinds.slice(0, 2).map(kind => <AgentIcon key={kind} kind={kind} />)}
      {/* What it is doing says more than its status; at rest the status stands here in words */}
      <span className={unreported ? 'vis-work-silent' : undefined} title={activity || kinds.map(kind => agentLabel(agents, kind)).join(', ') || undefined} role={unreported ? 'status' : undefined}>
        {activity || [kinds.length > 2 ? `+${format.number(kinds.length - 2)}` : kinds.map(kind => agentLabel(agents, kind)).join(', '), statuses[item.status]].filter(Boolean).join(' · ')}
      </span>
    </div>
    {preview ? <div className="vis-unit-preview" title={preview}>{preview}</div> : null}
  </article>
}
