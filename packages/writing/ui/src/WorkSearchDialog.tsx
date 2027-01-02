import { useMemo, useRef, useState } from 'react'
import { CloseIcon, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { containDialogFocus } from './focus'
import { writingMessages } from './messages'
import { workMessages } from './work-messages'
import { applyChapterHunks, searchWorkChapters, type WorkChapterSnapshot, type WorkSearchResult } from './work-search'

export type WorkSearchHost = {
  chapters: readonly { nodeId: string; title: string | null; revision: number }[]
  flush(): Promise<boolean>
  readChapter(chapterId: string): Promise<WorkChapterSnapshot>
  applyChapter(chapter: { chapterId: string; slotId: string; expectedRevision: number; nextBody: string }): Promise<'ok' | 'conflict'>
  openChapter(chapterId: string): void
}

type ApplySummary = {
  appliedMatches: number
  appliedChapters: number
  conflicted: string[]
  failed: string[]
}

/**
 * RFC 0059 Phase 2: find and replace across all chapters of a work.
 * Reads chapters on demand via `writing.chapterRead`, presents reviewable per-chapter hunks with before/after previews,
 * and applies replacements per chapter with `expectedRevision` conflict protection so conflicted chapters are never overwritten.
 */
export function WorkSearchDialog({ host, onClose }: { host: WorkSearchHost; onClose(): void }) {
  const m = useMessages(workMessages)
  const wm = useMessages(writingMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const [search, setSearch] = useState('')
  const [replace, setReplace] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regexp, setRegexp] = useState(false)
  const [searching, setSearching] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [result, setResult] = useState<WorkSearchResult | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [summary, setSummary] = useState<ApplySummary | null>(null)
  const runId = useRef(0)

  const runSearch = async () => {
    if (!search || searching || applying) return
    const currentRun = ++runId.current
    setSearching(true)
    setError(null)
    setSummary(null)
    try {
      if (!await host.flush()) return
      const snapshots: WorkChapterSnapshot[] = new Array(host.chapters.length)
      let cursor = 0
      const concurrency = 8
      const worker = async () => {
        while (cursor < host.chapters.length) {
          const index = cursor++
          const chapter = host.chapters[index]!
          snapshots[index] = await host.readChapter(chapter.nodeId)
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, host.chapters.length) }, () => worker()))
      if (currentRun !== runId.current) return
      const found = searchWorkChapters(snapshots, { search, replace, caseSensitive, wholeWord, regexp })
      setResult(found)
      setSelected(new Set(found.groups.flatMap(group => group.hunks.map(hunk => hunk.id))))
    } catch (cause) {
      if (currentRun === runId.current) setError(cause)
    } finally {
      if (currentRun === runId.current) setSearching(false)
    }
  }

  const selectedCount = useMemo(() => {
    if (!result) return 0
    let count = 0
    for (const group of result.groups) for (const hunk of group.hunks) if (selected.has(hunk.id)) count++
    return count
  }, [result, selected])

  const toggleHunk = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleChapter = (hunkIds: readonly string[], checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev)
      for (const id of hunkIds) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  const applySelected = async () => {
    if (!result || !selectedCount || result.zeroWidth || !result.valid || applying || searching) return
    setApplying(true)
    setError(null)
    setSummary(null)
    let appliedMatches = 0
    let appliedChapters = 0
    const conflicted: string[] = []
    const failed: string[] = []
    const appliedIds = new Set<string>()
    try {
      for (const group of result.groups) {
        const { nextBody, appliedCount } = applyChapterHunks(group.body, group.hunks, selected)
        if (!appliedCount) continue
        const label = group.title.trim() || m.untitled
        try {
          const outcome = await host.applyChapter({
            chapterId: group.chapterId,
            slotId: group.slotId,
            expectedRevision: group.revision,
            nextBody,
          })
          if (outcome === 'conflict') {
            conflicted.push(label)
          } else {
            appliedChapters++
            appliedMatches += appliedCount
            for (const hunk of group.hunks) if (selected.has(hunk.id)) appliedIds.add(hunk.id)
          }
        } catch {
          failed.push(label)
        }
      }
      setSummary({ appliedMatches, appliedChapters, conflicted, failed })
      // Remove applied hunks from selection so a second click never reapplies stale offsets
      if (appliedIds.size) {
        setSelected(prev => {
          const next = new Set(prev)
          for (const id of appliedIds) next.delete(id)
          return next
        })
      }
    } catch (cause) {
      setError(cause)
    } finally {
      setApplying(false)
    }
  }

  const busy = searching || applying

  return <div className="vis-writing-import-backdrop" onKeyDown={event => {
    event.stopPropagation()
    containDialogFocus(event)
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && !applying) { event.preventDefault(); onClose() }
  }}>
    <section role="dialog" aria-modal="true" aria-label={m.workSearchTitle} className="vis-writing-import vis-work-search-dialog">
      <header className="vis-work-search-header">
        <h2>{m.workSearchTitle}</h2>
        <button type="button" aria-label={m.workSearchClose} disabled={applying} onClick={onClose}><CloseIcon /></button>
      </header>
      <form className="vis-work-search-form" onSubmit={event => { event.preventDefault(); void runSearch() }}>
        <div className="vis-work-search-inputs">
          <div className={`vis-writing-find-field${result && !result.valid ? ' is-invalid' : ''}`}>
            <input autoFocus aria-label={wm.find} placeholder={wm.find} value={search} onChange={event => setSearch(event.target.value)} spellCheck={false} autoComplete="off" />
            <button type="button" className="vis-writing-find-option" aria-label={wm.matchCase} title={wm.matchCase} aria-pressed={caseSensitive} onClick={() => setCaseSensitive(value => !value)}>Aa</button>
            <button type="button" className="vis-writing-find-option" aria-label={wm.wholeWord} title={wm.wholeWord} aria-pressed={wholeWord} onClick={() => setWholeWord(value => !value)}>ab</button>
            <button type="button" className="vis-writing-find-option" aria-label={wm.regexp} title={wm.regexp} aria-pressed={regexp} onClick={() => setRegexp(value => !value)}>.*</button>
          </div>
          <div className="vis-writing-find-field">
            <input aria-label={wm.replaceWith} placeholder={wm.replaceWith} value={replace} onChange={event => setReplace(event.target.value)} spellCheck={false} autoComplete="off" />
          </div>
          <button type="submit" className="is-primary" disabled={!search || busy}>{searching ? m.workSearchSearching : m.workSearchRun}</button>
        </div>
      </form>
      {error ? <p className="vis-work-error" role="alert">{describeError(error, locale)}</p> : null}
      {summary ? <div className="vis-work-search-summary" role="status">
        {summary.appliedMatches > 0 ? <p>{m.workSearchApplied(f.number(summary.appliedMatches), f.number(summary.appliedChapters))}</p> : null}
        {summary.conflicted.length > 0 ? <p className="is-warn">{m.workSearchConflicts(summary.conflicted.join(', '))}</p> : null}
        {summary.failed.length > 0 ? <p className="vis-work-error">{m.workSearchFailed(summary.failed.join(', '))}</p> : null}
        <button type="button" disabled={busy} onClick={() => void runSearch()}>{m.workSearchAgain}</button>
      </div> : null}
      {!result
        ? <p className="vis-work-search-hint">{m.workSearchEmpty}</p>
        : !result.valid
          ? <p className="vis-work-error" role="alert">{wm.invalidRegexp}</p>
          : result.zeroWidth
            ? <p className="vis-work-error" role="alert">{wm.zeroWidth}</p>
            : !result.groups.length
              ? <p className="vis-work-search-hint">{wm.noMatches}</p>
              : <>
                <div className="vis-work-search-bar">
                  <span>{m.workSearchSummary(f.number(result.totalMatches), f.number(result.groups.length))}{result.capped ? ` · ${m.workSearchCapped}` : ''}</span>
                  <button type="button" className="is-primary" disabled={!selectedCount || busy} onClick={() => void applySelected()}>
                    {applying ? m.workSearchApplying : m.workSearchApply(f.number(selectedCount))}
                  </button>
                </div>
                <div className="vis-work-search-results">
                  {result.groups.map(group => {
                    const hunkIds = group.hunks.map(hunk => hunk.id)
                    const checkedCount = hunkIds.filter(id => selected.has(id)).length
                    const allChecked = checkedCount === hunkIds.length
                    const label = group.title.trim() || m.untitled
                    return <section key={group.chapterId} className="vis-work-search-group">
                      <header className="vis-work-search-group-head">
                        <label>
                          <input type="checkbox" aria-label={m.workSearchSelectChapter(label)} checked={allChecked} ref={input => { if (input) input.indeterminate = checkedCount > 0 && !allChecked }} onChange={event => toggleChapter(hunkIds, event.target.checked)} />
                          <strong>{label}</strong>
                          <span>({f.number(checkedCount)}/{f.number(hunkIds.length)})</span>
                        </label>
                        <button type="button" onClick={() => { onClose(); host.openChapter(group.chapterId) }}>{m.workSearchOpen}</button>
                      </header>
                      <ul className="vis-work-search-hunks">
                        {group.hunks.map(hunk => <li key={hunk.id} className="vis-work-search-hunk">
                          <label>
                            <input type="checkbox" aria-label={m.workSearchSelectHunk(f.number(hunk.lineNumber))} checked={selected.has(hunk.id)} onChange={() => toggleHunk(hunk.id)} />
                            <span className="vis-work-search-line">{m.workSearchLine(f.number(hunk.lineNumber))}</span>
                          </label>
                          <div className="vis-work-search-preview">
                            <div className="vis-work-search-before">
                              {hunk.beforeLine.slice(0, hunk.matchStartInLine)}
                              <del>{hunk.beforeLine.slice(hunk.matchStartInLine, hunk.matchEndInLine)}</del>
                              {hunk.beforeLine.slice(hunk.matchEndInLine)}
                            </div>
                            <div className="vis-work-search-after">
                              {hunk.beforeLine.slice(0, hunk.matchStartInLine)}
                              <ins>{hunk.replacement}</ins>
                              {hunk.beforeLine.slice(hunk.matchEndInLine)}
                            </div>
                          </div>
                        </li>)}
                      </ul>
                    </section>
                  })}
                </div>
              </>}
    </section>
  </div>
}
