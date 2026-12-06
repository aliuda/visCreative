import type { MemoryEntryView, MemoryRevisionView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { prefixFullUnpin } from './model'
import { PrefixFullNotice } from './PrefixFullNotice'

/** Every revision of one entry, newest first; restoring writes a new revision, so nothing in the history is lost. */
export function MemoryHistory({ host, entry, entries, onClose }: { host: MemoryLibraryHost; entry: MemoryEntryView; entries: ReadonlyMap<string, MemoryEntryView>; onClose(): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [current, setCurrent] = useState(entry)
  const [revisions, setRevisions] = useState<MemoryRevisionView[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [unpin, setUnpin] = useState<string[] | null>(null)
  const load = async () => {
    const result = await host.call('memory.get', { entryId: entry.entryId })
    setCurrent(result.entry)
    setRevisions(result.revisions ?? [])
  }
  useEffect(() => { void load().catch(setError) }, [host, entry.entryId])
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null); setUnpin(null)
    try { await action(); await load() }
    catch (cause) { setUnpin(prefixFullUnpin(cause) ?? null); setError(cause) }
    finally { setBusy(false); void refreshMemory(host) }
  }
  return <SettingsDialog title={m.historyTitle(current.title)} onClose={onClose}>
    <p className="memory-hint">{m.restoreHint}</p>
    {revisions === null && !error ? <p role="status">{m.loading}</p> : null}
    <ol className="memory-history" aria-label={m.historyTitle(current.title)}>
      {(revisions ?? []).map(revision => {
        const latest = revision.revision === current.revision
        return <li key={revision.revision} aria-current={latest ? 'true' : undefined}>
          <header>
            <strong>{m.revision(format.number(revision.revision))}</strong>
            <span>{m[`actor_${revision.actorKind}`]}</span>
            <time dateTime={new Date(revision.createdAt).toISOString()}>{format.dateTime(revision.createdAt)}</time>
            {latest ? <span className="memory-current">{m.current}</span>
              : <button type="button" disabled={busy} aria-label={m.restoreRevisionLabel(format.number(revision.revision))}
                onClick={() => void run(() => host.call('memory.restoreRevision', { requestId: crypto.randomUUID(), entryId: current.entryId, expectedRevision: current.revision, revision: revision.revision }))}>{m.restoreRevision}</button>}
          </header>
          <p className="memory-history-title">{revision.snapshot.title}</p>
          <p className="memory-history-text">{revision.snapshot.statement}</p>
        </li>
      })}
    </ol>
    {unpin ? <PrefixFullNotice unpin={unpin} entries={entries} busy={busy} onUnpin={target => void run(() => host.call('memory.setStatus', { requestId: crypto.randomUUID(), entryId: target.entryId, expectedRevision: target.revision, status: 'active' }))} />
      : error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </SettingsDialog>
}
