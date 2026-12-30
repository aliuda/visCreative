import { useEffect, useRef, useState } from 'react'
import { TIMELINE_SNAPSHOT_LIMITS, type TimelineDoc, type TimelineSnapshotSummary, type TimelineSnapshotView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages, useSaver } from '@vis/ui-kit'
import type { TimelineEditorHost, TimelineSnapshotsHost } from './types'
import { snapshotMessages } from './snapshot-messages'
import { snapshotDiff, snapshotIssueSummary, type SnapshotDiff } from './model/snapshots'

export type SnapshotList = { snapshots: readonly TimelineSnapshotSummary[]; limit: number; loaded: boolean; error: unknown }

/**
 * The snapshots of this timeline, kept current from the host's change notices, so the header badge is right before the
 * panel ever opens. The host object may be rebuilt per render; the list follows the timeline node, not its identity.
 */
export function useSnapshotList(host: TimelineEditorHost): SnapshotList {
  const [list, setList] = useState<SnapshotList>({ snapshots: [], limit: TIMELINE_SNAPSHOT_LIMITS.perTimeline, loaded: false, error: null })
  const latest = useRef(host.snapshots)
  latest.current = host.snapshots
  const supported = !!host.snapshots
  useEffect(() => {
    if (!supported) return
    let live = true
    // Each reload supersedes earlier ones, so a slow response cannot bring back a deleted snapshot.
    let generation = 0
    const reload = () => {
      const snapshots = latest.current
      if (!snapshots) return
      const mine = ++generation
      // A host may throw instead of rejecting; either way it lands in the list's error
      Promise.resolve().then(() => snapshots.list()).then(result => {
        if (live && mine === generation) setList({ snapshots: result.snapshots, limit: result.limit, loaded: true, error: null })
      }, error => { if (live && mine === generation) setList(previous => ({ ...previous, loaded: true, error })) })
    }
    reload()
    const unsubscribe = latest.current?.subscribe(reload)
    return () => { live = false; unsubscribe?.() }
  }, [supported, host.node.nodeId])
  return list
}

/** The smallest "Snapshot n" not yet taken, compared the way the server compares names */
function nextName(snapshots: readonly TimelineSnapshotSummary[], make: (n: string) => string): string {
  const taken = new Set(snapshots.map(snapshot => snapshot.name.normalize('NFC').toLocaleLowerCase('en')))
  for (let n = snapshots.length + 1; ; n++) {
    const name = make(String(n))
    if (!taken.has(name.normalize('NFC').toLocaleLowerCase('en'))) return name
  }
}

type Props = {
  snapshots: TimelineSnapshotsHost
  list: SnapshotList
  /** The working draft (A), which a saved snapshot copies and every diff compares against */
  current: TimelineDoc
  comparingId: string | undefined
  /** Formats a duration the way the header does */
  duration(ms: number): string
  onCompare(snapshotId: string): void
  onRestore(snapshotId: string): void
  onSaved(name: string): void
  onClose(): void
}

export function SnapshotsPanel({ snapshots, list, current, comparingId, duration, onCompare, onRestore, onSaved, onClose }: Props) {
  const m = useMessages(snapshotMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [name, setName] = useState(() => nextName(list.snapshots, m.defaultName))
  // The name we put there ourselves is nobody's work
  const [suggested, setSuggested] = useState(name)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [editing, setEditing] = useState<{ snapshotId: string; name: string; note: string } | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  useSaver(() => {
    const before = list.snapshots.find(snapshot => snapshot.snapshotId === editing?.snapshotId)
    return !saving && !note.trim() && name === suggested && (!editing || (editing.name === before?.name && editing.note === (before.note ?? '')))
  })
  // Snapshot documents never change after saving, so each is read once for its diff against the live draft.
  const [views, setViews] = useState<ReadonlyMap<string, TimelineSnapshotView>>(new Map())
  const requested = useRef(new Set<string>())
  const nameField = useRef<HTMLInputElement>(null)
  useEffect(() => { nameField.current?.focus(); nameField.current?.select() }, [])
  useEffect(() => {
    let live = true
    for (const snapshot of list.snapshots) {
      if (requested.current.has(snapshot.snapshotId)) continue
      requested.current.add(snapshot.snapshotId)
      Promise.resolve().then(() => snapshots.get(snapshot.snapshotId)).then(view => {
        if (live) setViews(previous => new Map(previous).set(view.snapshotId, view))
      }, () => { requested.current.delete(snapshot.snapshotId) })
    }
    return () => { live = false }
  }, [list.snapshots, snapshots])
  const full = list.snapshots.length >= list.limit
  const trimmed = name.trim()
  const save = async () => {
    if (saving || full || !trimmed) return
    setSaving(true)
    setError(null)
    try {
      const created = await snapshots.create({ name: trimmed, ...(note.trim() ? { note: note.trim() } : {}), doc: current })
      onSaved(created.name)
      const next = nextName([...list.snapshots, created], m.defaultName)
      setName(next)
      setSuggested(next)
      setNote('')
    } catch (cause) { setError(cause) }
    finally {
      setSaving(false)
      // The Save button was disabled while saving, which drops focus; keep it in the panel so Escape still closes it
      requestAnimationFrame(() => nameField.current?.focus())
    }
  }
  const rename = async () => {
    if (!editing || !editing.name.trim()) return
    setError(null)
    try {
      await snapshots.rename(editing.snapshotId, { name: editing.name.trim(), note: editing.note.trim() || null })
      setEditing(null)
    } catch (cause) { setError(cause) }
  }
  const remove = async (snapshotId: string) => {
    setError(null)
    try { await snapshots.delete(snapshotId); setDeleting(null) } catch (cause) { setError(cause) }
  }
  return <div className="vis-popover vis-tl-snapshots-popover" role="dialog" aria-label={m.snapshots}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      if (editing) setEditing(null)
      else if (deleting) setDeleting(null)
      else onClose()
    }}>
    <form className="vis-tl-snapshot-save" onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="vis-tl-snapshot-heading"><span>{m.saveHeading}</span><span className="vis-tl-snapshot-count">{m.count(format.number(list.snapshots.length), format.number(list.limit))}</span></div>
      <input ref={nameField} aria-label={m.name} placeholder={m.namePlaceholder} value={name} maxLength={TIMELINE_SNAPSHOT_LIMITS.nameMax} disabled={full}
        onChange={event => setName(event.target.value)} />
      <textarea aria-label={m.note} placeholder={m.note} value={note} rows={2} maxLength={TIMELINE_SNAPSHOT_LIMITS.noteMax} disabled={full}
        onChange={event => setNote(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save() } }} />
      {full ? <p className="vis-tl-snapshot-hint" role="status">{m.atLimit(format.number(list.limit))}</p> : null}
      <button type="submit" className="is-primary" disabled={full || saving || !trimmed}>{saving ? m.saving : m.save}</button>
    </form>
    {error || list.error ? <p className="vis-tl-snapshot-error" role="alert">{describeError(error || list.error, locale)}</p> : null}
    {!list.loaded ? <p className="vis-tl-snapshot-hint">{m.loading}</p> : !list.snapshots.length ? <p className="vis-tl-snapshot-hint">{m.empty}</p> :
      <ul className="vis-tl-snapshot-list" aria-label={m.snapshots}>
        {list.snapshots.map(snapshot => {
          const view = views.get(snapshot.snapshotId)
          const issues = view ? snapshotIssueSummary(view.issues) : undefined
          const renaming = editing?.snapshotId === snapshot.snapshotId
          return <li key={snapshot.snapshotId} className={snapshot.snapshotId === comparingId ? 'is-comparing' : undefined} aria-label={snapshot.name}>
            {renaming ? <form className="vis-tl-snapshot-rename" onSubmit={event => { event.preventDefault(); void rename() }}>
              <input aria-label={m.name} value={editing.name} maxLength={TIMELINE_SNAPSHOT_LIMITS.nameMax} autoFocus onChange={event => setEditing({ ...editing, name: event.target.value })} />
              <textarea aria-label={m.note} placeholder={m.note} rows={2} value={editing.note} maxLength={TIMELINE_SNAPSHOT_LIMITS.noteMax} onChange={event => setEditing({ ...editing, note: event.target.value })} />
              <div className="vis-tl-snapshot-actions">
                <button type="submit" className="is-primary" disabled={!editing.name.trim()}>{m.saveRename}</button>
                <button type="button" onClick={() => setEditing(null)}>{m.cancel}</button>
              </div>
            </form> : <>
              <div className="vis-tl-snapshot-title">
                <strong title={snapshot.name}>{snapshot.name}</strong>
                {snapshot.actorKind === 'agent' ? <span className="vis-tl-snapshot-tag">{m.agentSaved}</span> : null}
                <time dateTime={new Date(snapshot.createdAt).toISOString()}>{format.dateTime(snapshot.createdAt)}</time>
              </div>
              {snapshot.note ? <p className="vis-tl-snapshot-note">{snapshot.note}</p> : null}
              <p className="vis-tl-snapshot-stats">{m.stats(duration(snapshot.durationMs), format.number(snapshot.clipCount), format.number(snapshot.textCount))}</p>
              {view ? <DiffLine diff={snapshotDiff(current, view.doc)} duration={duration} /> : null}
              {issues ? <IssueLines issues={issues} /> : null}
              <div className="vis-tl-snapshot-actions" role="group" aria-label={m.actionsFor(snapshot.name)}>
                <button title={m.compareTitle} aria-pressed={snapshot.snapshotId === comparingId} onClick={() => onCompare(snapshot.snapshotId)}>{m.compare}</button>
                <button title={m.restoreTitle} disabled={issues?.blocking} onClick={() => onRestore(snapshot.snapshotId)}>{m.restore}</button>
                <button onClick={() => { setDeleting(null); setEditing({ snapshotId: snapshot.snapshotId, name: snapshot.name, note: snapshot.note ?? '' }) }}>{m.rename}</button>
                {deleting === snapshot.snapshotId ? <>
                  <button className="is-danger" onClick={() => void remove(snapshot.snapshotId)}>{m.confirmDelete}</button>
                  <button onClick={() => setDeleting(null)}>{m.cancel}</button>
                </> : <button onClick={() => setDeleting(snapshot.snapshotId)}>{m.delete}</button>}
              </div>
            </>}
          </li>
        })}
      </ul>}
  </div>
}

function DiffLine({ diff, duration }: { diff: SnapshotDiff; duration(ms: number): string }) {
  const m = useMessages(snapshotMessages)
  const format = useFormat()
  if (diff.same) return <p className="vis-tl-snapshot-diff" title={m.vsCurrentTitle}>{m.identical}</p>
  const n = format.number
  const parts = [
    diff.added ? m.added(n(diff.added)) : '',
    diff.removed ? m.removed(n(diff.removed)) : '',
    diff.changed ? m.changed(n(diff.changed)) : '',
    diff.captionsAdded ? m.captionsAdded(n(diff.captionsAdded)) : '',
    diff.captionsRemoved ? m.captionsRemoved(n(diff.captionsRemoved)) : '',
    diff.captionsChanged ? m.captionsChanged(n(diff.captionsChanged)) : '',
    diff.durationDeltaMs > 0 ? m.longer(duration(diff.durationDeltaMs)) : diff.durationDeltaMs < 0 ? m.shorter(duration(-diff.durationDeltaMs)) : '',
    diff.settings ? m.settingsDiffer : '',
  ].filter(Boolean)
  // Not equal, yet nothing above names it (a clip moved between tracks, say): still never claim "the same"
  if (!parts.length) parts.push(m.otherDiffer)
  return <p className="vis-tl-snapshot-diff" title={m.vsCurrentTitle}><span>{m.vsCurrent}</span> {parts.join(' · ')}</p>
}

export function IssueLines({ issues }: { issues: ReturnType<typeof snapshotIssueSummary> }) {
  const m = useMessages(snapshotMessages)
  const format = useFormat()
  const lines = [
    issues.sourceMissing ? { blocking: true, text: m.sourceMissing(format.number(issues.sourceMissing)) } : null,
    issues.fontMissing ? { blocking: true, text: m.fontMissing(format.number(issues.fontMissing)) } : null,
    issues.invalid !== undefined ? { blocking: true, text: m.invalid(issues.invalid) } : null,
    issues.sourceDeleted ? { blocking: false, text: m.sourceDeleted(format.number(issues.sourceDeleted)) } : null,
    issues.versionChanged ? { blocking: false, text: m.versionChanged(format.number(issues.versionChanged)) } : null,
  ].filter(line => line !== null)
  if (!lines.length) return null
  return <ul className="vis-tl-snapshot-issues">{lines.map(line => <li key={line.text} className={line.blocking ? 'is-blocking' : undefined}>{line.text}</li>)}</ul>
}
