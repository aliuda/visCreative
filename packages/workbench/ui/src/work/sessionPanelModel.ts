import type { AgentView, WorkItemView, WorkSessionView } from '@vis/protocol'
import { formatter, messagesFor, type Locale } from '@vis/ui-kit'
import { workMessages } from '../messages'
import { statusLabels } from './model'

import { agentLabel } from '../agents'

// work.list returns ascending creation order; when all are archived, the latest history can still be opened.
export function mainSession(sessions: readonly WorkSessionView[]) {
  return sessions.find(session => !session.archived) ?? sessions.at(-1)
}

export function agentTabLabels(sessions: readonly WorkSessionView[], locale: Locale = 'zh-CN', agents: readonly AgentView[] = []) {
  const counts = new Map<string, number>()
  return sessions.map(session => {
    const count = (counts.get(session.agentKind) ?? 0) + 1
    counts.set(session.agentKind, count)
    return `${agentLabel(agents, session.agentKind)}${count > 1 ? ` ${formatter(locale).number(count)}` : ''}`
  })
}

export function isRunning(item: WorkItemView) {
  return item.sessions.some(session => !session.archived && session.activeTurnId)
}

function rank(item: WorkItemView) {
  return item.waitingOn ? 0 : isRunning(item) ? 1 : item.status === 'in_review' ? 2 : item.waitingSlotSince !== null ? 3 : item.status === 'in_progress' ? 4 : 5
}

/** When something last happened in a work item: a status change or a session's own activity */
export const lastActivityAt = (item: WorkItemView) => Math.max(item.statusChangedAt, ...item.sessions.map(session => session.lastActivityAt ?? 0))

// The question is cut at 80 characters and the preview at 120, and either can end a little earlier on a space or an emoji
const CUT = 78
function sameWords(a: string, b: string) {
  const [short, long] = [a, b].map(text => text.replace(/\s+/g, ' ').trim()).sort((a, b) => a.length - b.length) as [string, string]
  return short === long || short.length >= CUT && long.startsWith(short)
}

/** Last words of the session a click on the row opens, or null when line 2 already shows them. */
export function rowPreview(item: WorkItemView) {
  const message = mainSession(item.sessions)?.lastMessage
  // A failure takes line 2 from an open question, so the question is not in view then
  const shown = item.failure ? item.failure.detail : item.waitingOn?.excerpt
  return !message || message.from === 'agent' && shown && sameWords(shown, message.excerpt) ? null : message
}

export function childPreview(items: readonly WorkItemView[]) {
  return items.filter(item => item.status !== 'done').sort((a, b) => rank(a) - rank(b) || lastActivityAt(b) - lastActivityAt(a)).slice(0, 3)
}

export function shortStatus(item: WorkItemView, queuePosition?: number, locale: Locale = 'zh-CN') {
  const t = messagesFor(workMessages, locale)
  return item.waitingOn ? t.waitingReplyShort : isRunning(item) ? t.running : item.status === 'in_review' ? t.inReview : item.waitingSlotSince !== null ? t.queuePosition(queuePosition === undefined ? '…' : formatter(locale).number(queuePosition)) : statusLabels(locale)[item.status]
}
