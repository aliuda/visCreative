import { memoryLinkKey, type MemoryEntryView, type MemoryLinkRelation, type MemoryLinkView } from '@vis/protocol'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { Field } from './MemoryFields'
import { MEMORY_LINK_RELATIONS, type EntryLink } from './model'

const useCopy = () => useMessages(memoryMessages)
type Messages = ReturnType<typeof useCopy>

/** The relation in words, from this card's side: outgoing reads "Depends on “B”", incoming "Needed by “B”". */
export function linkSentence(m: Messages, item: { direction: EntryLink['direction']; link: { relation: MemoryLinkRelation }; other: Pick<MemoryEntryView, 'title'> }): string {
  return m[`link_${item.direction}_${item.link.relation}`](item.other.title)
}

/** Links to and from one entry. Each chip jumps to the other entry; the author may remove a link from either end. */
export function MemoryLinks({ links, busy, onJump, onUnlink }: {
  links: readonly EntryLink[]; busy: boolean; onJump(entryId: string): void; onUnlink?(link: MemoryLinkView): void
}) {
  const m = useMessages(memoryMessages)
  if (!links.length) return null
  return <ul className="memory-links" aria-label={m.linksTitle}>
    {links.map(item => {
      const sentence = linkSentence(m, item)
      return <li key={`${item.direction}:${memoryLinkKey(item.link)}`} className={`memory-link is-${item.link.relation}`}>
        <button type="button" className="memory-link-jump" title={m.jumpHint} onClick={() => onJump(item.other.entryId)}>
          <span aria-hidden="true">{item.direction === 'out' ? '→' : '←'}</span><span>{sentence}</span>
        </button>
        {onUnlink ? <button type="button" className="memory-link-remove" aria-label={m.unlinkLabel(sentence)} title={m.unlinkLabel(sentence)} disabled={busy} onClick={() => onUnlink(item.link)}>×</button> : null}
      </li>
    })}
  </ul>
}

/** Link this entry to another one; the entry itself is never offered, so a self link cannot be asked for. */
export function LinkDialog({ host, entry, entries, links, onClose }: {
  host: MemoryLibraryHost; entry: MemoryEntryView; entries: readonly MemoryEntryView[]; links: readonly MemoryLinkView[]; onClose(): void
}) {
  const m = useMessages(memoryMessages)
  const { locale } = useLocale()
  const others = entries.filter(other => other.entryId !== entry.entryId && other.status !== 'superseded' && other.status !== 'archived')
    .sort((a, b) => a.title.localeCompare(b.title))
  const [relation, setRelation] = useState<MemoryLinkRelation>('depends_on')
  const [toId, setToId] = useState(others[0]?.entryId ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const exists = links.some(link => link.fromId === entry.entryId && link.toId === toId && link.relation === relation)
  const save = async () => {
    setBusy(true); setError(null)
    try {
      await host.call('memory.link', { requestId: crypto.randomUUID(), fromId: entry.entryId, toId, relation })
      onClose()
    } catch (cause) { setError(cause) } finally { setBusy(false); void refreshMemory(host) }
  }
  return <SettingsDialog title={m.addLinkTitle(entry.title)} onClose={onClose} footer={<>
    <button type="button" disabled={busy} onClick={onClose}>{m.cancel}</button>
    <button type="button" className="is-primary" disabled={busy || !toId || exists} aria-busy={busy} onClick={() => void save()}>{m.linkSave}</button>
  </>}>
    <div className="memory-editor memory-fields">
      {others.length ? <>
        <Field label={m.linkRelation}>{id => <select id={id} value={relation} disabled={busy} onChange={event => setRelation(event.target.value as MemoryLinkRelation)}>
          {MEMORY_LINK_RELATIONS.map(value => <option key={value} value={value}>{m[`relation_${value}`]}</option>)}
        </select>}</Field>
        <Field label={m.linkTarget}>{id => <select id={id} value={toId} disabled={busy} onChange={event => setToId(event.target.value)}>
          {others.map(other => <option key={other.entryId} value={other.entryId}>{other.title}</option>)}
        </select>}</Field>
        {toId ? <p className="memory-hint" role="status">{linkSentence(m, { direction: 'out', link: { relation }, other: { title: others.find(other => other.entryId === toId)?.title ?? '' } })}</p> : null}
        {exists ? <p className="memory-warning">{m.linkExists}</p> : null}
      </> : <p className="memory-hint">{m.linkNoOthers}</p>}
      {error ? <p role="alert">{describeError(error, locale)}</p> : null}
    </div>
  </SettingsDialog>
}
