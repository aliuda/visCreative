import type { AgentOperationView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useRef, useState } from 'react'
import { collabMessages } from './collab-messages'
import type { CollaborationStore } from './collab-store'
import { createRequestIds, withRequestId } from './collaboration'

// RFC C019 §7.4: the changes delegated MCP agents made, grouped by grant, each revertable in one click. Revert lands on
// the author's own Undo stack, so it needs no confirmation. The list is read on demand (when opened, after a revert,
// or on Refresh) rather than kept live: a missed event only makes it stale, and a stale revert answers `nothing`.

export type AgentChangeActions = Pick<CollaborationStore, 'agentOperations' | 'revertOperation'>

/** A short, stable tag that tells two grants of the same member apart without showing the whole ID. */
export const grantTag = (grantId: string) => grantId.slice(-4)

/** Groups a newest-first page by grant, keeping each grant where its newest change appears. */
export function groupByGrant(items: readonly AgentOperationView[]): { grantId: string; ownerUserId?: string; items: AgentOperationView[] }[] {
  const groups = new Map<string, { grantId: string; ownerUserId?: string; items: AgentOperationView[] }>()
  for (const item of items) {
    const group = groups.get(item.grantId) ?? { grantId: item.grantId, ...(item.ownerUserId ? { ownerUserId: item.ownerUserId } : {}), items: [] }
    group.items.push(item)
    groups.set(item.grantId, group)
  }
  return [...groups.values()]
}

export function AgentChanges({ actions, ownerName, nodeLabel, onError }: {
  actions: AgentChangeActions
  ownerName(userId: string | undefined): string
  /** The label of a live node, or undefined once it is gone */
  nodeLabel(nodeId: string): string | undefined
  onError(text: string): void
}) {
  const m = useMessages(collabMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<AgentOperationView[] | undefined>()
  const [loadError, setLoadError] = useState<string>()
  const [nextCursor, setNextCursor] = useState<string>()
  const [busy, setBusy] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const [ids] = useState(() => createRequestIds())
  // Only the newest read may land, so a slow first page cannot overwrite a refresh.
  const loadSeq = useRef(0)
  // Read through a ref: a parent re-render with a new callback must not count as a reason to read the list again
  const report = useRef(onError)
  report.current = onError
  const failed = useRef(m.failed)
  failed.current = m.failed

  const load = useCallback(async (cursor?: string) => {
    const seq = ++loadSeq.current
    setLoadError(undefined)
    try {
      const page = await actions.agentOperations(cursor ? { cursor } : {})
      if (seq !== loadSeq.current) return
      setItems(current => cursor ? [...(current ?? []), ...page.items] : page.items)
      setNextCursor(page.nextCursor)
    } catch (error) {
      if (seq !== loadSeq.current) return
      const message = failed.current(describeError(error, locale))
      setLoadError(message)
      report.current(message)
    }
  }, [actions, locale])
  useEffect(() => { if (open) void load() }, [open, load])

  const revert = async (operationId: string) => {
    setBusy(operationId)
    setStatus('')
    try {
      const result = await withRequestId(ids, 'canvas.revertOperation', { operationId }, id => actions.revertOperation(id, operationId))
      setStatus('nothing' in result ? m.revertNothing : m.reverted)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      onError(code === 'revision_conflict' ? m.revertConflict : m.failed(describeError(error, locale)))
    } finally {
      setBusy(null)
      void load()
    }
  }

  const describe = (item: AgentOperationView) => {
    if (item.description) return item.description
    const labels = item.nodeIds.map(nodeLabel).filter((label): label is string => label !== undefined)
    return labels.length === 1 ? labels[0]! : m.agentChangeNodes(format.number(item.nodeIds.length))
  }

  return (
    <details className="vis-agent-changes" open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>{m.agentChanges}</summary>
      {open ? <div className="vis-agent-changes-body">
        <p className="vis-agent-changes-hint">{m.agentChangesHint}</p>
        {items === undefined ? <p className="vis-agent-changes-hint">{loadError ?? m.agentChangesLoading}</p>
          : items.length === 0 ? <p className="vis-agent-changes-hint">{m.agentChangesEmpty}</p>
          : groupByGrant(items).map(group => <section key={group.grantId} aria-label={m.agentOf(ownerName(group.ownerUserId), grantTag(group.grantId))}>
            <h3 className="vis-agent-changes-grant">{m.agentOf(ownerName(group.ownerUserId), grantTag(group.grantId))}</h3>
            <ul className="vis-agent-changes-list">
              {group.items.map(item => <li key={item.operationId} className="vis-agent-change">
                <span title={describe(item)}>{describe(item)}</span>
                <time dateTime={new Date(item.createdAt).toISOString()} title={format.dateTime(item.createdAt)}>{format.relativeTime(Math.min(item.createdAt, Date.now()), Date.now())}</time>
                <button aria-label={m.revertLabel(describe(item))} disabled={busy !== null} onClick={() => void revert(item.operationId)}>{m.revert}</button>
              </li>)}
            </ul>
          </section>)}
        <div className="vis-agent-changes-tools">
          <button onClick={() => void load()}>{m.refresh}</button>
          {nextCursor ? <button onClick={() => void load(nextCursor)}>{m.showMore}</button> : null}
        </div>
        <p className="vis-agent-changes-hint" role="status">{status}</p>
      </div> : null}
    </details>
  )
}
