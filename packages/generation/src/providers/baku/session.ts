import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ProviderError } from '../types'

export const unavailable = () => new ProviderError('rejected',
  'Install Baku 0.6.1 externally and set VIS_BAKU_PATH to its ba executable or add ba to PATH', 'generation.baku_unavailable')

export function bakuPath(env = process.env) {
  // Require an absolute executable outside the job. An explicit but broken override must fail closed.
  if (process.platform === 'win32') return
  const candidates = env.VIS_BAKU_PATH ? [env.VIS_BAKU_PATH]
    : (env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'ba'))
  return candidates.find(path => {
    if (!isAbsolute(path)) return false
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  })
}

function group(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(-pid, signal); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function terminate(pid: number) {
  if (!group(pid, 'SIGTERM')) return
  for (let i = 0; i < 10; i++) {
    await delay(40)
    if (!group(pid, 0)) return
  }
  group(pid, 'SIGKILL')
  for (let i = 0; i < 20; i++) {
    await delay(25)
    if (!group(pid, 0)) return
  }
  throw new Error('Baku process group did not exit')
}

export type Command = (file: string, args: string[], signal: AbortSignal) => Promise<string>

function command(cwd: string, env: NodeJS.ProcessEnv): Command {
  return async (file, args, signal) => {
    signal.throwIfAborted()
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stopping: Promise<void> | undefined
    const stop = () => {
      if (child.pid && !stopping) {
        stopping = terminate(child.pid)
        void stopping.catch(() => {})
      }
    }
    signal.addEventListener('abort', stop, { once: true })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (output.length <= 1024 * 1024) output += chunk
      if (output.length > 1024 * 1024) stop()
    })
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', resolve)
      })
      if (code !== 0 || stopping) throw new Error('Local render command failed')
      return output
    } finally {
      signal.removeEventListener('abort', stop)
      // A CLI can exit before a grandchild with no inherited pipes.
      stop()
      await stopping
    }
  }
}

type Session = { root: string; run: Command; call(method: string, params: object): Promise<void> }

export async function withSession(binary: string, device: 'cpu' | 'metal', signal: AbortSignal, work: (session: Session) => Promise<void>) {
  signal.throwIfAborted()
  const root = await mkdtemp('/tmp/vis-ba-')
  const name = randomUUID().slice(0, 12)
  const runtime = join(root, 'r')
  const run = command(root, {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, BAKU_RUNTIME_DIR: runtime,
    BAKU_CACHE_DIR: join(root, 'cache'), BAKU_SESSION: name, BAKU_GPU: device === 'cpu' ? '0' : '1',
  })
  let started = false
  let daemon: number | undefined
  // 0.6.1 starts a separate group. Identify it by this job's private socket, never an arbitrary response PID.
  async function daemonGroup(pid?: number) {
    // Only startup failures can leave us without a ping PID.
    const select = pid && Number.isSafeInteger(pid) && pid > 1 ? ['-ww', '-p', String(pid)] : ['-axww']
    const processes = await run('/bin/ps', [...select, '-o', 'pid=,pgid=,args='], AbortSignal.timeout(2000))
    const socket = join(runtime, 'sockets', name + '.sock')
    for (const line of processes.split('\n')) {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)
      if (match && match[1] === match[2] && match[3]!.includes('--socket ' + socket + ' ')) return Number(match[1])
    }
  }
  try {
    try {
      const version = await run(binary, ['--version'], AbortSignal.any([signal, AbortSignal.timeout(3000)]))
      if (!/^ba 0\.6\.1(?:\s|$)/.test(version)) throw unavailable()
      started = true
      const ping = JSON.parse(await run(binary, ['session.ping'], AbortSignal.any([signal, AbortSignal.timeout(15000)])))
      daemon = await daemonGroup(ping.pid)
      if (ping.pong !== true || ping.protocol !== 5 || (ping.session_id && ping.session_id !== name)) throw unavailable()
    } catch { throw unavailable() }
    await work({
      root, run,
      async call(method, params) {
        const result = JSON.parse(await run(binary, [method, '--no-start', '--json', JSON.stringify(params)], signal))
        if (!result || result.error) throw new Error('Baku command failed')
      },
    })
  } finally {
    try {
      if (started) {
        // Cancellation must not cancel shutdown or accidentally start a replacement session.
        try { await run(binary, ['session.shutdown', '--no-start'], AbortSignal.timeout(3000)) }
        catch { /* A crashed or busy daemon can no longer answer. Reap its group below. */ }
        daemon ??= await daemonGroup()
        if (daemon) await terminate(daemon)
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

// All spaces and explicit probes share the same device. A failed operation never poisons the tail.
let tail = Promise.resolve()
export function serialize(work: () => Promise<void>) {
  const next = tail.then(work)
  tail = next.catch(() => {})
  return next
}

export async function probeBaku() {
  const binary = bakuPath()
  if (!binary) throw unavailable()
  await serialize(() => withSession(binary, 'cpu', AbortSignal.timeout(20000), async () => {}))
}
