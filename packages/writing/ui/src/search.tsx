import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { EditorSelection, EditorState, type Extension, type StateEffect } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { EditorView, keymap, runScopeHandlers, type Command, type ViewUpdate } from '@codemirror/view'
import { SearchQuery, findNext, findPrevious, getSearchQuery, openSearchPanel, type RegExpCursor, replaceNext, search, setSearchQuery } from '@codemirror/search'
import { ChevronDownIcon, ChevronRightIcon, CloseIcon, useFormat, useMessages } from '@vis/ui-kit'
import { writingMessages } from './messages'

/** The React side of the panel: CodeMirror owns the search state, React only renders it into the panel element. */
export type FindBridge = { attach(dom: HTMLElement | null): void; update(update: ViewUpdate): void; openReplace(): void }

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const COUNT_LIMIT = 1000

const openReplace = (bridge: { current: FindBridge }): Command => view => {
  openSearchPanel(view)
  bridge.current.openReplace()
  return true
}

/** Search runs over the editor state, so text outside the rendered viewport is found and replaced as well. */
export function manuscriptSearch(bridge: { current: FindBridge }, phrases: Record<string, string>): Extension {
  return [
    search({
      top: true,
      scrollToMatch: range => EditorView.scrollIntoView(range, { y: 'center' }),
      createPanel: () => {
        const dom = document.createElement('div')
        dom.className = 'vis-writing-find'
        return { dom, top: true, mount: () => bridge.current.attach(dom), update: update => bridge.current.update(update), destroy: () => bridge.current.attach(null) }
      },
    }),
    EditorState.phrases.of(phrases),
    // A replacement is its own undo step even when typing follows inside the history's grouping delay.
    EditorState.transactionExtender.of(transaction => transaction.isUserEvent('input.replace') ? { annotations: isolateHistory.of('full') } : null),
    keymap.of([
      { key: 'Mod-f', run: openSearchPanel, scope: 'editor search-panel', preventDefault: true },
      // Cmd-H hides the app on macOS, so the Mac binding follows other Mac editors.
      { key: 'Mod-h', mac: 'Mod-Alt-f', run: openReplace(bridge), scope: 'editor search-panel', preventDefault: true },
      { key: 'F3', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
      { key: 'Mod-g', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
    ]),
  ]
}

// SearchQuery narrows both cursor types to offsets. Regex cursors also carry the original captures.
export function expandReplacement(query: SearchQuery, result: { from: number; to: number }) {
  const text = query.literal ? query.replace : query.replace.replace(/\\([nrt\\])/g, (_, ch) =>
    ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : '\\')
  if (!query.regexp) return text
  const { match } = result as RegExpCursor['value']
  return text.replace(/\$([$&]|\d+)/g, (token, key: string) => {
    if (key === '$') return '$'
    if (key === '&') return match[0]!
    // As in CodeMirror, $12 falls back to capture 1 followed by 2 if capture 12 doesn't exist.
    for (let length = key.length; length > 0; length--) {
      const index = Number(key.slice(0, length))
      if (index > 0 && index < match.length) return (match[index] ?? '') + key.slice(length)
    }
    return token
  })
}
const replacement = expandReplacement

// The full cursor skips empty matches just after a non-empty one. Replace next starts at the caret.
function emptyAtCaret(state: EditorState, query: SearchQuery) {
  const { empty, from } = state.selection.main
  if (!empty || !query.regexp || !query.valid) return false
  const hit = query.getCursor(state, from).next()
  return !hit.done && hit.value.from === from && hit.value.to === from
}

export function replaceCurrent(view: EditorView) {
  const { state } = view
  const query = getSearchQuery(state)
  if (state.readOnly || !query.valid || emptyAtCaret(state, query)) return false
  if (query.regexp && countMatches(state, query)?.zeroWidth) return false
  if (!query.regexp || !/\$\d/.test(query.replace)) return replaceNext(view)
  const { from, to } = state.selection.main
  const cursor = query.getCursor(state, from)
  const current = cursor.next()
  if (current.done || current.value.from !== from || current.value.to !== to) return replaceNext(view)
  const changes = state.changes({ from, to, insert: replacement(query, current.value) })
  let next = cursor.next()
  if (next.done) next = query.getCursor(state, 0, from).next()
  const selection = next.done ? undefined : EditorSelection.single(next.value.from, next.value.to).map(changes)
  const effects: StateEffect<unknown>[] = [EditorView.announce.of(state.phrase('replaced match on line $', state.doc.lineAt(from).number) + '.')]
  if (selection) effects.push(EditorView.scrollIntoView(selection.main, { y: 'center' }))
  view.dispatch({ changes, selection, effects, userEvent: 'input.replace' })
  return true
}

export async function replaceAfterFlush(view: EditorView, flush: () => Promise<boolean>, isCurrent: () => boolean) {
  const query = getSearchQuery(view.state)
  if (!await flush() || !isCurrent() || !query.eq(getSearchQuery(view.state))) return 0
  const { state } = view
  if (state.readOnly || !query.valid || emptyAtCaret(state, query)) return 0
  const cursor = query.getCursor(state)
  const changes = []
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const { from, to } = next.value
    if (from === to) return 0
    if ('precise' in next.value && !next.value.precise) continue
    changes.push({ from, to, insert: replacement(query, next.value) })
  }
  const count = changes.length
  if (!count) return 0
  view.dispatch({ changes, effects: EditorView.announce.of(state.phrase('replaced $ matches', count) + '.'), userEvent: 'input.replace.all' })
  // A conflict keeps the replacement as a draft. The conflict bar reports it instead of a count.
  return await flush() ? count : 0
}

type Counted = { matches: { from: number; to: number }[]; capped: boolean; zeroWidth: boolean } | null

/** Keep only the displayed matches. Regexes can still match empty text beyond the limit. */
export function countMatches(state: EditorState, query: SearchQuery): Counted {
  if (!query.search || !query.valid) return null
  const cursor = query.getCursor(state)
  const matches: { from: number; to: number }[] = []
  let capped = false
  let zeroWidth = false
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const { from, to } = next.value
    if (from === to) zeroWidth = true
    if (matches.length < COUNT_LIMIT) matches.push({ from, to })
    else {
      capped = true
      if (!query.regexp || zeroWidth) break
    }
  }
  return { matches, capped, zeroWidth }
}

const keyHint = (letter: string) => mac ? `⌥⌘${letter}` : `Alt+${letter}`
const modHint = (key: string) => mac ? `⌘${key}` : `Ctrl+${key}`

function ArrowIcon({ up }: { up?: boolean }) {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={up ? 'M8 13V3M4 7l4-4 4 4' : 'M8 3v10M4 9l4 4 4-4'} />
  </svg>
}

export function FindPanel({ view, replacing, setReplacing, locked, close, replaceAll }: {
  /** Not memoized: the editor re-renders on every panel update, so each render reads the latest state. */
  view: EditorView
  replacing: boolean
  setReplacing(value: boolean): void
  locked: boolean
  close(): void
  replaceAll(): Promise<number>
}) {
  const m = useMessages(writingMessages)
  const f = useFormat()
  const query = getSearchQuery(view.state)
  const { doc } = view.state
  const selection = view.state.selection.main
  const composing = useRef(false)
  // What the field shows while an IME composes: unconfirmed pinyin is not searched, so the status never flashes "No results"
  const [composed, setComposed] = useState<string | null>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const replaceInput = useRef<HTMLInputElement>(null)
  const [replaced, setReplaced] = useState<number | null>(null)
  const [replacingAll, setReplacingAll] = useState(false)
  // Typing in the manuscript recounts after a pause, keeping a whole-document scan off the keystroke path.
  const [countedDoc, setCountedDoc] = useState(doc)
  useEffect(() => {
    if (countedDoc === doc) return
    const timer = setTimeout(() => setCountedDoc(doc), 200)
    return () => clearTimeout(timer)
  }, [doc, countedDoc])
  // The state is read fresh on each render; only a recount or a new query invalidates the count.
  const counted = useMemo(() => countMatches(view.state, query), [countedDoc, query])
  useEffect(() => setReplaced(null), [doc, query])
  // The panel renders a tick after CodeMirror mounts it, so it takes focus itself, as CodeMirror's own panel does.
  useEffect(() => { findInput.current?.focus(); findInput.current?.select() }, [])
  useEffect(() => { if (replacing && getSearchQuery(view.state).search) replaceInput.current?.focus() }, [replacing, view])

  const current = counted ? counted.matches.findIndex(match => match.from === selection.from && match.to === selection.to) : -1
  const total = counted ? f.number(counted.matches.length) + (counted.capped ? '+' : '') : ''
  const zeroWidth = replacing && (counted?.zeroWidth || emptyAtCaret(view.state, query))
  const status = !query.search ? ''
    : !query.valid ? m.invalidRegexp
      : zeroWidth ? m.zeroWidth
        : replaced !== null ? m.replaced(f.number(replaced))
          : !counted?.matches.length ? m.noMatches
            : current >= 0 ? m.matchPosition(f.number(current + 1), total) : m.matchTotal(total)
  const none = !counted?.matches.length
  const cannotReplace = locked || none || zeroWidth || replacingAll

  const update = (patch: Partial<Pick<SearchQuery, 'search' | 'replace' | 'caseSensitive' | 'wholeWord' | 'regexp'>>, jump = false) => {
    const next = new SearchQuery({ search: query.search, replace: query.replace, caseSensitive: query.caseSensitive, wholeWord: query.wholeWord, regexp: query.regexp, ...patch })
    if (!next.eq(query)) view.dispatch({ effects: setSearchQuery.of(next) })
    if (jump) reveal(next)
  }
  // Typing moves to the nearest match from where the selection starts, so extending a word keeps the current match.
  const reveal = (next: SearchQuery) => {
    if (composing.current || !next.search || !next.valid) return
    const { state } = view
    const from = state.selection.main.from
    const cursor = next.getCursor(state, from)
    let found = cursor.next()
    if (found.done && from > 0) found = next.getCursor(state).next()
    if (found.done) return
    view.dispatch({ selection: EditorSelection.single(found.value.from, found.value.to), effects: EditorView.scrollIntoView(found.value.from, { y: 'center' }), userEvent: 'select.search' })
  }
  const runReplaceAll = () => {
    if (replacingAll) return
    setReplacingAll(true)
    void replaceAll().then(count => { if (count) setReplaced(count) }).finally(() => setReplacingAll(false))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Keys that confirm an IME candidate belong to the IME.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (runScopeHandlers(view, event.nativeEvent, 'search-panel')) { event.preventDefault(); return }
    const target = event.target as HTMLElement
    const mod = mac ? event.metaKey : event.ctrlKey
    if (event.altKey && (mac ? event.metaKey : !event.ctrlKey && !event.metaKey)) {
      const option = ({ KeyC: 'caseSensitive', KeyW: 'wholeWord', KeyR: 'regexp' } as const)[event.code as 'KeyC']
      if (option) { event.preventDefault(); update({ [option]: !query[option] }, true); return }
    }
    if (event.key !== 'Enter') return
    if (target.getAttribute('name') === 'search') {
      event.preventDefault()
      ;(event.shiftKey ? findPrevious : findNext)(view)
    } else if (target.getAttribute('name') === 'replace' && !cannotReplace) {
      event.preventDefault()
      if (mod) runReplaceAll()
      else replaceCurrent(view)
    }
  }

  const toggle = (option: 'caseSensitive' | 'wholeWord' | 'regexp', label: string, letter: string, glyph: string) =>
    <button type="button" className="vis-writing-find-option" aria-label={label} title={m.keyHint(label, keyHint(letter))} aria-pressed={query[option]}
      onMouseDown={event => event.preventDefault()} onClick={() => update({ [option]: !query[option] }, true)}>{glyph}</button>

  return <div className="vis-writing-find-inner" role="search" aria-label={m.findPanel} onKeyDown={onKeyDown}>
    <button type="button" className="vis-writing-find-expand" aria-label={replacing ? m.hideReplace : m.showReplace} title={m.keyHint(replacing ? m.hideReplace : m.showReplace, mac ? '⌥⌘F' : 'Ctrl+H')}
      onClick={() => setReplacing(!replacing)}>{replacing ? <ChevronDownIcon /> : <ChevronRightIcon />}</button>
    <div className={`vis-writing-find-field${query.search && !query.valid ? ' is-invalid' : ''}`}>
      <input ref={findInput} name="search" main-field="true" aria-label={m.find} placeholder={m.find} value={composed ?? query.search} spellCheck={false} autoComplete="off"
        aria-invalid={query.search && !query.valid ? true : undefined} aria-describedby="vis-writing-find-status"
        onChange={event => { if (composing.current) setComposed(event.target.value); else update({ search: event.target.value }, true) }}
        onCompositionStart={event => { composing.current = true; setComposed(event.currentTarget.value) }}
        onCompositionEnd={event => { composing.current = false; setComposed(null); update({ search: event.currentTarget.value }, true) }} />
      {toggle('caseSensitive', m.matchCase, 'C', 'Aa')}
      {toggle('wholeWord', m.wholeWord, 'W', 'ab')}
      {toggle('regexp', m.regexp, 'R', '.*')}
    </div>
    <div className="vis-writing-find-actions">
      <span id="vis-writing-find-status" className={`vis-writing-find-status${query.search && (!query.valid || (none && replaced === null)) ? ' is-empty' : ''}`} aria-live="polite">{status}</span>
      <button type="button" className="vis-writing-find-icon" aria-label={m.previousMatch} title={m.keyHint(m.previousMatch, 'Shift+Enter')} disabled={none} onClick={() => findPrevious(view)}><ArrowIcon up /></button>
      <button type="button" className="vis-writing-find-icon" aria-label={m.nextMatch} title={m.keyHint(m.nextMatch, 'Enter')} disabled={none} onClick={() => findNext(view)}><ArrowIcon /></button>
      <button type="button" className="vis-writing-find-icon" aria-label={m.closeFind} title={m.keyHint(m.closeFind, 'Esc')} onClick={close}><CloseIcon /></button>
    </div>
    {replacing && <>
      <div className="vis-writing-find-field">
        <input ref={replaceInput} name="replace" aria-label={m.replaceWith} placeholder={m.replaceWith} value={query.replace} spellCheck={false} autoComplete="off" readOnly={locked}
          onChange={event => update({ replace: event.target.value })} />
      </div>
      <div className="vis-writing-find-actions">
        {/* The button disables itself once nothing is left to replace; focus moves to the field instead of being dropped. */}
        <button type="button" disabled={cannotReplace} title={m.keyHint(m.replace, 'Enter')} onClick={() => { replaceCurrent(view); replaceInput.current?.focus() }}>{m.replace}</button>
        <button type="button" disabled={cannotReplace} title={m.keyHint(m.replaceAll, modHint('Enter'))} onClick={() => { runReplaceAll(); replaceInput.current?.focus() }} aria-busy={replacingAll || undefined}>{m.replaceAll}</button>
      </div>
    </>}
  </div>
}
