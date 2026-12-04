import type { ReactElement, ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { CloudAccountPanel, CloudProjectList, TeamInbox } from './CloudWorkspace'
import type { CloudConnection, CloudConnectionState } from './cloud-connection'
import { formatter } from '@vis/ui-kit'

const hooks = vi.hoisted(() => ({ locale: 'en' as 'en' | 'zh-CN', filter: 'open' }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: () => [hooks.filter, (value: string) => { hooks.filter = value }],
  useEffect: () => {},
}))
vi.mock('@vis/ui-kit', async original => ({
  ...await original<typeof import('@vis/ui-kit')>(),
  useMessages: (dictionary: Record<string, unknown>) => dictionary[hooks.locale],
  useFormat: () => formatter(hooks.locale),
  useLocale: () => ({ locale: hooks.locale, setLocale() {} }),
}))
beforeEach(() => { hooks.locale = 'en'; hooks.filter = 'open' })
/** Flattens a rendered tree; function components are rendered in place, the way React would. */
function elements(value: ReactNode): ReactElement<any>[] {
  if (Array.isArray(value)) return value.flatMap(elements)
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const element = value as ReactElement<any>
  if (typeof element.type === 'function') return elements((element.type as (props: unknown) => ReactNode)(element.props))
  return [element, ...elements(element.props.children)]
}
const text = (element: ReactElement<any>): string => typeof element.props.children === 'string' ? element.props.children : ''
function fixture(configured = true, signedIn = true) {
  const state: CloudConnectionState = {
    status: { configured, signedIn, ...(signedIn ? { user: { id: 'author', name: 'Author' } } : {}) },
    busy: false, failed: false,
    projects: [{ id: 'project', name: 'Film', teamId: 'team', teamName: 'Studio', role: 'editor' }],
    inbox: {
      items: [
        { id: 'review', projectId: 'project', projectName: 'Film', kind: 'review.requested', title: 'Review the cut', createdAt: 1, read: false, done: false },
        { id: 'mention', projectId: 'project', projectName: 'Film', kind: 'comment.mention', title: 'Mention', createdAt: 2, read: false, done: false },
      ], unreadCount: 2, mutedProjectIds: ['project'],
    },
  }
  const connection = {
    getSnapshot: () => state, subscribe: () => () => {},
    signIn: vi.fn(), signOut: vi.fn(), openProject: vi.fn(async () => ({ opened: true })), openVerification: vi.fn(),
    cancelSignIn: vi.fn(), markRead: vi.fn(async () => {}), openListingReview: vi.fn(), setDone: vi.fn(), markAllRead: vi.fn(), setProjectMuted: vi.fn(),
  } as unknown as CloudConnection
  return { connection, state }
}
it.each(['en', 'zh-CN'] as const)('renders zero account, cloud project or Team UI when unconfigured (%s)', locale => {
  hooks.locale = locale
  const { connection } = fixture(false, false)
  expect(CloudAccountPanel({ connection })).toBeNull()
  expect(CloudProjectList({ connection })).toBeNull()
  expect(TeamInbox({ connection })).toBeNull()
})
it.each([
  ['en', 'Editor', ['Owner', 'Admin', 'Editor', 'Reviewer', 'Viewer']],
  ['zh-CN', '编辑者', ['所有者', '管理员', '编辑者', '审阅者', '查看者']],
] as const)('renders account, team identity, a localized role, the visible unread count and review controls (%s)', (locale, role, roles) => {
  hooks.locale = locale
  const { connection, state } = fixture()
  const account = elements(CloudAccountPanel({ connection }))
  account.find(item => item.type === 'button')!.props.onClick()
  expect(connection.signOut).toHaveBeenCalled()
  const projects = elements(CloudProjectList({ connection }))
  const project = projects.find(item => item.type === 'button')!
  expect(project.props['aria-label']).toContain('Studio')
  expect(project.props['aria-label']).toContain(role)
  expect(project.props['aria-label']).not.toContain('editor')
  expect(projects.some(item => item.type === 'small' && (item.props.children as unknown[]).includes(role))).toBe(true)
  project.props.onClick()
  expect(connection.openProject).toHaveBeenCalledWith('project')
  // Every role the cloud sends reads as a word in the author's language, never as the raw value.
  for (const [index, name] of (['owner', 'admin', 'editor', 'reviewer', 'viewer'] as const).entries()) {
    state.projects = [{ ...state.projects[0]!, role: name }]
    expect(elements(CloudProjectList({ connection })).find(item => item.type === 'button')!.props['aria-label']).toContain(roles[index])
  }
  const inbox = elements(TeamInbox({ connection }))
  expect(inbox.filter(item => item.type === 'article').map(item => item.props['aria-label'])).toEqual(['Review the cut'])
  // The host still counts the muted mention (2); the badge counts only what the list shows.
  expect(inbox.find(item => item.type === 'span' && String(item.props.className).startsWith('vis-team-count'))!.props.children).toBe('1')
  const read = locale === 'en' ? 'Mark read' : '标为已读'
  inbox.find(item => item.type === 'button' && item.props.children === read)!.props.onClick()
  expect(connection.markRead).toHaveBeenCalledWith('review')
})
it('keeps the Team open/done filter independent and allows review completion and unmuting', () => {
  const { connection, state } = fixture()
  const open = elements(TeamInbox({ connection }))
  const buttons = open.filter(item => item.type === 'button')
  buttons.find(item => item.props.children === 'Unmute project')!.props.onClick()
  expect(connection.setProjectMuted).toHaveBeenCalledWith('project', false)
  buttons.find(item => item.props.children === 'Mark done')!.props.onClick()
  expect(connection.setDone).toHaveBeenCalledWith('review', true)
  const tabs = buttons.filter(item => item.props.role === 'tab')
  expect(tabs.map(item => [item.props.children, item.props['aria-selected']])).toEqual([['Open', true], ['Done', false]])
  state.inbox.items[0]!.done = true
  tabs.find(item => item.props.children === 'Done')!.props.onClick()
  const done = elements(TeamInbox({ connection }))
  done.find(item => item.type === 'button' && item.props.children === 'Move back')!.props.onClick()
  expect(connection.setDone).toHaveBeenCalledWith('review', false)
})
it('opens the cloud project a notification belongs to and marks it read', async () => {
  const { connection } = fixture()
  const title = elements(TeamInbox({ connection })).find(item => item.type === 'button' && item.props.children === 'Review the cut')!
  title.props.onClick()
  await vi.waitFor(() => expect(connection.openProject).toHaveBeenCalledWith('project'))
  expect(connection.markRead).toHaveBeenCalledWith('review')
})
it.each(['en', 'zh-CN'] as const)('renders the configured sign-in flow, a prominent code, verification and denial (%s)', locale => {
  hooks.locale = locale
  const { connection, state } = fixture(true, false)
  const signIn = elements(CloudAccountPanel({ connection })).find(item => item.type === 'button')!
  signIn.props.onClick()
  expect(connection.signIn).toHaveBeenCalled()
  state.signIn = { userCode: 'ABCD-EFGH', verificationUri: 'https://example.com/verify', expiresAt: 60000, intervalMs: 1000 }
  const pending = elements(CloudAccountPanel({ connection }))
  expect(pending.find(item => item.type === 'output')!.props.children).toBe('ABCD-EFGH')
  const buttons = pending.filter(item => item.type === 'button')
  const verify = buttons.find(item => item.props.children === (locale === 'en' ? 'Verify in browser' : '在浏览器中验证'))!
  expect(verify.props.className).toBe('is-primary')
  verify.props.onClick()
  expect(connection.openVerification).toHaveBeenCalled()
  buttons.find(item => item.props.children === (locale === 'en' ? 'Cancel sign-in' : '取消登录'))!.props.onClick()
  expect(connection.cancelSignIn).toHaveBeenCalled()
  const link = pending.find(item => item.type === 'a')!
  expect(link.props.children).toBe(state.signIn.verificationUri)
  expect(link.props.rel).toBe('noopener noreferrer')
  expect(pending.some(item => text(item) === (locale === 'en' ? 'Or open in browser:' : '或在浏览器中打开：'))).toBe(true)
  // Anything that is not an http(s) URI stays plain text, never a link.
  state.signIn = { ...state.signIn, verificationUri: 'javascript:alert(1)' }
  expect(elements(CloudAccountPanel({ connection })).some(item => item.type === 'a')).toBe(false)
  state.signIn = undefined
  state.pollStatus = 'denied'
  expect(elements(CloudAccountPanel({ connection })).some(item => item.props.role === 'status')).toBe(true)
})

it.each([
  ['en', 'Team invitation', 'Archive notice'],
  ['zh-CN', '团队邀请', '归档通知'],
] as const)('localizes team notifications without a project, archives rather than completes them, and omits their mute action (%s)', (locale, label, archive) => {
  hooks.locale = locale
  const { connection, state } = fixture()
  state.inbox.items = [{ id: 'invitation', kind: 'team.invitation', teamName: 'Studio', createdAt: 1, read: false, done: false }]
  state.inbox.mutedProjectIds = []
  const inbox = elements(TeamInbox({ connection }))
  expect(inbox.find(item => item.type === 'article')?.props['aria-label']).toBe(label)
  inbox.find(item => item.type === 'button' && item.props.children === archive)!.props.onClick()
  expect(connection.setDone).toHaveBeenCalledWith('invitation', true)
  expect(inbox.filter(item => item.type === 'button' && /[Mm]ute|静音/.test(String(item.props.children)))).toHaveLength(0)
})

it.each([
  ['en', 'Unmute', 'No visible notifications (some projects are muted)'],
  ['zh-CN', '取消静音', '暂无可显示的通知（部分项目已静音）'],
] as const)('shows muted projects, unmute controls and an honest empty state without any visible notification (%s)', (locale, unmute, empty) => {
  hooks.locale = locale
  const { connection, state } = fixture()
  // Only a muted, unread mention: the badge must not say 1 above an empty list.
  state.inbox.items = [state.inbox.items[1]!]
  state.inbox.mutedProjectIds.push('other-project')
  const inbox = elements(TeamInbox({ connection }))
  const buttons = inbox.filter(item => item.type === 'button' && item.props.children === unmute)
  expect(buttons).toHaveLength(2)
  expect(inbox.some(item => item.type === 'span' && item.props.children === 'Film')).toBe(true)
  expect(inbox.find(item => item.type === 'span' && String(item.props.className).startsWith('vis-team-count'))!.props.children).toBe('0')
  expect(inbox.some(item => item.type === 'p' && item.props.children === empty)).toBe(true)
  buttons[1]!.props.onClick()
  expect(connection.setProjectMuted).toHaveBeenCalledWith('other-project', false)
})

it.each(['en', 'zh-CN'] as const)('shows a localized credential warning and disables retries during an action (%s)', locale => {
  hooks.locale = locale
  const { connection, state } = fixture()
  state.status.warning = 'cloud.credentials_unavailable'
  state.failed = true
  state.busy = true
  const account = elements(CloudAccountPanel({ connection }))
  expect(account.some(item => item.props.role === 'status' && String(item.props.children).includes(locale === 'en' ? 'Credential Manager' : '凭据管理器'))).toBe(true)
  const retry = locale === 'en' ? 'Retry' : '重试'
  expect(elements(TeamInbox({ connection })).find(item => item.type === 'button' && item.props.children === retry)?.props.disabled).toBe(true)
})
it.each([
  ['en', 'New submission pending review', 'Your submission was rejected', 'Storyboard', 'Reason: '],
  ['zh-CN', '有新版本待审核', '你提交的版本未通过审核', 'Storyboard', '原因：'],
] as const)('renders projectless listing reviews with plain-text reasons and opens their page (%s)', (locale, pending, rejected, name, reason) => {
  hooks.locale = locale
  const { connection, state } = fixture()
  const listingReview = { listingId: 'l', contentHash: 'h', listingKind: 'skill', versionLabel: '1.2.0' }
  const xss = '<img src=x onerror=alert(1)>'
  state.inbox.items.push(
    { id: 'submitted', kind: 'listing.review_submitted', url: 'https://cloud.example.com/admin/review', createdAt: 3, read: false, done: false,
      listingReview: { ...listingReview, name: { zh: '', en: 'Storyboard' }, reviewState: 'pending' } },
    { id: 'decided', kind: 'listing.review_decided', url: 'https://cloud.example.com/account/published', createdAt: 4, read: false, done: false,
      listingReview: { ...listingReview, name: { zh: '', en: 'Storyboard' }, reviewState: 'rejected', reason: xss } },
  )
  const all = elements(TeamInbox({ connection }))
  const row = (title: string) => elements(all.find(item => item.type === 'article' && item.props['aria-label'] === title)!.props.children)
  const decided = row(rejected)
  expect(decided.filter(item => item.type === 'span').map(text)).toEqual(expect.arrayContaining([name, '1.2.0']))
  // The reason is one React text child, so markup in it stays literal.
  const paragraph = decided.find(item => item.type === 'p')!
  expect(paragraph.props.children).toBe(`${reason}${xss}`)
  expect(paragraph.props.dangerouslySetInnerHTML).toBeUndefined()
  expect(row(pending).some(item => item.type === 'p')).toBe(false)
  for (const title of [pending, rejected]) {
    const buttons = row(title).filter(item => item.type === 'button')
    expect(buttons.some(item => item.props['aria-pressed'] !== undefined)).toBe(false)
    expect(buttons.map(item => item.props.children)).toContain(locale === 'en' ? 'Mark done' : '标记完成')
  }
  decided.find(item => item.type === 'button' && item.props.children === rejected)!.props.onClick()
  expect(connection.openListingReview).toHaveBeenCalledWith('decided')
  expect(connection.openProject).not.toHaveBeenCalled()
})
it.each([
  ['en', 'Listing review', 'Review result', 'Your submission was reviewed'],
  ['zh-CN', '上架审核', '审核结果', '你提交的版本已有审核结果'],
] as const)('gives decided listing reviews without metadata a headline distinct from the kind badge (%s)', (locale, submittedKind, decidedKind, headline) => {
  hooks.locale = locale
  const { connection, state } = fixture()
  state.inbox.items.push(
    { id: 'submitted', kind: 'listing.review_submitted', url: 'https://cloud.example.com/admin/review', createdAt: 3, read: false, done: false },
    { id: 'decided', kind: 'listing.review_decided', url: 'https://cloud.example.com/account/published', createdAt: 4, read: false, done: false },
  )
  const all = elements(TeamInbox({ connection }))
  const kinds = all.filter(item => item.type === 'span' && item.props.className === 'vis-team-kind').map(text)
  expect(kinds).toEqual(expect.arrayContaining([submittedKind, decidedKind]))
  const row = all.find(item => item.type === 'article' && item.props['aria-label'] === headline)
  expect(row).toBeDefined()
  expect(elements(row!.props.children).find(item => item.type === 'button' && item.props.className === 'vis-team-item-title')?.props.children).toBe(headline)
})
