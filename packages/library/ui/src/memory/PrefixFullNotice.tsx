import type { MemoryEntryView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import { memoryMessages } from './messages'

/**
 * memory.prefix_full never truncates: it names the always-loaded entries the author could move to on demand. Each one
 * becomes a button, so the fix is one click and the author chooses which entry gives way.
 */
export function PrefixFullNotice({ unpin, entries, busy, onUnpin }: { unpin: readonly string[]; entries: ReadonlyMap<string, MemoryEntryView>; busy: boolean; onUnpin(entry: MemoryEntryView): void }) {
  const m = useMessages(memoryMessages)
  const named = unpin.map(id => entries.get(id)).filter((entry): entry is MemoryEntryView => !!entry)
  return <div className="memory-notice is-full" role="alert">
    <p>{named.length ? m.prefixFull : m.prefixFullNone}</p>
    {named.length ? <ul>{named.map(entry => <li key={entry.entryId}>
      <button type="button" disabled={busy} onClick={() => onUnpin(entry)}>{m.unpinNamed(entry.title)}</button>
    </li>)}</ul> : null}
  </div>
}
