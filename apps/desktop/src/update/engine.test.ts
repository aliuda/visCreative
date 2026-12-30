import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type BridgeOptions, ManifestBridgeUpdateEngine } from './engine'
import { assetName, type Transport, type UpdateOffer } from './feed'
import { otherUsers, parsePs } from './processes'
import { nsisGuid, runPowerShell, startWindowsHandoff, windowsHandoffScript, windowsInstallMatches, windowsInstallScript, windowsLaunchScript } from './windows-handoff'

const bytes = Buffer.from('package')
const offer: UpdateOffer = { version: '0.2.0-preview.9', platform: 'darwin-arm64', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, publishedAt: '2026-12-30T00:00:00Z' }
const name = assetName(offer.version, offer.platform)
const never = new AbortController().signal
let dir: string
let root: string
let log: string[]
let finished: string | undefined
let broken: Set<'revoke' | 'cancel'>
const act = (name: 'revoke' | 'cancel') => { if (broken.has(name)) throw new Error(`${name} failed`); log.push(name === 'revoke' ? 'revoked' : 'cancelled') }
const transport: Transport = async () => ({ status: 200, headers: {}, body: (async function* () { yield bytes })(), discard() {} })
const engine = (change: Partial<BridgeOptions> = {}) => new ManifestBridgeUpdateEngine({
  root, platform: 'darwin-arm64', transport, exe: '/Applications/App.app/Contents/MacOS/App', pid: 100, guid: 'guid', handoff: true, processes: async () => [{ pid: 100, parent: 1, path: '/Applications/App.app/Contents/MacOS/App' }],
  startHandoff: async () => { log.push('armed'); return { authorize: () => { log.push('authorized') }, revoke: () => act('revoke'), result: () => finished as never, cancel: async () => act('cancel') } }, ...change,
})
const download = (target = engine()) => target.download(offer, { signal: never, onProgress() {} })
const attempts = () => readdirSync(root).filter(entry => entry.startsWith('attempt-'))

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-engine-')); root = join(dir, 'updates'); mkdirSync(root); log = []; finished = undefined; broken = new Set() })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('The bridge engine', () => {
  it('downloads, arms and authorizes exactly once, for the exact bytes', async () => {
    const e = engine()
    await download(e)
    expect(await e.verify(offer)).toBe(true)
    const prepared = await e.prepare(offer, never)
    expect([log, attempts().length]).toEqual([['armed'], 1])
    await e.handOff(prepared)
    expect(log).toEqual(['armed', 'authorized'])
  })

  it('never authorizes a package that changed after it was prepared, and removes it', async () => {
    const e = engine()
    await download(e)
    const prepared = await e.prepare(offer, never)
    writeFileSync(join(root, 'payload', name), 'packagE')
    await expect(e.handOff(prepared)).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(log).toEqual(['armed'])
    expect(existsSync(join(root, 'payload', name))).toBe(false)
  })

  it('does not authorize a helper that has ended, or an attempt that was discarded', async () => {
    const e = engine()
    await download(e)
    const first = await e.prepare(offer, never)
    finished = 'wait_failed'
    await expect(e.handOff(first)).rejects.toMatchObject({ code: 'install_failed' })
    finished = undefined
    await e.discard(first)
    await expect(e.handOff(first)).rejects.toMatchObject({ code: 'install_failed' })
    expect([log, attempts()]).toEqual([['armed', 'revoked', 'cancelled'], []])
  })

  // P1.3
  it('takes the permission back on its own, and keeps hold of a helper that does not end', async () => {
    const e = engine()
    await download(e)
    const prepared = await e.prepare(offer, never)
    await e.handOff(prepared)
    broken = new Set(['cancel'])
    // Nothing can be opened any more, so the author does not have to know
    await e.discard(prepared)
    expect([log, attempts().length]).toEqual([['armed', 'authorized', 'revoked'], 1])
    await expect(e.handOff(prepared)).rejects.toMatchObject({ code: 'install_failed' })
    // But there is never a second helper beside it
    await expect(e.prepare(offer, never)).rejects.toMatchObject({ code: 'install_failed' })
    expect(log).not.toContain('cancelled')
    broken = new Set()
    log = []
    await e.prepare(offer, never)
    expect([log, attempts().length]).toEqual([['cancelled', 'armed'], 1])
  })

  it('is content with a helper that has ended when the permission could not be removed', async () => {
    const e = engine()
    await download(e)
    const prepared = await e.prepare(offer, never)
    await e.handOff(prepared)
    broken = new Set(['revoke'])
    await e.discard(prepared)
    expect([log, attempts()]).toEqual([['armed', 'authorized', 'cancelled'], []])
  })

  it('says when neither worked, and tries once more before the app ends', async () => {
    const e = engine()
    await download(e)
    const prepared = await e.prepare(offer, never)
    await e.handOff(prepared)
    // An install that is wanted keeps its permission when the app quits for it
    e.close()
    expect(log).toEqual(['armed', 'authorized'])
    broken = new Set(['revoke', 'cancel'])
    await expect(e.discard(prepared)).rejects.toThrow('may still have its permission')
    expect(attempts()).toHaveLength(1)
    expect(await e.calledOff()).toBe(false)
    e.close()
    broken = new Set(['cancel'])
    e.close()
    expect(log).toEqual(['armed', 'authorized', 'revoked'])
    // A proof is kept, also when the next look fails
    broken = new Set(['revoke', 'cancel'])
    expect(await e.calledOff()).toBe(true)
    broken = new Set()
    expect(await e.calledOff()).toBe(true)
    expect(attempts()).toEqual([])
  })

  // P1.3: a directory that may not be read says that nothing is there
  it.skipIf(process.platform === 'win32')('is not certain about a permission it may not look up, with a helper that does not answer', async () => {
    let attempt!: string
    const e = engine({ startHandoff: ({ dir: at, payload, sha256, signal }) => {
      attempt = at
      return startWindowsHandoff({ dir: at, pid: 1, exe: 'C:\\App.exe', installer: payload, sha256, signal, cancelTimeoutMs: 100, run: async () => { writeFileSync(join(at, 'armed'), ''); return { stdout: '', exitCode: 0 } } })
    } })
    await download(e)
    const prepared = await e.prepare(offer, never)
    await e.handOff(prepared)
    chmodSync(attempt, 0o000)
    try {
      expect(existsSync(join(attempt, 'step'))).toBe(false)
      await expect(e.discard(prepared)).rejects.toThrow('may still have its permission')
      e.close()
      expect(await e.calledOff()).toBe(false)
    } finally { chmodSync(attempt, 0o700) }
    // It stood all the time
    expect(readFileSync(join(attempt, 'step'), 'utf8')).toBe('authorized\n')
    expect(await e.calledOff()).toBe(true)
    expect(existsSync(join(attempt, 'step'))).toBe(false)
  })

  it('arms nothing in a build that may not hand over', async () => {
    const e = engine({ handoff: false })
    expect(e.mode).toBeNull()
    await expect(e.plan(undefined)).rejects.toMatchObject({ code: 'install_failed' })
    await expect(e.prepare(offer, never)).rejects.toMatchObject({ code: 'install_failed' })
    expect([log, attempts()]).toEqual([[], []])
  })

  it('leaves no attempt after a helper that does not start, or a cancel meanwhile', async () => {
    await expect(engine({ startHandoff: async () => { throw new Error('not_observed') } }).prepare(offer, never)).rejects.toMatchObject({ code: 'install_failed', message: 'not_observed' })
    const cancel = new AbortController()
    const reason = new Error('cancelled')
    await expect(engine({ startHandoff: async () => { cancel.abort(reason); throw new Error('stopped') } }).prepare(offer, cancel.signal)).rejects.toBe(reason)
    expect(attempts()).toEqual([])
  })

  it('purges packages but no attempt, and tidies only finished ones', async () => {
    const e = engine()
    await download(e)
    writeFileSync(join(root, 'payload', 'older.dmg'), 'x')
    for (const [id, done] of [['a', true], ['b', false]] as const) { mkdirSync(join(root, `attempt-${id.repeat(24)}`)); if (done) writeFileSync(join(root, `attempt-${id.repeat(24)}`, 'result'), 'handed_to_author') }
    await e.purge(offer)
    expect(readdirSync(join(root, 'payload'))).toEqual([name])
    await e.purge()
    expect(readdirSync(join(root, 'payload'))).toEqual([])
    expect(attempts()).toHaveLength(2)
    await e.tidy()
    expect(attempts()).toEqual([`attempt-${'b'.repeat(24)}`])
  })
})

describe('Other users of the installation', () => {
  const at = (pid: number, parent: number, path = '/Applications/App.app/Contents/MacOS/App') => ({ pid, parent, path })
  const plan = (rows: ReturnType<typeof at>[], daemon?: number) => engine({ processes: async () => rows }).plan(daemon)

  it('knows its own helpers, its daemon and what the daemon started', async () => {
    const rows = [at(1, 0, '/sbin/launchd'), at(100, 1), at(101, 100, '/Applications/App.app/Contents/Frameworks/Helper'), at(200, 1), at(201, 200, '/bin/sh'), at(202, 201), at(300, 1, '/Applications/App.app.old/Contents/MacOS/App')]
    expect(await plan(rows, 200)).toEqual({ mode: 'open_dmg' })
    // The daemon of another profile looks the same but is nobody we know
    expect(await plan(rows)).toEqual({ blocked: 'other_copy' })
    expect(await plan([...rows, at(400, 1)], 200)).toEqual({ blocked: 'other_copy' })
  })

  it('refuses a list that does not show this app, or that cannot be read', async () => {
    await expect(plan([at(1, 0, '/sbin/launchd')])).rejects.toThrow('incomplete')
    await expect(engine({ processes: async () => { throw new Error('ps failed') } }).plan(undefined)).rejects.toThrow('ps failed')
  })

  it('reads paths with spaces, and counts a Windows process that hides its path by its name', () => {
    expect(parsePs('    1     0 /sbin/launchd\n  415     1 /Applications/My App.app/Contents/MacOS/My App\n\n')).toEqual([at(1, 0, '/sbin/launchd'), at(415, 1, '/Applications/My App.app/Contents/MacOS/My App')])
    const where = { root: 'C:\\Apps\\App\\', exe: 'C:\\Apps\\App\\App.exe', own: [5], platform: 'win32' as const }
    expect(otherUsers([at(5, 1, 'c:\\apps\\app\\app.exe'), at(6, 1, 'App.exe'), at(7, 1, 'Other.exe')], where).map(row => row.pid)).toEqual([6])
  })

  it('looks under the ID electron-builder really gives the app', () => {
    const from = createRequire(import.meta.url)
    const builder = createRequire(createRequire(from.resolve('electron-builder/package.json')).resolve('app-builder-lib/package.json'))
    const { UUID } = builder('builder-util-runtime')
    expect(nsisGuid('org.viscreative.desktop')).toBe(UUID.v5('org.viscreative.desktop', UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3')))
  })

  it('needs the Windows installer to have registered exactly this copy', async () => {
    const exe = 'C:\\Apps\\Ünï App\\App.exe'
    const answer = (...paths: string[]) => async () => ({ stdout: `${paths.map(path => `at ${Buffer.from(path).toString('base64')}\r\n`).join('')}done\r\n`, exitCode: 0 })
    expect(await windowsInstallMatches(exe, 'guid', answer('c:\\apps\\ünï app\\'))).toBe(true)
    for (const paths of [[], ['C:\\Elsewhere'], ['C:\\Apps\\Ünï App', 'C:\\Program Files\\App']]) expect(await windowsInstallMatches(exe, 'guid', answer(...paths))).toBe(false)
    expect(await engine({ platform: 'win32-x64', installMatches: async () => false }).plan(undefined)).toEqual({ blocked: 'install_unclear' })
  })

  it('does not take a registry scope it could not read for an empty one', async () => {
    const exe = 'C:\\Apps\\App\\App.exe'
    const here = `at ${Buffer.from('C:\\Apps\\App').toString('base64')}\r\n`
    const answers = [{ stdout: here, exitCode: 3 }, { stdout: here, exitCode: 0 }, { stdout: `${here}unclear\r\ndone\r\n`, exitCode: 0 }, { stdout: '', exitCode: -1 }]
    for (const answer of answers) expect(await windowsInstallMatches(exe, 'guid', async () => answer)).toBe(false)
    expect(await windowsInstallMatches(exe, 'guid', async () => ({ stdout: `${here}done\r\n`, exitCode: 0 }))).toBe(true)
    expect(windowsInstallScript('guid')).not.toMatch(/SilentlyContinue|Get-Item/)
  })

  it.runIf(process.platform === 'win32')('reads the real registry, where a denied key is not a missing one', async () => {
    const guid = `vis-test-${process.pid}-${Date.now()}`
    const key = `HKCU:\\Software\\${guid}`
    const exe = join(dir, 'App.exe')
    const run = async (script: string) => { const { exitCode } = await runPowerShell(`$ErrorActionPreference = 'Stop'; try { ${script} } catch { exit 1 }\n`); expect(exitCode).toBe(0) }
    expect((await runPowerShell(windowsInstallScript(guid))).stdout.trim()).toBe('done')
    try {
      await run(`New-Item -Path '${key}' | Out-Null; New-ItemProperty -Path '${key}' -Name InstallLocation -Value '${dir}' | Out-Null`)
      expect(await windowsInstallMatches(exe, guid)).toBe(true)
      const rule = `(New-Object Security.AccessControl.RegistryAccessRule ([Security.Principal.WindowsIdentity]::GetCurrent().User, 'QueryValues', 'Deny'))`
      await run(`$acl = Get-Acl '${key}'; $acl.AddAccessRule(${rule}); Set-Acl '${key}' $acl`)
      expect((await runPowerShell(windowsInstallScript(guid))).exitCode).toBe(3)
      expect(await windowsInstallMatches(exe, guid)).toBe(false)
    } finally { await runPowerShell(`Remove-Item -Path '${key}' -Force -Recurse\n`) }
  }, 60_000)
})

describe('The Windows helper', () => {
  const options = { dir: 'C:\\Data\\it\'s', pid: 42, exe: 'C:\\Apps\\App\\App.exe', installer: 'C:\\Data\\setup.exe', sha256: 'a'.repeat(64) }

  it('carries paths as data and opens the installer without any argument', () => {
    const script = windowsHandoffScript(options)
    expect(script).not.toContain('C:\\')
    expect(script).toMatch(/Start-Process -FilePath \$installer \}/)
    expect(script).not.toContain('--updated')
    // Registered while the app runs, waited on, permitted, and only then opened
    const order = ['$app.Handle', "'armed'", 'WaitForExit', "'authorized'", 'Get-FileHash', 'Start-Process'].map(part => script.indexOf(part))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(order[0]).toBeGreaterThan(0)
    // The last thing before it opens is another look for other copies, after the hash and not only before it
    expect(script.slice(order[4])).toMatch(/^Get-FileHash[^\n]+\n    Observe\n  \} while \(InUse\)\n\} catch [^\n]+\ntry \{ Start-Process -FilePath \$installer \}/)
    // Windows accepts 32 767 characters for one command line
    expect(windowsLaunchScript(script).length).toBeLessThan(30_000)
  })

  it('does not start with a hash that could be code', async () => {
    await expect(startWindowsHandoff({ ...options, dir, sha256: `'; calc; '` })).rejects.toThrow('identified')
  })

  // The helper is a stand-in here; what it would read after the exit is real
  describe.skipIf(process.platform === 'win32')('and its permission', () => {
    const attempt = () => join(dir, 'attempt')
    const allowed = () => { try { return !existsSync(join(attempt(), 'cancel')) && readFileSync(join(attempt(), 'step'), 'utf8').trim() === 'authorized' } catch { return false } }
    const start = () => { mkdirSync(attempt()); return startWindowsHandoff({ ...options, dir: attempt(), run: async () => { writeFileSync(join(attempt(), 'armed'), ''); return { stdout: '', exitCode: 0 } } }) }
    afterEach(() => { if (existsSync(attempt())) chmodSync(attempt(), 0o700) })

    it('goes when the cancel marker cannot be written', async () => {
      const handoff = await start()
      handoff.authorize()
      expect(allowed()).toBe(true)
      symlinkSync(join(dir, 'missing', 'file'), join(attempt(), 'cancel'))
      handoff.revoke()
      expect([allowed(), existsSync(join(attempt(), 'cancel'))]).toEqual([false, false])
    })

    it('is reported when nothing in the attempt can be changed, and goes as soon as something can', async () => {
      const handoff = await start()
      handoff.authorize()
      for (const mode of [0o500, 0o000]) {
        chmodSync(attempt(), mode)
        expect(() => handoff.revoke()).toThrow('could not be taken back')
        chmodSync(attempt(), 0o700)
        expect(allowed()).toBe(true)
      }
      handoff.revoke()
      expect(allowed()).toBe(false)
      // Nothing left to remove is a proof too
      handoff.revoke()
    })

    it('is not called ended before the helper said so', async () => {
      const handoff = await start()
      const cancelled = handoff.cancel()
      let settled = false
      const settle = () => { settled = true }
      cancelled.then(settle, settle)
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(settled).toBe(false)
      writeFileSync(join(attempt(), 'result'), 'not_authorized')
      await cancelled
    })
  })

  describe.runIf(process.platform === 'win32')('on Windows', () => {
    let app: ChildProcess
    const install = () => join(dir, 'Ünï App')
    const start = () => startWindowsHandoff({ dir: join(dir, 'attempt'), pid: app.pid!, exe: join(install(), 'App.exe'), installer: join(dir, 'setup.cmd'), sha256: createHash('sha256').update(readFileSync(join(dir, 'setup.cmd'))).digest('hex'), armTimeoutMs: 30_000 })
    beforeEach(() => {
      mkdirSync(install()); mkdirSync(join(dir, 'attempt'))
      copyFileSync(process.execPath, join(install(), 'App.exe'))
      writeFileSync(join(dir, 'setup.cmd'), `@echo opened> "%~dp0opened.txt"\r\n`)
      app = spawn(join(install(), 'App.exe'), ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
    })
    afterEach(() => { app.kill() })
    const quit = () => new Promise<void>(resolve => { app.once('exit', () => resolve()); app.kill() })

    it('opens the installer after the exit and with permission only', async () => {
      const handoff = await start()
      handoff.authorize()
      expect(handoff.result()).toBeUndefined()
      await quit()
      await expect.poll(handoff.result, { timeout: 30_000 }).toBe('handed_to_author')
      await expect.poll(() => existsSync(join(dir, 'opened.txt')), { timeout: 10_000 }).toBe(true)
    }, 90_000)

    it('waits for a second copy, and opens the installer once it is gone', async () => {
      const second = spawn(join(install(), 'App.exe'), ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
      try {
        const handoff = await start()
        handoff.authorize()
        await quit()
        await new Promise(resolve => setTimeout(resolve, 3000))
        expect([handoff.result(), existsSync(join(dir, 'opened.txt'))]).toEqual([undefined, false])
        // It ends here and not with the test: once that copy is gone the installer opens
        second.kill()
        await expect.poll(handoff.result, { timeout: 30_000 }).toBe('handed_to_author')
        await expect.poll(() => existsSync(join(dir, 'opened.txt')), { timeout: 10_000 }).toBe(true)
      } finally { second.kill() }
    }, 90_000)

    it('ends without opening anything when cancelled', async () => {
      const handoff = await start()
      handoff.authorize()
      handoff.revoke()
      await handoff.cancel()
      expect(handoff.result()).toBe('not_authorized')
      await quit()
      expect(existsSync(join(dir, 'opened.txt'))).toBe(false)
    }, 90_000)
  })
})
