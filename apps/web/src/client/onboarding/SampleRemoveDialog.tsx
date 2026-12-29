import type { OnboardingState } from '@vis/protocol'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { WorkDialog } from '@vis/workbench-ui'
import { useEffect, useRef, useState } from 'react'
import { onboardingMessages } from './messages'

const openElsewhere = (error: unknown) => (error as { data?: { reason?: unknown } } | null)?.data?.reason === 'sample.open_elsewhere'

/** The one sample, in the one state, that the author was looking at when they asked to remove it */
export type SampleTarget = { spaceId: string; revision: number }
export const sampleTarget = (state: OnboardingState | undefined): SampleTarget | null => state?.sampleSpaceId ? { spaceId: state.sampleSpaceId, revision: state.revision } : null

/**
 * The one way the sample is ever deleted. When another window shows it, that is said first and asked again. Both answers are
 * about `target` alone: once `current` is another sample or another state, the question no longer stands and the dialog goes,
 * with whatever was agreed in it.
 */
export function SampleRemoveDialog({ target, current, onClose, onChanged, onRemove }: {
  target: SampleTarget; current: SampleTarget | null; onClose(): void; onChanged(): void
  onRemove(target: SampleTarget, everywhere: boolean): Promise<void>
}) {
  const m = useMessages(onboardingMessages)
  const { locale } = useLocale()
  const cancel = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => { cancel.current?.focus() }, [])
  const elsewhere = openElsewhere(error)
  // While this window's own removal is on its way, its answer closes the dialog
  const stale = !busy && (current?.spaceId !== target.spaceId || current.revision !== target.revision)
  const changed = useRef(onChanged)
  changed.current = onChanged
  useEffect(() => { if (stale) changed.current() }, [stale])
  const remove = () => {
    setBusy(true)
    onRemove(target, elsewhere).then(onClose, error => { setError(error); setBusy(false) })
  }
  return <WorkDialog title={m.removeTitle} onClose={onClose} hasUnsavedInput={busy}>
    <form className="vis-work-form" onSubmit={event => { event.preventDefault(); if (!busy) remove() }}>
      <p>{m.removeBody}</p>
      {error ? <p className="vis-work-error" role="alert">{elsewhere ? m.removeElsewhere : describeError(error, locale)}</p> : null}
      <div className="vis-work-form-actions"><button ref={cancel} type="button" autoFocus onClick={onClose}>{m.removeCancel}</button><button type="submit" className="is-danger" disabled={busy || stale}>{busy ? m.removing : elsewhere ? m.removeEverywhere : m.removeConfirm}</button></div>
    </form>
  </WorkDialog>
}
