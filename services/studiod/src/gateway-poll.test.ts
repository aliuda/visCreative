import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MediaTools } from '@vis/assets'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { appendEvent, appSchema, currentSeq, eq, openAppDb, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { createGateway, type Gateway } from './gateway'
import { createSpaceRegistry, type SpaceHost, type SpaceRegistry } from './space-host'

let dir: string
let db: ReturnType<typeof openAppDb>
let spaces: SpaceRegistry
let host: SpaceHost
let gateway: Gateway
let clock: number | undefined
const now = () => clock ?? Date.now()
let request = 0
const rid = () => `poll-${++request}`

beforeEach(async () => {
  clock = undefined
  dir = mkdtempSync(join(tmpdir(), 'vis-gateway-poll-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  db = openAppDb(join(dir, 'app.db'))
  spaces = createSpaceRegistry({ appDb: db, dataDir: dir, now, host: {
    now,
    providers: [createMockProvider()], runtimes: { codex: () => ({ async ensureReady() {}, async dispatchTurn() {}, async terminateTurn() {}, async interruptTurn() {} }) }, suspended: true,
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
  } })
  host = spaces.get(spaces.create('Polling').spaceId)!
  vi.useFakeTimers()
  gateway = open()
  await vi.advanceTimersByTimeAsync(200)
})
const open = () => createGateway({ appDb: db, spaces, now, media: {} as MediaTools, uiToken: 'test', studiodVersion: 'test', runtimeEpoch: 'test', onShutdown() {} })

afterEach(async () => {
  await gateway.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await spaces.closeAll()
  db.$client.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

async function client(afterSeq?: number, project = host, onSend?: (message: any) => void) {
  const messages: any[] = []
  const connection = gateway.accept({ send(message) { onSend?.(message); messages.push(message) }, close() {} })
  const call = async (method: string, params: object) => {
    const id = rid()
    connection.receive(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    await vi.advanceTimersByTimeAsync(0)
    const response = messages.find(message => message.id === id)
    expect(response?.error).toBeUndefined()
    return response.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: 'test' } })
  const initial = await call('events.subscribe', { spaceId: project.spaceId, ...(afterSeq === undefined ? {} : { afterSeq }) })
  const initialEvents = messages.filter(message => message.method === 'events.event')
  messages.length = 0
  return { messages, connection, call, initial, initialEvents }
}

it('skips inbox, slot drain/view and card rebuilding on unchanged ticks, but still flushes direct requests', async () => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const inbox = vi.spyOn(host.work, 'inbox')
  const cards = vi.spyOn(host.work, 'list')
  const slots = vi.spyOn(spaces.workSlots, 'view')
  const drain = vi.spyOn(spaces.workSlots, 'drain')
  await vi.advanceTimersByTimeAsync(2000)
  expect(inbox).not.toHaveBeenCalled()
  expect(cards).not.toHaveBeenCalled()
  expect(slots).not.toHaveBeenCalled()
  expect(drain).not.toHaveBeenCalled()
  await c.call('runtime.activity', {})
  expect(inbox).toHaveBeenCalledTimes(1)
  expect(drain).toHaveBeenCalledTimes(1)
})

it('reads work cards again after a request that wrote something, and not after one that only asked', async () => {
  const c = await client()
  const { item } = await c.call('work.create', { requestId: rid(), title: 'Poster' })
  await vi.advanceTimersByTimeAsync(300)
  c.messages.length = 0
  const cards = vi.spyOn(host.work, 'list')
  for (let n = 0; n < 40; n++) await c.call('runtime.activity', {})
  expect(cards).not.toHaveBeenCalled()

  await c.call('work.update', { requestId: rid(), workItemId: item.workItemId, title: 'Large poster', expectedRevision: item.revision })
  expect(cards).toHaveBeenCalled()
  const titles = () => c.messages.filter(message => message.params?.type === 'work.itemChanged').map(message => message.params.payload.title)
  expect(titles()).toEqual(['Large poster'])

  // What draining the slots writes during a flush reaches the cards in that flush, not one poll later
  await vi.advanceTimersByTimeAsync(300)
  cards.mockClear()
  c.messages.length = 0
  vi.spyOn(spaces.workSlots, 'drain').mockImplementationOnce(() => { host.db.update(s.workItems).set({ title: 'Drained' }).where(eq(s.workItems.id, item.workItemId)).run() })
  await c.call('runtime.activity', {})
  expect(cards).toHaveBeenCalledTimes(1)
  expect(titles()).toEqual(['Drained'])
})

/** Reading the cards takes 100 ms from here on, so the next read waits 400 ms. */
function slowCards() {
  const clockNow = performance.now.bind(performance), list = host.work.list
  let spent = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clockNow() + spent)
  return vi.spyOn(host.work, 'list').mockImplementation((...args) => { spent += 100; return list(...args) })
}
/** An open client with one card, and a pause that has just begun. */
async function paused() {
  const c = await client()
  const { item } = await c.call('work.create', { requestId: rid(), title: 'Poster', chat: { agentKind: 'codex' } })
  const sessionId = item.sessions[0].sessionId as string
  await vi.advanceTimersByTimeAsync(3000)
  slowCards()
  const rename = (title: string) => host.db.update(s.sessions).set({ title }).where(eq(s.sessions.id, sessionId)).run()
  rename('A')
  await vi.advanceTimersByTimeAsync(100)
  const sent = (from = c) => from.messages.filter(message => message.params?.type === 'work.itemChanged').map(message => message.params.payload).filter(card => card.workItemId === item.workItemId)
  expect(sent().at(-1).sessions[0].title).toBe('A')
  c.messages.length = 0
  return { c, item: host.work.get({ workItemId: item.workItemId }).item, sessionId, rename, sent }
}

it('never sends two different cards under one revision when the canvas changes after a pin during a pause', async () => {
  const { c, item, sessionId, sent } = await paused()
  await c.call('work.update', { requestId: rid(), workItemId: item.workItemId, pinned: true, expectedRevision: item.revision })
  host.canvas.apply({ kind: 'agent', sessionId }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'draft', kind: 'text' }] })
  await vi.advanceTimersByTimeAsync(1000)
  const cards = sent()
  expect(cards[0]).toMatchObject({ pinned: true, changeCount: 0 })
  expect(cards.at(-1)).toMatchObject({ pinned: true, changeCount: 1 })
  expect(new Set(cards.map(card => card.revision)).size).toBe(new Set(cards.map(card => JSON.stringify(card))).size)
  expect(cards.at(-1)).toEqual(host.work.get({ workItemId: item.workItemId }).item)
})

it('gives a new revision when WorkService itself sent two different cards under one', async () => {
  const { item, rename, sent } = await paused()
  const send = () => host.db.transaction(tx => appendEvent(tx, { type: 'work.itemChanged', entityType: 'work', entityId: item.workItemId, payload: host.work.get({ workItemId: item.workItemId }).item }))
  host.db.update(s.workItems).set({ pinned: true, revision: item.revision + 1 }).where(eq(s.workItems.id, item.workItemId)).run()
  send()
  rename('B')
  send()
  await vi.advanceTimersByTimeAsync(1000)
  expect(sent().map(card => card.revision)).toEqual([item.revision + 1, item.revision + 1, item.revision + 2])
})

it('tells a client that a card went back after its snapshot was taken during a pause', async () => {
  const { item, rename, sent } = await paused()
  rename('B')
  const late = await client()
  const shown = late.initial.snapshot.workItems.find((card: { workItemId: string }) => card.workItemId === item.workItemId)
  expect(shown.sessions[0].title).toBe('B')
  rename('A')
  await vi.advanceTimersByTimeAsync(1000)
  expect(sent(late).at(-1).sessions[0].title).toBe('A')
  expect(sent(late).at(-1).revision).toBeGreaterThan(shown.revision)
  // The client that was there all along ends with the same card
  expect(sent().at(-1)).toEqual(sent(late).at(-1))
})

it('settles pending cross-project cards before work.list scope all so interim reads during a pause get revisions', async () => {
  const { c } = await paused()
  const other = spaces.get(spaces.create('Other project').spaceId)!
  const created = other.work.create({ requestId: rid(), title: 'Remote', chat: { agentKind: 'codex' } }).item
  const sessionId = created.sessions[0]!.sessionId
  const setModel = (model: string) => other.db.update(s.sessions).set({ agentModel: model }).where(eq(s.sessions.id, sessionId)).run()
  setModel('model-a')
  await vi.advanceTimersByTimeAsync(1000)
  // Trigger a fresh slow scan cooldown so subsequent writes wait.
  host.db.update(s.sessions).set({ title: 'Trigger pause' }).run()
  await vi.advanceTimersByTimeAsync(100)
  const before = other.work.get({ workItemId: created.workItemId }).item
  expect(before.sessions[0]!.agentConfig.model).toBe('model-a')

  // During cooldown, change the other project's derived model A -> B and serve work.list({ scope: 'all' }).
  setModel('model-b')
  const interim = ((await c.call('work.list', { scope: 'all' })).items as { workItemId: string; revision: number; sessions: { agentConfig: { model: string | null } }[] }[])
    .find(card => card.workItemId === created.workItemId)!
  expect(interim.sessions[0]!.agentConfig.model).toBe('model-b')
  expect(interim.revision).toBeGreaterThan(before.revision)

  // Revert B -> A while still in cooldown; the next settled read or scan must advance revision again so clients accept A.
  setModel('model-a')
  await vi.advanceTimersByTimeAsync(1000)
  const final = ((await c.call('work.list', { scope: 'all' })).items as { workItemId: string; revision: number; sessions: { agentConfig: { model: string | null } }[] }[])
    .find(card => card.workItemId === created.workItemId)!
  expect(final.sessions[0]!.agentConfig.model).toBe('model-a')
  expect(final.revision).toBeGreaterThan(interim.revision)
})

it.each(['list', 'get'] as const)('settles pending cards before UI work.%s reads during a pause', async method => {
  const { c, item, rename } = await paused()
  rename('B')
  const interim = method === 'list'
    ? ((await c.call('work.list', { spaceId: host.spaceId })).items as { workItemId: string; revision: number; sessions: { title: string }[] }[]).find(card => card.workItemId === item.workItemId)!
    : (await c.call('work.get', { spaceId: host.spaceId, workItemId: item.workItemId })).item as { revision: number; sessions: { title: string }[] }
  expect(interim.sessions[0]!.title).toBe('B')
  expect(interim.revision).toBeGreaterThan(item.revision)

  rename('A')
  await vi.advanceTimersByTimeAsync(1000)
  const final = (await c.call('work.get', { spaceId: host.spaceId, workItemId: item.workItemId })).item as { revision: number; sessions: { title: string }[] }
  expect(final.sessions[0]!.title).toBe('A')
  expect(final.revision).toBeGreaterThan(interim.revision)
})

it('serves pre-crash derived card changes only on a fresh snapshot when a daemon restarts with a new runtimeEpoch', async () => {
  const { c, item, rename } = await paused()
  rename('B')
  const cursor = Math.max(...c.messages.filter(message => message.method === 'events.event').map(message => message.params.seq), currentSeq(host.db))
  // Simulate an ungraceful process crash: the old gateway's timers stop and close() never settles pending cards.
  vi.clearAllTimers()
  const crashed = gateway
  gateway = createGateway({ appDb: db, spaces, now, media: {} as MediaTools, uiToken: 'test', studiodVersion: 'test', runtimeEpoch: 'epoch-after-crash', onShutdown() {} })
  try {
    await vi.advanceTimersByTimeAsync(1000)
    // Reusing the pre-crash cursor misses B because the restarted daemon seeded its cache from current DB state.
    const replayed = await client(cursor)
    expect(replayed.initial).toEqual({ reset: false })
    expect(replayed.initialEvents.filter(message => message.params.type === 'work.itemChanged')).toEqual([])
    // Dropping afterSeq on runtimeEpoch mismatch fetches a fresh snapshot with B.
    const fresh = await client()
    expect(fresh.initial.reset).toBe(true)
    const card = fresh.initial.snapshot.workItems.find((candidate: { workItemId: string }) => candidate.workItemId === item.workItemId)
    expect(card.sessions[0].title).toBe('B')
  } finally {
    await crashed.close()
  }
})

it.each(['pause', 'activity limit'] as const)('records a change held back by the %s before it stops, for clients that go on from their cursor', async held => {
  const { c, item, sessionId, rename } = await paused()
  const work = () => host.db.insert(s.transcriptEntries).values({ sessionId, itemId: rid(), createdSeq: 1_000_000 + request, revision: 1, kind: 'notice', payload: {}, createdAt: Date.now(), updatedAt: Date.now() }).run()
  if (held === 'activity limit') {
    work()
    await vi.advanceTimersByTimeAsync(700)
    work()
    await vi.advanceTimersByTimeAsync(1)
  } else rename('B')
  const cursor = Math.max(...c.messages.filter(message => message.method === 'events.event').map(message => message.params.seq), currentSeq(host.db))
  const last = host.work.get({ workItemId: item.workItemId }).item
  await gateway.close()
  gateway = open()
  await vi.advanceTimersByTimeAsync(1000)
  const back = await client(cursor)
  const card = back.initialEvents.filter(message => message.params.type === 'work.itemChanged').at(-1)?.params.payload
  expect(card.sessions).toEqual(last.sessions)
  expect(card).toEqual(host.work.get({ workItemId: item.workItemId }).item)
})

it('gives slow card reads a fifth of the time, and still delivers the last change by itself', async () => {
  const c = await client()
  let { item } = await c.call('work.create', { requestId: rid(), title: 'Poster' })
  await vi.advanceTimersByTimeAsync(300)
  c.messages.length = 0
  const titles = () => c.messages.filter(message => message.params?.type === 'work.itemChanged').map(message => message.params.payload.title)
  const rename = (title: string) => host.db.update(s.workItems).set({ title }).where(eq(s.workItems.id, item.workItemId)).run()
  const cards = slowCards()

  rename('First')
  await vi.advanceTimersByTimeAsync(100)
  expect(titles()).toEqual(['First'])
  cards.mockClear()
  for (const title of ['Second', 'Third', 'Fourth']) { rename(title); await c.call('runtime.activity', {}); await vi.advanceTimersByTimeAsync(100) }
  expect(cards).not.toHaveBeenCalled()
  // No further write or request
  await vi.advanceTimersByTimeAsync(200)
  expect(titles()).toEqual(['First', 'Fourth'])
})

it('delivers an activity change that was held back, also when nothing but questions arrives meanwhile', async () => {
  const c = await client()
  const { item } = await c.call('work.create', { requestId: rid(), title: 'Poster', chat: { agentKind: 'codex' } })
  await vi.advanceTimersByTimeAsync(3000)
  c.messages.length = 0
  let entry = 0
  const act = () => {
    const at = Date.now()
    host.db.insert(s.transcriptEntries).values({ sessionId: item.sessions[0].sessionId, itemId: `entry-${++entry}`, createdSeq: 1_000_000 + entry, revision: 1, kind: 'notice', payload: {}, createdAt: at, updatedAt: at }).run()
    return at
  }
  const seen = () => c.messages.filter(message => message.params?.type === 'work.itemChanged').map(message => message.params.payload.sessions[0].lastActivityAt)
  const first = act()
  await vi.advanceTimersByTimeAsync(200)
  expect(seen()).toEqual([first])
  const second = act()
  await vi.advanceTimersByTimeAsync(300)
  // Asking must neither deliver it early nor forget when it is due
  for (let n = 0; n < 5; n++) await c.call('runtime.activity', {})
  expect(seen()).toEqual([first])
  await vi.advanceTimersByTimeAsync(1000)
  expect(seen()).toEqual([first, second])
})

it.each(['drain', 'inbox', 'cards'] as const)('contains and logs a failed %s flush and retries on the next tick without another write', async stage => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const failure = new Error('Temporary slot reservation failure')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const cards = stage === 'cards' ? vi.spyOn(host.work, 'list') : undefined
  const target = stage === 'drain' ? vi.spyOn(spaces.workSlots, 'drain')
    : stage === 'inbox' ? vi.spyOn(host.work, 'inbox') : cards!
  target.mockImplementationOnce(() => { throw failure })
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
  await expect(vi.advanceTimersByTimeAsync(100)).resolves.toBe(vi)
  expect(log).toHaveBeenCalledWith('[gateway] Event flush failed', failure)
  await vi.advanceTimersByTimeAsync(100)
  // One call per flush: the slot queue must not read full work item views.
  expect(target).toHaveBeenCalledTimes(2)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 3 })]) }) }))
})

it('contains RPC completion flush failures and retries without another change', async () => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const failure = new Error('RPC completion flush failure')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const drain = vi.spyOn(spaces.workSlots, 'drain').mockImplementationOnce(() => { throw failure })
  await c.call('runtime.activity', {})
  expect(log).toHaveBeenCalledWith('[gateway] Event flush failed', failure)
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(2)
})

it('backs off repeated failures to one second, logs distinct failures once and resets after recovery', async () => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const failure = new Error('Persistent flush failure')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const drain = vi.spyOn(spaces.workSlots, 'drain').mockImplementation(() => { throw new Error(failure.message) })
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(1)
  for (const [index, delay] of [100, 200, 400, 800, 1000, 1000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 100)
    expect(drain).toHaveBeenCalledTimes(index + 1)
    await vi.advanceTimersByTimeAsync(100)
    expect(drain).toHaveBeenCalledTimes(index + 2)
  }
  expect(log).toHaveBeenCalledTimes(1)
  const other = new Error('Different flush failure')
  drain.mockImplementationOnce(() => { throw other })
  await vi.advanceTimersByTimeAsync(1000)
  expect(log).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenLastCalledWith('[gateway] Event flush failed', other)
  drain.mockRestore()
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 3 })]) }) }))
  const retry = vi.spyOn(spaces.workSlots, 'drain').mockImplementationOnce(() => { throw failure })
  await c.call('runtime.activity', {})
  expect(log).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(100)
  expect(retry).toHaveBeenCalledTimes(2)
})

it.each(['frozen', 'backwards'] as const)('retries failures with a %s injected wall clock', async movement => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  clock = Date.now()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const drain = vi.spyOn(spaces.workSlots, 'drain').mockImplementationOnce(() => { throw new Error('Retry with an injected clock') })
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(1)
  if (movement === 'backwards') clock -= 60_000
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(2)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 3 })]) }) }))
})

it('defers forced RPC flushes during backoff and runs the owed flush after recovery', async () => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const drain = vi.spyOn(spaces.workSlots, 'drain').mockImplementation(() => { throw new Error('Repeated drain failure') })
  // No database write: only the forced request and retry state can trigger recovery.
  await c.call('runtime.activity', {})
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(2)
  for (let i = 0; i < 20; i++) await c.call('runtime.activity', {})
  expect(drain).toHaveBeenCalledTimes(2)
  drain.mockImplementation(() => {})
  await vi.advanceTimersByTimeAsync(199)
  expect(drain).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(drain).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1000)
  expect(drain).toHaveBeenCalledTimes(3)
})

it.each(['timer', 'RPC'] as const)('contains throwing error bookkeeping and logging from a %s flush', async source => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const failure = new Error('Unreadable failure')
  Object.defineProperty(failure, 'message', { get() { throw new Error('Error key bookkeeping failed') } })
  const log = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('Logging unavailable') })
  const drain = vi.spyOn(spaces.workSlots, 'drain').mockImplementationOnce(() => { throw failure })
  if (source === 'RPC') await c.call('runtime.activity', {})
  else {
    db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
    await expect(vi.advanceTimersByTimeAsync(100)).resolves.toBe(vi)
  }
  expect(drain).toHaveBeenCalledTimes(1)
  expect(log).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(2)
})

it('contains an unavailable project and backs off the entire flush until recovery', async () => {
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const get = vi.spyOn(spaces, 'get').mockReturnValue(undefined)
  const drain = vi.spyOn(spaces.workSlots, 'drain')
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
  await expect(vi.advanceTimersByTimeAsync(200)).resolves.toBe(vi)
  expect(drain).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(2)
  get.mockRestore()
  await vi.advanceTimersByTimeAsync(100)
  expect(drain).toHaveBeenCalledTimes(3)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 3 })]) }) }))
})

it('deduplicates only the last flush error and forgets older error keys', async () => {
  await client()
  await vi.advanceTimersByTimeAsync(200)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  let message = 'First failure'
  vi.spyOn(spaces.workSlots, 'drain').mockImplementation(() => { throw new Error(message) })
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
  await vi.advanceTimersByTimeAsync(1000)
  expect(log).toHaveBeenCalledTimes(1)
  message = 'Second failure'
  await vi.advanceTimersByTimeAsync(1000)
  expect(log).toHaveBeenCalledTimes(2)
  message = 'First failure'
  await vi.advanceTimersByTimeAsync(1000)
  expect(log).toHaveBeenCalledTimes(3)
})

it('pushes new project events in seq order once and replays a new subscription while otherwise idle', async () => {
  const c = await client()
  host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'text', kind: 'text' }] })
  await vi.advanceTimersByTimeAsync(100)
  const events = c.messages.filter(message => message.method === 'events.event')
  expect(events.some(message => message.params.type === 'node.created')).toBe(true)
  const seqs = events.map(message => message.params.seq)
  expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b))
  c.messages.length = 0
  await vi.advanceTimersByTimeAsync(200)
  expect(c.messages).toEqual([])
  const replay = await client(0)
  expect(replay.initialEvents.map(message => message.params.seq)).toEqual(seqs)
  await replay.call('events.subscribe', { spaceId: host.spaceId, afterSeq: 0 })
  expect(replay.messages.filter(message => message.method === 'events.event').map(message => message.params.seq)).toEqual(seqs)
})

it.each(['same', 'other'] as const)('observes app writes from the %s connection and notifies ready clients', async writer => {
  const c = await client()
  const other = writer === 'other' ? openAppDb(join(dir, 'app.db')) : undefined
  try {
    const target = other ?? db
    target.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 3 }).run()
    await vi.advanceTimersByTimeAsync(100)
    expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 3 })]) }) }))
  } finally { other?.$client.close() }
})

it('observes project writes made by another connection without an event', async () => {
  const c = await client()
  const item = host.work.create({ requestId: rid(), title: 'Original' }).item
  await vi.advanceTimersByTimeAsync(200)
  c.messages.length = 0
  const other = openSpaceDb(join(dir, 'spaces', host.spaceId, 'space.db'))
  try {
    other.update(s.workItems).set({ title: 'External edit' }).where(eq(s.workItems.id, item.workItemId)).run()
    await vi.advanceTimersByTimeAsync(100)
    expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.event', params: expect.objectContaining({
      type: 'work.itemChanged', payload: expect.objectContaining({ title: 'External edit' }),
    }) }))
  } finally { other.$client.close() }
})

it('rechecks accepted and closed connections and flushes readiness without requiring a subscription', async () => {
  const inbox = vi.spyOn(host.work, 'inbox')
  const messages: any[] = []
  const connection = gateway.accept({ send: message => messages.push(message), close() {} })
  await vi.advanceTimersByTimeAsync(100)
  expect(inbox).toHaveBeenCalledTimes(1)
  inbox.mockClear()
  connection.receive(JSON.stringify({ jsonrpc: '2.0', id: rid(), method: 'runtime.hello', params: {
    protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: 'test' },
  } }))
  await vi.advanceTimersByTimeAsync(0)
  expect(inbox).toHaveBeenCalledTimes(1)
  db.insert(appSchema.settings).values({ key: `work.slotLimit.${host.spaceId}`, value: 2 }).run()
  await vi.advanceTimersByTimeAsync(100)
  expect(messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: host.spaceId, limit: 2 })]) }) }))
  inbox.mockClear()
  connection.closed()
  await vi.advanceTimersByTimeAsync(100)
  expect(inbox).toHaveBeenCalledTimes(1)
})

it('observes inbox and slot queue writes without project events, and project topology changes', async () => {
  const c = await client()
  const item = host.work.create({ requestId: rid(), title: 'Waiting' }).item
  await vi.advanceTimersByTimeAsync(200)
  c.messages.length = 0
  spaces.workSlots.setLimit({ spaceId: host.spaceId, limit: 1 })
  spaces.workSlots.reserve(host.spaceId, 'holder')
  host.db.update(s.workItems).set({ waitingSlotSince: Date.now() }).where(eq(s.workItems.id, item.workItemId)).run()
  host.db.insert(s.workMessages).values({ id: 'message_poll', workItemId: item.workItemId, kind: 'question', from: { kind: 'system' }, to: 'user', body: 'Question', refs: {}, createdAt: Date.now() }).run()
  await vi.advanceTimersByTimeAsync(100)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workInboxChanged', params: expect.objectContaining({ unread: 1, unresolved: 1 }) }))
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ queue: [expect.objectContaining({ workItemId: item.workItemId })] }) }))
  const created = spaces.create('Another project')
  await vi.advanceTimersByTimeAsync(100)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.workSlotsChanged', params: expect.objectContaining({ bySpace: expect.arrayContaining([expect.objectContaining({ spaceId: created.spaceId })]) }) }))
})

it('refreshes daily card fields at midnight without a database write', async () => {
  vi.setSystemTime(new Date(2026, 10, 1, 23, 59, 59, 500))
  await vi.advanceTimersByTimeAsync(100)
  const cards = vi.spyOn(host.work, 'list')
  await vi.advanceTimersByTimeAsync(300)
  expect(cards).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(200)
  expect(cards).toHaveBeenCalled()
})

it('pushes daily generation counts when only the injected work clock crosses midnight', async () => {
  clock = new Date(2026, 10, 1, 23, 59, 59, 500).getTime()
  const session = host.sessions.create({ requestId: rid() })
  host.db.insert(s.generationJobs).values({
    id: 'job_midnight', sessionId: session.sessionId, kind: 'image', provider: 'mock', model: 'mock-image-1',
    params: '{}', status: 'failed', createdAt: clock, updatedAt: clock,
  }).run()
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  expect(host.work.get({ workItemId: session.workItemId! }).item.todayGenerations).toBe(1)
  c.messages.length = 0
  clock += 1000
  await vi.advanceTimersByTimeAsync(100)
  expect(c.messages).toContainEqual(expect.objectContaining({ method: 'events.event', params: expect.objectContaining({
    type: 'work.itemChanged', payload: expect.objectContaining({ workItemId: session.workItemId, todayGenerations: 0 }),
  }) }))
})

it.each([false, true])('throttles and delivers deferred activity using only the injected clock, with a card failure: %s', async fail => {
  clock = new Date(2020, 0, 1, 12).getTime()
  const session = host.sessions.create({ requestId: rid() })
  const c = await client()
  await vi.advanceTimersByTimeAsync(200)
  const activity = (at: number) => {
    host.db.insert(s.generationJobs).values({
      id: 'job_activity', sessionId: session.sessionId, kind: 'image', provider: 'mock', model: 'mock-image-1',
      params: '{}', status: 'failed', createdAt: clock!, updatedAt: at,
    }).onConflictDoUpdate({ target: s.generationJobs.id, set: { updatedAt: at } }).run()
  }
  const cardEvents = () => c.messages.filter(message => message.method === 'events.event' && message.params.type === 'work.itemChanged')
  activity(clock)
  await vi.advanceTimersByTimeAsync(100)
  clock += 100
  activity(clock)
  await vi.advanceTimersByTimeAsync(100)
  c.messages.length = 0
  clock += 100
  activity(clock)
  await vi.advanceTimersByTimeAsync(100)
  expect(cardEvents()).toHaveLength(0)
  clock += 899
  await vi.advanceTimersByTimeAsync(100)
  expect(cardEvents()).toHaveLength(0)
  clock += 1
  const cards = fail ? vi.spyOn(host.work, 'list').mockImplementationOnce(() => { throw new Error('Deferred card query failed') }) : undefined
  if (fail) vi.spyOn(console, 'error').mockImplementation(() => {})
  await vi.advanceTimersByTimeAsync(100)
  if (cards) {
    expect(cardEvents()).toHaveLength(0)
    cards.mockRestore()
    await vi.advanceTimersByTimeAsync(100)
  }
  expect(cardEvents()).toHaveLength(1)
  expect(cardEvents()[0].params.payload.sessions[0].lastActivityAt).toBe(clock - 900)
})
