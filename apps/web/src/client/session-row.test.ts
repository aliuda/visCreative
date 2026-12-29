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
const row = (patch: Partial<WorkItemView> = {}, parentTitle?: string, locale: 'en' | 'zh-CN' = 'en') => renderToStaticMarkup(createElement(LocaleProvider, { locale, setLocale() {},
  children: createElement(SlimWorkCard, { item: { ...base, ...patch }, parentTitle, now: at + 3 * 60_000, onSelect() {} }) }))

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

const said = (from: 'agent' | 'user', excerpt = 'The second shot is ready', activeTurnId: string | null = null) => ({ sessions: [{ ...session('codex'), activeTurnId, lastMessage: { from, excerpt } }] })
const question = { messageId: 'message', kind: 'question' as const, excerpt: 'Version A or B?' }
const lines = (html: string) => [...html.matchAll(/<div class="(vis-work-card-heading|vis-work-parent|vis-unit-line|vis-unit-preview)"/g)].map(match => match[1])

it('ends with the last words, and says when they are the author’s', () => {
  const html = row(said('agent'))
  expect(lines(html)).toEqual(['vis-work-card-heading', 'vis-unit-line', 'vis-unit-preview'])
  expect(html).toContain('<div class="vis-unit-preview" title="The second shot is ready">The second shot is ready</div>')
  expect(row(said('user'))).toContain('>You: The second shot is ready</div>')
  expect(row(said('user', '换成黄昏'), undefined, 'zh-CN')).toContain('>你：换成黄昏</div>')
  expect(lines(row({ sessions: [session('codex')] }))).toEqual(['vis-work-card-heading', 'vis-unit-line'])
})

it('keeps the words below what happens now, in three lines at most', () => {
  const running = row(said('agent', undefined, 'turn'))
  expect(lines(running)).toEqual(['vis-work-card-heading', 'vis-unit-line', 'vis-unit-preview'])
  expect(running).toContain('Working…')
  expect(lines(row(said('agent'), 'Parent'))).toEqual(['vis-work-card-heading', 'vis-work-parent', 'vis-unit-line'])
  // The second line already asks this
  expect(lines(row({ waitingOn: question, ...said('agent', question.excerpt) }))).toEqual(['vis-work-card-heading', 'vis-unit-line'])
})

it('does not change the name of the row, and escapes the words', () => {
  const html = row({ waitingOn: question, ...said('agent', '<img src=x onerror=alert(1)>') })
  expect(html).toContain('aria-label="Snow opening, In progress, Waiting for reply · Version A or B?"')
  expect(html).not.toContain('<img')
  expect(html).not.toContain('role="status"')
})
