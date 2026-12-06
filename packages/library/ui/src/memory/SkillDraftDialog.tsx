import type { MemoryEntryView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useMemo, useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import type { MemoryLibraryHost } from './host'
import { MemoryKindLabel } from './MemoryCard'
import { memoryMessages } from './messages'
import { composeSkillDraft, MEMORY_KINDS } from './model'

// RFC 0057 Phase 3: reusable taste stays an author skill (RFC 0033). The author picks entries; the tab composes a SKILL.md
// and the host imports it as a draft and opens it in Settings > My skills, where only the author can save it.

const open = (entry: MemoryEntryView) => entry.status !== 'superseded' && entry.status !== 'archived'

export function SkillDraftDialog({ host, entries, initial = [], confirmed = true, onClose }: {
  host: MemoryLibraryHost & { createSkillDraft(file: { filename: string; content: string }): Promise<void> }
  // Imported memory the author has not confirmed yet is not theirs to reuse elsewhere until they do
  entries: readonly MemoryEntryView[]; initial?: readonly string[]; confirmed?: boolean; onClose(): void
}) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const choices = useMemo(() => entries.filter(open).sort((a, b) => MEMORY_KINDS.indexOf(a.kind) - MEMORY_KINDS.indexOf(b.kind) || a.createdAt - b.createdAt || a.entryId.localeCompare(b.entryId)), [entries])
  const [selected, setSelected] = useState(() => new Set(initial.filter(id => choices.some(entry => entry.entryId === id))))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const toggle = (entryId: string, on: boolean) => setSelected(current => { const next = new Set(current); if (on) next.add(entryId); else next.delete(entryId); return next })
  const create = async () => {
    // Keep the list's order, so the draft reads like the tab
    const picked = choices.filter(entry => selected.has(entry.entryId))
    if (!picked.length || !confirmed) return
    setBusy(true); setError(null)
    try {
      await host.createSkillDraft(composeSkillDraft(picked, {
        kind: kind => m[kind], multiName: m.skillMultiName, description: m.skillDescription, titleJoin: m.skillTitleJoin, intro: m.skillIntro,
        kindLine: m.skillKind, why: m.skillWhy, quote: m.skillQuote, rejected: m.skillRejected, option: m.skillOption,
      }))
      onClose()
    } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return <SettingsDialog title={m.skillDraft} onClose={() => { if (!busy) onClose() }} footer={<>
    <span className="memory-skill-count" role="status">{m.skillDraftCount(format.number(selected.size))}</span>
    <button type="button" disabled={busy} onClick={onClose}>{m.cancel}</button>
    <button type="button" className="is-primary" disabled={busy || !selected.size || !confirmed} onClick={() => void create()}>{m.skillDraftCreate}</button>
  </>}>
    <p className="memory-hint">{m.skillDraftNote}</p>
    {confirmed ? null : <p className="memory-warning">{m.skillDraftUnconfirmed}</p>}
    {choices.length ? <fieldset className="memory-skill-pick" disabled={busy}>
      <legend>{m.skillDraftPick}</legend>
      <div className="memory-skill-bulk">
        <button type="button" className="memory-quiet" onClick={() => setSelected(new Set(choices.map(entry => entry.entryId)))}>{m.skillDraftAll}</button>
        <button type="button" className="memory-quiet" onClick={() => setSelected(new Set())}>{m.skillDraftNone}</button>
      </div>
      <ul>{choices.map(entry => <li key={entry.entryId}>
        <label><input type="checkbox" checked={selected.has(entry.entryId)} onChange={event => toggle(entry.entryId, event.currentTarget.checked)} />
          <span><MemoryKindLabel kind={entry.kind} /><strong>{entry.title}</strong><small>{entry.statement}</small></span>
        </label>
      </li>)}</ul>
    </fieldset> : <p className="memory-hint">{m.skillDraftEmpty}</p>}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </SettingsDialog>
}
