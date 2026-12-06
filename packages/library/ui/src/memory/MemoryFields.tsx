import { MEMORY_LIMITS } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useId, type ReactNode } from 'react'
import { memoryMessages } from './messages'
import { MEMORY_KINDS, type MemoryDraft } from './model'

/**
 * A label paired by id rather than wrapped around its control: a wrapping label folds the field's current value into
 * its accessible name, so a screen reader would hear "Statement Teal shadows…" instead of "Statement".
 */
export function Field({ label, children }: { label: string; children(id: string): ReactNode }) {
  const id = useId()
  return <div className="memory-field"><label htmlFor={id}>{label}</label>{children(id)}</div>
}

/** The editable fields of one entry, shared by the editor dialog and the inline edit of a proposal. */
export function MemoryFields({ draft, onChange, disabled = false, kindLocked = false }: { draft: MemoryDraft; onChange(draft: MemoryDraft): void; disabled?: boolean; kindLocked?: boolean }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const set = (patch: Partial<MemoryDraft>) => onChange({ ...draft, ...patch })
  return <div className="memory-fields">
    <Field label={m.kind}>{id => <select id={id} value={draft.kind} disabled={disabled || kindLocked} onChange={event => set({ kind: event.target.value as MemoryDraft['kind'] })}>
        {MEMORY_KINDS.map(kind => <option key={kind} value={kind}>{m[kind]}</option>)}
      </select>}</Field>
    <Field label={m.title}>{id => <input id={id} value={draft.title} maxLength={MEMORY_LIMITS.title} disabled={disabled} onChange={event => set({ title: event.target.value.replace(/[\r\n]/g, ' ') })} />}</Field>
    <Field label={m.statement}>{id => <textarea id={id} rows={3} value={draft.statement} maxLength={MEMORY_LIMITS.statement} disabled={disabled} onChange={event => set({ statement: event.target.value })} />}</Field>
    <Field label={m.rationale}>{id => <textarea id={id} rows={2} value={draft.rationale} maxLength={MEMORY_LIMITS.rationale} disabled={disabled} onChange={event => set({ rationale: event.target.value })} />}</Field>
    <Field label={m.authorQuote}>{id => <textarea id={id} rows={2} value={draft.authorQuote} maxLength={MEMORY_LIMITS.quote} disabled={disabled} onChange={event => set({ authorQuote: event.target.value })} />}</Field>
    {draft.kind === 'decision_log' ? <fieldset className="memory-options-editor" disabled={disabled}>
      <legend>{m.rejectedOptions}</legend>
      {draft.rejectedOptions.map((option, index) => <div key={index} className="memory-option-row">
        <input aria-label={`${m.optionLabel} ${format.number(index + 1)}`} placeholder={m.optionLabel} value={option.label} maxLength={MEMORY_LIMITS.optionLabel}
          onChange={event => set({ rejectedOptions: draft.rejectedOptions.map((item, i) => i === index ? { ...item, label: event.target.value } : item) })} />
        <input aria-label={`${m.optionReason} ${format.number(index + 1)}`} placeholder={m.optionReason} value={option.reason} maxLength={MEMORY_LIMITS.optionReason}
          onChange={event => set({ rejectedOptions: draft.rejectedOptions.map((item, i) => i === index ? { ...item, reason: event.target.value } : item) })} />
        <button type="button" className="memory-quiet" aria-label={m.removeOption(format.number(index + 1))} onClick={() => set({ rejectedOptions: draft.rejectedOptions.filter((_, i) => i !== index) })}>×</button>
      </div>)}
      {draft.rejectedOptions.length < MEMORY_LIMITS.rejectedOptions ? <button type="button" className="memory-quiet" onClick={() => set({ rejectedOptions: [...draft.rejectedOptions, { label: '', reason: '' }] })}>{m.addOption}</button> : null}
    </fieldset> : null}
    <Field label={m.scopeTags}>{id => <input id={id} value={draft.scopeTags} placeholder={m.scopeTagsPlaceholder} disabled={disabled} onChange={event => set({ scopeTags: event.target.value })} />}</Field>
  </div>
}
