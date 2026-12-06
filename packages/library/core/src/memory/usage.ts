import { MEMORY_BUDGET, type MemoryUsageView } from '@vis/protocol'
import { and, eq, inArray, or, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { bump, telemetry } from './entries'

// Entry counters the usage section shows. `referenced` is not among them: Tier A reads it to decide demotions, so a reset
// must leave it alone, as it leaves the project turn and done counters and each session's delivered state.
const ENTRY_METRICS = ['slice', 'read', 'cited', 'demoted'] as const
const SHOWN_ENTRIES = 20

/** Local counters for the usage section, read from memory_telemetry. Nothing here leaves the machine. */
export function readUsage(tx: SpaceTx): MemoryUsageView {
  const count = (subjectKind: 'proposal' | 'agent', subjectId: string, metric: string) => telemetry(tx, subjectKind, subjectId, metric)?.count ?? 0
  const tokens = telemetry(tx, 'prefix', 'project', 'tokens')
  const agents = new Map<string, { queries: number; proposals: number; searches: number }>()
  for (const row of tx.select().from(s.memoryTelemetry).where(eq(s.memoryTelemetry.subjectKind, 'agent')).all()) {
    const agent = agents.get(row.subjectId) ?? { queries: 0, proposals: 0, searches: 0 }
    if (row.metric === 'query') agent.queries += row.count
    if (row.metric === 'propose') agent.proposals += row.count
    if (row.metric === 'search') agent.searches += row.count
    agents.set(row.subjectId, agent)
  }
  const entries = new Map<string, Record<(typeof ENTRY_METRICS)[number], number>>()
  for (const row of tx.select().from(s.memoryTelemetry).where(and(eq(s.memoryTelemetry.subjectKind, 'entry'), inArray(s.memoryTelemetry.metric, [...ENTRY_METRICS]))).all()) {
    const entry = entries.get(row.subjectId) ?? { slice: 0, read: 0, cited: 0, demoted: 0 }
    entry[row.metric as (typeof ENTRY_METRICS)[number]] += row.count
    entries.set(row.subjectId, entry)
  }
  const titles = new Map(entries.size ? tx.select({ id: s.memoryEntries.id, title: s.memoryEntries.title }).from(s.memoryEntries).where(inArray(s.memoryEntries.id, [...entries.keys()])).all().map(row => [row.id, row.title]) : [])
  const since = telemetry(tx, 'prefix', 'project', 'reset')?.lastAt
  return {
    ...(since != null ? { since } : {}),
    proposals: {
      proposed: count('proposal', 'online', 'proposed'), endorsed: count('proposal', 'online', 'endorsed'), accepted: count('proposal', 'online', 'accepted'),
      editedAccepted: count('proposal', 'online', 'edited_accepted'), rejected: count('proposal', 'online', 'rejected'), expired: count('proposal', 'online', 'expired'),
    },
    runProposals: {
      proposed: count('proposal', 'run', 'proposed'), accepted: count('proposal', 'run', 'accepted'), editedAccepted: count('proposal', 'run', 'edited_accepted'),
      rejected: count('proposal', 'run', 'rejected'), withdrawn: count('proposal', 'run', 'withdrawn'),
    },
    prefix: { turns: tokens?.count ?? 0, averageTokens: tokens?.count ? Math.round(tokens.total / tokens.count) : 0, lastTokens: tokens?.lastValue ?? 0, hard: MEMORY_BUDGET.prefixHard },
    agents: [...agents].map(([agentKind, { searches, ...value }]) => ({ agentKind, ...value, ...(searches ? { searches } : {}) })).sort((a, b) => a.agentKind.localeCompare(b.agentKind)),
    entries: [...entries].filter(([id]) => titles.has(id))
      .map(([entryId, value]) => ({ entryId, title: titles.get(entryId)!, slice: value.slice, reads: value.read, cited: value.cited, demoted: value.demoted }))
      .sort((a, b) => (b.slice + b.reads + b.cited) - (a.slice + a.reads + a.cited) || b.demoted - a.demoted || a.entryId.localeCompare(b.entryId))
      .slice(0, SHOWN_ENTRIES),
  }
}

/** Clear the shown counters and remember when, so the section can say what it counts from. */
export function resetUsage(tx: SpaceTx, at: number) {
  tx.delete(s.memoryTelemetry).where(or(
    inArray(s.memoryTelemetry.subjectKind, ['proposal', 'agent']),
    and(eq(s.memoryTelemetry.subjectKind, 'prefix'), eq(s.memoryTelemetry.subjectId, 'project'), eq(s.memoryTelemetry.metric, 'tokens')),
    and(eq(s.memoryTelemetry.subjectKind, 'entry'), inArray(s.memoryTelemetry.metric, [...ENTRY_METRICS])),
  )).run()
  tx.insert(s.memoryTelemetry).values({ subjectKind: 'prefix', subjectId: 'project', metric: 'reset', count: 1, total: 0, lastAt: at })
    .onConflictDoUpdate({ target: [s.memoryTelemetry.subjectKind, s.memoryTelemetry.subjectId, s.memoryTelemetry.metric], set: { count: sql`${s.memoryTelemetry.count} + 1`, lastAt: at } }).run()
}

/** One history.search call by an agent kind, for the usage section (RFC 0057 Telemetry). */
export function recordHistorySearch(tx: SpaceTx, agentKind: string, at: number) {
  bump(tx, 'agent', agentKind, 'search', at)
}
