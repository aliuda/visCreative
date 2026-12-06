import { describe, expect, it } from 'vitest'
import type { MemoryRunView } from '@vis/protocol'
import { readRuns } from './data'
import type { MemoryLibraryHost } from './host'

const run = (n: number, open: boolean): MemoryRunView => ({
  runId: `mrun_${String(n).padStart(3, '0')}`, sessionId: 's1', trigger: 'manual', scope: { kind: 'project' }, startedAt: n, changeGroups: 0,
  budget: { maxItems: 200, maxChars: 60_000, turnMs: 600_000, usedItems: 0, usedChars: 0 },
  proposals: open ? [{ proposalId: `p${n}`, sessionId: 's1', action: 'create', reason: 'x', status: 'pending', endorsements: 0, needsRecheck: false, createdAt: n, runId: `mrun_${n}` }] : [],
})

/** memory.runList as the service answers it: newest first, open filter, a page strictly older than before. */
function hostOf(runs: MemoryRunView[]) {
  const calls: { open?: boolean; limit: number; before?: string }[] = []
  const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt)
  const call = (async (method: string, params: { open?: boolean; limit: number; before?: string }) => {
    if (method !== 'memory.runList') throw new Error(`unexpected ${method}`)
    calls.push(params)
    const anchor = params.before ? sorted.findIndex(item => item.runId === params.before) : -1
    const older = anchor >= 0 ? sorted.slice(anchor + 1) : sorted
    return { runs: older.filter(item => !params.open || item.proposals.length > 0).slice(0, params.limit) }
  }) as unknown as MemoryLibraryHost['call']
  return { host: { call }, calls }
}

describe('memory run loader (RFC 0057)', () => {
  it('loads every open run on the first load, past one page of the open query, oldest included', async () => {
    const open = Array.from({ length: 51 }, (_, i) => run(i + 1, true))
    const closed = [run(100, false), run(101, false), run(102, false)]
    const { host, calls } = hostOf([...open, ...closed])
    const { runs, more } = await readRuns(host, 1)
    const ids = new Set(runs.map(item => item.runId))
    for (const item of open) expect(ids.has(item.runId), item.runId).toBe(true)
    expect(ids.has('mrun_001')).toBe(true)
    // Two pages of the open query (50 + 1), one page of history
    expect(calls.filter(params => params.open)).toHaveLength(2)
    expect(more).toBe(true)
    // Newest first, each run once
    expect(runs.map(item => item.startedAt)).toEqual([...runs.map(item => item.startedAt)].sort((a, b) => b - a))
    expect(runs).toHaveLength(ids.size)
  })
})
