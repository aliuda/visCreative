import { Fragment, useEffect, useState } from 'react'
import { isListingReviewKind, parseVerificationUri, type TeamInboxItem } from '@vis/protocol'
import { useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { type CloudConnection, teamInboxVisible, teamUnreadCount, useCloudConnection } from './cloud-connection'
import { cloudMessages } from './cloud-messages'
import './cloud.css'

export function CloudAccountPanel({ connection }: { connection: CloudConnection }) {
  const state = useCloudConnection(connection)
  const m = useMessages(cloudMessages)
  if (!state.status.configured) return null
  const user = state.status.user
  return <section className="vis-cloud-account" aria-label={m.account}>
    {state.status.signedIn && user ? <>
      <span className="vis-cloud-signed-in">{m.signedIn(user.name)}</span>
      <p className="vis-cloud-notice">{m.revokeNotice}</p>
      <button type="button" className="vis-cloud-text-button" disabled={state.busy} onClick={() => { void connection.signOut() }}>{m.signOut}</button>
    </> : state.signIn ? <SignInCode connection={connection} code={state.signIn.userCode} uri={state.signIn.verificationUri} busy={state.busy} /> : <>
      <p className="vis-cloud-notice">{m.windowsNotice}</p>
      <button type="button" disabled={state.busy} onClick={() => { void connection.signIn() }}>{m.signIn}</button>
    </>}
    {state.pollStatus === 'denied' ? <p role="status">{m.denied}</p> : null}
    {state.pollStatus === 'expired' ? <p role="status">{m.expired}</p> : null}
    {state.status.warning === 'cloud.credentials_unavailable' ? <p role="status">{m.credentialsUnavailable}</p> : null}
    {state.failed ? <p role="alert">{m.failed}<button type="button" disabled={state.busy} onClick={() => { void connection.refresh() }}>{m.retry}</button></p> : null}
  </section>
}

/**
 * The device code is the anti-phishing check: the author compares it with the one the website shows, so it gets its
 * own large block. The link only ever points at a parsed http(s) verification URI; anything else stays plain text.
 */
function SignInCode({ connection, code, uri, busy }: { connection: CloudConnection; code: string; uri: string; busy: boolean }) {
  const m = useMessages(cloudMessages)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  const safeUri = parseVerificationUri(uri)
  return <>
    <div className="vis-cloud-code" role="group" aria-label={m.code(code)}>
      <span className="vis-cloud-code-label">{m.codeLabel}</span>
      <div className="vis-cloud-code-row">
        <output className="vis-cloud-code-value">{code}</output>
        <button type="button" className="vis-cloud-copy" aria-label={copied ? m.copied : m.copyCode} onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => setCopied(true), () => {})
        }}>{copied ? m.copied : m.copy}</button>
      </div>
      <span className="vis-cloud-code-hint">{m.codeHint}</span>
    </div>
    <p role="status" className="vis-cloud-pending"><span className="vis-cloud-spinner" aria-hidden="true" />{m.pending}</p>
    <button type="button" className="is-primary" onClick={connection.openVerification}>{m.verify}</button>
    <p className="vis-cloud-uri">
      <span>{m.uriLabel}</span>{' '}
      {safeUri ? <a href={safeUri} target="_blank" rel="noopener noreferrer" onClick={event => { event.preventDefault(); connection.openVerification() }}>{uri}</a> : <span>{uri}</span>}
    </p>
    <button type="button" className="vis-cloud-text-button" disabled={busy} onClick={() => { void connection.cancelSignIn() }}>{m.cancel}</button>
  </>
}

export function CloudProjectList({ connection, activeId, onSelect }: { connection: CloudConnection; activeId?: string | undefined; onSelect?: () => void }) {
  const state = useCloudConnection(connection)
  const m = useMessages(cloudMessages)
  if (!state.status.configured || !state.status.signedIn) return null
  return <section className="vis-cloud-projects" aria-label={m.cloud}>
    <h3 className="vis-project-menu-heading">{m.cloud}</h3>
    <p className="vis-cloud-hint">{m.localOnly}</p>
    {state.projects.length ? state.projects.map(project => <button type="button" key={project.id} role="menuitem" aria-current={project.id === activeId ? 'true' : undefined} disabled={state.busy} onClick={() => { onSelect?.(); void connection.openProject(project.id) }} aria-label={m.project(project.name, project.teamName, m.role(project.role))}>
      <strong>{project.name}</strong><small>{project.teamName} · {m.role(project.role)}</small>
    </button>) : <p className="vis-cloud-empty">{m.noProjects}</p>}
  </section>
}

const ARCHIVE_KINDS: ReadonlySet<TeamInboxItem['kind']> = new Set(['team.invitation', 'team.join_request'])
const CloseIcon = () => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>

/** Dedicated Team view; no local work-item/session identifiers or actions enter this component. */
export function TeamInbox({ connection, onClose }: { connection: CloudConnection; onClose?: () => void }) {
  const state = useCloudConnection(connection)
  const [filter, setFilter] = useState<'open' | 'done'>('open')
  const m = useMessages(cloudMessages)
  const format = useFormat()
  const { locale } = useLocale()
  if (!state.status.configured || !state.status.signedIn) return null
  const labels: Record<TeamInboxItem['kind'], string> = {
    'review.requested': m.review, 'review.answered': m.answer, 'review.completed': m.reviewCompleted,
    'comment.mention': m.mention, 'comment.reply': m.reply, 'team.invitation': m.invitation,
    'team.join_request': m.joinRequest, 'team.role_changed': m.roleChanged,
    'listing.review_submitted': m.listingSubmitted, 'listing.review_decided': m.listingDecided,
  }
  const listingTitle = (item: TeamInboxItem) => {
    if (item.kind === 'listing.review_submitted') return m.listingPending
    const reviewState = item.listingReview?.reviewState
    return reviewState === 'approved' ? m.listingApproved : reviewState === 'rejected' ? m.listingRejected : m.listingReviewed
  }
  // The listing name in the UI language, falling back to the other language when that one is empty.
  const listingName = ({ name }: NonNullable<TeamInboxItem['listingReview']>) => (locale === 'en' ? name.en || name.zh : name.zh || name.en) || undefined
  const muted = state.inbox.mutedProjectIds
  // The badge uses the same visibility rule as the list, so it never counts a notification the list hides.
  const unread = teamUnreadCount(state.inbox)
  const items = state.inbox.items.filter(item => item.done === (filter === 'done') && teamInboxVisible(item, muted))
  const projectName = (id: string) => state.projects.find(project => project.id === id)?.name ?? id
  const now = Date.now()
  const open = async (item: TeamInboxItem) => {
    if (!item.projectId) return
    if (!item.read) await connection.markRead(item.id)
    await connection.openProject(item.projectId)
  }
  return <section className="vis-team-inbox" aria-label={m.team}>
    <header className="vis-team-header">
      <h2>{m.team}</h2>
      <span className={`vis-team-count${unread ? '' : ' is-zero'}`} aria-label={m.unread(format.number(unread))}>{format.number(unread)}</span>
      {onClose ? <button type="button" className="vis-icon-button" aria-label={m.close} title={m.close} onClick={onClose}><CloseIcon /></button> : null}
    </header>
    <div className="vis-team-filters">
      <div className="vis-team-tabs" role="tablist" aria-label={m.filters}>
        {(['open', 'done'] as const).map(tab => <button key={tab} type="button" role="tab" aria-selected={filter === tab} onClick={() => setFilter(tab)}>{tab === 'open' ? m.open : m.done}</button>)}
      </div>
      <button type="button" className="vis-team-text-button" disabled={state.busy || !unread} onClick={() => { void connection.markAllRead() }}>{m.markAllRead}</button>
    </div>
    {muted.length ? <div className="vis-team-muted" role="group" aria-label={m.mutedProjects}>
      <span className="vis-team-muted-label">{m.mutedProjects}</span>
      <ul>{muted.map(id => <li key={id} className="vis-team-chip">
        <span>{projectName(id)}</span>
        <button type="button" aria-label={m.unmuteNamed(projectName(id))} title={m.unmuteShort} disabled={state.busy} onClick={() => { void connection.setProjectMuted(id, false) }}>{m.unmuteShort}</button>
      </li>)}</ul>
    </div> : null}
    {state.failed ? <p role="alert" className="vis-team-error">{m.failed}<button type="button" disabled={state.busy} onClick={() => { void connection.refresh() }}>{m.retry}</button></p> : null}
    {items.length ? <ul className="vis-team-list">{items.map(item => {
      const projectId = item.projectId
      const isMuted = projectId ? muted.includes(projectId) : false
      const listing = isListingReviewKind(item.kind)
      const review = item.listingReview
      const title = listing ? listingTitle(item) : item.title ?? labels[item.kind]
      const where = item.projectName ?? item.teamName
      const context = (listing ? [review && listingName(review), review?.versionLabel] : [where]).filter(Boolean)
      return <li key={item.id}>
        <article className={`vis-team-item${item.read ? '' : ' is-unread'}`} aria-label={title}>
          <div className="vis-team-item-head">
            {item.read ? null : <span className="vis-team-unread-dot" role="img" aria-label={m.unreadItem} />}
            <span className="vis-team-kind">{labels[item.kind]}</span>
          </div>
          {projectId ? <button type="button" className="vis-team-item-title" title={m.openProject(where ?? projectId)} disabled={state.busy} onClick={() => { void open(item) }}>{title}</button>
            : listing ? <button type="button" className="vis-team-item-title" title={m.openSite} disabled={state.busy} onClick={() => connection.openListingReview(item.id)}>{title}</button>
            : <strong className="vis-team-item-title">{title}</strong>}
          {review?.reviewState === 'rejected' && review.reason ? <p className="vis-team-item-reason">{m.reason(review.reason)}</p> : null}
          <div className="vis-team-item-meta">
            {context.map((part, index) => <Fragment key={index}><span>{part}</span><span aria-hidden="true">·</span></Fragment>)}
            <time dateTime={new Date(item.createdAt).toISOString()} title={format.dateTime(item.createdAt)}>{format.relativeTime(Math.min(item.createdAt, now), now)}</time>
          </div>
          <div className="vis-team-item-actions">
            {!item.read ? <button type="button" disabled={state.busy} onClick={() => { void connection.markRead(item.id) }}>{m.markRead}</button> : null}
            <button type="button" disabled={state.busy} onClick={() => { void connection.setDone(item.id, !item.done) }}>{item.done ? m.reopen : ARCHIVE_KINDS.has(item.kind) ? m.archive : m.complete}</button>
            {projectId ? <button type="button" className="vis-team-quiet" disabled={state.busy} aria-pressed={isMuted} onClick={() => { void connection.setProjectMuted(projectId, !isMuted) }}>{isMuted ? m.unmute : m.mute}</button> : null}
          </div>
        </article>
      </li>
    })}</ul> : <p className="vis-team-empty">{filter === 'done' ? m.emptyDone : muted.length ? m.emptyMuted : m.empty}</p>}
  </section>
}
