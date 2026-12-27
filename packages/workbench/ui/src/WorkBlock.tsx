import type { JobView, SessionCommand, TranscriptItem } from '@vis/protocol'
import { useRef } from 'react'
import { useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { PlanCard, ReasoningBlock, useClock } from './AgentActivity'
import { activityText, elapsedTime, reasoningActive } from './activity'
import { sessionMessages } from './messages'
import { ToolGroup } from './ToolGroup'
import { workBlockStats, type WorkBlockGroup } from './workBlocks'
import { ViewedImages, type ViewedImagesProps } from './ViewedImages'
import { useAutoExpand } from './useAutoExpand'

export function WorkBlock({ block, items, jobs, silentSince, turnStartedAt, command, onStop, onToggle, viewedImages, expanded }: { block: WorkBlockGroup; items: TranscriptItem[]; jobs?: ReadonlyMap<string, JobView> | undefined; silentSince?: number | null; command?: SessionCommand | null | undefined; turnStartedAt?: number | null | undefined; onStop?(): void; onToggle(): void; viewedImages: ViewedImagesProps; expanded: boolean }) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const now = useClock(block.active)
  const fallbackStart = useRef(Date.now())
  const disclosure = useAutoExpand(expanded && block.steps.some(step => step.kind === 'images'), onToggle)
  const stats = workBlockStats(block)
  // A running block can hold no entries yet, and mount time restarts whenever the session is reopened.
  const startedAt = (block.active ? turnStartedAt : null) ?? stats.startedAt ?? fallbackStart.current
  const duration = elapsedTime((block.active ? now : stats.endedAt ?? 0) - startedAt, locale)
  return <details ref={disclosure.ref} className={`vis-item vis-work-block${block.active ? ' is-running' : ''}`} data-history-items={JSON.stringify(block.items.map(item => item.itemId))} onToggle={disclosure.onToggle}>
    <summary className="vis-work-block-summary" onClick={disclosure.onSummaryClick}>
      {block.active ? <span className="vis-activity-dot" aria-hidden="true" /> : <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m3 8 3 3 7-7" /></svg>}
      <span className="vis-work-block-label">{block.active ? <><span role="status" className={silentSince != null ? 'vis-turn-silent' : undefined}>{silentSince != null ? m.silentWarning(format.number(Math.max(0, Math.floor((now - silentSince) / 60_000)))) : activityText(items, block.turnId!, locale, command)}</span><span aria-hidden="true"> · </span><span aria-label={m.turnElapsed} aria-live="off">{duration}</span></> : m.worked(duration)}{stats.tools ? ` · ${m.workTools(format.number(stats.tools))}` : ''}{stats.failed ? <span className="vis-tool-failures"> · {m.failedTools(format.number(stats.failed))}</span> : null}</span>
      {block.active && silentSince != null && onStop ? <button type="button" className="vis-work-block-stop" onClick={event => { event.preventDefault(); event.stopPropagation(); onStop() }}>{m.stop}</button> : null}
      <svg className="vis-work-block-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
    </summary>
    <div className="vis-work-block-steps">{block.steps.map(step => step.kind === 'tools'
      ? <ToolGroup key={step.itemId} group={step} jobs={jobs} onToggle={onToggle} />
      : step.kind === 'images' ? <ViewedImages key={step.itemId} group={step} expanded={expanded} onToggle={onToggle} {...viewedImages} />
      : step.item.kind === 'reasoning' ? <ReasoningBlock key={step.item.itemId} item={step.item} active={block.active && reasoningActive(step.item, items, block.turnId)} />
        : <PlanCard key={step.item.itemId} item={step.item} />)}</div>
  </details>
}
