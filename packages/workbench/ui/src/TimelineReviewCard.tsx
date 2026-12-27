import { useEffect, useRef, useState } from 'react'
import type { TimelineAgentEdit, TimelineProposalView } from '@vis/protocol'
import { ChevronDownIcon, CloseIcon, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { timelineReviewMessages } from './messages'

export type TimelineReviewImageSource = { proposalId: string } | { slotId: string; revision: number }
export type TimelineReviewImages = { status: 'ready'; urls: string[] } | { status: 'pending'; retryAfterMs: number }

/**
 * RFC 0058 1.3 on the session card. Reject completes here; Review and Undo Agent edit open the timeline editor, whose
 * draft guard and confirmation decide the write, so an open author draft is never overwritten from the card.
 */
export type TimelineReviewCardHost = {
  /** This session's open proposals (pending and stale), newest first */
  proposals(sessionId: string): readonly TimelineProposalView[]
  /** This session's Agent edits to live timelines, newest first */
  edits(sessionId: string): readonly TimelineAgentEdit[]
  nodeTitle(nodeId: string): string | undefined
  /** The live revision of a timeline slot, for the "current" frames of a stale proposal */
  slotRevision(slotId: string): number | undefined
  /** timeline.reviewImages contact sheets as image URLs (opaque handles, never paths); `fresh` skips a cached answer */
  images(source: TimelineReviewImageSource, fresh?: boolean): Promise<TimelineReviewImages>
  reject(proposalId: string): Promise<void>
  review(proposal: TimelineProposalView): void
  undo(edit: TimelineAgentEdit): void
  /** Closes the card and keeps the edit; it can still be undone from the editor's Review panel */
  hide(edit: TimelineAgentEdit): Promise<void>
}

/** The newest edit of each timeline; an older one is undone from the editor's history once its successors are */
export function latestEditPerSlot(edits: readonly TimelineAgentEdit[]): TimelineAgentEdit[] {
  const seen = new Set<string>()
  return [...edits].sort((a, b) => b.createdAt - a.createdAt || b.lastRevision - a.lastRevision).filter(edit => {
    if (seen.has(edit.slotId)) return false
    seen.add(edit.slotId)
    return true
  })
}

/** `folded`: one line that opens on a click, while the report of a hand-over is the newest entry (RFC 0062) */
export function TimelineReviewStrip({ sessionId, host, folded = false }: { sessionId: string; host: TimelineReviewCardHost; folded?: boolean }) {
  const m = useMessages(timelineReviewMessages)
  const proposals = host.proposals(sessionId)
  // Filtered after picking the newest, so closing its card never brings an older edit of that timeline forward
  const edits = latestEditPerSlot(host.edits(sessionId)).filter(edit => !edit.hidden)
  if (!proposals.length && !edits.length) return null
  const strip = <section className="vis-timeline-review" aria-label={m.region}>
    {proposals.map(proposal => <ProposalCard key={proposal.id} proposal={proposal} host={host} />)}
    {edits.map(edit => <EditCard key={`${edit.operationId}:${edit.slotId}`} edit={edit} host={host} />)}
  </section>
  return folded ? <details className="vis-timeline-review-fold"><summary>{m.region} · {proposals.length + edits.length}<ChevronDownIcon /></summary>{strip}</details> : strip
}

function ProposalCard({ proposal, host }: { proposal: TimelineProposalView; host: TimelineReviewCardHost }) {
  const m = useMessages(timelineReviewMessages)
  const { locale } = useLocale()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const stale = proposal.status === 'stale'
  const current = stale ? host.slotRevision(proposal.slotId) : undefined
  const reject = async () => {
    setBusy(true)
    setError(null)
    try { await host.reject(proposal.id) } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return <article className="vis-timeline-review-card" aria-label={m.proposal(proposal.summary)}>
    <header>
      <span className="vis-timeline-review-title">{host.nodeTitle(proposal.nodeId) ?? m.timeline}</span>
      <span className={`vis-timeline-review-chip${stale ? ' is-stale' : ''}`} title={stale ? m.staleHint : undefined}>{stale ? m.stale : m.pending}</span>
    </header>
    <p className="vis-timeline-review-summary">{proposal.summary}</p>
    <div className="vis-timeline-review-frames">
      <Sheet label={m.before} source={{ slotId: proposal.slotId, revision: proposal.baseRevision }} host={host} />
      {stale && current !== undefined ? <Sheet label={m.current} source={{ slotId: proposal.slotId, revision: current }} host={host} /> : null}
      <Sheet label={m.proposed} source={{ proposalId: proposal.id }} host={host} accent />
    </div>
    <div className="vis-timeline-review-actions">
      <button className="is-primary" disabled={busy} onClick={() => host.review(proposal)}>{m.review}</button>
      <button disabled={busy} onClick={() => void reject()}>{m.reject}</button>
    </div>
    {error ? <p className="vis-timeline-review-error" role="alert">{describeError(error, locale)}</p> : null}
  </article>
}

function EditCard({ edit, host }: { edit: TimelineAgentEdit; host: TimelineReviewCardHost }) {
  const m = useMessages(timelineReviewMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const [hiding, setHiding] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const hide = async () => {
    setHiding(true)
    setError(null)
    try { await host.hide(edit) } catch (cause) { setError(cause) } finally { setHiding(false) }
  }
  const n = (value: number) => format.number(value)
  const title = host.nodeTitle(edit.nodeId) ?? m.timeline
  const { status, reason, removesTimeline, laterRevisions } = edit.revert
  // Without the predecessor (stripped history) there is nothing honest to show as "before"
  const before = edit.firstRevision > 1 && reason !== 'history_missing'
  return <article className="vis-timeline-review-card" aria-label={m.edit(title)}>
    <header>
      <span className="vis-timeline-review-title">{title}</span>
      <span className="vis-timeline-review-meta">{m.revisions(n(edit.firstRevision), n(edit.lastRevision))}{laterRevisions ? ` · ${m.laterRevisions(n(laterRevisions))}` : ''}</span>
      <button type="button" className="vis-icon-button vis-timeline-review-hide" aria-label={m.hide} title={m.hide} disabled={hiding} onClick={() => void hide()}><CloseIcon /></button>
    </header>
    <div className="vis-timeline-review-frames">
      {before ? <Sheet label={m.before} source={{ slotId: edit.slotId, revision: edit.firstRevision - 1 }} host={host} />
        : edit.firstRevision === 1 ? <figure className="vis-timeline-review-sheet is-empty"><div className="vis-timeline-review-frame" title={m.createdHint}>{m.created}</div><figcaption>{m.before}</figcaption></figure> : null}
      <Sheet label={m.after} source={{ slotId: edit.slotId, revision: edit.lastRevision }} host={host} accent />
    </div>
    {status === 'unavailable'
      ? <p className="vis-timeline-review-unavailable" role="note">{m.unavailable(reason ?? 'changed_since')}</p>
      : <div className="vis-timeline-review-actions">
        <button className={removesTimeline ? 'is-danger' : undefined} onClick={() => host.undo(edit)}>{removesTimeline ? m.removeTimeline : m.undoEdit}</button>
      </div>}
    {error ? <p className="vis-timeline-review-error" role="alert">{describeError(error, locale)}</p> : null}
  </article>
}

type SheetState = { kind: 'idle' | 'loading' } | { kind: 'ready'; url: string } | { kind: 'error' }
const sourceKey = (source: TimelineReviewImageSource) => 'proposalId' in source ? `proposal:${source.proposalId}` : `slot:${source.slotId}:${source.revision}`
// A render rarely needs more than a few seconds; this bounds the polling of a stuck one
const MAX_POLLS = 30

/** One contact sheet, requested only once the card is on screen, polled while it renders, re-requested once on a dead handle */
function Sheet({ label, source, host, accent }: { label: string; source: TimelineReviewImageSource; host: TimelineReviewCardHost; accent?: boolean }) {
  const m = useMessages(timelineReviewMessages)
  const [state, setState] = useState<SheetState>({ kind: 'idle' })
  const [attempt, setAttempt] = useState(0)
  const [visible, setVisible] = useState(false)
  const element = useRef<HTMLElement>(null)
  const reissued = useRef(false)
  const latest = useRef(host)
  latest.current = host
  const key = sourceKey(source)
  useEffect(() => {
    const target = element.current
    if (!target || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect() } })
    observer.observe(target)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!visible) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async (polls: number, fresh: boolean) => {
      try {
        const result = await latest.current.images(source, fresh)
        if (!live) return
        if (result.status === 'ready') {
          const url = result.urls[0]
          setState(url ? { kind: 'ready', url } : { kind: 'error' })
        } else if (polls < MAX_POLLS) timer = setTimeout(() => void load(polls + 1, true), Math.max(250, result.retryAfterMs))
        else setState({ kind: 'error' })
      } catch { if (live) setState({ kind: 'error' }) }
    }
    setState({ kind: 'loading' })
    void load(0, attempt > 0)
    return () => { live = false; clearTimeout(timer) }
    // source is identified by key
  }, [visible, key, attempt])
  return <figure ref={element} className={`vis-timeline-review-sheet${accent ? ' is-accent' : ''}`}>
    <div className="vis-timeline-review-frame" aria-busy={state.kind === 'loading' || state.kind === 'idle'}>
      {state.kind === 'ready' ? <img src={state.url} alt={m.frames(label)} onError={() => {
        // Handles live in studiod memory: an expired or evicted one is reissued once, never in a loop
        if (reissued.current) { setState({ kind: 'error' }); return }
        reissued.current = true
        setAttempt(value => value + 1)
      }} /> : state.kind === 'error' ? <span className="vis-timeline-review-frame-error" role="note">{m.imageError}
        <button onClick={() => { reissued.current = false; setAttempt(value => value + 1) }}>{m.retry}</button></span>
        : <span className="vis-timeline-review-frame-loading">{m.rendering}</span>}
    </div>
    <figcaption>{label}</figcaption>
  </figure>
}
