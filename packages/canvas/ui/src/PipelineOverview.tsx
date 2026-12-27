import type { MethodResult, NodeView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { forwardRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Icon } from './Icon'
import { messages } from './messages'
import { pipelineMessages } from './pipeline-messages'

export type PipelinePreview = MethodResult<'canvas.organize.preview'>
export type PipelineOverviewState =
  | { status: 'loading' }
  | { status: 'ready'; preview: PipelinePreview }
  | { status: 'error'; error: unknown }
  /** The host plans no stage layout (a hosted project); only the explicit layouts are offered. */
  | { status: 'unavailable' }
export type SuggestSettingsResult = { status: 'sent'; sessionId: string } | { status: 'no-session' }

const SAMPLES = 12

/** Which explicit layouts the host and canvas allow; a disabled entry says why instead of hiding. */
export type PipelineLayouts = {
  category: { count: number; disabled: boolean } | undefined
  groups: boolean
}

export type PipelineOverviewProps = {
  state: PipelineOverviewState
  stale: boolean
  busy: boolean
  error: unknown
  notice: string | null
  nodes: ReadonlyMap<string, NodeView>
  hiddenWorking: number
  thumbnailUrl(assetVersionId: string): string
  posterUrl(assetVersionId: string): string
  layouts: PipelineLayouts
  moreOpen: boolean
  style: CSSProperties
  onMoreOpen(open: boolean): void
  onApply(): void
  onRefresh(): void
  onClose(): void
  onFrameByCategory(): void
  onFrameGroups(): void
  onSuggestSettings?: ((nodeIds: string[]) => Promise<SuggestSettingsResult>) | undefined
  onOpenLibrary?: (() => void) | undefined
  onOpenSession?: ((sessionId: string) => void) | undefined
}

function mediaVersion(node: NodeView) {
  const content = node.slots.find(slot => slot.slotKey === 'main')?.content
  return content?.type === 'asset' ? content.assetVersionId : undefined
}

function Sample({ node, title, thumbnailUrl, posterUrl }: { node: NodeView; title: string } & Pick<PipelineOverviewProps, 'thumbnailUrl' | 'posterUrl'>) {
  const version = mediaVersion(node)
  const src = version && node.kind === 'image' ? thumbnailUrl(version) : version && node.kind === 'video' ? posterUrl(version) : undefined
  return <li className={`vis-pipeline-sample is-${node.kind}`} title={title}>
    {src ? <img src={src} alt={title} loading="lazy" draggable={false} /> : <><Icon kind={node.kind} size={14} /><span>{title}</span></>}
  </li>
}

/**
 * A non-modal look at the whole-canvas stage layout before it moves anything. It plans nothing itself: the host's
 * preview carries the plan and the review values its apply must send back, and a live edit only marks it stale.
 */
export const PipelineOverview = forwardRef<HTMLDivElement, PipelineOverviewProps>(function PipelineOverview(props, ref) {
  const { state, stale, busy, nodes, layouts } = props
  const pm = useMessages(pipelineMessages)
  const m = useMessages(messages)
  const format = useFormat()
  const { locale } = useLocale()
  const preview = state.status === 'ready' ? state.preview : undefined
  // Feedback belongs to the preview it was asked from: a refreshed preview starts without it, and a late answer to an
  // older one does not show here.
  const [asked, setAsked] = useState<{ preview: PipelinePreview; status: 'sending' } | { preview: PipelinePreview; status: 'done'; result: SuggestSettingsResult } | { preview: PipelinePreview; status: 'error'; error: unknown } | null>(null)
  const suggestion = asked && asked.preview === preview ? asked : null
  const plan = preview?.plan
  const moves = plan?.ops.length ?? 0
  const fixedFrames = preview?.pinnedFrames.filter(frame => !frame.frameId).length ?? 0
  const unclassified = preview?.unclassifiedMediaNodeIds ?? []
  const blocked = state.status === 'loading' ? pm.loadingReason
    : stale ? pm.staleReason
    : plan?.tooLarge ? null
    : plan && !moves ? pm.alreadyOrganized
    : null
  const title = (id: string) => nodes.get(id)?.title || pm.untitled
  const summary = preview ? [
    pm.moves(format.number(moves)),
    fixedFrames ? pm.fixedFrames(format.number(fixedFrames)) : null,
    props.hiddenWorking ? pm.hiddenWorking(format.number(props.hiddenWorking)) : null,
    preview.brokenRefs ? pm.brokenRefs(format.number(preview.brokenRefs)) : null,
  ].filter(Boolean).join(' · ') : null
  // One request per preview, and none from a stale one: its list of unclassified media may no longer be true.
  const suggestDisabled = busy || stale || !preview || suggestion?.status === 'sending' || suggestion?.status === 'done' && suggestion.result.status === 'sent'
  const suggest = async () => {
    if (!props.onSuggestSettings || suggestDisabled) return
    const from = preview
    setAsked({ preview: from, status: 'sending' })
    try { const result = await props.onSuggestSettings(unclassified); setAsked({ preview: from, status: 'done', result }) }
    catch (error) { setAsked({ preview: from, status: 'error', error }) }
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Canvas shortcuts listen on the window; keys typed here stay here.
    event.stopPropagation()
    if (event.key !== 'Escape') return
    event.preventDefault()
    // Where no stage plan exists the layouts are the whole panel, not a menu to close first.
    if (props.moreOpen && state.status !== 'unavailable') props.onMoreOpen(false)
    else props.onClose()
  }
  const layoutsMenu = <div className="vis-pipeline-layouts" role="menu" aria-label={pm.layouts}>
    {layouts.category ? <button role="menuitem" disabled={busy || layouts.category.disabled} onClick={props.onFrameByCategory}>
      <span>{pm.frameByCategory}</span><small>{layouts.category.count ? pm.frameByCategoryHint(format.number(layouts.category.count)) : pm.frameByCategoryNone}</small>
    </button> : null}
    {layouts.groups ? <button role="menuitem" disabled={busy} onClick={props.onFrameGroups}><span>{pm.frameGroups}</span><small>{pm.frameGroupsHint}</small></button> : null}
  </div>
  return <div ref={ref} role="dialog" aria-modal="false" aria-label={pm.title} tabIndex={-1} className="vis-pipeline-overview nowheel" style={props.style} onKeyDown={keyDown}>
    <header className="vis-pipeline-head">
      <h2>{pm.title}</h2>
    </header>
    <div className="vis-pipeline-body">
      {state.status === 'unavailable' ? <>
        <p className="vis-pipeline-note">{pm.localOnly}</p>
        {layoutsMenu}
      </> : <>
        <p className="vis-pipeline-note">{pm.intro}</p>
        {stale ? <div className="vis-pipeline-stale" role="status">
          <span>{pm.stale}</span>
          <button disabled={busy} onClick={props.onRefresh}>{pm.refresh}</button>
        </div> : null}
        {state.status === 'loading' ? <p className="vis-pipeline-loading" role="status">{pm.loading}</p> : null}
        {state.status === 'error' ? <div className="vis-pipeline-stale is-error" role="alert">
          <span>{describeError(state.error, locale)}</span>
          <button disabled={busy} onClick={props.onRefresh}>{pm.refresh}</button>
        </div> : null}
        {plan?.zones.length ? <div className="vis-pipeline-strip" aria-hidden="true">{plan.zones.map(zone => <span key={zone.key} className={`is-${zone.key}`} style={{ flexGrow: zone.nodeIds.length }} />)}</div> : null}
        {plan?.zones.length ? <ul className={`vis-pipeline-zones${stale ? ' is-stale' : ''}`} aria-label={pm.zones}>
          {plan.zones.map(zone => {
            const label = pm.zone(zone.key)
            const unclassifiedRow = zone.key === 'other_assets' ? zone.rows.find(row => row.key === 'unclassified')?.nodeIds.length ?? 0 : 0
            const samples = zone.nodeIds.slice(0, SAMPLES).flatMap(id => nodes.get(id) ? [nodes.get(id)!] : [])
            return <li key={zone.key} className={`vis-pipeline-zone is-${zone.key}`} aria-label={pm.zoneLabel(label, format.number(zone.nodeIds.length))}>
              <details>
                <summary aria-label={pm.showSamples(label)}>
                  <svg className="vis-pipeline-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
                  <i className="vis-pipeline-dot" aria-hidden="true" /><span className="vis-pipeline-zone-name">{label}</span>
                  <span className="vis-pipeline-zone-count">{pm.zoneCount(format.number(zone.nodeIds.length))}</span>
                </summary>
                <ul className="vis-pipeline-samples">
                  {samples.map(node => <Sample key={node.nodeId} node={node} title={title(node.nodeId)} thumbnailUrl={props.thumbnailUrl} posterUrl={props.posterUrl} />)}
                  {zone.nodeIds.length > SAMPLES ? <li className="vis-pipeline-sample is-more">{pm.moreSamples(format.number(zone.nodeIds.length - SAMPLES))}</li> : null}
                </ul>
              </details>
              {zone.key === 'unlinked' ? <small>{pm.nothingDeleted}</small> : null}
              {zone.key === 'other_assets' && unclassifiedRow ? <small>
                {pm.unclassifiedRow(format.number(unclassifiedRow))}
                {zone.nodeIds.length > unclassifiedRow ? ` · ${pm.labeledRows(format.number(zone.nodeIds.length - unclassifiedRow))}` : ''}
              </small> : null}
            </li>
          })}
        </ul> : null}
        {summary ? <p className="vis-pipeline-summary">{summary}</p> : null}
        {plan?.tooLarge ? <p role="alert">{m.organizeTooLarge(format.number(plan.tooLarge.count), format.number(plan.tooLarge.limit))}</p> : null}
        {unclassified.length && (props.onSuggestSettings || props.onOpenLibrary) ? <div className="vis-pipeline-suggest">
          <p>{pm.unclassified(format.number(unclassified.length))}</p>
          <div className="vis-pipeline-suggest-actions">
            {props.onSuggestSettings
              ? <button title={pm.suggestHint} disabled={suggestDisabled} onClick={() => void suggest()}>{suggestion?.status === 'sending' ? pm.suggestSending : pm.suggest}</button>
              : <button onClick={props.onOpenLibrary}>{pm.openLibrary}</button>}
          </div>
          {suggestion?.status === 'done' && suggestion.result.status === 'sent' ? <p role="status">{pm.suggestSent}
            {props.onOpenSession ? <button className="is-link" onClick={() => props.onOpenSession!((suggestion.result as { sessionId: string }).sessionId)}>{pm.openSession}</button> : null}
            {props.onOpenLibrary ? <button className="is-link" onClick={props.onOpenLibrary}>{pm.openLibrary}</button> : null}
          </p> : null}
          {suggestion?.status === 'done' && suggestion.result.status === 'no-session' ? <p role="status">{pm.suggestNoSession}
            {props.onOpenLibrary ? <button className="is-link" onClick={props.onOpenLibrary}>{pm.openLibrary}</button> : null}
          </p> : null}
          {suggestion?.status === 'error' ? <p role="alert">{describeError(suggestion.error, locale)}</p> : null}
        </div> : null}
        {props.error ? <p role="alert">{describeError(props.error, locale)}</p> : null}
      </>}
      {props.notice ? <p role="status">{props.notice}</p> : null}
    </div>
    {state.status === 'unavailable' ? null : <footer className="vis-pipeline-foot">
      <div className="vis-pipeline-more">
        <button className="is-link" aria-haspopup="menu" aria-expanded={props.moreOpen} onClick={() => props.onMoreOpen(!props.moreOpen)}>{pm.more}</button>
        {props.moreOpen ? layoutsMenu : null}
      </div>
      {blocked ? <p className="vis-pipeline-reason" id="vis-pipeline-reason">{blocked}</p> : null}
      <button onClick={props.onClose}>{pm.cancel}</button>
      <button className="is-primary" aria-describedby={blocked ? 'vis-pipeline-reason' : undefined}
        disabled={busy || !!blocked || !plan || !moves || !!plan.tooLarge} onClick={props.onApply}>{pm.confirm}</button>
    </footer>}
  </div>
})
