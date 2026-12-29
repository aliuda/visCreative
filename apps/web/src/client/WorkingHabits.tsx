import { HABIT_LIMITS, HabitCategory, HabitContent, type HabitDraft, type MethodParams, type MethodResult, type WorkingHabitView } from '@vis/protocol'
import { describeError, Switch, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { habitCategoryMessages } from '@vis/workbench-ui'
import { useEffect, useId, useRef, useState } from 'react'
import { workingHabitsMessages } from './messages'
import { SettingsSelect } from './SettingsSelect'
import { readAllHabits } from './working-habits-loader'
import './working-habits.css'

// RFC 0057 Phase 3: Settings > Working habits. Every write here is the author's own action; an Agent can only leave a
// draft, which waits in this list until the author saves (possibly reworded) or discards it.
type Rpc = { call<T = any>(method: string, params?: any): Promise<T>; onHabitsChanged?(listener: () => void): () => void }
type List = MethodResult<'habit.list'>
type Editor = { kind: 'new' } | { kind: 'edit'; habitId: string; revision: number } | { kind: 'draft'; draftId: string; revision: number }
type Fields = { category: HabitCategory; text: string; enabled: boolean }
type Confirming = { kind: 'delete'; id: string } | { kind: 'discard'; id: string } | null
type Status = 'statusSaved' | 'statusDeleted' | 'statusDiscarded' | 'statusEnabled' | 'statusDisabled'
const CATEGORIES = HabitCategory.options
const rid = () => `web-${crypto.randomUUID()}`
// Accessible names quote the habit; a long one is cut so a screen reader does not read 280 characters per control
const short = (text: string) => text.length > 40 ? `${text.slice(0, 39)}…` : text
const reasonOf = (error: unknown) => (error as { data?: { reason?: unknown } } | null)?.data?.reason
const paramsOf = (error: unknown) => ((error as { data?: { params?: Record<string, unknown> } } | null)?.data?.params ?? {})

export function WorkingHabits({ rpc, active, draftId, onDirtyChange }: { rpc: Rpc; active: boolean; draftId?: string | undefined; onDirtyChange(dirty: boolean): void }) {
  const m = useMessages(workingHabitsMessages)
  const categories = useMessages(habitCategoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const prefix = useId()
  const [list, setList] = useState<List | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [fields, setFields] = useState<Fields>({ category: 'language', text: '', enabled: true })
  const [base, setBase] = useState<Fields>(fields)
  const [confirming, setConfirming] = useState<Confirming>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const reads = useRef(0)
  const textBox = useRef<HTMLTextAreaElement>(null)
  const focused = useRef<string | undefined>(undefined)
  const sought = useRef<string | undefined>(undefined)
  const draftRef = useRef(draftId)
  draftRef.current = draftId
  const dirty = !!editor && JSON.stringify(fields) !== JSON.stringify(base)
  const valid = HabitContent.safeParse({ category: fields.category, text: fields.text }).success
  useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])

  async function refresh(): Promise<List> {
    const attempt = ++reads.current
    const result = await readAllHabits(rpc.call.bind(rpc), draftRef.current)
    if (attempt === reads.current) setList(result)
    return result
  }
  useEffect(() => {
    if (!active) return
    let current = true
    void refresh().catch(cause => { if (current) setError(describeError(cause, locale)) })
    const unsubscribe = rpc.onHabitsChanged?.(() => { void refresh().catch(cause => setError(describeError(cause, locale))) })
    return () => { current = false; reads.current++; unsubscribe?.() }
  }, [active, rpc])
  // A transcript card asks for one draft: open it once it has loaded, unless the author is mid-edit on something else
  useEffect(() => {
    if (!active || !draftId || focused.current === draftId || !list) return
    const draft = list.drafts.find(item => item.draftId === draftId)
    if (!draft) {
      // The card arrived after this list loaded: one reread fetches the draft by id
      if (sought.current !== draftId) { sought.current = draftId; void refresh().catch(() => undefined) }
      return
    }
    focused.current = draftId
    if (!dirty) open({ kind: 'draft', draftId: draft.draftId, revision: draft.revision }, { category: draft.category, text: draft.text, enabled: true })
  }, [active, draftId, list])
  useEffect(() => {
    if (!editor) return
    textBox.current?.focus()
    textBox.current?.scrollIntoView?.({ block: 'nearest' })
  }, [editor])

  function open(next: Editor | null, values: Fields = { category: 'language', text: '', enabled: true }) {
    setEditor(next); setFields(values); setBase(values); setConfirming(null); setError(null); setStatus(null)
  }
  function canLeave() { return !dirty || window.confirm(m.leaveEdits) }
  /** Turns a refusal into what the author can do next; stale rows reload so the next try starts from the truth. */
  async function fail(cause: unknown) {
    const reason = reasonOf(cause)
    if (reason === 'habit.budget_full') {
      const params = paramsOf(cause)
      return setError(m.budgetFull(format.number(Number(params.tokens) || 0), format.number(Number(params.limit) || HABIT_LIMITS.budget)))
    }
    if (reason === 'memory.secret_like') return setError(m.secretLike)
    if (reason === 'habit.revision_conflict' || reason === 'habit.not_found' || reason === 'habit.draft_not_found') {
      const latest = await refresh().catch(() => null)
      const habit = editor?.kind === 'edit' ? latest?.habits.find(item => item.habitId === editor.habitId) : undefined
      if (reason === 'habit.revision_conflict' && habit) open({ kind: 'edit', habitId: habit.habitId, revision: habit.revision }, { category: habit.category, text: habit.text, enabled: habit.enabled })
      else if (reason !== 'habit.revision_conflict') open(null)
      return setError(reason === 'habit.revision_conflict' ? m.conflict : reason === 'habit.not_found' ? m.notFound : m.draftNotFound)
    }
    setError(describeError(cause, locale))
  }
  async function run(action: () => Promise<unknown>, done: Status) {
    if (busy) return
    setBusy(true); setError(null); setStatus(null)
    try { await action(); setStatus(done); await refresh() }
    catch (cause) { await fail(cause) }
    finally { setBusy(false) }
  }

  function save() {
    if (!editor || !valid || busy) return
    const content = { category: fields.category, text: fields.text.trim() }
    void run(async () => {
      if (editor.kind === 'edit') {
        await rpc.call('habit.update', { requestId: rid(), habitId: editor.habitId, expectedRevision: editor.revision, ...content, enabled: fields.enabled } satisfies MethodParams<'habit.update'>)
      } else {
        await rpc.call('habit.create', { requestId: rid(), ...content, enabled: fields.enabled, ...(editor.kind === 'draft' ? { draftId: editor.draftId, expectedRevision: editor.revision } : {}) } satisfies MethodParams<'habit.create'>)
      }
      open(null)
    }, 'statusSaved')
  }
  const toggle = (habit: WorkingHabitView, enabled: boolean) => run(() => rpc.call('habit.update', { requestId: rid(), habitId: habit.habitId, expectedRevision: habit.revision, enabled }), enabled ? 'statusEnabled' : 'statusDisabled')
  const remove = (habit: WorkingHabitView) => run(async () => {
    await rpc.call('habit.delete', { requestId: rid(), habitId: habit.habitId, expectedRevision: habit.revision })
    if (editor?.kind === 'edit' && editor.habitId === habit.habitId) open(null)
    setConfirming(null)
  }, 'statusDeleted')
  const discard = (draft: HabitDraft) => run(async () => {
    await rpc.call('habit.discardDraft', { draftId: draft.draftId, expectedRevision: draft.revision })
    if (editor?.kind === 'draft' && editor.draftId === draft.draftId) open(null)
    setConfirming(null)
  }, 'statusDiscarded')

  const budget = list?.budget ?? { tokens: 0, limit: HABIT_LIMITS.budget }
  const share = Math.min(100, budget.tokens / budget.limit * 100)
  const editorTitle = editor?.kind === 'draft' ? m.draftTitle : editor?.kind === 'edit' ? m.editTitle : m.newTitle
  // Settings is one form already, so the editor is a labelled group with its own Save rather than a nested form
  const form = () => <div className="working-habits-editor" role="group" aria-label={editorTitle}>
    <h4>{editorTitle}</h4>
    {editor?.kind === 'draft' ? <p className="provider-settings-hint">{m.draftNote}</p> : null}
    <fieldset disabled={busy}>
      <label htmlFor={`${prefix}-category`}>{m.category}</label>
      <SettingsSelect id={`${prefix}-category`} value={fields.category} aria-describedby={`${prefix}-category-hint`} onChange={event => setFields({ ...fields, category: event.currentTarget.value as HabitCategory })}>
        {CATEGORIES.map(category => <option key={category} value={category}>{categories[category]}</option>)}
      </SettingsSelect>
      <small id={`${prefix}-category-hint`} className="working-habits-field-hint">{m[`hint_${fields.category}`]}</small>
      <label htmlFor={`${prefix}-text`}>{m.text}</label>
      {/* One line by contract: line breaks become spaces as they are typed or pasted */}
      <textarea ref={textBox} id={`${prefix}-text`} rows={2} value={fields.text} maxLength={HABIT_LIMITS.text} placeholder={m.placeholder} aria-describedby={`${prefix}-counter`}
        onChange={event => setFields({ ...fields, text: event.currentTarget.value.replace(/[\r\n]+/g, ' ') })}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); save() } }} />
      <small id={`${prefix}-counter`} className={`working-habits-counter${fields.text.length >= HABIT_LIMITS.text ? ' is-full' : ''}`}>{m.counter(format.number(fields.text.length), format.number(HABIT_LIMITS.text))}</small>
      <label className="working-habits-check"><input type="checkbox" checked={fields.enabled} onChange={event => setFields({ ...fields, enabled: event.currentTarget.checked })} />{m.enabled}</label>
    </fieldset>
    <div className="working-habits-actions">
      <button type="button" className="is-primary" disabled={busy || !valid || (editor?.kind === 'edit' && !dirty)} onClick={save}>{editor?.kind === 'draft' ? m.saveDraft : m.save}</button>
      <button type="button" disabled={busy} onClick={() => { if (canLeave()) open(null) }}>{m.cancel}</button>
    </div>
  </div>
  const confirmRow = (ask: string, confirm: string, action: () => void) => <div className="working-habits-confirm" role="group" aria-label={ask}>
    <span>{ask}</span>
    <button type="button" className="is-danger" disabled={busy} onClick={action}>{confirm}</button>
    <button type="button" disabled={busy} onClick={() => setConfirming(null)}>{m.cancel}</button>
  </div>

  return <section hidden={!active} className="working-habits" aria-label={m.title}>
    <header><h2>{m.title}</h2><button type="button" disabled={busy} onClick={() => { setError(null); void refresh().catch(cause => setError(describeError(cause, locale))) }}>{m.refresh}</button></header>
    <p className="provider-settings-hint">{m.hint}</p>
    <p className="provider-settings-hint">{m.scope}</p>
    <div className="working-habits-budget">
      <div className="working-habits-meter" role="meter" aria-label={m.budgetLabel} aria-valuemin={0} aria-valuemax={budget.limit} aria-valuenow={Math.min(budget.tokens, budget.limit)}
        aria-valuetext={m.budget(format.number(budget.tokens), format.number(budget.limit))}>
        <span className="working-habits-meter-label">{m.budgetLabel}</span>
        <span className={`working-habits-meter-track${share >= 85 ? ' is-near' : ''}`}><span style={{ width: `${share}%` }} /></span>
        <span className="working-habits-meter-value">{m.budget(format.number(budget.tokens), format.number(budget.limit))}</span>
      </div>
      <p className="provider-settings-hint">{m.budgetHint(format.number(budget.limit))}</p>
    </div>
    {error ? <p role="alert" className="provider-settings-error">{error}</p> : null}
    {status ? <p role="status" className="working-habits-status">{m[status]}</p> : null}
    {!list ? <p role="status">{m.loading}</p> : <>
      {list.drafts.length ? <>
        <h3>{m.drafts(format.number(list.drafts.length))}</h3>
        <ul className="working-habits-list is-drafts" aria-label={m.draftList}>{list.drafts.map(draft => <li key={draft.draftId} className="working-habits-draft">
          {editor?.kind === 'draft' && editor.draftId === draft.draftId ? form() : <>
            <div className="working-habits-row">
              <span className="working-habits-agent">{m.draftBadge}</span>
              <span className="working-habits-category">{categories[draft.category]}</span>
              <p>{draft.text}</p>
            </div>
            {confirming?.kind === 'discard' && confirming.id === draft.draftId ? confirmRow(m.discardAsk, m.discardConfirm, () => void discard(draft)) : <div className="working-habits-actions">
              <button type="button" disabled={busy} aria-label={m.reviewName(short(draft.text))} onClick={() => { if (canLeave()) open({ kind: 'draft', draftId: draft.draftId, revision: draft.revision }, { category: draft.category, text: draft.text, enabled: true }) }}>{m.review}</button>
              <button type="button" disabled={busy} aria-label={m.discardName(short(draft.text))} onClick={() => setConfirming({ kind: 'discard', id: draft.draftId })}>{m.discard}</button>
            </div>}
          </>}
        </li>)}</ul>
      </> : null}
      <div className="working-habits-saved-head">
        <h3>{m.saved(list.habits.length ? format.number(list.habits.length) : '')}</h3>
        <button type="button" disabled={busy || editor?.kind === 'new'} onClick={() => { if (canLeave()) open({ kind: 'new' }) }}>{m.create}</button>
      </div>
      {editor?.kind === 'new' ? form() : null}
      {!list.habits.length && editor?.kind !== 'new' ? <p className="working-habits-empty">{m.empty}</p> : null}
      {list.habits.length ? <ul className="working-habits-list" aria-label={m.savedList}>{list.habits.map(habit => <li key={habit.habitId} className={habit.enabled ? undefined : 'is-disabled'}>
        {editor?.kind === 'edit' && editor.habitId === habit.habitId ? form() : <>
          <div className="working-habits-row">
            <span className="working-habits-category">{categories[habit.category]}</span>
            <p>{habit.text}</p>
            {!habit.enabled ? <span className="working-habits-off">{m.disabledBadge}</span> : null}
          </div>
          {confirming?.kind === 'delete' && confirming.id === habit.habitId ? confirmRow(m.deleteAsk, m.deleteConfirm, () => void remove(habit)) : <div className="working-habits-actions">
            <label className="working-habits-check"><Switch disabled={busy} checked={habit.enabled} aria-label={m.enabledName(short(habit.text))} onChange={event => void toggle(habit, event.currentTarget.checked)} />{m.enabled}</label>
            <button type="button" disabled={busy} aria-label={m.editName(short(habit.text))} onClick={() => { if (canLeave()) open({ kind: 'edit', habitId: habit.habitId, revision: habit.revision }, { category: habit.category, text: habit.text, enabled: habit.enabled }) }}>{m.edit}</button>
            <button type="button" disabled={busy} aria-label={m.deleteName(short(habit.text))} onClick={() => setConfirming({ kind: 'delete', id: habit.habitId })}>{m.delete}</button>
          </div>}
        </>}
      </li>)}</ul> : null}
    </>}
  </section>
}
