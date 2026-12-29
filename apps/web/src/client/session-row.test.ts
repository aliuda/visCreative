import type { WorkItemView } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { SlimWorkCard } from '../../../../packages/workbench/ui/src/work/SlimWorkCard'

const at = Date.UTC(2026, 11, 29, 9)
const base: WorkItemView = {
  workItemId: 'work', spaceId: 'space', parentId: null, childIds: [], title: 'Snow opening', brief: 'First brief line', status: 'in_progress', pinned: false, reviewBy: 'user', workDir: '/work',
  createdBy: { kind: 'user' }, revision: 1, activationSeq: null, waitingSlotSince: null, pendingFeedback: false, reviewReportId: null, activity: 'idle', sessions: [],
  unreadCount: 0, unresolvedCount: 0, waitingOn: null, todayGenerations: 0, changeCount: 0, lastChangeSeq: null, statusChangedAt: at, createdAt: at, archivedAt: null,
}
const session = (agentKind: WorkItemView['sessions'][number]['agentKind']) => ({
  sessionId: agentKind, agentKind, title: agentKind, archived: false, activeTurnId: null, doing: null, lastActivityAt: at, silentSince: null, agentConfig: { model: null, effort: null, serviceTier: null },
})
const row = (patch: Partial<WorkItemView> = {}) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale() {},
  children: createElement(SlimWorkCard, { item: { ...base, ...patch }, now: at + 3 * 60_000, onSelect() {} }) }))

it('shows a resting two-line session row with its ring, age and status, without a preview line', () => {
  const html = row()
  expect(html).toContain('aria-label="Snow opening, In progress"')
  expect(html).toContain('>3m ago</time>')
  expect(html).toContain('<svg width="14"')
  expect(html).toMatch(/vis-unit-line[^>]*><span[^>]*>In progress<\/span><\/div>/)
  expect(html).not.toMatch(/vis-work-activity|vis-unit-preview|Idle/)
})

it('keeps the colored dot for work that runs or waits, and puts its activity on the second line', () => {
  const html = row({ activity: 'waiting', waitingOn: { messageId: 'message', kind: 'question', excerpt: 'Version A or B?' } })
  expect(html).toContain('vis-work-activity is-waiting')
  expect(html).toMatch(/vis-unit-line[^>]*><span[^>]*>[^<]*Version A or B\?/)
  expect(html).not.toContain('vis-unit-preview')
})

it('shows review status and Agent overflow on the second line while keeping the age on the first line', () => {
  const html = row({ status: 'in_review', sessions: (['codex', 'claude', 'deepseek', 'agy', 'minimax', 'codebuddy'] as const).map(session) })
  expect(html).toContain('>3m ago</time>')
  expect(html.match(/vis-agent-icon/g)).toHaveLength(2)
  expect(html).toMatch(/vis-unit-line[^>]*>.*>\+4 · In review<\/span>/)
  expect(html).not.toContain('vis-unit-preview')
})
