import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { TIMELINE_LIMITS, visibleTextTracks } from '@vis/protocol'
import { commandSynonyms, commandText, useCommands, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { timelineEditorMessages } from '../messages'
import type { TimelineDraft } from '../types'
import type { TrackModes } from '../model/tracks'
import { decodeSubtitleBytes, parseSubtitles, planSubtitleImport, sameScope, scopeCues, serializeSubtitles, subtitleFileName, subtitleFormatOf, SUBTITLE_MAX_BYTES, type SubtitleFormat, type SubtitleScope } from '../model/subtitles'

export type SubtitleMenuProps = {
  draft: TimelineDraft
  tracks?: TrackModes | undefined
  selection: readonly string[]
  title: string | null | undefined
  setNotice(text: string): void
}

const MIME: Record<SubtitleFormat, string> = { srt: 'application/x-subrip;charset=utf-8', vtt: 'text/vtt;charset=utf-8' }

/** Issue #44: SRT / WebVTT import and export beside Add text. Files are read and written in the browser only. */
export function SubtitleMenu({ draft, tracks, selection, title, setNotice }: SubtitleMenuProps) {
  const m = useMessages(timelineEditorMessages)
  const f = useFormat()
  const [open, setOpen] = useState(false)
  const [chosen, setChosen] = useState<SubtitleScope | null>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  // Reading a file is asynchronous; the import plans against the document and locks of the latest render, not the click's.
  const latest = useRef({ draft, tracks, selection })
  latest.current = { draft, tracks, selection }
  useEffect(() => { if (open) panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus() }, [open])
  useEffect(() => { if (draft.conflict) setOpen(false) }, [draft.conflict])

  const { locale } = useLocale()
  // RFC 0060: opens the same menu, whose first item then takes the focus
  useCommands([{ id: 'timeline.subtitles', scope: 'timeline', ...commandText(timelineEditorMessages, 'subtitles', locale, commandSynonyms.subtitles), enabled: () => !draft.conflict, run: () => setOpen(true) }])

  const textTracks = draft.doc.textTracks ?? []
  const label = (index: number) => textTracks[index]!.name ?? m.textTrack(f.number(index + 1))
  const filled = textTracks.flatMap((track, index) => track.clips.length ? [{ track, label: label(index) }] : [])
  const selectedTrack = textTracks.find(track => track.clips.some(clip => selection.includes(clip.id)))?.id
  const trackScope = (trackId: string): SubtitleScope => ({ kind: 'track', trackId })
  const scopes: SubtitleScope[] = [...(visibleTextTracks(draft.doc).length ? [{ kind: 'all' } as const] : []), ...filled.map(entry => trackScope(entry.track.id))]
  const fallback: SubtitleScope | undefined = filled.length === 1 ? trackScope(filled[0]!.track.id)
    : selectedTrack && filled.some(entry => entry.track.id === selectedTrack) ? trackScope(selectedTrack) : scopes[0]
  const scope = chosen !== null && scopes.some(option => sameScope(option, chosen)) ? chosen : fallback
  const cues = scope === undefined ? [] : scopeCues(draft.doc, scope)

  const close = () => { setOpen(false); toggle.current?.focus() }
  const join = (parts: string[]) => parts.join(m.subtitleSeparator)

  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Clearing the value lets the same file be chosen again after an undo
    event.target.value = ''
    if (!file) return
    if (file.size > SUBTITLE_MAX_BYTES) { setNotice(m.subtitlesTooLarge(f.number(SUBTITLE_MAX_BYTES / 1024 / 1024))); return }
    let source: string
    try { source = decodeSubtitleBytes(new Uint8Array(await file.arrayBuffer())) } catch { setNotice(m.subtitlesUnreadable); return }
    const { draft, tracks, selection } = latest.current
    if (draft.conflict) return
    const parsed = parseSubtitles(source, subtitleFormatOf(file.name, file.type))
    const preferTrackId = (draft.doc.textTracks ?? []).find(track => track.clips.some(clip => selection.includes(clip.id)))?.id
    const plan = planSubtitleImport(draft.doc, parsed, { ...(tracks ? { locked: tracks.locked } : {}), ...(preferTrackId ? { preferTrackId } : {}) })
    const skipped = plan.skipped ? [m.subtitlesSkipped(f.number(plan.skipped))] : []
    if (!plan.ok) {
      setNotice(plan.reason === 'locked' ? m.subtitlesLocked : plan.reason === 'full' ? m.subtitlesFull(f.number(TIMELINE_LIMITS.clipsPerTrack)) : join([m.subtitlesNone, ...skipped]))
      return
    }
    // One edit holds every caption, so one undo removes the whole import
    const refused = draft.edit(plan.doc, { immediate: true })
    if (refused) { setNotice(m[refused]); return }
    const index = (plan.doc.textTracks ?? []).findIndex(track => track.id === plan.trackId)
    const name = plan.doc.textTracks![index]!.name ?? m.textTrack(f.number(index + 1))
    setNotice(join([
      m.subtitlesImported(f.number(plan.imported), name),
      ...skipped,
      ...(plan.adjusted ? [m.subtitlesAdjusted(f.number(plan.adjusted))] : []),
      ...(plan.dropped ? [m.subtitlesDropped(f.number(plan.dropped), f.number(TIMELINE_LIMITS.clipsPerTrack))] : []),
    ]))
  }

  const exportAs = (format: SubtitleFormat) => {
    if (!cues.length || scope === undefined) return
    const track = filled.length > 1 && scope.kind === 'track' ? filled.find(entry => entry.track.id === scope.trackId)?.label : undefined
    const name = subtitleFileName(title, format, m.timeline, track)
    const url = URL.createObjectURL(new Blob([serializeSubtitles(cues, format)], { type: MIME[format] }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.rel = 'noopener'
    link.click()
    // The click starts the download synchronously; revoking on the next task keeps the URL alive until it has
    setTimeout(() => URL.revokeObjectURL(url), 0)
    close()
    setNotice(m.subtitlesExported(f.number(cues.length), name))
  }

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') { setOpen(false); return }
    // Keys inside the menu never reach the editor's shortcuts (Space plays, Home seeks, Escape closes the editor)
    event.stopPropagation()
    if (event.key === 'Escape') { event.preventDefault(); close(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[index]?.focus()
  }

  return <div className="vis-tl-subtitles">
    <button ref={toggle} aria-haspopup="menu" aria-expanded={open} title={m.subtitlesHint}
      onKeyDown={event => { if (event.key === ' ' || event.key === 'Enter') event.stopPropagation(); if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) } }}
      onClick={() => setOpen(!open)}>{m.subtitles}</button>
    <input ref={input} type="file" hidden aria-label={m.subtitleFile} accept=".srt,.vtt,text/vtt,application/x-subrip" onChange={event => void importFile(event)} />
    {open && <><div className="vis-tl-menu-backdrop" onPointerDown={() => setOpen(false)} />
      <div ref={panel} className="vis-tl-subtitle-menu" role="menu" aria-label={m.subtitles} onKeyDown={keys}>
        <button role="menuitem" disabled={!!draft.conflict} onClick={() => { close(); input.current?.click() }}>{m.importSubtitles}</button>
        <div role="separator" className="vis-tl-menu-separator" />
        {filled.length > 1 && <div role="group" aria-label={m.exportFrom}>
          <div className="vis-tl-menu-heading" aria-hidden="true">{m.exportFrom}</div>
          {scopes.map(option => {
            const entry = option.kind === 'track' ? filled.find(entry => entry.track.id === option.trackId) : undefined
            const text = entry ? (entry.track.hidden ? m.hiddenTextTrack(entry.label) : entry.label) : m.allVisibleText
            return <button key={option.kind === 'all' ? 'all' : `track:${option.trackId}`} role="menuitemradio" aria-checked={!!scope && sameScope(scope, option)} onClick={() => setChosen(option)}>{text}</button>
          })}
        </div>}
        {(['srt', 'vtt'] as const).map(format => <button key={format} role="menuitem" disabled={!cues.length} title={cues.length ? undefined : m.noSubtitles}
          onClick={() => exportAs(format)}>{format === 'srt' ? m.exportSrt : m.exportVtt}</button>)}
        {!cues.length && <div className="vis-tl-menu-note" aria-hidden="true">{m.noSubtitles}</div>}
      </div></>}
  </div>
}
