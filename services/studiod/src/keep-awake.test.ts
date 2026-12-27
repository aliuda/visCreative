import { spawn as realSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createKeepAwake } from './keep-awake'

class Helper extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly kill = vi.fn(() => { setImmediate(() => this.emit('exit', null)); return true })
  readonly unref = vi.fn()
}
let helpers: Helper[]
const spawn = vi.fn(() => { const helper = new Helper(); helpers.push(helper); return helper })
const keepAwake = (platform: NodeJS.Platform) => createKeepAwake({ platform, spawn: spawn as never })
const settle = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)))
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => { helpers = []; spawn.mockClear(); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('holds once on macOS with a helper that watches this process, and holds again after a release', async () => {
  const awake = keepAwake('darwin')
  awake.release()
  awake.hold()
  awake.hold()
  expect(spawn).toHaveBeenCalledExactlyOnceWith('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
  expect(helpers[0]!.unref).toHaveBeenCalled()
  awake.release()
  awake.release()
  expect(helpers[0]!.kill).toHaveBeenCalledTimes(1)
  // The late exit of the released helper must not count against the new one.
  awake.hold()
  await settle()
  awake.hold()
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(warn).not.toHaveBeenCalled()
})

it('ties the Windows helper to a pipe that closes with this process', () => {
  const awake = keepAwake('win32')
  awake.hold()
  const [command, args, options] = spawn.mock.calls[0] as unknown as [string, string[], object]
  expect(command).toBe('powershell.exe')
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED: the system stays on, the screen may still turn off.
  expect(args[3]).toContain(`SetThreadExecutionState(${0x80000001})`)
  expect(args[3]!.endsWith('[Console]::In.ReadToEnd()')).toBe(true)
  expect(options).toEqual({ stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
  awake.release()
  expect(helpers[0]!.stdin.writableEnded).toBe(true)
})

it.each(['missing', 'refused', 'ended'] as const)('logs a %s helper once, never throws and tries again on the next hold', async failure => {
  if (failure === 'refused') spawn.mockImplementationOnce(() => { throw new Error('spawn refused') }).mockImplementationOnce(() => { throw new Error('spawn refused') })
  const awake = keepAwake('darwin')
  for (let attempt = 0; attempt < 2; attempt++) {
    awake.hold()
    if (failure === 'missing') helpers.at(-1)!.emit('error', new Error('ENOENT'))
    if (failure === 'ended') helpers.at(-1)!.emit('exit', 1)
  }
  await settle()
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenCalledTimes(1)
  awake.release()
})

it.each(['darwin', 'win32'] as const)('recovers on %s with bounded backoff and cancels pending retries on release', platform => {
  vi.useFakeTimers()
  const awake = keepAwake(platform)
  awake.hold()
  for (const wait of [1000, 2000, 4000]) {
    const count = helpers.length
    helpers.at(-1)!.emit('exit', 1)
    vi.advanceTimersByTime(wait - 1)
    expect(helpers).toHaveLength(count)
    vi.advanceTimersByTime(1)
    expect(helpers).toHaveLength(count + 1)
  }
  helpers.at(-1)!.emit('exit', 1)
  vi.advanceTimersByTime(60_000)
  expect(helpers).toHaveLength(4)
  expect(warn).toHaveBeenCalledTimes(1)
  awake.release()
  awake.hold()
  helpers.at(-1)!.emit('error', new Error('ENOENT'))
  awake.release()
  vi.advanceTimersByTime(60_000)
  expect(helpers).toHaveLength(5)
})

it('does nothing elsewhere', () => {
  const awake = keepAwake('linux')
  awake.hold()
  awake.release()
  expect(spawn).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'darwin')('the real macOS helper runs until it is released', async () => {
  const started: ReturnType<typeof realSpawn>[] = []
  const awake = createKeepAwake({ spawn: ((...args: Parameters<typeof realSpawn>) => { const child = realSpawn(...args); started.push(child); return child }) as never })
  awake.hold()
  const exited = new Promise(resolve => started[0]!.once('exit', (_code, signal) => resolve(signal)))
  expect(started[0]!.pid).toBeGreaterThan(0)
  awake.release()
  expect(await exited).toBe('SIGTERM')
  expect(warn).not.toHaveBeenCalled()
})
