// The app's side of an install against a real daemon and web host; only the windows are stand-ins.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMockProvider } from '@vis/generation'
import type { ClientDeclaration, UpdateReadiness } from '@vis/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWebHost, type WebHost } from '../../../apps/web/src/host/server'
import { openStudiodLink } from '../../../apps/web/src/host/studiod-link'
import { ensureStudiod } from '../../../apps/desktop/src/studiod-process'
import { createDaemonOwner } from '../../../apps/desktop/src/update/daemon-owner'
import { createShellEvents } from '../../../apps/desktop/src/update/shell-events'
import { createInstallSteps, type StepDeps } from '../../../apps/desktop/src/update/steps'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { startStudiod, type Studiod } from './studiod'

let dir: string
let studiod: Studiod
let host: WebHost
let trace: string[]
let client: ClientDeclaration
let readiness: UpdateReadiness
let objects: boolean
let starts: number
const running = new Set<Studiod>()
const start = async () => { studiod = await startStudiod({ dataDir: dir, studiodVersion: '0.0.0-test', runtimes: {}, providers: [createMockProvider({ latencyMs: 60_000 })], defaults: { image: { provider: 'mock' } } }); running.add(studiod); const mine = studiod; void mine.stopped.then(() => running.delete(mine)); return mine }
const paths = () => ({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath })
const openLink = (signal?: AbortSignal) => openStudiodLink({ ...paths(), client, signal })
const limits = { page: 300, answer: 2000, declared: 2000, windows: 300, release: 2000, daemonExit: 3000, attach: 5000, appExit: 100, poll: 20, again: 20 }

function app({ declare = async () => { (await openLink()).close() }, windows, ...change }: Partial<Omit<StepDeps, 'windows'>> & { declare?: () => Promise<void>; windows?: Partial<StepDeps['windows']> } = {}) {
  const daemon = createDaemonOwner(async mayStart => {
    await ensureStudiod({ mayStart, pollMs: 20, probe: async () => { try { const link = await openLink(AbortSignal.timeout(500)); link.close(); return link.server } catch { return undefined } },
      start: () => { starts++; return { exited: start().then(() => new Promise<null>(() => {})) } } })
  })
  const shown: string[] = []
  const events = createShellEvents({ client, platform: 'win32', declare, showMain: () => shown.push('main'), showProgress: () => shown.push('progress'), hasMain: () => !trace.includes('closed') || trace.includes('restored'), quit: () => shown.push('quit') })
  const steps = createInstallSteps({
    openLink, host: () => host, daemon, events, limits, stopWatching: () => trace.push('unwatched'), quit: () => trace.push('quit'),
    // The daemon shares this process, so its own end stands for the end of its process
    alive: () => running.size > 0,
    windows: { async ask() { trace.push('asked'); return readiness }, async showProgress() { trace.push('progress') }, async closeOthers() { trace.push(objects ? 'objected' : 'closed'); return !objects }, async restore() { trace.push('restored') }, ...windows },
    ...change,
  })
  return { daemon, events, steps, shown }
}
const page = async () => (await fetch(`http://127.0.0.1:${host.port}/series-media/x/y?t=${host.token}`)).status

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-steps-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  trace = []; readiness = 'ready'; objects = false; starts = 0
  client = { surface: 'desktop_mac', appVersion: '0.2.0', telemetry: 'allowed' }
  await start()
  host = await createWebHost({ ...paths(), staticDir: dir, client })
})
afterEach(async () => {
  await host.close()
  await Promise.all([...running].map(daemon => daemon.stop('user_quit')))
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})
const never = new AbortController().signal

describe('An install', () => {
  it('closes the windows, releases the host and stops the daemon, in this order', async () => {
    const { steps } = app()
    expect(await page()).toBe(404)
    expect(studiod.gateway.uiConnections()).toBe(1)
    expect(await steps.inspect(never)).toEqual({ daemon: process.pid })
    expect(await steps.close()).toBeUndefined()
    expect(trace).toEqual(['asked', 'progress', 'closed', 'unwatched'])
    await expect.poll(() => studiod.gateway.uiConnections()).toBe(0)
    expect(await steps.stop()).toBeUndefined()
    expect(await studiod.stopped).toBe('upgrade')
    expect(starts).toBe(0)
  })

  it('is refused while work runs, and the work goes on', async () => {
    const space = studiod.spaces.create('Work')
    studiod.spaces.get(space.spaceId)!.generation.submit({ sessionId: null, turnId: null, inputSnapshotId: null }, { requestId: 'job-1', kind: 'image', prompt: 'A pond', inputs: [], params: {} })
    const { steps } = app()
    const work = { blocked: { kind: 'work', counts: expect.objectContaining({ activeJobs: 1 }) } }
    expect(await steps.inspect(never)).toMatchObject(work)
    // It may also begin after the first look
    await steps.close()
    expect(await steps.stop()).toMatchObject(work)
    await steps.restore()
    expect([starts, studiod.gateway.activity().activeJobs]).toEqual([0, 1])
  })

  it.each<[string, () => void, string[]]>([
    ['the page has unsaved work', () => { readiness = 'unsaved' }, ['asked', 'restored']], ['a page objects to closing', () => { objects = true }, ['asked', 'progress', 'objected', 'restored']],
  ])('is refused when %s, with the daemon and the host untouched', async (_name, arrange, expected) => {
    arrange()
    const { steps, events } = app()
    expect(await steps.close()).toEqual({ blocked: { kind: 'unsaved' } })
    await steps.restore()
    expect(trace).toEqual(expected)
    expect([starts, await page(), events.closing, host.pause()]).toEqual([0, 404, false, { paused: true }])
  })

  it('takes a page that does not answer for an unsaved one', async () => {
    const { steps } = app()
    readiness = new Promise(() => {}) as never
    expect(await steps.close()).toEqual({ blocked: { kind: 'unsaved' } })
  })

  it('is refused by a client that is not ours', async () => {
    const other = await openStudiodLink(paths())
    const { steps } = app()
    await steps.close()
    expect(await steps.stop()).toEqual({ blocked: { kind: 'other_client' } })
    other.close()
    await steps.restore()
    expect(await page()).toBe(404)
  })

  it('brings a new daemon and the host back when it stops after the daemon has agreed', async () => {
    const { steps } = app()
    await steps.close()
    await steps.stop()
    await expect(steps.quit()).rejects.toMatchObject({ code: 'timed_out' })
    await steps.restore()
    expect(starts).toBe(1)
    expect(await page()).toBe(404)
    expect(trace.at(-1)).toBe('restored')
  })

  it('starts no daemon from a recovery that was already waiting on its probe', async () => {
    let probed!: () => void
    let begun = 0
    const daemon = createDaemonOwner(mayStart => ensureStudiod({ mayStart, probe: () => new Promise(resolve => { probed = () => resolve(undefined) }), start: () => { begun++; return { exited: new Promise(() => {}) } } }).then(() => {}))
    const recovery = daemon.attach()
    await vi.waitFor(() => expect(probed).toBeDefined())
    const suspended = daemon.suspend()
    probed()
    await expect(recovery).rejects.toThrow('update')
    await suspended
    expect(begun).toBe(0)
  })
})

// P1.4: nothing the app waits for may leave it without windows
describe('A wait that nobody ends', () => {
  let silent: Server
  let sockets: Set<Socket>
  /** Every connection is accepted, and nothing is ever said */
  async function hang() {
    await studiod.stop('user_quit')
    sockets = new Set()
    silent = createServer(socket => { sockets.add(socket); socket.on('error', () => {}).on('close', () => sockets.delete(socket)).resume() })
    writeFileSync(studiod.tokenPath, 'token')
    await new Promise<void>(resolve => silent.listen(studiod.socketPath, resolve))
  }
  afterEach(() => { silent?.close(); for (const socket of sockets ?? []) socket.destroy() })
  const short = { ...limits, answer: 150, declared: 150, release: 150, daemonExit: 400, attach: 300 }

  it('is over in time with a daemon that accepts and says nothing, and leaves no socket behind', async () => {
    await hang()
    const { steps } = app({ limits: short })
    await expect(steps.inspect(never)).rejects.toMatchObject({ code: 'service_unconfirmed' })
    await expect(steps.stop()).rejects.toMatchObject({ code: 'service_unconfirmed' })
    await expect.poll(() => sockets.size).toBe(0)
  })

  it('is over at once when the author cancels', async () => {
    await hang()
    const { steps } = app({ limits: { ...limits, answer: 60_000 } })
    const cancel = new AbortController()
    const reason = new Error('cancelled')
    const looking = steps.inspect(cancel.signal)
    await expect.poll(() => sockets.size).toBe(1)
    cancel.abort(reason)
    await expect(looking).rejects.toBe(reason)
    await expect.poll(() => sockets.size).toBe(0)
  })

  it('brings the window back when the daemon falls silent while everything is being restored', async () => {
    const { steps, events } = app({ limits: short, alive: () => true, daemon: { suspend: async () => {}, resume() {}, attach: () => new Promise(() => {}) } })
    await steps.close()
    // It agrees, then hangs instead of ending: the app may not take its silence for an exit
    await hang()
    silent.removeAllListeners('connection')
    let greeted = 0
    silent.on('connection', socket => {
      sockets.add(socket)
      socket.on('error', () => {}).on('close', () => sockets.delete(socket))
      if (greeted++) return void socket.resume()
      socket.setEncoding('utf8').on('data', (chunk: string) => {
        for (const line of chunk.split('\n').filter(Boolean)) {
          const { id, method } = JSON.parse(line)
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: method === 'runtime.hello' ? { protocolVersion: 1, studiodVersion: 'x', runtimeEpoch: 'e', upgrade: { guard: 1, pid: process.pid } } : { accepted: true } })}\n`)
          if (method === 'runtime.shutdown') socket.end()
        }
      })
    })
    await expect(steps.stop()).rejects.toMatchObject({ code: 'service_stuck' })
    await expect(steps.restore()).rejects.toMatchObject({ code: 'timed_out' })
    expect([trace.at(-1), events.closing, host.pause()]).toEqual(['restored', false, { paused: true }])
    await expect.poll(() => sockets.size).toBe(0)
  })

  it.each([['silent', false], ['without a token', true]])('does not take a daemon that is %s for one that has ended, even when its process is gone', async (_name, lost) => {
    await pretendGone(lost)
    const { steps } = app({ limits: short, alive: () => false })
    await expect(steps.stop()).rejects.toMatchObject({ code: 'service_stuck' })
  })
  /** The one connection agrees and closes; every later one is accepted and stays silent */
  async function pretendGone(lost: boolean) {
    await hang()
    let first = true
    silent.prependListener('connection', socket => {
      if (!first) return
      first = false
      socket.setEncoding('utf8').on('data', (chunk: string) => {
        for (const line of chunk.split('\n').filter(Boolean)) {
          const { id, method } = JSON.parse(line)
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: method === 'runtime.hello' ? { protocolVersion: 1, studiodVersion: 'x', runtimeEpoch: 'e', upgrade: { guard: 1, pid: process.pid } } : { accepted: true } })}\n`)
          if (method === 'runtime.shutdown') { if (lost) rmSync(studiod.tokenPath); socket.end() }
        }
      })
    })
  }

  it('calls the install off when a window never closes, and what that window does later changes nothing', async () => {
    const closing: { signal: AbortSignal; closed(): void }[] = []
    const { steps, events } = app({ windows: { closeOthers: signal => new Promise(resolve => { closing.push({ signal, closed: () => resolve(true) }) }) } })
    await expect(steps.close()).rejects.toMatchObject({ code: 'timed_out' })
    expect(closing[0]!.signal.aborted).toBe(true)
    await steps.restore()
    expect([trace, events.closing, starts, await page()]).toEqual([['asked', 'progress', 'restored'], false, 0, 404])
    // The next attempt waits for its own windows and not for the answer to the last one
    const again = steps.close()
    await vi.waitFor(() => expect(closing).toHaveLength(2))
    closing[0]!.closed()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect([trace.includes('unwatched'), closing[1]!.signal.aborted]).toEqual([false, false])
    closing[1]!.closed()
    expect(await again).toBeUndefined()
    expect(trace.at(-1)).toBe('unwatched')
  })

  it.each<[string, () => Partial<StepDeps>]>([
    ['a start of the daemon that does not end', () => ({ daemon: { suspend: () => new Promise(() => {}), resume() {}, attach: async () => {} } })],
    ['a connection of the host that does not close', () => ({ host: () => ({ pause: () => ({ paused: true }), releaseLinks: () => new Promise(() => {}), resume() {} }) })],
  ])('calls the install off over %s', async (_name, change) => {
    const { steps, events } = app({ limits: short, ...change() })
    await expect(steps.close()).rejects.toMatchObject({ code: 'timed_out' })
    await steps.restore()
    expect([trace.at(-1), events.closing]).toEqual(['restored', false])
  })
})

describe('A daemon that cannot be trusted with the request', () => {
  let fake: Server
  let asked: string[]
  /** Answers the greeting as told and then does what `onShutdown` says */
  async function pretend(upgrade: object | undefined, onShutdown: (socket: import('node:net').Socket) => void) {
    await studiod.stop('user_quit')
    asked = []
    fake = createServer(socket => {
      socket.setEncoding('utf8').on('data', (chunk: string) => {
        for (const line of chunk.split('\n').filter(Boolean)) {
          const { id, method } = JSON.parse(line)
          asked.push(method)
          const reply = (result: object) => socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
          if (method === 'runtime.hello') reply({ protocolVersion: 1, studiodVersion: 'x', runtimeEpoch: 'e', ...(upgrade ? { upgrade } : {}) })
          else if (method === 'runtime.activity') reply({ activeTurns: 0, activeJobs: 0 })
          else onShutdown(socket)
        }
      }).on('error', () => {})
    })
    writeFileSync(studiod.tokenPath, 'token')
    await new Promise<void>(resolve => fake.listen(studiod.socketPath, resolve))
  }
  afterEach(() => { fake.close() })

  it('never asks an older one, which would stop whatever runs', async () => {
    await pretend(undefined, () => {})
    const { steps } = app()
    expect(await steps.inspect(never)).toEqual({ blocked: { kind: 'service_outdated' } })
    expect(await steps.stop()).toEqual({ blocked: { kind: 'service_outdated' } })
    expect(asked).not.toContain('runtime.shutdown')
  })

  it.each<[string, (socket: import('node:net').Socket) => void]>([['crashes before it answers', socket => { socket.destroy(); fake.close() }], ['never answers', () => {}]])('does not take its silence for a yes when it %s', async (_name, onShutdown) => {
    await pretend({ guard: 1, pid: process.pid }, onShutdown)
    await expect(app().steps.stop()).rejects.toMatchObject({ code: 'service_unconfirmed' })
  })
})

describe('A second start while the app closes (RFC 0063)', () => {
  const declared = () => vi.spyOn(studiod.gateway, 'accept')
  /** What each connection said about telemetry */
  async function heard(run: (say: string[]) => Promise<void>) {
    const said: string[] = []
    const accept = studiod.gateway.accept
    declared().mockImplementation(peer => {
      const connection = accept(peer)
      return { ...connection, receive(line) { if (line.includes('runtime.hello')) said.push(JSON.parse(line).params.client?.telemetry ?? 'undeclared'); connection.receive(line) } }
    })
    await run(said)
  }

  it.each([['opted out', { telemetry: 'opted_out' }], ['said nothing', undefined]])('that %s turns telemetry off at once, opens no editor, and is heard by the next daemon too', async (_name, data) => {
    await heard(async said => {
      const { steps, events, shown } = app()
      await steps.close()
      events.secondInstance(data)
      expect(shown).toEqual(['progress'])
      expect(client.telemetry).toBe('opted_out')
      // Delivered before the daemon is asked to stop, and it does not stand in the way as another client
      expect(await steps.stop()).toBeUndefined()
      expect(said).toEqual(['opted_out', 'opted_out'])
      const first = studiod
      await steps.restore()
      expect(studiod).not.toBe(first)
      expect(starts).toBe(1)
      const link = await openLink()
      expect(link.server.runtimeEpoch).toBeDefined()
      link.close()
      expect(client.telemetry).toBe('opted_out')
    })
  })

  /** What reached the daemon, in this order: each greeting's declaration, and the request to stop */
  function listen() {
    const arrived: string[] = []
    const accept = studiod.gateway.accept
    declared().mockImplementation(peer => {
      const connection = accept(peer)
      return { ...connection, receive(line) {
        const { method, params } = JSON.parse(line)
        if (method === 'runtime.hello') arrived.push(params.client?.telemetry ?? 'undeclared')
        if (method === 'runtime.shutdown') arrived.push('stop')
        connection.receive(line)
      } }
    })
    return arrived
  }
  const held = () => { let release!: () => void; const until = new Promise<void>(resolve => { release = resolve }); return { until, release } }

  // P1.6: the greeting that the request to stop travels on was asked for before the second start
  it.each<[string, unknown, boolean]>([
    ['opted out', { telemetry: 'opted_out' }, false], ['said nothing', undefined, false], ['opted out, and is slow to say so', { telemetry: 'opted_out' }, true], ['said nothing, and is slow to say so', undefined, true],
  ])('that %s is heard before the daemon is asked to stop, also when it comes during the last greeting', async (_name, data, slow) => {
    const arrived = listen()
    const greeting = held()
    const saying = held()
    let greeted = false
    const { steps, events, shown } = app({
      openLink: async signal => { const link = await openLink(signal); greeted = true; await greeting.until; return link },
      declare: async () => { await saying.until; (await openLink()).close() },
    })
    await steps.close()
    const stopping = steps.stop()
    await vi.waitFor(() => expect(greeted).toBe(true))
    expect(arrived).toEqual(['allowed'])
    events.secondInstance(data)
    if (!slow) saying.release()
    greeting.release()
    if (slow) {
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(arrived).toEqual(['allowed'])
      saying.release()
    }
    expect(await stopping).toBeUndefined()
    expect(arrived.slice(0, 3)).toEqual(['allowed', 'opted_out', 'stop'])
    expect(shown).toEqual(['progress'])
  })

  // P1.6: a greeted connection to the daemon is open when the second start comes, but its own finds no token, or no endpoint
  describe.each<[string, unknown]>([['opted out', { telemetry: 'opted_out' }], ['said nothing', undefined]])('that %s while the daemon cannot be told', (_name, data) => {
    /** Asks the daemon to stop, and runs `meanwhile` while the greeting for that request is still on its way */
    async function stopping(meanwhile: (launch: () => void) => void, declare?: () => Promise<void>) {
      const arrived = listen()
      const greeting = held()
      let greeted = false
      const made = app({ ...(declare ? { declare } : {}), openLink: async signal => { const link = await openLink(signal); greeted = true; await greeting.until; return link } })
      await made.steps.close()
      const stopped = made.steps.stop()
      stopped.catch(() => {})
      await vi.waitFor(() => expect(greeted).toBe(true))
      meanwhile(() => made.events.secondInstance(data))
      greeting.release()
      return { ...made, arrived, stopped }
    }

    it('keeps a daemon that listens without a token, and tells it on the next attempt', async () => {
      const token = readFileSync(studiod.tokenPath)
      const { steps, stopped, arrived, shown } = await stopping(launch => { rmSync(studiod.tokenPath); launch() })
      await expect(stopped).rejects.toMatchObject({ code: 'service_unconfirmed' })
      expect(arrived).toEqual(['allowed'])
      writeFileSync(studiod.tokenPath, token)
      await steps.restore()
      expect([starts, shown, client.telemetry]).toEqual([0, ['progress'], 'opted_out'])
      await steps.close()
      expect(await steps.stop()).toBeUndefined()
      expect(arrived.indexOf('stop')).toBe(arrived.length - 1)
      expect(new Set(arrived.slice(1, -1))).toEqual(new Set(['opted_out']))
    })

    it('says it again when the token is back, and only then asks the daemon to stop', async () => {
      const token = readFileSync(studiod.tokenPath)
      const { stopped, arrived } = await stopping(launch => { rmSync(studiod.tokenPath); launch(); writeFileSync(studiod.tokenPath, token) })
      expect(await stopped).toBeUndefined()
      // It may refuse once over our own connection that is just closing, and is asked again
      expect(arrived.slice(0, 3)).toEqual(['allowed', 'opted_out', 'stop'])
    })

    it('does not believe that nobody is there while the daemon is connected', async () => {
      const socketPath = studiodEndpoint(join(dir, 'nobody'))
      const { stopped, arrived } = await stopping(launch => launch(), () => openStudiodLink({ socketPath, tokenPath: studiod.tokenPath }).then(link => link.close()))
      await expect(stopped).rejects.toMatchObject({ code: 'service_unconfirmed' })
      expect(arrived).toEqual(['allowed'])
    })
  })

  it('whose opt-out does not arrive keeps the daemon, and it is said again on the next attempt', async () => {
    const arrived = listen()
    let reachable = false
    const { steps, events, shown } = app({ limits: { ...limits, declared: 150 }, declare: () => reachable ? openLink().then(link => link.close()) : new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('no greeting')), 50) }) })
    await steps.close()
    events.secondInstance({ telemetry: 'opted_out' })
    await expect(steps.stop()).rejects.toMatchObject({ code: 'service_unconfirmed' })
    expect(arrived).not.toContain('stop')
    await steps.restore()
    expect([starts, shown]).toEqual([0, ['progress']])
    reachable = true
    arrived.length = 0
    await steps.close()
    expect(await steps.stop()).toBeUndefined()
    expect(arrived.slice(0, 1)).toEqual(['opted_out'])
    expect(arrived.at(-1)).toBe('stop')
  })

  it('whose opt-out is never answered does not hold the app up for good', async () => {
    const arrived = listen()
    const { steps, events } = app({ limits: { ...limits, declared: 100 }, declare: () => new Promise(() => {}) })
    await steps.close()
    events.secondInstance(undefined)
    await expect(steps.stop()).rejects.toMatchObject({ code: 'service_unconfirmed' })
    expect(arrived).not.toContain('stop')
  })

  it('that opted out keeps the opt-out when an editor then refuses to close', async () => {
    await heard(async said => {
      const { steps, events, shown } = app()
      objects = true
      const closing = steps.close()
      events.secondInstance({ telemetry: 'opted_out' })
      expect(await closing).toEqual({ blocked: { kind: 'unsaved' } })
      await events.declared()
      await steps.restore()
      expect(said.length).toBeGreaterThanOrEqual(2)
      expect(new Set(said)).toEqual(new Set(['opted_out']))
      expect([shown, starts]).toEqual([['progress'], 0])
    })
  })

  it('after the daemon has gone starts none, and the next daemon hears it first', async () => {
    const { steps, events, shown } = app()
    await steps.close()
    await steps.stop()
    events.secondInstance({ telemetry: 'opted_out' })
    await events.declared()
    expect([starts, client.telemetry, shown]).toEqual([0, 'opted_out', ['progress']])
  })

  it('that allows telemetry changes nothing', async () => {
    const { events, shown } = app()
    events.secondInstance({ telemetry: 'allowed' })
    expect([client.telemetry, shown]).toEqual(['allowed', ['main']])
  })

  it('and other events neither open an editor nor end the app', () => {
    const { events, shown } = app()
    events.setClosing(true)
    trace.push('closed')
    events.activate()
    events.allWindowsClosed()
    expect(shown).toEqual(['progress'])
    events.setClosing(false)
    events.activate()
    events.allWindowsClosed()
    expect(shown).toEqual(['progress', 'main', 'quit'])
  })
})
