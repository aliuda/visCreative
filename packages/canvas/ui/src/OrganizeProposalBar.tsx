import type { OrganizeProposal } from '@vis/protocol'
import { CloseIcon, IconButton, useFormat, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import { Icon } from './Icon'
import { organizeProposalMessages } from './messages'

export function OrganizeProposalBar({ proposals, sessionTitles, busy, onPreview, onDismiss }: {
  proposals: readonly OrganizeProposal[]
  sessionTitles?: ReadonlyMap<string, string> | undefined
  busy: boolean
  onPreview(proposal: OrganizeProposal): void
  onDismiss(proposal: OrganizeProposal): void
}) {
  const m = useMessages(organizeProposalMessages)
  const format = useFormat()
  const [choice, setChoice] = useState<{ newest: string; id: string } | null>(null)
  const newest = proposals[0]
  if (!newest) return null
  const current = choice?.newest === newest.proposalId ? proposals.find(proposal => proposal.proposalId === choice.id) ?? newest : newest
  const currentIndex = proposals.indexOf(current)
  const next = proposals[(currentIndex + 1) % proposals.length]!
  const multiple = proposals.length > 1
  // Only disambiguate active proposals when multiple sessions are pending; a single proposal keeps the summary clean.
  const source = multiple ? sessionTitles?.get(current.sessionId)?.trim() : undefined
  const indexLabel = multiple ? format.number(currentIndex + 1) : ''
  const totalLabel = multiple ? format.number(proposals.length) : ''
  return <div className="vis-organize-proposal-bar" role="status" aria-label={m.bar} data-canvas-obstacle="top">
    <span className="vis-organize-proposal-icon" aria-hidden="true"><Icon kind="organize" size={14} /></span>
    <div className="vis-organize-proposal-copy">
      <div className="vis-organize-proposal-head">
        <strong className="vis-organize-proposal-title">{m.summary(format.number(current.changed), m.mode(current.mode))}</strong>
        {multiple ? <>
          <span className="vis-organize-proposal-index" aria-label={m.position(indexLabel, totalLabel)}>{`${indexLabel}/${totalLabel}`}</span>
          {source ? <span className="vis-organize-proposal-source" title={source}>{source}</span> : null}
        </> : null}
      </div>
      {current.reason ? <span className="vis-organize-proposal-desc" title={current.reason}>{current.reason}</span> : null}
    </div>
    <div className="vis-organize-proposal-actions">
      {multiple ? <button type="button" className="vis-organize-proposal-more" disabled={busy} onClick={() => setChoice({ newest: newest.proposalId, id: next.proposalId })}>{m.more(format.number(proposals.length - 1))}</button> : null}
      <button type="button" className="is-primary vis-organize-proposal-preview" disabled={busy} onClick={() => onPreview(current)}>{m.preview}</button>
      <IconButton className="vis-organize-proposal-dismiss" label={m.dismiss} disabled={busy} onClick={() => onDismiss(current)}><CloseIcon /></IconButton>
    </div>
  </div>
}
