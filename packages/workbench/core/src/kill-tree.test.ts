import { once } from 'node:events'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { killTree, spawnAgentProcess } from './kill-tree'

const child = (state: { exitCode?: number | null; signalCode?: string | null } = {}) => ({
  pid: 42, exitCode: null, signalCode: null, ...state, kill: vi.fn(() => true),
}) as unknown as Parameters<typeof killTree>[0] & { kill: ReturnType<typeof vi.fn> }

describe('killTree', () => {
  it('Windows: stops the whole tree with taskkill instead of kill()', async () => {
    const c = child()
    const taskkill = vi.fn(async () => {})
    await killTree(c, 'SIGTERM', { platform: 'win32', taskkill })
    expect(taskkill).toHaveBeenCalledWith(42)
    expect(c.kill).not.toHaveBeenCalled()
  })

  it('POSIX: sends the signal to the process', async () => {
    const c = child()
    const taskkill = vi.fn(async () => {})
    await killTree(c, 'SIGKILL', { platform: 'darwin', taskkill })
    expect(c.kill).toHaveBeenCalledWith('SIGKILL')
    expect(taskkill).not.toHaveBeenCalled()
  })

  it('does nothing for an exited process, whose pid may already belong to another process', async () => {
    for (const state of [{ exitCode: 0 }, { signalCode: 'SIGTERM' }]) {
      const c = child(state)
      const taskkill = vi.fn(async () => {})
      await killTree(c, 'SIGTERM', { platform: 'win32', taskkill })
      await killTree(c, 'SIGTERM', { platform: 'darwin', taskkill })
      expect(taskkill).not.toHaveBeenCalled()
      expect(c.kill).not.toHaveBeenCalled()
    }
  })
})

describe('killTree with test doubles', () => {
  it('never tree-kills a pid it did not spawn: a fake child gets kill() even on Windows', async () => {
    const fake = { pid: process.pid, exitCode: null, signalCode: null, kill: vi.fn(() => true) } as unknown as Parameters<typeof killTree>[0] & { kill: ReturnType<typeof vi.fn> }
    await killTree(fake, 'SIGTERM', { platform: 'win32' })
    expect(fake.kill).toHaveBeenCalledWith('SIGTERM')
  })
})

describe.runIf(process.platform === 'darwin')('ordinary process lifetime', () => {
  const launch = (script: string) => spawnAgentProcess(process.execPath, ['-e', script], { env: {} })

  it.each([0, 17, 143])('keeps exit code %i after stdin EOF and an exec restart', async code => {
    const child = spawnAgentProcess('/bin/sh', ['-c', 'exec "$@"', 'restart', process.execPath, '-e',
      `process.stdin.on('end', () => process.exit(${code})).resume()`], { env: {} })
    const closed = once(child, 'close')
    child.stdin.end()
    expect(await closed).toEqual([code, null])
  })

  it.each(['SIGTERM', 'SIGKILL'] as const)('reaches the Agent, not only the shell around it, when a caller signals the child itself (%s)', async signal => {
    // It neither ends with its input nor belongs to anyone once the shell is gone
    const child = spawnAgentProcess(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000); console.log(process.pid)'], { env: { PATH: process.env.PATH } })
    const pid = Number(String((await once(child.stdout, 'data'))[0]))
    const ended = once(child, 'exit')
    child.kill(signal)
    await ended
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 })
  })

  it.each(['/nonexistent/agent', 'no-such-agent', './no-such-agent'])('reports a missing program as an error at start: %s', async command => {
    const child = spawnAgentProcess(command, [], { env: { PATH: '/usr/bin:/bin' } })
    expect((await once(child, 'error'))[0]).toMatchObject({ code: 'ENOENT' })
  })

  it.each(['./agent', 'agent'])('finds %s where the child would, and stops what it leaves behind', async command => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-program-'))
    try {
      symlinkSync(process.execPath, join(dir, 'agent'))
      const child = spawnAgentProcess(command, ['-e', 'console.log("ok")'], { cwd: dir, env: { PATH: dir } })
      expect(child.spawnfile).toBe('/bin/sh')
      const closed = once(child, 'close')
      expect(String((await once(child.stdout, 'data'))[0])).toBe('ok\n')
      expect(await closed).toEqual([0, null])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('lets a replacement that inherited stdio finish after the first process exits', async () => {
    const child = launch(`
      const next = "process.stdin.on('end', () => process.stdout.write('restarted')).resume()"
      require('node:child_process').spawn(process.execPath, ['-e', next], { stdio: 'inherit' }).unref()
    `)
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    expect(await once(child, 'close')).toEqual([0, null])
    expect(output).toBe('restarted')
  })

  it('can exit without a daemon left to acknowledge it', async () => {
    const child = launch("process.stdin.on('end', () => process.exit(23)).resume()")
    const closed = once(child, 'close')
    child.stdio[3]?.destroy()
    child.stdin.end()
    expect(await closed).toEqual([23, null])
  })

  it('waits for graceful SIGTERM handling and preserves the result', async () => {
    const child = launch(`
      process.on('SIGTERM', () => {
        process.stdin.on('end', () => process.exit(42))
        process.stdout.write('stopping')
      })
      process.stdin.resume()
      process.stdout.write('ready')
    `)
    const exited = once(child, 'exit')
    try {
      await once(child.stdout, 'data')
      const stopping = once(child.stdout, 'data')
      await killTree(child)
      await stopping
      child.stdin.end()
      expect(await exited).toEqual([42, null])
    } finally { await killTree(child, 'SIGKILL') }
  })

  it('reports default SIGTERM as a signal', async () => {
    const child = launch("setTimeout(() => process.exit(1), 3000); process.stdout.write('ready')")
    const exited = once(child, 'exit')
    await once(child.stdout, 'data')
    await killTree(child)
    expect(await exited).toEqual([null, 'SIGTERM'])
  })
})
