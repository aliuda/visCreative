import { useMemo, useState } from 'react'
import { CloseIcon, useFormat, useMessages } from '@vis/ui-kit'
import { computeDiffHunks, type DiffHunk, type SideBySideRow } from './diff'
import { containDialogFocus } from './focus'
import { writingMessages } from './messages'

function formatLineRange(start: number, end: number): string {
  if (end <= start) return String(start + 1)
  if (end === start + 1) return String(start + 1)
  return `${start + 1}–${end}`
}

function renderRow(row: SideBySideRow, key: string) {
  const oldClass = row.kind === 'change' && row.oldText !== null ? 'is-removed' : row.oldText === null ? 'is-empty' : ''
  const newClass = row.kind === 'change' && row.newText !== null ? 'is-added' : row.newText === null ? 'is-empty' : ''
  return <tr key={key} className={row.kind === 'change' ? 'is-change' : 'is-context'}>
    <td className={`vis-diff-num ${oldClass}`}>{row.oldLine ?? ''}</td>
    <td className={`vis-diff-cell ${oldClass}`}>{row.oldText ?? ''}</td>
    <td className={`vis-diff-num ${newClass}`}>{row.newLine ?? ''}</td>
    <td className={`vis-diff-cell ${newClass}`}>{row.newText ?? ''}</td>
  </tr>
}

/**
 * RFC 0059 Phase 2: side-by-side revision diff comparing a chosen historical revision against the current draft,
 * allowing the author to restore a single hunk as a normal undoable user revision.
 */
export function RevisionDiff({ revision, historicalBody, currentBody, locked, busy, onRestoreHunk, onRestoreAll, onClose }: {
  revision: number
  historicalBody: string
  currentBody: string
  locked: boolean
  busy: boolean
  onRestoreHunk(hunk: DiffHunk): Promise<void>
  onRestoreAll(): Promise<void>
  onClose(): void
}) {
  const m = useMessages(writingMessages)
  const f = useFormat()
  const [restoringId, setRestoringId] = useState<number | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const diff = useMemo(() => computeDiffHunks(historicalBody, currentBody), [historicalBody, currentBody])

  const handleRestoreHunk = async (hunk: DiffHunk) => {
    if (locked || busy || restoringId !== null) return
    setRestoringId(hunk.id)
    setNotice(null)
    try {
      await onRestoreHunk(hunk)
      setNotice(m.hunkRestored)
    } finally {
      setRestoringId(null)
    }
  }

  return <div className="vis-writing-import-backdrop" onKeyDown={event => {
    event.stopPropagation()
    containDialogFocus(event)
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && restoringId === null) {
      event.preventDefault()
      onClose()
    }
  }}>
    <section role="dialog" aria-modal="true" aria-label={m.sideBySideDiff} className="vis-writing-import vis-writing-diff-dialog">
      <header className="vis-diff-header">
        <div>
          <h2>{m.sideBySideDiff}</h2>
          <span className="vis-diff-meta">
            {m.diffHistorical(f.number(revision))} → {m.diffCurrent}
            {!diff.identical ? ` · ${m.diffHunksCount(f.number(diff.hunks.length))}` : ''}
          </span>
        </div>
        <div className="vis-diff-header-actions">
          {!diff.identical && <button type="button" disabled={locked || busy || restoringId !== null} onClick={() => void onRestoreAll()}>{m.restore}</button>}
          <button type="button" aria-label={m.diffClose} onClick={onClose}><CloseIcon /></button>
        </div>
      </header>
      {notice ? <p className="vis-diff-notice" role="status">{notice}</p> : null}
      {diff.identical
        ? <p className="vis-diff-identical">{m.diffNoChanges}</p>
        : <div className="vis-diff-hunks">
          {diff.hunks.map((hunk, index) => <article key={hunk.id} className="vis-diff-hunk">
            <header className="vis-diff-hunk-bar">
              <span>{m.diffHunkTitle(f.number(index + 1), formatLineRange(hunk.oldStart, hunk.oldEnd), formatLineRange(hunk.newStart, hunk.newEnd))}</span>
              <button type="button" className="is-primary" disabled={locked || busy || restoringId !== null} onClick={() => void handleRestoreHunk(hunk)}>{m.restoreHunk}</button>
            </header>
            <table className="vis-diff-table">
              <thead>
                <tr>
                  <th colSpan={2}>{m.diffHistorical(f.number(revision))}</th>
                  <th colSpan={2}>{m.diffCurrent}</th>
                </tr>
              </thead>
              <tbody>
                {hunk.beforeContext.map((row, idx) => renderRow(row, `b-${idx}`))}
                {hunk.rows.map((row, idx) => renderRow(row, `r-${idx}`))}
                {hunk.afterContext.map((row, idx) => renderRow(row, `a-${idx}`))}
              </tbody>
            </table>
          </article>)}
        </div>}
    </section>
  </div>
}
