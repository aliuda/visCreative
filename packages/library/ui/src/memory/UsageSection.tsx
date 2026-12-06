import { isMemoryForgotten, type MemoryUsageView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import type { MemoryLibraryHost } from './host'
import { ChevronIcon } from './icons'
import { memoryMessages } from './messages'

/** Local counters, read only when the author opens the section; they never leave the machine. */
export function UsageSection({ host }: { host: MemoryLibraryHost }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [usage, setUsage] = useState<MemoryUsageView | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const load = () => host.call('memory.usage', {}).then(value => { setUsage(value); setError(null) }, setError)
  const reset = async () => {
    if (!window.confirm(m.usageResetConfirm)) return
    setBusy(true)
    try {
      const result = await host.call('memory.usageReset', { requestId: crypto.randomUUID() })
      // A replayed receipt can be a forget tombstone; the counters are then read afresh
      if (isMemoryForgotten(result)) void load()
      else setUsage(result)
    } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  const outcomes = usage ? [
    [m.usageProposed, usage.proposals.proposed], [m.usageEndorsed, usage.proposals.endorsed], [m.usageAccepted, usage.proposals.accepted],
    [m.usageEditedAccepted, usage.proposals.editedAccepted], [m.usageRejected, usage.proposals.rejected], [m.usageExpired, usage.proposals.expired],
  ] as const : []
  // Organize memory outcomes are counted apart from online suggestions, so each kind of review reads on its own
  const runOutcomes = usage?.runProposals ? [
    [m.usageProposed, usage.runProposals.proposed], [m.usageAccepted, usage.runProposals.accepted], [m.usageEditedAccepted, usage.runProposals.editedAccepted],
    [m.usageRejected, usage.runProposals.rejected], [m.usageWithdrawn, usage.runProposals.withdrawn],
  ] as const : []
  const empty = usage && !usage.prefix.turns && outcomes.every(([, value]) => !value) && runOutcomes.every(([, value]) => !value) && !usage.agents.length && !usage.entries.length
  return <details className="memory-section memory-usage" onToggle={event => { if (event.currentTarget.open) void load() }}>
    <summary><h3>{m.usage}</h3><ChevronIcon /></summary>
    <p className="memory-hint">{usage?.since ? m.usageLocalSince(format.dateTime(usage.since)) : m.usageLocal}</p>
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
    {usage === null && !error ? <p role="status">{m.loading}</p> : null}
    {empty ? <p className="memory-hint">{m.usageEmpty}</p> : null}
    {usage && !empty ? <>
      <h4>{m.usagePrefix}</h4>
      <dl className="memory-stats">
        <div><dt>{m.usageTurns}</dt><dd>{format.number(usage.prefix.turns)}</dd></div>
        <div><dt>{m.usageAverage}</dt><dd>{m.usageTokens(format.number(usage.prefix.averageTokens))} <small>{m.usageShare(format.number(Math.round(usage.prefix.averageTokens / usage.prefix.hard * 100)))}</small></dd></div>
      </dl>
      <h4>{m.usageProposals}</h4>
      <dl className="memory-stats">{outcomes.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{format.number(value)}</dd></div>)}</dl>
      {runOutcomes.some(([, value]) => value) ? <><h4>{m.usageRunProposals}</h4>
        <dl className="memory-stats">{runOutcomes.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{format.number(value)}</dd></div>)}</dl></> : null}
      {usage.agents.length ? <><h4>{m.usageAgents}</h4>
        <table className="memory-table"><thead><tr><th scope="col"><span className="memory-visually-hidden">{m.actor_agent}</span></th><th scope="col">{m.usageQueries}</th><th scope="col">{m.usageSearches}</th><th scope="col">{m.usageProposalsShort}</th></tr></thead>
          <tbody>{usage.agents.map(agent => <tr key={agent.agentKind}><th scope="row">{host.agentLabel?.(agent.agentKind) ?? agent.agentKind}</th><td>{format.number(agent.queries)}</td><td>{format.number(agent.searches ?? 0)}</td><td>{format.number(agent.proposals)}</td></tr>)}</tbody>
        </table></> : null}
      {usage.entries.length ? <><h4>{m.usageEntries}</h4>
        <table className="memory-table"><thead><tr><th scope="col"><span className="memory-visually-hidden">{m.title}</span></th><th scope="col">{m.usageSlice}</th><th scope="col">{m.usageReads}</th><th scope="col">{m.usageCited}</th><th scope="col">{m.usageDemoted}</th></tr></thead>
          <tbody>{usage.entries.map(entry => <tr key={entry.entryId}><th scope="row">{entry.title}</th><td>{format.number(entry.slice)}</td><td>{format.number(entry.reads)}</td><td>{format.number(entry.cited)}</td><td>{format.number(entry.demoted)}</td></tr>)}</tbody>
        </table></> : null}
    </> : null}
    {usage ? <button type="button" className="memory-quiet" disabled={busy} onClick={() => void reset()}>{m.usageReset}</button> : null}
  </details>
}
