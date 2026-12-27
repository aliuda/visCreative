import type { FocusEvent, RefObject } from 'react'
import { useMessages } from '@vis/ui-kit'
import { mediaMessages } from './messages'

export function AssetTagsField({ value, onChange, editable, busy, disabled = false, readOnly = false, inputRef, onFocus, describedBy, invalid = false }: {
  value: string
  onChange(value: string): void
  editable: boolean
  busy: boolean
  disabled?: boolean
  readOnly?: boolean
  inputRef?: RefObject<HTMLInputElement | null>
  onFocus?(event: FocusEvent<HTMLInputElement>): void
  /** The message about a value that cannot be saved; it takes the hint's place */
  describedBy?: string | undefined
  invalid?: boolean
}) {
  const m = useMessages(mediaMessages)
  return <>
    <label>{m.tags}<input ref={inputRef} aria-label={m.tags} value={value} onChange={event => onChange(event.target.value)} onFocus={onFocus} disabled={disabled} readOnly={!editable || busy || readOnly} aria-invalid={invalid || undefined} aria-describedby={describedBy} /></label>
    {editable && !invalid ? <small className="library-muted">{m.tagsHint}</small> : null}
  </>
}
