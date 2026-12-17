import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isPaidProvider } from '../../quota'
import type { ProviderAdapter, ProviderRequest } from '../types'
import { createBakuProvider, probeBaku } from './index'

const prompt = JSON.stringify({ objects: [{ shape: 'sphere', color: [1, 0, 0] }], lights: [{ position: [2, -3, 4], size: 3, power: 500 }] })
const frame: ProviderRequest = { kind: 'image', operation: 'generate', model: 'frame', params: {}, prompt, inputs: [] }
let dir: string
let binary: string
let provider: ProviderAdapter
const lines = () => readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const mode = (value: string) => writeFileSync(join(dir, 'mode'), value)
const settle = async (key: string) => {
  await expect.poll(async () => (await provider.getTask(key)).state, { timeout: 12000 }).not.toMatch(/pending|running/)
  return provider.getTask(key)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-fake-ba-'))
  binary = join(dir, 'ba')
  vi.stubEnv('VIS_BAKU_PATH', binary)
  mode('success')
  provider = createBakuProvider({ workDir: dir, ffmpegPath: join(dir, 'encoder') })
})

afterEach(async () => {
  await provider.shutdown!()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

function install() {
  const script = `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
const method = args[0]
const mode = fs.readFileSync(__dirname + '/mode', 'utf8')
const root = process.env.HOME
const log = data => fs.appendFileSync(__dirname + '/events', JSON.stringify({method, root, ...data})+'\\n')
const answer = value => console.log(JSON.stringify(value))
if (method === 'worker') {
  process.on('SIGTERM', () => {})
  log({pid: process.pid})
  setInterval(() => {}, 1000)
} else if (__filename.endsWith('/encoder')) {
  log({args})
  if (args.includes('-encoders')) console.log(' V..... libopenh264 H.264\\n V..... libvpx-vp9 VP9')
  else if (args.at(-1) !== '-') fs.writeFileSync(args.at(-1), 'video')
} else if (method === '--version') {
  if (mode === 'broken') process.exit(2)
  console.log(mode === 'old' ? 'ba 0.4.0' : 'ba 0.6.1 (test)')
} else if (method === 'session.ping') {
  const { BAKU_SESSION: session, BAKU_RUNTIME_DIR: runtime, BAKU_CACHE_DIR: cache, BAKU_GPU: gpu } = process.env
  if (mode === 'detach') {
    const child = spawn(process.execPath, [__filename, 'worker', '--socket', runtime+'/sockets/'+session+'.sock', '--session', session], {detached:true, stdio:'ignore'})
    child.unref()
  }
  log({session, runtime, cache, gpu})
  answer({pong:true, protocol:mode === 'protocol' ? 4 : 5, session_id:session})
} else if (method === 'session.shutdown') {
  log({args})
  if (mode === 'detach') process.exit(1)
  answer({exited:true})
} else {
  const params = JSON.parse(args[args.indexOf('--json')+1])
  if (method === 'script.run') {
    log({script:fs.readFileSync(params.path,'utf8')})
    if (mode === 'fail') process.exit(1)
  } else {
    log({params,pid:process.pid})
    if (mode === 'hang') {
      process.on('SIGTERM', () => log({term:true}))
      spawn(process.execPath, [__filename, 'worker'], {stdio:'ignore'})
      setInterval(() => {}, 1000)
    } else fs.writeFileSync(params.path,'png')
  }
  answer({ok:true})
}`
  for (const file of [binary, join(dir, 'encoder')]) writeFileSync(file, script, { mode: 0o700 })
}

it('is free and fails with an actionable reason when no executable exists', async () => {
  vi.stubEnv('VIS_BAKU_PATH', '')
  vi.stubEnv('PATH', dir)
  expect(isPaidProvider(provider)).toBe(false)
  expect(provider.installed!()).toBe(false)
  const expected = { kind: 'rejected', reason: 'generation.baku_unavailable', message: expect.stringContaining('VIS_BAKU_PATH') }
  await expect(probeBaku()).rejects.toMatchObject(expected)
  await expect(provider.submit(frame, { idempotencyKey: 'no-ba' })).rejects.toMatchObject(expected)
})

describe.skipIf(process.platform === 'win32')('isolated Baku sessions', () => {
  beforeEach(install)

  it('discovers on PATH, honors the override, and shuts down a compatible CPU probe', async () => {
    vi.stubEnv('PATH', dir)
    vi.stubEnv('VIS_BAKU_PATH', join(dir, 'missing'))
    await expect(probeBaku()).rejects.toHaveProperty('reason', 'generation.baku_unavailable')
    vi.stubEnv('VIS_BAKU_PATH', '')
    await probeBaku()
    const [ping, shutdown] = lines()
    expect(ping).toMatchObject({ gpu: '0', runtime: join(ping.root, 'r'), cache: join(ping.root, 'cache') })
    expect(shutdown.args).toContain('--no-start')
    expect(existsSync(ping.root)).toBe(false)
  })

  it.each(['broken', 'old', 'protocol'])('rejects a %s CLI without leaving a session', async value => {
    mode(value)
    await expect(probeBaku()).rejects.toHaveProperty('reason', 'generation.baku_unavailable')
    await provider.submit(frame, { idempotencyKey: value })
    expect(await settle(value)).toMatchObject({ state: 'failed', error: { data: { reason: 'generation.baku_unavailable' } } })
    if (value === 'protocol') expect(lines().map(row => row.method)).toEqual(['session.ping', 'session.shutdown', 'session.ping', 'session.shutdown'])
  })

  it('rejects paths, host inputs and executable scripts before starting the CLI', async () => {
    for (const bad of [
      { prompt: 'D.libraries.load("/tmp/host.blend")' },
      { inputs: [{ type: 'text' as const, text: '../source.blend' }] },
      { inputs: [{ type: 'asset' as const, kind: 'image' as const, mime: 'image/png', path: '/tmp/image.png' }] },
      { prompt: JSON.stringify({ ...JSON.parse(prompt), path: '/tmp/scene.blend' }) },
      { params: { out_dir: '../../other' } },
    ]) await expect(provider.submit({ ...frame, ...bad }, { idempotencyKey: 'unsafe' })).rejects.toHaveProperty('kind', 'rejected')
    expect(existsSync(join(dir, 'events'))).toBe(false)
  })

  it('deduplicates submissions, serializes sessions, and recovers a completed output by key', async () => {
    const submit = (key: string) => provider.submit({ ...frame, params: { transparent: true } }, { idempotencyKey: key })
    await Promise.all([submit('a'), submit('a'), submit('b')])
    expect(await settle('b')).toMatchObject({ state: 'succeeded' })
    expect(lines().map(r => r.method)).toEqual(['session.ping', 'script.run', 'render.frame', 'session.shutdown', 'session.ping', 'script.run', 'render.frame', 'session.shutdown'])
    const [ping, script, render, , next] = lines()
    expect(ping.root).not.toBe(next.root)
    expect(ping.session).not.toBe(next.session)
    expect(script.script).toContain('film_transparent = true')
    expect(render.params).toMatchObject({ engine: 'CYCLES', device: 'CPU', samples: 32, film_transparent: true })
    const restarted = createBakuProvider({ workDir: dir })
    expect(await restarted.findTaskByIdempotencyKey!('a')).toEqual({ externalTaskId: 'a' })
    expect(await restarted.download({ ref: 'a', outputIndex: 0 })).toMatchObject({ mime: 'image/png', hasAlpha: true })
    expect(existsSync(ping.root)).toBe(false)
    expect(existsSync(next.root)).toBe(false)
  }, 15000)

  it.each([true, false])('assembles a sequence with transparent=%s and explicit Metal', async transparent => {
    await provider.submit({ ...frame, kind: 'video', model: 'sequence', params: { device: 'metal', frames: 2, fps: 10, samples: 16, transparent } }, { idempotencyKey: 'video' })
    expect(await settle('video')).toHaveProperty('state', 'succeeded')
    expect(lines()[0].gpu).toBe('1')
    const renders = lines().filter(row => row.method === 'render.frame')
    expect(renders.map(row => row.params.frame)).toEqual([1, 2])
    expect(renders[0].params).toMatchObject({ samples: 16, device: 'GPU' })
    const args = lines().filter(row => row.args).at(-2).args
    expect(args).toEqual(expect.arrayContaining(transparent ? ['libvpx-vp9', 'yuva420p', '-auto-alt-ref'] : ['libopenh264', 'yuv420p', '-b:v', '8M', '+faststart']))
    expect(await provider.download({ ref: 'video', outputIndex: 0 })).toMatchObject({ mime: transparent ? 'video/webm' : 'video/mp4', durationMs: 200, fps: 10, hasAlpha: transparent })
  }, 15000)

  it('releases the queue after a failed scene and reaps a detached daemon when shutdown fails', async () => {
    mode('fail')
    await provider.submit(frame, { idempotencyKey: 'failed' })
    expect(await settle('failed')).toHaveProperty('state', 'failed')
    mode('detach')
    await provider.submit(frame, { idempotencyKey: 'next' })
    expect(await settle('next')).toHaveProperty('state', 'succeeded')
    const worker = lines().find(row => row.method === 'worker')
    expect(() => process.kill(worker.pid, 0)).toThrow(/ESRCH/)
    expect(existsSync(worker.root)).toBe(false)
  }, 15000)

  it.each(['abort', 'timeout', 'cancel'])('kills a stubborn group on %s and releases the next queued job', async cause => {
    mode('hang')
    if (cause === 'timeout') provider = createBakuProvider({ workDir: dir, timeoutMs: 3000 })
    const controller = new AbortController()
    await provider.submit(frame, { idempotencyKey: 'slow', signal: controller.signal })
    await provider.submit(frame, { idempotencyKey: 'next' })
    await expect.poll(() => existsSync(join(dir, 'events')) && lines().some(row => row.method === 'worker'), { timeout: 5000 }).toBe(true)
    expect((await provider.getTask('next')).state).toBe('pending')
    mode('success')
    if (cause === 'abort') controller.abort()
    if (cause === 'cancel') expect(await provider.cancel!('slow')).toEqual({ cancelled: true })
    expect(await settle('slow')).toMatchObject(cause === 'timeout' ? { state: 'failed', error: { code: 'generation.baku_timeout' } } : { state: 'cancelled' })
    expect(await settle('next')).toHaveProperty('state', 'succeeded')
    const events = lines().filter(row => row.root === lines()[0].root)
    expect(events.some(row => row.term)).toBe(true)
    expect(events.at(-1).method).toBe('session.shutdown')
    expect(existsSync(events[0].root)).toBe(false)
    expect(events.filter(row => row.pid)).toHaveLength(2)
    for (const row of events.filter(row => row.pid)) expect(() => process.kill(row.pid, 0)).toThrow(/ESRCH/)
  }, 20000)
})
