import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '@vis/generation'
import { fitsPosixStudiodSockets, studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { prepareAgentCli } from './agent-cli'
import { createDirectoryPicker, reveal } from './filesystem'
import { createMemorySecretStore, createWindowsCredentialStore } from './secret-store'
import { startStudiod, StudiodRunningError } from './studiod'
import { POWERSHELL_ARGS, powershellString, runPowerShell, type WindowsCommandRunner } from './windows-process'

const dirs: string[] = []
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-windows-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Local endpoint', () => {
  it('budgets both POSIX socket paths in UTF-8 bytes, including the terminating NUL', () => {
    expect(fitsPosixStudiodSockets('a'.repeat(95))).toBe(true)
    expect(fitsPosixStudiodSockets('a'.repeat(96))).toBe(false)
    expect(fitsPosixStudiodSockets(String.fromCodePoint(0x1f3ac).repeat(24))).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('binds both sockets for a long data directory', async () => {
    const dir = join(temporary(), 'long'.repeat(24))
    const primary = studiodEndpoint(dir)
    expect(fitsPosixStudiodSockets(primary)).toBe(true)
    for (const path of [primary, primary + '.uploads']) {
      const server = createServer()
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.runIf(process.platform === 'win32')('Windows: busy named pipes report an existing studiod and release the single-instance lock after failure', async () => {
    const dataDir = temporary()
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(studiodEndpoint(dataDir), resolve)
    })
    const options = { dataDir, studiodVersion: 'test', runtimes: {}, providers: [createMockProvider()], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }, secretStore: createMemorySecretStore() }
    try {
      await expect(startStudiod(options)).rejects.toBeInstanceOf(StudiodRunningError)
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
    const studiod = await startStudiod(options)
    await studiod.stop('user_quit')
  })

  it('uses different addresses for different data directories and a stable address for the same directory', () => {
    const dir = temporary()
    expect(studiodEndpoint(dir)).toBe(studiodEndpoint(dir))
    expect(studiodEndpoint(dir)).not.toBe(studiodEndpoint(join(dir, 'other')))
    if (process.platform === 'win32') expect(studiodEndpoint(dir)).toMatch(/^\\\\\.\\pipe\\vis-studiod-[a-f0-9]{16}$/)
    else if (fitsPosixStudiodSockets(join(realpathSync.native(dir), 'run', 'studiod.sock'))) expect(studiodEndpoint(dir)).toBe(join(realpathSync.native(dir), 'run', 'studiod.sock'))
  })

  it('derives one endpoint for a short alias and its long target, including missing descendants', () => {
    const root = temporary()
    const target = join(root, 'long'.repeat(28))
    const alias = join(root, 'a')
    mkdirSync(target)
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(studiodEndpoint(alias)).toBe(studiodEndpoint(target))
    const nested = studiodEndpoint(join(alias, 'new'))
    expect(nested).toBe(studiodEndpoint(join(target, 'new')))
    mkdirSync(join(target, 'new'))
    expect(studiodEndpoint(join(alias, 'new'))).toBe(nested)
  })

  it.runIf(process.platform === 'win32')('Windows: case variants, directory junctions and nonexistent child directories use the same canonical address', () => {
    const dir = temporary()
    const target = join(dir, 'target')
    mkdirSync(target)
    const alias = join(dir, 'alias')
    symlinkSync(target, alias, 'junction')
    const expected = studiodEndpoint(join(target, 'new'))
    expect(studiodEndpoint(join(alias, 'new'))).toBe(expected)
    expect(studiodEndpoint(join(target.toUpperCase(), 'NEW'))).toBe(expected)
    mkdirSync(join(target, 'new'))
    expect(studiodEndpoint(join(alias, 'new'))).toBe(expected)
  })

  it.runIf(process.platform === 'win32')('Windows: vis.cmd uses absolute Node / JS paths; PATH has one canonical key with the entry point first', () => {
    const dir = temporary()
    const cli = join(dir, 'cli with spaces & %literal%')
    const result = prepareAgentCli(dir, cli, { Path: 'first;second', KEEP: 'value' })
    expect(result.env).toEqual({ KEEP: 'value', PATH: [result.cliBinDir, 'first;second'].join(delimiter) })
    const script = readFileSync(join(result.cliBinDir, 'vis.cmd'), 'utf8')
    expect(script).toContain(`"${process.execPath}"`)
    expect(script).toContain(`"${join(cli, 'vis.mjs').replace(/%/g, '%%')}" %*`)
    expect(script).toContain('DisableDelayedExpansion')
  })

  it.runIf(process.platform === 'win32')('Windows: inside the desktop app vis.cmd runs Electron as Node, scoped by setlocal (RFC 0046)', () => {
    const dir = temporary()
    const plain = readFileSync(join(prepareAgentCli(dir, join(dir, 'cli'), {}, false).cliBinDir, 'vis.cmd'), 'utf8')
    expect(plain).not.toContain('ELECTRON_RUN_AS_NODE')
    const script = readFileSync(join(prepareAgentCli(dir, join(dir, 'cli'), {}, true).cliBinDir, 'vis.cmd'), 'utf8')
    const lines = script.split('\r\n')
    expect(lines.indexOf('set "ELECTRON_RUN_AS_NODE=1"')).toBeGreaterThan(lines.findIndex(line => line.startsWith('setlocal')))
    expect(lines.indexOf('set "ELECTRON_RUN_AS_NODE=1"')).toBeLessThan(lines.findIndex(line => line.includes('vis.mjs')))
  })
})

describe('Windows Credential Manager (fake commands)', () => {
  it('scripts and fields go only through stdin, keys and Unicode stay intact, and has does not retrieve passwords', async () => {
    const key = ' 密钥 " \\\\ $() ` & | % space '
    const run = vi.fn<WindowsCommandRunner>().mockResolvedValue({ stdout: Buffer.from(key).toString('base64'), exitCode: 0 })
    const store = createWindowsCredentialStore({ platform: 'win32', run })
    await store.set('provider', key)
    expect(await store.get('provider')).toBe(key)
    expect(await store.has('provider')).toBe(true)
    await store.delete('provider')
    for (const [args, input] of run.mock.calls) {
      expect(args).toEqual(['-NoProfile', '-NonInteractive', '-Command', '-'])
      expect(input).toContain(Buffer.from('vis-creative.provider').toString('base64'))
      expect(input).toContain('PasswordVault')
    }
    expect(run.mock.calls[0]![1]).toContain(Buffer.from(key).toString('base64'))
    expect(run.mock.calls[2]![1]).not.toContain('RetrievePassword')
  })

  it('only treats nonexistent entries as absent; failures expose no output or exception contents', async () => {
    const run = vi.fn<WindowsCommandRunner>().mockResolvedValue({ stdout: '', exitCode: 44 })
    const store = createWindowsCredentialStore({ platform: 'win32', run })
    expect(await store.get('id')).toBeUndefined()
    expect(await store.has('id')).toBe(false)
    await store.delete('id')
    await expect(store.set('id', 'fake-secret')).rejects.toThrow('Windows')
    run.mockResolvedValue({ stdout: 'fake-secret', exitCode: 1 })
    for (const operation of [() => store.get('id'), () => store.has('id'), () => store.set('id', 'fake-secret'), () => store.delete('id')]) {
      await expect(operation()).rejects.toThrow('Windows Credential Manager operation failed')
    }
    run.mockRejectedValue(new Error('fake-secret'))
    await expect(store.set('id', 'fake-secret')).rejects.toThrow('Windows Credential Manager operation failed')
    run.mockResolvedValue({ stdout: 'fake-secret', exitCode: 0 })
    await expect(store.get('id')).rejects.toThrow('returned an invalid result')
  })

  it('rejects invalid fields and non-Windows calls without executing commands', async () => {
    const run = vi.fn<WindowsCommandRunner>()
    const store = createWindowsCredentialStore({ platform: 'win32', run })
    for (const value of ['\n', '\r', '\0']) {
      await expect(store.set('id', value)).rejects.toThrow()
      await expect(store.get(value)).rejects.toThrow()
      await expect(store.has(value)).rejects.toThrow()
      await expect(store.delete(value)).rejects.toThrow()
    }
    await expect(createWindowsCredentialStore({ platform: 'linux', run }).get('id')).rejects.toThrow('not supported')
    expect(run).not.toHaveBeenCalled()
  })
})

it.runIf(process.platform === 'win32')('Windows: reads, writes, overwrites and deletes the test-only PasswordVault entry, with cleanup in finally', async () => {
  const store = createWindowsCredentialStore({ resource: 'vis-creative.provider.test' })
  const id = `w2-${randomUUID()}`
  try {
    expect(await store.get(id)).toBeUndefined()
    expect(await store.has(id)).toBe(false)
    await store.set(id, ' fake " \\\\ 中文 $() ` & | % ')
    expect(await store.has(id)).toBe(true)
    expect(await store.get(id)).toBe(' fake " \\\\ 中文 $() ` & | % ')
    await store.set(id, 'replacement')
    expect(await store.get(id)).toBe('replacement')
    await store.delete(id)
    await store.delete(id)
    expect(await store.get(id)).toBeUndefined()
    expect(await store.has(id)).toBe(false)
  } finally { await store.delete(id) }
}, 30_000)

describe('Windows file interaction (fake commands)', () => {
  it('uses an STA dialog with a topmost owner and sends the default path through stdin as data', async () => {
    vi.stubEnv('VIS_PICK_DIRECTORY', undefined)
    const path = "C:\\工作区\\a & b's % $()"
    const run = vi.fn<WindowsCommandRunner>().mockResolvedValue({ stdout: Buffer.from(path).toString('base64'), exitCode: 0 })
    const picker = createDirectoryPicker({ platform: 'win32', runWindows: run })
    const signal = new AbortController().signal
    expect(await picker.pick({ defaultPath: path }, signal)).toEqual({ path, cancelled: false, unsupported: false })
    const [args, input] = run.mock.calls[0]!
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-STA', '-Command', '-'])
    expect(input).toContain('System.Windows.Forms.FolderBrowserDialog')
    expect(input).toContain('$owner.ShowInTaskbar = $false; $owner.TopMost = $true')
    expect(input).toContain('$owner.Opacity = 0')
    expect(input).toContain('$owner.Show(); $owner.Activate(); if ($dialog.ShowDialog($owner)')
    expect(input).toContain('$dialog.Dispose(); $owner.Dispose()')
    expect(input).toContain(`GetProcessById(${process.pid})`)
    expect(input).toContain('$parentProcess.HasExited')
    expect(input.indexOf('$watch.BeginInvoke()')).toBeLessThan(input.indexOf('$owner.Show()'))
    expect(input).toContain('$stop.Set(); [void]$watch.EndInvoke($watchTask)')
    expect(input).toContain(Buffer.from(path).toString('base64'))
    expect(input).not.toContain(path)
  })

  it('distinguishes cancelling from launch failures and invalid picker output', async () => {
    vi.stubEnv('VIS_PICK_DIRECTORY', undefined)
    const run = vi.fn<WindowsCommandRunner>()
    const { pick } = createDirectoryPicker({ platform: 'win32', runWindows: run })
    const signal = new AbortController().signal
    run.mockResolvedValue({ stdout: '', exitCode: 0 })
    expect(await pick({ defaultPath: 'C:relative' }, signal)).toEqual({ cancelled: true, unsupported: false })
    expect(run.mock.calls[0]![1]).not.toContain(Buffer.from('C:relative').toString('base64'))
    run.mockResolvedValue({ stdout: '', exitCode: 1 })
    expect(await pick({}, signal)).toEqual({ cancelled: false, unsupported: true })
    run.mockResolvedValue({ stdout: 'unexpected output', exitCode: 0 })
    expect(await pick({}, signal)).toEqual({ cancelled: false, unsupported: true })
    run.mockRejectedValue(new Error('System command failed'))
    expect(await pick({}, signal)).toEqual({ cancelled: false, unsupported: true })
  })

  it('rejects concurrent requests and holds the picker slot until the previous process closes', async () => {
    vi.stubEnv('VIS_PICK_DIRECTORY', undefined)
    let closeChild!: () => void
    const child = new Promise<{ stdout: string; exitCode: number }>(resolve => {
      closeChild = () => resolve({ stdout: '', exitCode: -1 })
    })
    const run = vi.fn<WindowsCommandRunner>().mockReturnValueOnce(child).mockResolvedValue({ stdout: '', exitCode: 0 })
    const picker = createDirectoryPicker({ platform: 'win32', runWindows: run })
    const first = new AbortController()
    const second = new AbortController()
    const selection = picker.pick({}, first.signal)
    await expect(picker.pick({ defaultPath: 'D:\\another' }, second.signal)).rejects.toMatchObject({ code: 'busy', details: { reason: 'fs.picker_busy' } })
    first.abort()
    expect(run.mock.calls[0]![2]?.signal?.aborted).toBe(true)
    await expect(picker.pick({}, second.signal)).rejects.toMatchObject({ code: 'busy' })
    expect(run).toHaveBeenCalledTimes(1)
    const idle = vi.fn()
    const shutdown = picker.waitForIdle().then(idle)
    await Promise.resolve()
    expect(idle).not.toHaveBeenCalled()
    closeChild()
    expect(await selection).toEqual({ cancelled: true, unsupported: false })
    await shutdown
    expect(idle).toHaveBeenCalledOnce()
    expect(await picker.pick({}, first.signal)).toEqual({ cancelled: true, unsupported: false })
    expect(run).toHaveBeenCalledTimes(1)
    expect(await picker.pick({}, second.signal)).toEqual({ cancelled: true, unsupported: false })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('aborts a timed-out child and reports the picker as unsupported after teardown', async () => {
    vi.stubEnv('VIS_PICK_DIRECTORY', undefined)
    vi.useFakeTimers()
    const run = vi.fn<WindowsCommandRunner>((_args, _input, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('System command aborted')), { once: true })
    }))
    const picker = createDirectoryPicker({ platform: 'win32', runWindows: run, timeoutMs: 100 })
    const selection = picker.pick({}, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(100)
    expect(run.mock.calls[0]![2]?.signal?.aborted).toBe(true)
    expect(await selection).toEqual({ cancelled: false, unsupported: true })
    await picker.waitForIdle()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('Explorer uses one select argument without a shell; macOS retains open behavior', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const path = 'C:\\a & b\\file.txt'
    expect(await reveal(path, { platform: 'win32', run })).toEqual({ ok: true, path, revealed: true })
    expect(run).toHaveBeenLastCalledWith('explorer.exe', [`/select,${path}`])
    await reveal('/tmp/file', { platform: 'darwin', run })
    expect(run).toHaveBeenLastCalledWith('open', ['/tmp/file'])
    // An export folder opens with its contents shown; explorer.exe reports exit code 1 even then
    const exitOne = vi.fn().mockRejectedValue(Object.assign(new Error('Command failed'), { code: 1 }))
    expect(await reveal('C:\\Exports\\Cut r1', { open: true, platform: 'win32', run: exitOne })).toEqual({ ok: true, path: 'C:\\Exports\\Cut r1', revealed: true })
    expect(exitOne).toHaveBeenLastCalledWith('explorer.exe', ['C:\\Exports\\Cut r1'])
    await expect(reveal('/tmp/x', { open: true, platform: 'darwin', run: exitOne })).rejects.toThrow('Command failed')
    expect(await reveal('/tmp/x', { open: true, platform: 'linux', run: exitOne })).toEqual({ ok: true, path: '/tmp/x', revealed: false })
  })
})

it.runIf(process.platform === 'win32')('Windows: abort waits for a running PowerShell child to exit', async () => {
  const pidFile = join(temporary(), 'pid')
  const controller = new AbortController()
  const script = `& { [IO.File]::WriteAllText(${powershellString(pidFile)}, [string]$PID); Start-Sleep -Seconds 30 }\n`
  const running = runPowerShell(POWERSHELL_ARGS, script, { signal: controller.signal })
  try {
    await expect.poll(() => existsSync(pidFile)).toBe(true)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(process.kill(pid, 0)).toBe(true)
    controller.abort()
    await expect(running).rejects.toThrow('Windows system command failed')
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  } finally {
    controller.abort()
    await running.catch(() => {})
  }
})
