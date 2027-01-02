import { ChapterOutline } from './ChapterOutline'
import { manuscriptMarkdown, markdownProtected } from './markdown'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Compartment, EditorState } from '@codemirror/state'
import { Decoration, EditorView, keymap } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, redo, redoDepth, undo, undoDepth } from '@codemirror/commands'
import { closeSearchPanel, getSearchQuery, openSearchPanel, searchPanelOpen } from '@codemirror/search'
import { FindPanel, manuscriptSearch, replaceAfterFlush, type FindBridge } from './search'
import { formattingKeymap, toggleBold, toggleItalic } from './formatting'
import { applyTextEdits, textEditAnchor, writingChapters, writingWordCount, type SlotVersionView } from '@vis/protocol'
import { CloseIcon, commandMessages, COVERS_APP_ATTRIBUTE, commandSynonyms, commandText, describeError, useCommands, useFormat, useLocale, useMessages, type Command, useSaver } from '@vis/ui-kit'
import { reviewDecorations, reviewEdits, type ReviewEdit } from './review'
import { containDialogFocus } from './focus'
import { blockInsert, useWritingDraft } from './draft'
import { SplitDialog } from './SplitDialog'
import { anchorsIn, nextAnchors, quoteDecorations, replaceChange, sameShots, setAnchors, shotAnchors, type PassageShot, type ShotAnchor } from './sources'
import { DriftList, SourceMarkers } from './SourceMarkers'
import { NoSession, SelectionActions, type WritingAction } from './SelectionActions'
import type { SelectionRange } from './geometry'
import { WritingImportDialog } from './ImportDialog'
import { writingMessages } from './messages'
import type { WritingHost } from './types'
import { applyRestoreHunk, type DiffHunk } from './diff'
import { RevisionDiff } from './RevisionDiff'
import { centerCaretInView, typewriterExtension } from './typewriter'

const NO_SHOTS: readonly PassageShot[] = []

// Locking must stop search replacements too, and those check readOnly rather than editability.
const lockedState = (locked: boolean) => [EditorView.editable.of(!locked), EditorState.readOnly.of(locked)]

/**
 * `headerMeta` and `headerActions` let an embedded host fold its own bar into the header: meta after the title,
 * actions before the editor's own buttons.
 */
export function WritingEditor({ host, headerMeta, headerActions }: { host: WritingHost; headerMeta?: ReactNode; headerActions?: ReactNode }) {
  const m = useMessages(writingMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const draft = useWritingDraft(host)
  const latest = useRef(draft)
  latest.current = draft
  const mount = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const [editorView, setEditorView] = useState<EditorView | null>(null)
  const editable = useMemo(() => new Compartment(), [])
  const sources = useMemo(() => new Compartment(), [])
  const typewriter = useMemo(() => new Compartment(), [])
  const [splitting, setSplitting] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [typewriterMode, setTypewriterMode] = useState(false)
  const [showDiff, setShowDiff] = useState(false)
  const review = useMemo(() => new Compartment(), [])
  const [selection, setSelection] = useState<SelectionRange | null>(null)
  const [scriptName, setScriptName] = useState('')
  const [actionRequest, setActionRequest] = useState<{ action: 'ask' | 'shots'; target: SelectionRange } | null>(null)
  const [instruction, setInstruction] = useState('')
  const [sending, setSending] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [reviewPosition, setReviewPosition] = useState(-1)
  const edits = useMemo(() => reviewEdits(host.proposals ?? []), [host.proposals])
  const readOnly = !!host.readOnly
  const { agentPanel } = host
  const locked = draft.conflict || draft.pendingReview || reviewing || readOnly
  const [position, setPosition] = useState(0)
  const [measured, setMeasured] = useState(draft.body)
  // Counts pauses, not texts: an edit undone within one pause ends on the same text but still needs a pass
  const [settled, setSettled] = useState(0)
  const stableShots = useRef(NO_SHOTS)
  if (!sameShots(stableShots.current, host.shots ?? NO_SHOTS)) stableShots.current = host.shots ?? NO_SHOTS
  const shots = stableShots.current
  const [anchors, setPassAnchors] = useState<readonly ShotAnchor[]>([])
  const [importing, setImporting] = useState(false)
  const importPosition = useRef({ from: 0, to: 0 })
  const [showHistory, setShowHistory] = useState(false)
  const [versions, setVersions] = useState<SlotVersionView[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [chosen, setChosen] = useState<SlotVersionView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [copied, setCopied] = useState(false)
  const [findDom, setFindDom] = useState<HTMLElement | null>(null)
  const [, setFindTick] = useState(0)
  const [replacing, setReplacing] = useState(false)
  const findBridge = useRef<FindBridge>(null!)
  const replacingAll = useRef(false)
  findBridge.current = {
    // Closing the panel also collapses replace, so Mod-F always opens plain find.
    attach: dom => { setFindDom(dom); if (!dom) setReplacing(false) },
    update: update => { if (update.docChanged || update.selectionSet || getSearchQuery(update.startState) !== getSearchQuery(update.state)) setFindTick(tick => tick + 1) },
    openReplace: () => setReplacing(true),
  }
  // Statistics never scan the whole manuscript on the keystroke's critical path.
  useEffect(() => { const timer = setTimeout(() => { setMeasured(draft.body); setSettled(count => count + 1) }, 250); return () => clearTimeout(timer) }, [draft.body])
  const chapters = useMemo(() => writingChapters(measured), [measured])
  const words = useMemo(() => writingWordCount(measured), [measured])
  const current = [...chapters].reverse().find(chapter => chapter.from <= position)
  const chapterWords = useMemo(() => writingWordCount(measured.slice(current?.from ?? 0, current?.to ?? chapters[0]?.from ?? measured.length)), [measured, current?.from, current?.to, chapters])
  useEffect(() => {
    if (!mount.current) return
    const editor = new EditorView({
      parent: mount.current,
      state: EditorState.create({ doc: latest.current.body, extensions: [
        sources.of(EditorView.decorations.of(Decoration.none)),
        shotAnchors,
        review.of(EditorView.decorations.of(Decoration.none)),
        typewriter.of(typewriterExtension(false)),
        manuscriptMarkdown(m.editTable),
        manuscriptSearch(findBridge, { 'current match': m.phraseCurrentMatch, 'on line': m.phraseOnLine, 'replaced $ matches': m.phraseReplacedMatches, 'replaced match on line $': m.phraseReplacedLine }),
        history(), keymap.of([...formattingKeymap, ...defaultKeymap, ...historyKeymap]), EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': m.manuscript, role: 'textbox', 'aria-multiline': 'true', spellcheck: 'true' }),
        editable.of(lockedState(latest.current.conflict)),
        EditorView.updateListener.of(update => {
          if (update.docChanged) latest.current.edit(update.state.doc.toString())
          if (update.docChanged || update.selectionSet) {
            const range = update.state.selection.main
            setPosition(range.head)
            setSelection(range.empty ? null : { from: range.from, to: range.to, text: update.state.sliceDoc(range.from, range.to) })
          }
        }),
      ] }),
    })
    view.current = editor
    setEditorView(editor)
    editor.focus()
    return () => { editor.destroy(); view.current = null }
    // Recreate state after loading their version, so undo cannot resurrect a discarded draft.
  }, [draft.generation, editable, review, sources, typewriter, m.manuscript, m.editTable, m.phraseCurrentMatch, m.phraseOnLine, m.phraseReplacedMatches, m.phraseReplacedLine])
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    editor.dispatch({ effects: typewriter.reconfigure(typewriterExtension(typewriterMode)) })
    if (typewriterMode) requestAnimationFrame(() => { if (view.current === editor && editor.dom.isConnected) centerCaretInView(editor) })
  }, [typewriterMode, typewriter, draft.generation])
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    const text = editor.state.doc.toString()
    if (text !== draft.body) editor.dispatch({ changes: replaceChange(text, draft.body) })
  }, [draft.body])
  useEffect(() => { view.current?.dispatch({ effects: editable.reconfigure(lockedState(locked)) }) }, [locked, editable, draft.generation])
  const bindFlush = host.bindFlush
  useEffect(() => {
    bindFlush?.(() => latest.current.flush())
    return () => bindFlush?.(null)
  }, [bindFlush])
  useSaver(() => latest.current.flush())
  useEffect(() => {
    const leave = (event: BeforeUnloadEvent) => { if (latest.current.state !== 'saved') { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', leave)
    return () => window.removeEventListener('beforeunload', leave)
  }, [])
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    editor.dispatch({ effects: sources.reconfigure(EditorView.decorations.of(quoteDecorations(draft.body, host.sourceQuote))) })
  }, [draft.body, draft.generation, host.sourceQuote, sources])
  // Shot quotes are searched here only: after a pause, for a new editor, or when the shots change. In between, the
  // editor state maps the last result through each edit.
  const passedFor = useRef<EditorView | null>(null)
  useEffect(() => {
    if (!editorView || view.current !== editorView) return
    const text = editorView.state.doc.toString()
    // Mid-typing: the pause that follows runs the pass on the newer text
    if (passedFor.current === editorView && measured !== text) return
    passedFor.current = editorView
    const next = nextAnchors(text, shots, anchorsIn(editorView.state))
    editorView.dispatch({ effects: setAnchors.of(next) })
    setPassAnchors(next)
  }, [settled, shots, editorView])
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    const protectedRanges = [...edits.map(item => textEditAnchor(draft.body, item.edit)),
      ...anchorsIn(editor.state).map(anchor => anchor.status === 'unique' ? { from: anchor.from, to: anchor.to } : null),
      host.sourceQuote ? textEditAnchor(draft.body, { find: host.sourceQuote }) : null,
    ].filter((range): range is { from: number; to: number } => range !== null)
    editor.dispatch({ effects: markdownProtected.of(protectedRanges) })
  }, [draft.body, draft.generation, edits, anchors, host.sourceQuote])
  useEffect(() => {
    const editor = view.current
    const range = host.sourceQuote ? textEditAnchor(latest.current.body, { find: host.sourceQuote }) : null
    if (editor && range) editor.dispatch({ selection: { anchor: range.from }, effects: EditorView.scrollIntoView(range.from, { y: 'center' }) })
  }, [host.sourceQuote, draft.generation])
  const resolve = async (action: 'accept' | 'reject', selected: ReviewEdit[]) => {
    if (reviewing || draft.pendingReview || draft.conflict) return
    setReviewing(true); setError(null)
    try {
      if (action === 'reject') await host.rejectEdits?.(selected)
      else {
        if (!await latest.current.flush()) return
        const body = latest.current.body
        const applicable = selected.filter(item => item.edit.status === 'pending' && textEditAnchor(body, item.edit))
        if (!applicable.length) return
        const next = applyTextEdits(body, applicable.map(item => item.edit))
        if (next === null) { setError(new Error(m.overlap)); return }
        // CodeMirror owns local undo; the draft controller owns serialized revision-checked saves.
        view.current?.dispatch({ changes: replaceChange(view.current.state.doc.toString(), next) })
        await latest.current.accept(next, applicable)
      }
    } catch (cause) { setError(cause) }
    finally { setReviewing(false) }
  }
  const resolveRef = useRef(resolve)
  resolveRef.current = resolve
  useEffect(() => {
    const labels = { accept: m.accept, reject: m.reject, stale: m.stale,
      label: (number: number, summary: string) => m.editLabel(f.number(number), summary),
      acceptEdit: (number: number) => m.acceptEdit(f.number(number)), rejectEdit: (number: number) => m.rejectEdit(f.number(number)) }
    view.current?.dispatch({ effects: review.reconfigure(EditorView.decorations.of(reviewDecorations(draft.body, edits, locked, labels, (action, selected) => void resolveRef.current(action, selected)))) })
  }, [draft.body, edits, locked, m, f, review, draft.generation])
  const nextEdit = (direction: number) => {
    if (!edits.length) return
    const index = reviewPosition < 0 ? (direction > 0 ? 0 : edits.length - 1) : (reviewPosition + direction + edits.length) % edits.length
    setReviewPosition(index)
    const from = textEditAnchor(draft.body, edits[index]!.edit)?.from ?? draft.body.length
    view.current?.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'center' }) })
    view.current?.focus()
  }
  const send = async (action: WritingAction, target = selection) => {
    if (!target || !host.session || !host.sendSelection || locked) return
    setSending(true); setError(null)
    try {
      if (!await latest.current.flush()) return
      const chapter = [...writingChapters(latest.current.body)].reverse().find(chapter => chapter.from <= target.from)?.title ?? m.preamble
      await host.sendSelection(action, chapter, target.text, action === 'shots' ? scriptName.trim() : instruction)
      setActionRequest(null); setInstruction('')
    } catch (cause) { setError(cause) }
    finally { setSending(false) }
  }
  const chooseAction = (action: WritingAction, target: SelectionRange) => {
    if (action === 'ask' || action === 'shots') setActionRequest({ action, target })
    else void send(action, target)
  }
  const openSource = (shot: PassageShot) => {
    // A conflict keeps the draft here, and an editor closed during the save no longer decides where the author goes
    void latest.current.flush().then(saved => { if (saved && view.current) return host.openShot?.(shot) }).catch(setError)
  }
  /** Replace all is one revision of its own: earlier typing is saved first and the replacement is saved at once. */
  const replaceAllMatches = async () => {
    const editor = view.current
    // A second trigger during the first save would replace inside the text the first one inserted.
    if (!editor || locked || replacingAll.current) return 0
    replacingAll.current = true
    setError(null)
    try {
      return await replaceAfterFlush(editor, () => latest.current.flush(), () => view.current === editor)
    } catch (cause) { setError(cause); return 0 }
    finally { replacingAll.current = false }
  }
  const closeFind = () => { const editor = view.current; if (editor) { closeSearchPanel(editor); editor.focus() } }
  const close = async () => {
    setBusy(true); setError(null)
    try { if (await draft.flush()) host.onClose() }
    catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  const loadHistory = async (more = false) => {
    setBusy(true); setError(null)
    try {
      const result = await host.history(more ? versions.at(-1)?.revision : undefined)
      setVersions(previous => more ? [...previous, ...result.versions] : result.versions)
      setHasMore(result.hasMore)
    } catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  const startImport = () => { draft.beginEdit(); importPosition.current = view.current?.state.selection.main ?? { from: 0, to: 0 }; setImporting(true) }
  const startSplit = () => { void draft.flush().then(saved => { if (saved) setSplitting(true) }).catch(setError) }
  const startWork = () => { void draft.flush().then(saved => { if (saved) host.turnIntoWork?.(latest.current.body, latest.current.revision) }).catch(setError) }
  const toggleHistory = () => { setShowHistory(!showHistory); setChosen(null); setShowDiff(false); if (!showHistory) void loadHistory() }
  const restoreSingleHunk = async (hunk: DiffHunk) => {
    if (locked || busy) return
    const next = applyRestoreHunk(latest.current.body, hunk)
    if (next === latest.current.body) return
    setBusy(true); setError(null)
    try {
      const editor = view.current
      if (editor) editor.dispatch({ changes: replaceChange(editor.state.doc.toString(), next), userEvent: 'input.restoreHunk' })
      else draft.edit(next)
      if (await latest.current.flush()) await loadHistory()
    } catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  const restoreWholeVersion = async () => {
    if (chosen?.content.type !== 'text' || locked || busy || chosen.isCurrent) return
    const next = chosen.content.body
    setBusy(true); setError(null)
    try {
      const editor = view.current
      if (editor) editor.dispatch({ changes: replaceChange(editor.state.doc.toString(), next), userEvent: 'input.restore' })
      else draft.edit(next)
      if (await latest.current.flush()) { setShowDiff(false); setChosen(null); await loadHistory() }
    } catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  const canAccept = edits.some(item => item.edit.status === 'pending' && textEditAnchor(draft.body, item.edit))
  // RFC 0060: what the page's buttons and keys already do, for the command palette
  const command = (id: string, text: Pick<Command, 'label' | 'keywords'>, run: () => void, options: { shortcut?: string; enabled?: () => boolean } = {}): Command =>
    ({ id: `writing.${id}`, scope: 'writing', ...text, ...(options.shortcut ? { shortcut: options.shortcut } : {}), enabled: options.enabled ?? (() => true), run })
  const unlocked = () => !locked
  const inEditor = (action: (editor: EditorView) => unknown) => () => { if (view.current) action(view.current) }
  useCommands([
    command('undo', commandText(commandMessages, 'undo', locale, commandSynonyms.undo), inEditor(undo), { shortcut: 'Mod Z', enabled: () => !locked && !!view.current && undoDepth(view.current.state) > 0 }),
    command('redo', commandText(commandMessages, 'redo', locale, commandSynonyms.redo), inEditor(redo), { shortcut: 'Mod ⇧ Z', enabled: () => !locked && !!view.current && redoDepth(view.current.state) > 0 }),
    command('find', commandText(writingMessages, 'find', locale, commandSynonyms.find), inEditor(openSearchPanel), { shortcut: 'Mod F' }),
    command('replace', commandText(writingMessages, 'replace', locale, commandSynonyms.replace), inEditor(editor => { openSearchPanel(editor); findBridge.current.openReplace() }), { enabled: unlocked }),
    command('bold', commandText(commandMessages, 'bold', locale), inEditor(toggleBold), { shortcut: 'Mod B', enabled: unlocked }),
    command('italic', commandText(commandMessages, 'italic', locale), inEditor(toggleItalic), { shortcut: 'Mod I', enabled: unlocked }),
    ...(host.sendSelection ? (['rewrite', 'continue', 'expand', 'ask', ...(host.embedded ? [] : ['shots', 'extract'] as const)] as const).map(action =>
      command(action, commandText(writingMessages, action, locale, commandSynonyms.agent), () => { if (selection) chooseAction(action, selection) }, { enabled: () => !!selection && !!host.session && !locked && !sending })) : []),
    ...(edits.length ? [
      command('next-edit', commandText(writingMessages, 'nextEdit', locale, commandSynonyms.review), () => nextEdit(1)),
      command('previous-edit', commandText(writingMessages, 'previousEdit', locale, commandSynonyms.review), () => nextEdit(-1)),
      command('accept-all', commandText(writingMessages, 'acceptAll', locale, commandSynonyms.review), () => void resolve('accept', edits), { enabled: () => !locked && canAccept }),
      command('reject-all', commandText(writingMessages, 'rejectAll', locale, commandSynonyms.review), () => void resolve('reject', edits), { enabled: unlocked }),
    ] : []),
    ...(agentPanel ? [command('agent', commandText(writingMessages, 'agentPanel', locale, commandSynonyms.sessions), agentPanel.toggle)] : []),
    command('focus-mode', commandText(writingMessages, 'focusMode', locale), () => { setFocusMode(on => !on); view.current?.focus() }),
    command('typewriter-mode', commandText(writingMessages, 'typewriterMode', locale), () => { setTypewriterMode(on => !on); view.current?.focus() }),
    command('history', commandText(writingMessages, 'history', locale, commandSynonyms.history), toggleHistory),
    ...(host.upload ? [command('import', commandText(writingMessages, 'import', locale, commandSynonyms.importText), startImport, { enabled: unlocked })] : []),
    ...(host.split ? [command('split', commandText(writingMessages, 'split', locale, commandSynonyms.splitText), startSplit, { enabled: () => !locked && chapters.length > 0 })] : []),
    ...(host.turnIntoWork ? [command('turn-into-work', commandText(writingMessages, 'turnIntoWork', locale, commandSynonyms.newWork), startWork, { enabled: () => !locked && !busy })] : []),
    ...(host.embedded ? [] : [command('close', commandText(writingMessages, 'close', locale, commandSynonyms.close), () => void close(), { shortcut: 'Esc', enabled: () => !busy && (!locked || readOnly) })]),
  ])
  return <section data-saves-itself="" data-command-scope="writing" className={`vis-writing-editor${host.embedded ? ' is-embedded' : agentPanel ? ' is-beside' : ''}${focusMode ? ' is-focus' : ''}`} {...(host.embedded && !focusMode ? { role: 'region' } : { role: 'dialog', ...(agentPanel && !focusMode ? { [COVERS_APP_ATTRIBUTE]: '' } : focusMode ? { [COVERS_APP_ATTRIBUTE]: '', 'aria-modal': true } : { 'aria-modal': true }) })} aria-label={m.title} onKeyDown={event => {
    event.stopPropagation()
    if ((!host.embedded && !agentPanel) || focusMode) containDialogFocus(event)
    // Escape during composition cancels the candidate; it must not close the page or exit focus.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key !== 'Escape' || importing || showHistory || showDiff || splitting || actionRequest) return
    if (view.current && searchPanelOpen(view.current.state)) { event.preventDefault(); closeFind() }
    else if (focusMode) { event.preventDefault(); setFocusMode(false); view.current?.focus() }
    else if (!host.embedded) { event.preventDefault(); void close() }
  }}>
    <header className="vis-writing-header">{host.embedded || focusMode ? null : <button aria-label={m.close} disabled={busy || (locked && !readOnly)} onClick={() => void close()}><CloseIcon /></button>}
      {/* Embedded, the page around it already says where the author is */}
      <div>{host.embedded || focusMode ? null : <span className="vis-writing-eyebrow">{m.title}{edits.length ? ` · ${m.reviewCount(f.number(edits.length))}` : ''}</span>}<h1>{host.node.title ?? m.manuscript}</h1></div>
      {focusMode ? null : headerMeta}
      <span className={`vis-writing-save is-${draft.state}`} role="status"><i aria-hidden="true" />{draft.state === 'saved' ? m.saved : draft.state === 'unsaved' ? m.unsaved : draft.state === 'conflict' ? '' : m.saving}</span>
      {draft.error ? <button onClick={() => void draft.flush().catch(setError)}>{m.retry}</button> : null}
      {focusMode ? null : headerActions}
      {!focusMode && host.upload ? <button disabled={locked} onClick={startImport}>{m.import}</button> : null}
      {!focusMode && host.split ? <button disabled={locked || !chapters.length} onClick={startSplit}>{m.split}</button> : null}
      {!focusMode && host.turnIntoWork ? <button disabled={locked || busy} onClick={startWork}>{m.turnIntoWork}</button> : null}
      <button className="vis-writing-mode-toggle" aria-label={m.typewriterMode} aria-pressed={typewriterMode} title={m.typewriterMode} onClick={() => { setTypewriterMode(on => !on); view.current?.focus() }}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true"><path d="M2.5 8h11M4.5 4.5h7M4.5 11.5h7" /></svg>
      </button>
      <button className="vis-writing-mode-toggle" aria-label={focusMode ? m.exitFocus : m.focusMode} aria-pressed={focusMode} title={focusMode ? m.exitFocus : m.focusMode} onClick={() => { setFocusMode(on => !on); view.current?.focus() }}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{focusMode ? <path d="M6 2.5v3.5H2.5M10 2.5v3.5h3.5M6 13.5V10H2.5M10 13.5V10h3.5" /> : <path d="M2.5 6V2.5H6M13.5 6V2.5H10M2.5 10v3.5H6M13.5 10v3.5H10" />}</svg>{focusMode ? m.exitFocus : null}
      </button>
      {focusMode ? null : <button aria-pressed={showHistory} onClick={toggleHistory}>{m.history}</button>}
      {focusMode ? null : host.sideControl}
      {!focusMode && agentPanel ? <button className="vis-writing-agent" aria-label={m.agentPanel} title={m.agentPanel} aria-expanded={agentPanel.open} onClick={agentPanel.toggle}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 2.75h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7.25L4.5 13.25v-2.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" /></svg>{m.agentShort}</button> : null}
    </header>
    {host.readOnly ? <div className="vis-writing-review-bar" role="note"><span>{host.readOnly.reason}</span>{host.readOnly.action ? <button onClick={host.readOnly.action.run}>{host.readOnly.action.label}</button> : null}</div> : null}
    {edits.length > 0 && <div className="vis-writing-review-bar"><span>{m.reviewCount(f.number(edits.length))}</span>
      <button className="is-primary" disabled={locked || !canAccept} onClick={() => void resolve('accept', edits)}>{m.acceptAll}</button>
      <button disabled={locked} onClick={() => void resolve('reject', edits)}>{m.rejectAll}</button>
      <button aria-label={m.previousEdit} onClick={() => nextEdit(-1)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m15 5-7 7 7 7" /></svg></button>
      <button aria-label={m.nextEdit} onClick={() => nextEdit(1)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m9 5 7 7-7 7" /></svg></button>
    </div>}
    {(host.session?.working || sending) && <div className="vis-writing-working" role="status">{m.working(host.session?.title ?? '')}</div>}
    {host.sourceQuote && !textEditAnchor(draft.body, { find: host.sourceQuote }) && <p className="vis-writing-working" role="status">{m.sourceStale}</p>}
    {draft.conflict && <div className="vis-writing-conflict" role="alert"><span>{host.lastWriter?.() ? m.conflict(host.lastWriter()!) : m.conflictUnknown}</span>
      <button onClick={() => { draft.loadTheirs(); setCopied(false) }}>{m.loadTheirs}</button>
      <button onClick={() => { draft.keepMine(); setCopied(false) }}>{m.keepMine}</button>
      <button onClick={() => { void navigator.clipboard.writeText(draft.body).then(() => setCopied(true)).catch(setError) }}>{copied ? m.copied : m.copyDraft}</button>
      {draft.latest ? <details className="vis-writing-theirs"><summary>{m.showTheirs}</summary><pre>{draft.latest.body}</pre></details> : null}</div>}
    {error || draft.error ? <p className="vis-writing-error" role="alert">{describeError(error ?? draft.error, locale)}</p> : null}
    <div className="vis-writing-layout">{host.embedded || focusMode ? null : <ChapterOutline chapters={chapters} current={current?.from} label={m.outline} empty={m.noChapters} render={chapter => <div key={chapter.from} className="vis-writing-chapter"><button aria-current={current?.from === chapter.from ? 'location' : undefined} style={{ paddingInlineStart: 14 + (chapter.level - 1) * 12 }} onClick={() => {
        const editor = view.current
        if (!editor) return
        const from = Math.min(chapter.from, editor.state.doc.length)
        editor.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 28 }) }); editor.focus()
      }}>{chapter.title}</button>{host.sendSelection ? <details><summary aria-label={m.chapterMenu(chapter.title)}>···</summary><div>{(['shots', 'extract'] as const).map(action => <button key={action} disabled={!host.session || locked || sending} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); chooseAction(action, { from: chapter.from, to: chapter.to, text: latest.current.body.slice(chapter.from, chapter.to) }) }}>{m[action]}</button>)}{!host.session && <NoSession open={agentPanel?.show} />}</div></details> : null}</div>} />}
    <main className="vis-writing-main">
      {selection && !locked && !findDom && host.sendSelection && <SelectionActions editor={editorView} selection={selection} hasSession={!!host.session} sending={sending} action={chooseAction} canvasActions={!host.embedded} openAgent={agentPanel?.show} />}
      <SourceMarkers editor={editorView} body={draft.body} anchors={anchors} shots={shots} open={openSource} />
      <div ref={mount} className={`vis-writing-codemirror${typewriterMode ? ' is-typewriter' : ''}`} />
      {findDom && editorView && createPortal(<FindPanel view={editorView} replacing={replacing} setReplacing={setReplacing} locked={locked} close={closeFind} replaceAll={replaceAllMatches} />, findDom)}</main>
      {showHistory && !focusMode && <aside className="vis-writing-history" aria-label={m.history}><header><h2>{m.history}</h2><button aria-label={m.cancel} onClick={() => { setShowHistory(false); setShowDiff(false) }}><CloseIcon /></button></header>
        {!versions.length && <p>{busy ? m.loading : m.noHistory}</p>}
        {versions.map(version => <button key={version.revision} aria-pressed={chosen?.revision === version.revision} onClick={() => { setChosen(version); setShowDiff(false) }}>
          <strong>{m.version(f.number(version.revision))}{version.isCurrent ? ` · ${m.current}` : ''}</strong><span>{f.dateTime(version.createdAt)}</span>
        </button>)}
        {hasMore && <button disabled={busy} onClick={() => void loadHistory(true)}>{m.more}</button>}
        {chosen?.content.type === 'text' && <><pre>{chosen.content.body}</pre>
          <div className="vis-writing-history-actions">
            {!chosen.isCurrent && <button type="button" onClick={() => setShowDiff(true)}>{m.sideBySideDiff}</button>}
            <button disabled={busy || locked || chosen.isCurrent} onClick={() => void restoreWholeVersion()}>{m.restore}</button>
          </div></>}
      </aside>}
    </div>
    {showDiff && chosen?.content.type === 'text' && !chosen.isCurrent && <RevisionDiff revision={chosen.revision} historicalBody={chosen.content.body} currentBody={draft.body} locked={locked} busy={busy} onRestoreHunk={restoreSingleHunk} onRestoreAll={restoreWholeVersion} onClose={() => { setShowDiff(false); view.current?.focus() }} />}
    {/* Embedded, the document is one chapter: its own headings are sections, and text before them needs no name */}
    {host.embedded
      ? <footer className="vis-writing-footer"><span>{chapters.length ? current?.title ?? '' : ''}</span><DriftList anchors={anchors} shots={shots} open={openSource} />{chapters.length && chapterWords !== words ? <span>{m.sectionWords(f.number(chapterWords))}</span> : null}<span>{m.words(f.number(words))}</span></footer>
      : <footer className="vis-writing-footer"><span>{current?.title ?? m.preamble}</span><DriftList anchors={anchors} shots={shots} open={openSource} /><span>{m.chapterWords(f.number(chapterWords))}</span><span>{m.documentWords(f.number(words))}</span></footer>}
    {actionRequest && <div className="vis-writing-import-backdrop" onKeyDown={event => { event.stopPropagation(); containDialogFocus(event); if (event.key === 'Escape' && !sending) { event.preventDefault(); setActionRequest(null); view.current?.focus() } }}>
      <section role="dialog" aria-modal="true" aria-label={m[actionRequest.action]} className="vis-writing-import vis-writing-action-dialog">
        <h2>{m[actionRequest.action]}</h2>
        <form onSubmit={event => { event.preventDefault(); void send(actionRequest.action, actionRequest.target) }}>
          {actionRequest.action === 'shots' ? <label>{m.targetScript}<input aria-label={m.targetScript} placeholder={m.newScript} list="vis-writing-script-names" maxLength={60} value={scriptName} onChange={event => setScriptName(event.target.value)} autoFocus /><datalist id="vis-writing-script-names">{host.scripts?.map(title => <option key={title} value={title} />)}</datalist></label> : <label>{m.instruction}<input aria-label={m.instruction} value={instruction} onChange={event => setInstruction(event.target.value)} autoFocus /></label>}
          <footer><button type="button" disabled={sending} onClick={() => { setActionRequest(null); view.current?.focus() }}>{m.cancel}</button><button className="is-primary" disabled={sending || (actionRequest.action === 'ask' && !instruction.trim())}>{m.send}</button></footer>
        </form>
      </section>
    </div>}
    {splitting && <SplitDialog host={host} body={draft.body} revision={draft.revision} close={() => { setSplitting(false); view.current?.focus() }} />}
    {importing && host.upload && <WritingImportDialog blocked={draft.conflict} upload={host.upload} close={() => { setImporting(false); view.current?.focus() }} insert={async preview => {
      if (latest.current.conflict) return
      const editor = view.current
      if (!editor) return
      const { from, to } = importPosition.current
      const doc = editor.state.doc
      const insert = blockInsert(doc.sliceString(Math.max(0, from - 2), from), doc.sliceString(to, Math.min(doc.length, to + 2)), preview.body)
      editor.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true })
    }} />}
  </section>
}
