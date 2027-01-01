import { CloseIcon, IconButton, describeError, formatter, type Locale, messagesFor, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { generation, JobView } from '@vis/protocol'
import { useEffect, useRef, useState } from 'react'
import { jobProblem } from './store'
import { settingsMessages } from './messages'

export type GenerationUsageData = ReturnType<typeof generation.usage.result.parse>
const TERMINAL = new Set(['succeeded', 'failed', 'unknown', 'cancelled'])
export const usageLimit = (limit: number, locale: Locale = 'zh-CN') => limit === 0 ? messagesFor(settingsMessages, locale).unlimited : formatter(locale).number(limit)

export function UsageCount({ count, limit }: { count: number; limit: number }) {
  const { locale } = useLocale()
  const format = useFormat()
  return <span className={limit > 0 && count > limit ? 'is-over' : undefined}>{format.number(count)} / {usageLimit(limit, locale)}</span>
}

function UsageKindIcon({ kind }: { kind: 'image' | 'video' | 'audio' }) {
  if (kind === 'image') return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.6" /><circle cx="5.7" cy="6.5" r="1" /><path d="M2.5 11.4 6 8l2.5 2.4 2-1.8 3 2.8" /></svg>
  if (kind === 'video') return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="4" width="8.5" height="8" rx="1.6" /><path d="M10.5 6.8 14 5v6l-3.5-1.8" /></svg>
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true"><path d="M2.5 7v2M5.25 4.5v7M8 3v10M10.75 5.2v5.6M13.5 7v2" /></svg>
}

export function GenerationUsage({ usage, error, spaceId, onClose, onCancel, onRegenerate, onRecheck, onSelectProject }: {
  usage: GenerationUsageData | null
  error: string
  spaceId: string | undefined
  onClose(): void
  onCancel(jobId: string): Promise<void>
  onRegenerate(jobId: string): Promise<void>
  onRecheck(jobId: string): Promise<void>
  onSelectProject(spaceId: string): void
}) {
  const m = useMessages(settingsMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const statuses: Record<JobView['status'], string> = { queued: m.usageQueued, running: m.usageRunning, finalizing: m.usageFinalizing, succeeded: m.usageSucceeded, failed: m.usageFailed, unknown: m.usageUnknown, cancelled: m.usageCancelled }
  const popover = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    const element = popover.current!
    const previous = document.activeElement
    element.focus()
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.parentElement?.contains(event.target)) onClose()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  const run = (jobId: string, action: (jobId: string) => Promise<void>) => {
    setBusy(jobId)
    void action(jobId).catch(() => {}).finally(() => setBusy(null))
  }
  const dateLabel = usage ? format.dateTime(new Date(`${usage.date}T00:00:00`).getTime(), { year: 'numeric', month: '2-digit', day: '2-digit' }) : null
  const metrics = usage ? [
    { kind: 'image' as const, label: m.usageImages, total: usage.image, agent: usage.agent.image, limit: usage.limits.dailyImage },
    { kind: 'video' as const, label: m.usageVideos, total: usage.video, agent: usage.agent.video, limit: usage.limits.dailyVideo },
    { kind: 'audio' as const, label: m.usageAudio, total: usage.audio, agent: usage.agent.audio, limit: usage.limits.dailyAudio },
  ] : []
  return <div ref={popover} role="dialog" tabIndex={-1} className="vis-popover generation-usage" aria-label={m.usageTitle}>
    <header className="generation-usage-header">
      <div className="generation-usage-heading">
        <h2>{m.usageHeading}</h2>
        <span className="generation-usage-scope">{dateLabel ? m.usageScope(dateLabel) : m.usageAllProjects}</span>
      </div>
      <IconButton label={m.usageClose} onClick={onClose}><CloseIcon /></IconButton>
    </header>
    <div className="generation-usage-body">
      {error ? <p className="generation-usage-error app-error" role="alert">{describeError(error, locale)}</p> : null}
      {usage ? <>
        <div className="generation-usage-grid">
          {metrics.map(metric => {
            const limited = metric.limit > 0
            const ratio = limited ? Math.min(1, metric.agent / metric.limit) : 0
            const tone = limited && (metric.agent > metric.limit || ratio >= 0.8) ? ' is-warn' : ''
            return <section key={metric.kind} className="generation-usage-card" aria-label={metric.label}>
              <div className="generation-usage-card-top">
                <span>{metric.label}</span>
                <UsageKindIcon kind={metric.kind} />
              </div>
              <strong className="generation-usage-total" title={m.usagePaidTotal}>{format.number(metric.total)}</strong>
              <div className={`generation-usage-bar${limited ? '' : ' is-unlimited'}`} aria-hidden="true">
                {limited ? <span className={`generation-usage-bar-fill${tone}`} style={{ width: `${ratio * 100}%` }} /> : null}
              </div>
              <div className="generation-usage-card-foot">
                <span>{m.usageAgentLabel}</span>
                <UsageCount count={metric.agent} limit={metric.limit} />
              </div>
            </section>
          })}
        </div>
        <div className="generation-usage-note">
          <span>{m.usageRuleNote}</span>
          <span className="generation-usage-concurrent"><span>{m.usageMaxConcurrent}</span><strong>{usageLimit(usage.limits.maxConcurrent, locale)}</strong></span>
        </div>
        <div className="generation-usage-jobs">
          {usage.jobs.length ? <>
            <div className="generation-usage-jobs-head">
              <span>{m.usageRecentJobs}</span>
              <span>{format.number(usage.jobs.length)}</span>
            </div>
            <ul>{[...usage.jobs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).map(job => {
              const current = !job.spaceId || job.spaceId === spaceId
              const problem = jobProblem(job, locale)
              const kindLabel = job.kind === 'video' ? m.settingsVideo : job.kind === 'image' ? m.settingsImage : job.kind === 'audio' ? m.settingsAudio : m.usageJob
              const statusLabel = job.status === 'queued' && job.queueReason === 'concurrency_limit' ? m.usageQueuedLimit : statuses[job.status]
              return <li key={job.jobId}>
                <div className="generation-usage-job" title={job.jobId}>
                  <span className={`generation-usage-dot is-${job.status}`} aria-hidden="true" />
                  <span className="generation-usage-job-kind">{kindLabel}</span>
                  <span className="generation-usage-job-status">{statusLabel}</span>
                  <span className="generation-usage-project">{job.spaceId && !current ? <button type="button" title={m.usageSwitchHint} onClick={() => onSelectProject(job.spaceId!)}>{job.spaceName ?? job.spaceId}</button> : job.spaceName ?? m.usageCurrentProject}</span>
                  {job.createdAt !== undefined ? <time dateTime={new Date(job.createdAt).toISOString()}>{format.time(job.createdAt)}</time> : null}
                  {job.recheckable ? <button type="button" className="generation-usage-action" disabled={Boolean(busy) || !current} title={current ? m.usageRecheckHint : m.usageSwitchFirst} onClick={() => run(job.jobId, onRecheck)}>{m.usageRecheck}</button> : null}
                  {TERMINAL.has(job.status)
                    ? <button type="button" className="generation-usage-action" disabled={Boolean(busy) || !current} title={current ? undefined : m.usageSwitchFirst} onClick={() => run(job.jobId, onRegenerate)}>{job.status === 'succeeded' ? m.usageAnotherVersion : m.usageRegenerate}</button>
                    : <button type="button" className="generation-usage-action" disabled={Boolean(busy) || !current || job.cancelRequestedAt !== undefined} title={current ? undefined : m.usageSwitchFirst} onClick={() => run(job.jobId, onCancel)}>{job.cancelRequestedAt !== undefined ? m.usageCancelling : m.usageCancel}</button>}
                </div>
                {job.queueReason === 'concurrency_limit' ? <p className="generation-usage-sub generation-usage-hint">{m.usageQueueHint}</p> : null}
                {problem ? <p className={`generation-usage-sub ${job.status === 'cancelled' ? 'generation-usage-hint' : 'app-error'}`}>{problem}</p> : null}
              </li>
            })}</ul>
          </> : !usage.deletedProjectJobs ? <p className="generation-usage-empty">{m.usageEmpty}</p> : null}
          {usage.deletedProjectJobs ? <p className="generation-usage-deleted">{m.usageDeletedProjects(format.number(usage.deletedProjectJobs))}</p> : null}
        </div>
      </> : !error ? <p className="generation-usage-empty">{m.usageLoading}</p> : null}
    </div>
  </div>
}
