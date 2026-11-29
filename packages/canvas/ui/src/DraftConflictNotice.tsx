import { useMessages } from '@vis/ui-kit'
import { messages } from './messages'

/**
 * RFC 0053 editor conflict contract: a rejected save keeps the author's draft, shows the version that won and who wrote it,
 * and leaves the choice to the author. Nothing here changes content until a button is pressed.
 */
export function DraftConflictNotice({ writer, latest, onKeepMine, onDiscard }: {
  writer?: string | undefined
  latest: string
  onKeepMine(): void
  onDiscard(): void
}) {
  const m = useMessages(messages)
  return <div className="vis-draft-conflict nodrag nopan nowheel" role="alert" onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    <span>{writer ? m.draftConflict(writer) : m.draftConflictUnknown}</span>
    <div className="vis-draft-conflict-actions">
      <button onMouseDown={event => event.preventDefault()} onClick={onKeepMine}>{m.keepMyDraft}</button>
      <button onMouseDown={event => event.preventDefault()} onClick={onDiscard}>{m.discardMyDraft}</button>
    </div>
    <details><summary>{m.showLatestVersion}</summary><pre>{latest}</pre></details>
  </div>
}
