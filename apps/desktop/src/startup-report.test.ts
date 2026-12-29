import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStartupReport, type StartupRecord } from './startup-report'

let records: StartupRecord[]
let now = 0
const report = () => createStartupReport({ now: () => now, record: async event => { records.push(event) } })
beforeEach(() => { records = []; now = 1000; vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('reports one start, with the time since launch', async () => {
  const startup = report()
  startup.attached('started')
  startup.reached('ui_load')
  startup.reached('hello')
  now += 2300
  await startup.ready()
  await startup.ready()
  await startup.failed()
  vi.advanceTimersByTime(120_000)
  expect(records).toEqual([{ event: 'startup_finished', outcome: 'succeeded', stage: 'hello', attach: 'started', durationMs: 2300 }])
})

it('reports the stage a start stopped at, and a page that never connects after a minute', async () => {
  const host = report()
  host.attached('reused')
  await host.failed()
  const page = report()
  page.attached('started')
  page.reached('ui_load')
  vi.advanceTimersByTime(60_000)
  expect(records.map(record => [record.outcome, record.stage, record.attach])).toEqual([['failed', 'web_host', 'reused'], ['failed', 'ui_load', 'started']])
})

it('says nothing without a daemon, after the window was closed, or when the report cannot be delivered', async () => {
  await report().failed()
  const closed = report()
  closed.attached('started')
  closed.reached('hello')
  closed.dismiss()
  await closed.ready()
  vi.advanceTimersByTime(60_000)
  expect(records).toEqual([])
  const unreachable = createStartupReport({ record: () => Promise.reject(new Error('offline')) })
  unreachable.attached('started')
  await expect(unreachable.ready()).resolves.toBeUndefined()
})
