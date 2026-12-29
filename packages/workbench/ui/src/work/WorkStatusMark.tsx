import type { WorkItemView, WorkStatus } from '@vis/protocol'
import { useLocale } from '@vis/ui-kit'
import type { ReactNode } from 'react'
import { getWorkActivity, statusLabels } from './model'

const RING = <circle cx="7" cy="7" r="5.25" />
const MARKS: Record<WorkStatus, ReactNode> = {
  todo: <circle cx="7" cy="7" r="5.25" strokeDasharray="1.9 1.4" />,
  in_progress: <>{RING}<path d="M7 4.25a2.75 2.75 0 0 1 0 5.5Z" fill="currentColor" stroke="none" /></>,
  in_review: <>{RING}<path d="M7 7V4.25A2.75 2.75 0 1 1 4.25 7Z" fill="currentColor" stroke="none" /></>,
  done: <>{RING}<path d="m4.75 7.1 1.6 1.6 2.95-3.3" /></>,
}

/**
 * The one mark at the start of a session row. A colored dot means running, needs you or failed; anything else is at rest and
 * gets a gray ring that fills up with its status. Rows name both in words for assistive technology, so the mark is hidden from it.
 */
export function WorkStatusMark({ item }: { item: WorkItemView }) {
  const { locale } = useLocale()
  const activity = getWorkActivity(item)
  return <span className="vis-work-mark" title={statusLabels(locale)[item.status]} aria-hidden="true">
    {activity === 'idle' ? <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{MARKS[item.status]}</svg>
      : <span className={`vis-work-activity is-${activity}`} />}
  </span>
}
