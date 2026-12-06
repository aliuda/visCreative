import type { MemoryEntryView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { MemoryFields } from './MemoryFields'
import { emptyMemoryDraft, memoryDraftOf, memoryDraftValid, memoryEditsOf, memoryInputOf, prefixFullUnpin } from './model'
import { PrefixFullNotice } from './PrefixFullNotice'

export type MemoryEditorMode = { kind: 'create' } | { kind: 'edit'; entry: MemoryEntryView } | { kind: 'supersede'; entry: MemoryEntryView }

/** Create, edit or supersede one entry. Every save is the author's own action, carrying the revision they read. */
export function MemoryEditor({ host, mode, entries, onClose }: { host: MemoryLibraryHost; mode: MemoryEditorMode; entries: ReadonlyMap<string, MemoryEntryView>; onClose(): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const original = mode.kind === 'create' ? emptyMemoryDraft() : memoryDraftOf(mode.entry)
  const [draft, setDraft] = useState(original)
  const [alwaysLoad, setAlwaysLoad] = useState(false)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [unpin, setUnpin] = useState<string[] | null>(null)
  const run = async (action: () => Promise<unknown>, close = true) => {
    setBusy(true); setError(null); setUnpin(null)
    try { await action(); if (close) onClose() }
    catch (cause) { setUnpin(prefixFullUnpin(cause) ?? null); setError(cause) }
    finally { setBusy(false); void refreshMemory(host) }
  }
  const save = () => run(async () => {
    const requestId = crypto.randomUUID()
    if (mode.kind === 'create') {
      await host.call('memory.create', { requestId, entry: memoryInputOf(draft), ...(draft.kind === 'do_not' ? {} : { status: alwaysLoad ? 'pinned' : 'active' }), locked })
    } else if (mode.kind === 'edit') {
      const edits = memoryEditsOf(original, draft)
      if (Object.keys(edits).length) await host.call('memory.update', { requestId, entryId: mode.entry.entryId, expectedRevision: mode.entry.revision, edits })
    } else {
      await host.call('memory.supersede', { requestId, entryId: mode.entry.entryId, expectedRevision: mode.entry.revision, entry: memoryInputOf(draft) })
    }
  })
  const title = mode.kind === 'create' ? m.newTitle : mode.kind === 'edit' ? m.editTitle : m.supersedeTitle
  const anchors = mode.kind === 'edit' ? mode.entry.anchors.length : 0
  return <SettingsDialog title={title} onClose={onClose} footer={<>
    <button type="button" disabled={busy} onClick={onClose}>{m.cancel}</button>
    <button type="button" className="is-primary" disabled={busy || !memoryDraftValid(draft)} aria-busy={busy} onClick={() => void save()}>{m.save}</button>
  </>}>
    <div className="memory-editor">
      {mode.kind === 'supersede' ? <p className="memory-hint">{m.supersedeNote}</p> : null}
      <MemoryFields draft={draft} onChange={setDraft} disabled={busy} />
      {anchors ? <p className="memory-hint">{m.keepsLinks(format.number(anchors))}</p> : null}
      {mode.kind === 'create' ? <div className="memory-editor-flags">
        {draft.kind !== 'do_not' ? <label className="memory-check"><input type="checkbox" checked={alwaysLoad} disabled={busy} onChange={event => setAlwaysLoad(event.target.checked)} />{m.alwaysLoad}</label> : null}
        <label className="memory-check"><input type="checkbox" title={m.lockHint} checked={locked} disabled={busy} onChange={event => setLocked(event.target.checked)} />{m.lockNew}</label>
      </div> : null}
      {unpin ? <PrefixFullNotice unpin={unpin} entries={entries} busy={busy} onUnpin={entry => void run(() => host.call('memory.setStatus', { requestId: crypto.randomUUID(), entryId: entry.entryId, expectedRevision: entry.revision, status: 'active' }), false)} />
        : error ? <p role="alert">{describeError(error, locale)}</p> : null}
    </div>
  </SettingsDialog>
}
