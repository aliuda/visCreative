import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SHOT_LIMITS, type ShotLabel } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { shotMessages } from './shot-messages'
import { flagValues, shotRows, validLabel, type LabelDraft, type ShotStore } from './model/shots'

/** Remembered for the editor session, so the section stays as the author left it from source to source */
let sectionOpen = true

type Span = { startMs: number; endMs: number }

/**
 * RFC 0058 2.2: the shots of the video in the source monitor and the labels written on them. Detection runs only when the
 * author asks. Rows state measurements in words; nothing here judges the picture or changes the timeline.
 */
export function ShotList({ store, time, onSeek }: { store: ShotStore; time(ms: number): string; onSeek(ms: number): void }) {
  const s = useMessages(shotMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const state = useSyncExternalStore(store.subscribe, store.state, store.state)
  const [open, setOpen] = useState(sectionOpen)
  const root = useRef<HTMLElement>(null)
  // The field that takes the keyboard when it appears; one that reappears with its source must not
  const focusField = useRef<string | null>(null)
  useEffect(() => { void store.refresh() }, [store])

  const { detection } = state
  const rows = shotRows(state)
  const range = (span: Span) => s.range(time(span.startMs), time(span.endMs))
  const rounded = (value: number) => f.number(Math.round(value * 10) / 10)
  /** A finished action often removes the control that had the focus; keys must then still land in the monitor */
  const keepFocus = (selector: string) => requestAnimationFrame(() => {
    if (document.activeElement && document.activeElement !== document.body) return
    const target = root.current?.querySelector<HTMLElement>(selector) ?? root.current?.closest<HTMLElement>('.vis-tl-source-monitor')
    target?.focus({ preventScroll: true })
  })
  const rowSelector = (key: string) => `[data-shot-row=${JSON.stringify(key)}]`
  const edit = (label: ShotLabel) => { focusField.current = store.startEdit(label) }
  const add = (span: Span) => { focusField.current = store.startAdd(span) }
  const save = async (draft: LabelDraft, row: string) => {
    keepFocus(await store.save(draft.key) ? rowSelector(row) : `[data-label-field=${JSON.stringify(draft.key)}]`)
  }
  const cancel = (draft: LabelDraft, row: string) => { store.cancel(draft.key); keepFocus(rowSelector(row)) }
  const remove = async (label: ShotLabel) => { await store.remove(label); keepFocus('.vis-tl-shot-undo') }
  const undo = async () => { await store.undoRemove(); keepFocus('.vis-tl-shot-undo') }

  const removed = state.removed.at(-1)
  return <section ref={root} className={`vis-tl-shots${open ? '' : ' is-closed'}`} aria-label={s.shots}>
    <div className="vis-tl-shots-heading">
      <button type="button" aria-expanded={open} onClick={() => { sectionOpen = !open; setOpen(!open) }}>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d={open ? 'm4 6 4 4 4-4' : 'm10 4-4 4 4 4'} /></svg>{s.shots}
      </button>
      {open && detection.status === 'ready' ? <span>{s.shotCount(f.number(state.shots.length), !!state.nextCursor)}</span> : null}
    </div>
    {open ? <div className="vis-tl-shots-body">
      {detection.status === 'idle' ? <div className="vis-tl-shots-start"><p>{s.detectHint}</p><button type="button" onClick={() => void store.detect()}>{s.detect}</button></div> : null}
      {detection.status === 'detecting' ? <p role="status">{s.detecting}</p> : null}
      {detection.status === 'failed' ? <div className="vis-tl-shots-start"><p className="is-error" role="alert">{describeError(detection.error, locale)}</p>
        <button type="button" onClick={() => void store.detect()}>{s.detectAgain}</button></div> : null}
      {detection.status === 'ready' ? <>
        <p>{s.reference(rounded(detection.reference.blackShare * 100), rounded(detection.reference.blur), rounded(detection.reference.shakePercent))}</p>
        {detection.unavailable.length ? <p className="vis-tl-shots-note">{s.unavailable(detection.unavailable.map(metric => s[`metric_${metric}`]).join(s.listJoin))}</p> : null}
        {detection.truncated ? <p className="vis-tl-shots-note">{s.truncated(f.number(SHOT_LIMITS.shots))}</p> : null}
        {state.shots.length ? null : <p>{s.noShots}</p>}
      </> : null}
      {state.labelsError ? <div className="vis-tl-shots-start"><p className="is-error" role="alert">{s.labelsFailed} {describeError(state.labelsError, locale)}</p>
        <button type="button" onClick={() => void store.refresh()}>{s.retry}</button></div> : null}
      {removed || state.problem ? <div className="vis-tl-shot-removed">
        {state.problem ? <p className="is-error" role="alert">{state.problem === 'changed' ? s.changedBeforeDelete : describeError(state.problem.error, locale)}</p> : null}
        {removed ? <p role="status">{s.deleted(removed.text)}{removed.editedBy === 'agent' ? ` ${s.undoOwner}` : ''}</p> : null}
        <div className="vis-tl-shot-actions">
          {removed ? <button type="button" className="vis-tl-shot-undo" disabled={state.restoring} onClick={() => void undo()}>{s.undo}</button> : null}
          <button type="button" onClick={() => { store.dismiss(); keepFocus('.vis-tl-shot-go') }}>{s.dismiss}</button>
        </div>
      </div> : null}
      {rows.length ? <ol className="vis-tl-shot-list">{rows.map(row => <li key={row.key}
        // The whole row seeks for the pointer; the keyboard has the time button. Controls and text selection keep their clicks.
        onClick={event => { if (!(event.target as Element).closest('button, form') && !window.getSelection()?.toString()) onSeek(row.startMs) }}>
        <div className="vis-tl-shot-head">
          <button type="button" className="vis-tl-shot-go" data-shot-row={row.key} aria-label={s.goTo(range(row))} onClick={() => onSeek(row.startMs)}>{range(row)}</button>
          {row.shot && !row.entries.length ? <button type="button" className="vis-tl-shot-add" aria-label={s.addLabelTo(range(row))} onClick={() => add(row)}>{s.addLabel}</button> : null}
        </div>
        {row.shot?.flags.length ? <ul className="vis-tl-shot-flags">{flagValues(row.shot).map(({ flag, value }) => <li key={flag}>{s[`flag_${flag}`](rounded(value))}</li>)}</ul> : null}
        {row.entries.map(entry => entry.draft
          ? <LabelForm key={entry.key} draft={entry.draft} range={range(entry)} focusField={focusField} error={entry.draft.error === undefined ? undefined : describeError(entry.draft.error, locale)}
            onType={text => store.type(entry.key, text)} onSave={() => void save(entry.draft!, row.key)} onCancel={() => cancel(entry.draft!, row.key)} />
          : <div key={entry.key} className="vis-tl-shot-label">
            {entry.startMs !== row.startMs || entry.endMs !== row.endMs ? <span className="vis-tl-shot-span">{range(entry)}</span> : null}
            <p>{entry.label!.text}</p>
            <div className="vis-tl-shot-actions">
              {entry.label!.editedBy === 'agent' ? <span className="vis-tl-shot-agent">{s.byAgent}</span> : null}
              <button type="button" aria-label={s.editLabelText(entry.label!.text)} disabled={state.removing.has(entry.label!.labelId)} onClick={() => edit(entry.label!)}>{s.editLabel}</button>
              <button type="button" aria-label={s.deleteLabelText(entry.label!.text)} disabled={state.removing.has(entry.label!.labelId)} onClick={() => void remove(entry.label!)}>{s.deleteLabel}</button>
            </div>
          </div>)}
      </li>)}</ol> : null}
      {state.moreError ? <p className="is-error" role="alert">{describeError(state.moreError, locale)}</p> : null}
      {state.nextCursor ? <button type="button" className="vis-tl-shots-more" disabled={state.loadingMore} onClick={() => void store.more()}>{state.loadingMore ? s.loadingMore : s.more}</button> : null}
    </div> : null}
  </section>
}

function LabelForm({ draft, range, focusField, error, onType, onSave, onCancel }: {
  draft: LabelDraft; range: string; focusField: { current: string | null }; error: string | undefined
  onType(text: string): void; onSave(): void; onCancel(): void
}) {
  const s = useMessages(shotMessages)
  const field = useRef<HTMLInputElement>(null)
  // Before the next key: a letter typed right after Edit must not reach the monitor as a shortcut
  useLayoutEffect(() => {
    if (focusField.current !== draft.key) return
    focusField.current = null
    field.current?.focus()
  }, [draft.key, focusField])
  return <form className="vis-tl-shot-form" onSubmit={event => { event.preventDefault(); onSave() }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      // Escape leaves the field, not the monitor around it
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }}>
    <input ref={field} type="text" data-label-field={draft.key} aria-label={s.labelField(range)} placeholder={s.labelPlaceholder} maxLength={SHOT_LIMITS.labelChars} value={draft.text} readOnly={draft.busy}
      onChange={event => onType(event.target.value)} />
    {draft.gone ? <p role="alert">{s.gone}</p> : draft.theirs !== undefined ? <div role="alert"><p>{s.conflict}</p><p className="vis-tl-shot-theirs">{draft.theirs}</p></div> : null}
    {error ? <p className="is-error" role="alert">{error}</p> : null}
    {draft.agent && !draft.gone ? <p>{s.takeOver}</p> : null}
    <div className="vis-tl-shot-actions">
      <button type="submit" disabled={draft.busy || !validLabel(draft.text)}>{draft.busy ? s.saving : draft.theirs !== undefined ? s.saveMine : s.save}</button>
      <button type="button" disabled={draft.busy} onClick={onCancel}>{draft.theirs !== undefined ? s.useTheirs : s.cancel}</button>
    </div>
  </form>
}
