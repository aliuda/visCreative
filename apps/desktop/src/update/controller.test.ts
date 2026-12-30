import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdateManifest, UpdateState } from '@vis/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ControllerOptions, createUpdateController, type InstallSteps } from './controller'
import type { UpdateEngine } from './engine'
import { assetName, type Transport, UpdateError } from './feed'

const FEED = 'https://site.example/update-manifest.json'
const SHA = 'c'.repeat(64)
let dir: string
let trace: string[]
let states: UpdateState[]
let manifest: UpdateManifest | undefined
let answer: { status?: number; type?: string }
let sums: string | undefined
let stored: boolean
let storedVersion: string | undefined
let faults: Partial<Record<keyof UpdateEngine | keyof InstallSteps, unknown>>
let requests: Record<string, string>[]
let mode: UpdateEngine['mode']
let pages: (string | undefined)[]

const release = (version = '0.2.0-preview.9', change: Partial<UpdateManifest> = {}): UpdateManifest => ({
  schemaVersion: 1, version, tag: `v${version}`, channel: 'preview', publishedAt: '2026-12-30T00:00:00Z', retracted: false,
  artifacts: { 'darwin-arm64': { format: 'dmg', url: `https://github.com/aliuda/visCreative/releases/download/v${version}/${assetName(version, 'darwin-arm64')}`, sha256: SHA, size: 100 } }, ...change,
})
const transport: Transport = async (url, { headers }) => {
  const body = url === FEED ? manifest && JSON.stringify(manifest) : sums
  if (url === FEED) requests.push(headers)
  if (body === undefined) throw new Error('offline')
  return { status: url === FEED ? answer.status ?? 200 : 200, headers: url === FEED ? { 'content-type': answer.type ?? 'application/json', 'etag': '"1"' } : {}, body: (async function* () { yield Buffer.from(body) })(), discard() {} }
}
/** Records the step, then does what the fault says: throws an error, runs a function, or gives an answer */
async function step<T>(name: keyof typeof faults, value: T, record = true): Promise<T> {
  if (record) trace.push(name)
  const fault = faults[name]
  if (fault instanceof Error) throw fault
  if (typeof fault === 'function') return await fault() ?? value
  return (fault as T | undefined) ?? value
}
const engine = (): UpdateEngine => ({
  get mode() { return mode },
  plan: () => step('plan', { mode: 'open_dmg' as const }, false),
  async download({ version }, { onProgress }) { await step('download', undefined); onProgress(50); onProgress(100); stored = true; storedVersion = version },
  verify: ({ version }) => step('verify', stored && storedVersion === version, false),
  prepare: offer => step('prepare', { attemptId: 'a', mode: 'open_dmg' as const, offer }),
  handOff: () => step('handOff', undefined),
  discard: () => step('discard', undefined),
  calledOff: () => step('calledOff', true, false),
  async purge(keep) { if (keep?.version !== storedVersion) stored = false },
  async tidy() {},
  close() {},
})
const steps: InstallSteps = {
  inspect: () => step('inspect', { daemon: 7 }), close: () => step('close', undefined), stop: () => step('stop', undefined), restore: () => step('restore', undefined),
  quit: () => step('quit', undefined) as Promise<never>,
}
const controller = (change: Partial<ControllerOptions> = {}) => createUpdateController({
  engine: engine(), transport, feedUrl: FEED, platform: 'darwin-arm64', currentVersion: '0.2.0-preview.5', stateFile: join(dir, 'state.json'), steps, openReleasePage: version => { pages.push(version) }, onState: state => states.push(state), random: () => 0.5, ...change,
})
async function ready(change?: Partial<ControllerOptions>) {
  const c = controller(change)
  await c.act({ type: 'check' })
  await c.act({ type: 'download' })
  expect(c.state().phase).toEqual({ kind: 'ready_to_install' })
  trace = []; states = []
  return c
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-controller-'))
  trace = []; states = []; requests = []; faults = {}; stored = false; answer = {}; mode = 'open_dmg'; pages = []
  manifest = release()
  sums = `${SHA}  ${assetName('0.2.0-preview.9', 'darwin-arm64')}\n`
})
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

describe('Checking and downloading', () => {
  it('offers a newer release and downloads only when asked', async () => {
    const c = controller()
    await c.act({ type: 'check' })
    expect(c.state()).toMatchObject({ phase: { kind: 'available' }, offer: { version: '0.2.0-preview.9', size: 100, mode: 'open_dmg' }, dismissed: false })
    expect(trace).toEqual([])
    await c.act({ type: 'download' })
    expect(states.map(state => state.phase.kind)).toEqual(['checking', 'available', 'downloading', 'downloading', 'downloading', 'verifying', 'ready_to_install'])
  })

  it.each([['the same version', '0.2.0-preview.5'], ['an older one', '0.2.0-preview.4']])('offers nothing for %s', async (_name, version) => {
    manifest = release(version)
    const c = controller()
    await c.act({ type: 'check' })
    expect(c.state()).toMatchObject({ phase: { kind: 'idle', result: 'current' } })
    expect(c.state().offer).toBeUndefined()
  })

  it('removes a package the second origin does not confirm', async () => {
    sums = `${'d'.repeat(64)}  ${assetName('0.2.0-preview.9', 'darwin-arm64')}\n`
    const c = controller()
    await c.act({ type: 'check' })
    await c.act({ type: 'download' })
    expect(c.state().phase).toEqual({ kind: 'error', code: 'checksum_mismatch', retry: 'download' })
    expect(stored).toBe(false)
  })

  it('hides the header item for this version only, also after a restart', async () => {
    const c = controller()
    await c.act({ type: 'check' })
    await c.act({ type: 'dismiss' })
    expect(c.state().dismissed).toBe(true)
    const next = controller()
    await next.start()
    expect(next.state()).toMatchObject({ dismissed: true, phase: { kind: 'available' } })
    next.stop()
    manifest = release('0.2.0-preview.10')
    await c.act({ type: 'check' })
    expect(c.state().dismissed).toBe(false)
  })

  it('believes a package from an earlier run only after hashing it', async () => {
    await ready()
    const next = controller()
    await next.start()
    expect(next.state().phase.kind).toBe('ready_to_install')
    next.stop()
    stored = false
    const damaged = controller()
    await damaged.start()
    expect(damaged.state().phase.kind).toBe('available')
    damaged.stop()
  })

  // P1.8: the hash of a large package can take longer than a check
  it.each<[string, () => void, object]>([
    ['withdrew it', () => { manifest = release(undefined, { retracted: true, reason: { zh: '有问题', en: 'Broken' } }) }, { phase: { kind: 'idle', result: 'current' } }],
    ['replaced it', () => { manifest = release('0.2.0-preview.10') }, { phase: { kind: 'available' }, offer: { version: '0.2.0-preview.10' } }],
  ])('keeps what a check found that %s while the earlier package was still being hashed', async (_name, arrange, expected) => {
    await ready()
    let hashed!: (intact: boolean) => void
    faults.verify = () => new Promise(resolve => { hashed = resolve })
    const next = controller()
    const starting = next.start()
    await vi.waitFor(() => expect(hashed).toBeDefined())
    // Nothing is offered before it is proven
    expect(next.state().offer).toBeUndefined()
    faults = {}
    arrange()
    await next.act({ type: 'check' })
    expect(next.state()).toMatchObject(expected)
    const found = next.state()
    states = []
    hashed(true)
    await starting
    expect([next.state(), states]).toEqual([found, []])
    // And the updater is not stuck in either of the two
    await next.act({ type: 'check' })
    expect(next.state()).toMatchObject(expected)
    next.stop()
  })

  it('does not call a finished check stale when the start was still tidying up', async () => {
    await ready()
    let tidied!: () => void
    const next = controller({ engine: { ...engine(), tidy: () => new Promise<void>(resolve => { tidied = resolve }) } })
    manifest = release('0.2.0-preview.5')
    const starting = next.start()
    await next.act({ type: 'check' })
    tidied()
    await starting
    expect(next.state().phase).toEqual({ kind: 'idle', result: 'current' })
    next.stop()
  })

  it('says which background service is in use, and says it again when that changes', () => {
    let version: string | undefined
    const c = controller({ serviceVersion: () => version })
    expect(c.state()).not.toHaveProperty('serviceVersion')
    version = '0.2.0-preview.4'
    c.refresh()
    expect(states.at(-1)).toMatchObject({ currentVersion: '0.2.0-preview.5', serviceVersion: '0.2.0-preview.4' })
  })

  // P1.2: a build whose gates are still open
  it('only says that there is a new version where it may not install one', async () => {
    await ready()
    mode = null
    const c = controller()
    await c.start()
    // A package that an earlier build left does not make it ready, and is removed
    expect(c.state()).toMatchObject({ phase: { kind: 'available' }, offer: { mode: null } })
    await c.act({ type: 'check' })
    expect([c.state().phase, stored]).toEqual([{ kind: 'available' }, false])
    await c.act({ type: 'download' })
    await c.act({ type: 'install' })
    expect([trace, c.state().phase]).toEqual([[], { kind: 'available' }])
    c.stop()
  })

  // P1.10: with automatic checks off, an offer stays as it was found until somebody asks again
  describe('by hand, with automatic checks off', () => {
    /** Found in an earlier run, and offered again after a restart that looks for nothing */
    async function restarted() {
      vi.useFakeTimers()
      mode = null
      const first = controller()
      await first.act({ type: 'setAutoCheck', enabled: false })
      await first.act({ type: 'check' })
      first.stop()
      requests = []
      const c = controller()
      await c.start()
      await vi.advanceTimersByTimeAsync(48 * 3_600_000)
      expect(requests).toEqual([])
      expect(c.state()).toMatchObject({ autoCheck: false, phase: { kind: 'available' }, offer: { version: '0.2.0-preview.9', mode: null } })
      return c
    }
    const withdraw = () => { manifest = release(undefined, { retracted: true, reason: { zh: '有问题', en: 'Broken' } }) }

    it.each<[string, () => void, object, string[]]>([
      ['a withdrawal', withdraw, { phase: { kind: 'idle', result: 'current' } }, []],
      ['a newer release', () => { manifest = release('0.2.0-preview.10') }, { phase: { kind: 'available' }, offer: { version: '0.2.0-preview.10' } }, ['0.2.0-preview.10']],
      ['nothing new', () => {}, { phase: { kind: 'available' }, offer: { version: '0.2.0-preview.9' } }, ['0.2.0-preview.9']],
    ])('a check finds %s, and so does the way to the release page', async (_name, arrange, expected, opened) => {
      const c = await restarted()
      arrange()
      await c.act({ type: 'check' })
      expect(c.state()).toMatchObject(expected)
      expect(pages).toEqual([])
      c.stop()
      // The same without the check: the page of the stored offer is never opened unasked
      manifest = release()
      rmSync(join(dir, 'state.json'))
      const other = await restarted()
      arrange()
      await Promise.all([other.act({ type: 'release_page' }), other.act({ type: 'release_page' })])
      expect(other.state()).toMatchObject(expected)
      expect([pages, requests.length]).toEqual([opened, 1])
      other.stop()
    })

    it('recommends no version when the feed cannot be read', async () => {
      const c = await restarted()
      manifest = undefined
      await c.act({ type: 'release_page' })
      expect(pages).toEqual([undefined])
      expect(c.state()).toMatchObject({ phase: { kind: 'error', code: 'offline', retry: 'check' }, offer: { version: '0.2.0-preview.9' } })
      c.stop()
    })
  })

  it('opens the page of the running version, or of an offer it installs itself, without asking', async () => {
    const c = controller()
    await c.act({ type: 'release_page' })
    await c.act({ type: 'check' })
    await c.act({ type: 'release_page' })
    expect([pages, requests.length]).toEqual([['0.2.0-preview.5', '0.2.0-preview.9'], 1])
  })

  it('starts over with an unreadable state file', async () => {
    writeFileSync(join(dir, 'state.json'), '{"autoCheck":')
    expect(controller().state()).toMatchObject({ autoCheck: true, phase: { kind: 'idle', result: 'never' } })
  })
})

describe('Retraction', () => {
  it('withdraws a finished download and never offers the version again', async () => {
    const c = await ready()
    manifest = release(undefined, { retracted: true, reason: { zh: '有问题', en: 'Broken' } })
    await c.act({ type: 'check' })
    expect([c.state().phase, c.state().offer, stored]).toEqual([{ kind: 'idle', result: 'current' }, undefined, false])
    // A feed that was wrongly put back
    manifest = release()
    await c.act({ type: 'check' })
    expect(c.state().offer).toBeUndefined()
    const next = controller()
    await next.act({ type: 'check' })
    expect(next.state().offer).toBeUndefined()
  })

  it('says why the running version was withdrawn', async () => {
    manifest = release('0.2.0-preview.5', { retracted: true, reason: { zh: '有问题', en: 'Broken' } })
    const c = controller()
    await c.act({ type: 'check' })
    expect(c.state().currentRetracted).toEqual({ reason: { zh: '有问题', en: 'Broken' } })
  })

  it.each<['prepare' | 'close', string[]]>([['prepare', ['inspect', 'prepare', 'close', 'discard', 'restore']], ['close', ['inspect', 'prepare', 'close', 'discard', 'restore']]])('during %s: the daemon is never asked and nothing is authorized', async (when, expected) => {
    const c = await ready()
    faults[when] = () => { manifest = release(undefined, { retracted: true, reason: { zh: '有问题', en: 'Broken' } }) }
    await c.act({ type: 'install' })
    expect(trace).toEqual(expected)
    expect(c.state().phase).toEqual({ kind: 'idle', result: 'current' })
  })
})

describe('Installing', () => {
  it('runs its steps in one order and authorizes once', async () => {
    const c = await ready()
    faults.quit = () => new Promise(() => {})
    void c.act({ type: 'install' })
    await vi.waitFor(() => expect(trace).toContain('quit'))
    expect(trace).toEqual(['inspect', 'prepare', 'close', 'stop', 'handOff', 'quit'])
    expect(states.map(({ phase }) => phase.kind === 'installing' && phase.stage)).toEqual(['preparing', 'closing', 'stopping'])
  })

  const counts = { activeTurns: 1, activeJobs: 0, activeMediaTasks: 0, activeScriptBatches: 0, activeHandOvers: 0, activeTransfers: 0, activeOperations: 0 }
  it.each<[string, () => void, string[], object]>([
    ['work is running', () => { faults.inspect = { blocked: { kind: 'work', counts } } }, ['inspect'], { kind: 'ready_to_install', blockedBy: { kind: 'work', counts } }],
    ['the daemon is too old', () => { faults.inspect = { blocked: { kind: 'service_outdated' } } }, ['inspect'], { kind: 'ready_to_install', blockedBy: { kind: 'service_outdated' } }],
    ['another copy runs', () => { faults.plan = { blocked: 'other_copy' } }, ['inspect'], { kind: 'ready_to_install', blockedBy: { kind: 'other_copy' } }],
    ['the processes cannot be listed', () => { faults.plan = new Error('incomplete') }, ['inspect'], { kind: 'error', code: 'install_failed', retry: 'install' }],
    ['the package was damaged', () => { stored = false }, ['inspect'], { kind: 'error', code: 'checksum_mismatch', retry: 'download' }],
    ['the helper does not arm', () => { faults.prepare = new UpdateError('install_failed') }, ['inspect', 'prepare'], { kind: 'error', code: 'install_failed', retry: 'install' }],
    ['an editor is unsaved', () => { faults.close = { blocked: { kind: 'unsaved' } } }, ['inspect', 'prepare', 'close', 'discard', 'restore'], { kind: 'ready_to_install', blockedBy: { kind: 'unsaved' } }],
    ['a transfer runs', () => { faults.close = { blocked: { kind: 'transfers', count: 2 } } }, ['inspect', 'prepare', 'close', 'discard', 'restore'], { kind: 'ready_to_install', blockedBy: { kind: 'transfers', count: 2 } }],
    ['work began meanwhile', () => { faults.stop = { blocked: { kind: 'work', counts } } }, ['inspect', 'prepare', 'close', 'stop', 'discard', 'restore'], { kind: 'ready_to_install', blockedBy: { kind: 'work', counts } }],
    ['the daemon never agreed', () => { faults.stop = new UpdateError('service_unconfirmed') }, ['inspect', 'prepare', 'close', 'stop', 'discard', 'restore'], { kind: 'error', code: 'service_unconfirmed', retry: 'install' }],
    ['the daemon does not end', () => { faults.stop = new UpdateError('service_stuck') }, ['inspect', 'prepare', 'close', 'stop', 'discard', 'restore'], { kind: 'error', code: 'service_stuck', retry: 'install' }],
  ])('is undone when %s, without an authorization', async (_name, arrange, expected, phase) => {
    const c = await ready()
    arrange()
    await c.act({ type: 'install' })
    expect(trace).toEqual(expected)
    expect(c.state().phase).toEqual(phase)
  })

  it('takes the permission back when the app does not quit', async () => {
    const c = await ready()
    faults.quit = new UpdateError('timed_out')
    await c.act({ type: 'install' })
    expect(trace).toEqual(['inspect', 'prepare', 'close', 'stop', 'handOff', 'quit', 'discard', 'restore'])
    expect(c.state().phase).toEqual({ kind: 'error', code: 'timed_out', retry: 'install' })
  })

  // P1.3: calling an install off can fail as well, and the windows are closed by then
  it.each<[string, () => void, string[], object]>([
    ['the permission may still stand', () => { faults.quit = new UpdateError('timed_out'); faults.discard = new Error('uncertain') }, ['inspect', 'prepare', 'close', 'stop', 'handOff', 'quit', 'discard', 'restore'], { kind: 'error', code: 'timed_out', retry: 'install' }],
    ['the helper lingers before it was allowed anything', () => { faults.close = { blocked: { kind: 'unsaved' } }; faults.discard = new Error('EIO') }, ['inspect', 'prepare', 'close', 'discard', 'restore'], { kind: 'ready_to_install', blockedBy: { kind: 'unsaved' } }],
    ['the daemon does not come back', () => { faults.stop = new UpdateError('service_stuck'); faults.restore = new UpdateError('timed_out') }, ['inspect', 'prepare', 'close', 'stop', 'discard', 'restore'], { kind: 'error', code: 'service_stuck', retry: 'install' }],
    ['both go wrong', () => { faults.quit = new UpdateError('timed_out'); faults.discard = new Error('uncertain'); faults.restore = new Error('no window') }, ['inspect', 'prepare', 'close', 'stop', 'handOff', 'quit', 'discard', 'restore'], { kind: 'error', code: 'timed_out', retry: 'install' }],
  ])('brings the app back and says so when %s', async (_name, arrange, expected, phase) => {
    const c = await ready()
    arrange()
    await c.act({ type: 'install' })
    expect(trace).toEqual(expected)
    expect(c.state().phase).toEqual(phase)
    expect(c.state().notCalledOff).toBe(faults.discard ? true : undefined)
    // Not stuck: the next attempt goes through, and it can only begin once no earlier helper is left
    faults = { quit: () => new Promise(() => {}) }
    trace = []
    void c.act({ type: 'retry' })
    await vi.waitFor(() => expect(trace.at(-1)).toBe('quit'))
    expect(c.state()).not.toHaveProperty('notCalledOff')
  })

  // P1.3: the one thing the author has to know before they quit
  it('keeps saying that an install may not be called off through later checks, until it is settled', async () => {
    vi.useFakeTimers()
    const c = await ready()
    faults = { quit: new UpdateError('timed_out'), discard: new Error('uncertain'), calledOff: false }
    await c.act({ type: 'install' })
    // The window that came back asks for the state, and the warning is in it
    expect(c.state()).toMatchObject({ notCalledOff: true, phase: { kind: 'error', code: 'timed_out' } })
    // The scheduled check goes through and replaces the phase, and so does one by hand
    await c.start()
    const before = requests.length
    await vi.advanceTimersByTimeAsync(200_000)
    expect(requests.length).toBe(before + 1)
    expect(c.state()).toMatchObject({ notCalledOff: true, phase: { kind: 'ready_to_install' } })
    manifest = release('0.2.0-preview.5')
    await c.act({ type: 'check' })
    expect(c.state()).toMatchObject({ notCalledOff: true, phase: { kind: 'idle' } })
    faults.calledOff = true
    await vi.advanceTimersByTimeAsync(31_000)
    expect(c.state()).not.toHaveProperty('notCalledOff')
    expect(states.at(-1)).not.toHaveProperty('notCalledOff')
    c.stop()
  })

  it('stops saying it once acknowledged, goes on trying, and says it again after another such install', async () => {
    vi.useFakeTimers()
    const c = await ready()
    let tries = 0
    const uncertain = () => { faults = { quit: new UpdateError('timed_out'), discard: new Error('uncertain'), calledOff: () => { tries++; return false } } }
    uncertain()
    await c.act({ type: 'acknowledge' })
    await c.act({ type: 'install' })
    await c.act({ type: 'acknowledge' })
    expect(states.at(-1)).not.toHaveProperty('notCalledOff')
    await vi.advanceTimersByTimeAsync(61_000)
    expect(tries).toBe(2)
    expect(c.state()).not.toHaveProperty('notCalledOff')
    await c.act({ type: 'retry' })
    expect(c.state()).toHaveProperty('notCalledOff', true)
    c.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tries).toBe(2)
  })

  it.each<'discard' | 'restore'>(['discard', 'restore'])('has written a withdrawal down before %s can fail', async broken => {
    const c = await ready()
    const onDisk = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).retracted
    let known: unknown
    faults.close = () => { manifest = release(undefined, { retracted: true, reason: { zh: '有问题', en: 'Broken' } }) }
    faults[broken] = () => { known = onDisk(); throw new Error(broken === 'discard' ? 'uncertain' : 'no daemon') }
    await c.act({ type: 'install' })
    expect(known).toEqual(['0.2.0-preview.9'])
    expect(trace).toEqual(['inspect', 'prepare', 'close', 'discard', 'restore'])
    expect([c.state().offer, stored]).toEqual([undefined, false])
    expect(c.state().phase).toEqual({ kind: 'idle', result: 'current' })
    expect(c.state().notCalledOff).toBe(broken === 'discard' ? true : undefined)
    // The feed was wrongly put back, and the app starts anew
    manifest = release()
    const next = controller()
    await next.act({ type: 'check' })
    expect(next.state().offer).toBeUndefined()
  })

  it.each<[string, () => void]>([
    ['offline', () => { manifest = undefined }], ['a page instead of the feed', () => { answer = { type: 'text/html' } }], ['a 304 nobody asked for', () => { answer = { status: 304 } }], ['no second origin', () => { sums = undefined }],
  ])('touches nothing with %s, although the package is complete', async (_name, arrange) => {
    const c = await ready()
    arrange()
    await c.act({ type: 'install' })
    expect(trace).toEqual([])
    expect(c.state().phase).toMatchObject({ kind: 'error', retry: 'install' })
    expect(requests.at(-1)).not.toHaveProperty('If-None-Match')
  })

  it('can be cancelled while it prepares, and not once windows close', async () => {
    const c = await ready()
    faults.inspect = () => { void c.act({ type: 'cancel' }) }
    await c.act({ type: 'install' })
    expect([trace, c.state().phase]).toEqual([['inspect', 'prepare', 'discard'], { kind: 'ready_to_install' }])
    trace = []
    faults = { close: () => { void c.act({ type: 'cancel' }) }, quit: new UpdateError('timed_out') }
    await c.act({ type: 'install' })
    expect(trace).toContain('handOff')
  })

  it('joins a second click and ignores every other action meanwhile', async () => {
    const c = await ready()
    faults.inspect = { blocked: { kind: 'other_client' } }
    await Promise.all([c.act({ type: 'install' }), c.act({ type: 'install' }), c.act({ type: 'check' }), c.act({ type: 'download' })])
    expect(trace).toEqual(['inspect'])
  })

  it('tries again from a refusal, and from an error only after a new check', async () => {
    const c = await ready()
    faults = { inspect: { blocked: { kind: 'other_client' } } }
    await c.act({ type: 'install' })
    faults = { quit: new UpdateError('timed_out') }
    await c.act({ type: 'retry' })
    expect(trace.filter(name => name === 'handOff')).toHaveLength(1)
    const before = requests.length
    trace = []
    manifest = release('0.2.0-preview.10')
    await c.act({ type: 'retry' })
    // The offer is another one now, so nothing is installed without a new decision
    expect([trace, c.state().phase, requests.length - before]).toEqual([[], { kind: 'available' }, 1])
  })
})

describe('The schedule', () => {
  it('looks one to three minutes after the start, then about every six hours, and quietly', async () => {
    vi.useFakeTimers()
    const c = controller()
    await c.start()
    await vi.advanceTimersByTimeAsync(119_000)
    expect(requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(requests).toHaveLength(1)
    expect(states.map(state => state.phase.kind)).not.toContain('checking')
    await vi.advanceTimersByTimeAsync(6 * 3_600_000)
    expect(requests).toHaveLength(2)
    expect(requests[1]!['If-None-Match']).toBe('"1"')
    manifest = undefined
    const before = c.state()
    await vi.advanceTimersByTimeAsync(6 * 3_600_000)
    expect([requests.length, c.state()]).toEqual([3, before])
    c.stop()
  })

  it('stops when switched off, remembers it, and still checks by hand', async () => {
    vi.useFakeTimers()
    const c = controller()
    await c.start()
    await c.act({ type: 'setAutoCheck', enabled: false })
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    c.resumed()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(requests).toHaveLength(0)
    expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).autoCheck).toBe(false)
    await c.act({ type: 'check' })
    expect(requests).toHaveLength(1)
    c.stop()
  })

  it('never claims "up to date" after a failed look', async () => {
    vi.useFakeTimers()
    manifest = undefined
    const c = controller()
    await c.start()
    await vi.advanceTimersByTimeAsync(200_000)
    expect(c.state().phase).toEqual({ kind: 'idle', result: 'stale' })
    await c.act({ type: 'check' })
    expect(c.state().phase).toEqual({ kind: 'error', code: 'offline', retry: 'check' })
    c.stop()
  })
})
