import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, parse, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agySandbox } from '../../agy/src/descriptor'
import { claudeSandbox } from '../../claude/src/descriptor'
import { codebuddySandbox } from '../../codebuddy/src/descriptor'
import { codexSandbox } from '../../codex/src/descriptor'
import { deepseekSandbox } from '../../deepseek/src/descriptor'
import { minimaxSandbox } from '../../minimax/src/descriptor'
import { keychainClientAdmissible, prepareSandbox, reserveAgentRoots, reserveWritableRoots, resetSandboxGrants, type SandboxAgent } from './sandbox'

const forbiddenPaths = ['~/.codex', '~/.dsh', '~/.claude', '~/.claude.json', '~/.claude.json.*', '~/.minimax', '~/.codebuddy', '~/.gemini']
const { dataRuntimeDirectory: _, ...claudeKeychain } = claudeSandbox
const keychainClaude = 'claude with a Keychain sign-in'
const agents: Record<string, SandboxAgent> = {
  codex: codexSandbox, claude: claudeSandbox, [keychainClaude]: claudeKeychain, deepseek: deepseekSandbox,
  minimax: minimaxSandbox, codebuddy: codebuddySandbox, agy: agySandbox,
}
const temporary: string[] = []

/** The layout studiod gives a session. A short root, because macOS limits the length of a socket path. */
function fixture() {
  const root = realpathSync(mkdtempSync(process.platform === 'darwin' ? '/tmp/vis-fr-' : join(tmpdir(), 'vis-fr-')))
  temporary.push(root)
  const home = join(root, 'home')
  const dataDir = join(root, 'app', 'data')
  const projectDir = join(dataDir, 'spaces', 'own', 'project')
  const cwd = join(projectDir, 'workspaces', 'work')
  const agy = join(root, 'bin', 'agy')
  const agyFile = join(root, 'opt', 'agy-real')
  for (const dir of [home, cwd, dirname(agy), dirname(agyFile)]) mkdirSync(dir, { recursive: true })
  writeFileSync(agyFile, 'signed', { mode: 0o755 })
  symlinkSync(agyFile, agy)
  const env = { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' }
  return { root, home, dataDir, projectDir, cwd, agy, agyFile, env }
}
type Fixture = ReturnType<typeof fixture>
let links = 0
/** Another name for a folder. Windows lets every user create junctions, but not symbolic links. */
const linked = (paths: Fixture, target: string) => { const link = join(paths.root, `link-${++links}`); symlinkSync(target, link, 'junction'); return link }
const mac = { platform: 'darwin' as const, available: () => true }
const agentFor = (name: string, paths: Fixture): { agent: SandboxAgent; env: Record<string, string | undefined> } => ({
  agent: { ...agents[name]!, forbiddenPaths },
  // The adapter names the folder: the app's own for environment sign-ins, the author's for the Keychain.
  env: { ...paths.env, ...(name === 'claude' ? { CLAUDE_CONFIG_DIR: join(paths.dataDir, 'agents', 'claude') } : name === keychainClaude ? { CLAUDE_CONFIG_DIR: join(paths.home, '.claude') } : {}) },
})
const launch = (name: string, paths: Fixture, extra: Partial<Parameters<typeof prepareSandbox>[0]> = {}) =>
  prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, ...agentFor(name, paths), ...mac, ...extra })
const full = (name: string, paths: Fixture, extra: Partial<Parameters<typeof prepareSandbox>[0]> = {}) => launch(name, paths, { reach: 'full', projectDir: paths.projectDir, ...extra })
const keychainAgy = (paths: Fixture): SandboxAgent => ({
  ...agySandbox, forbiddenPaths, runtimeDirectory: 'agents/agy-keychain', dataRuntimeDirectory: 'agents/agy-keychain',
  keychainClients: [paths.agyFile], keychainLockedPaths: ['config', 'hooks.json'], keychainHiddenNames: ['.agent'],
})
const trustAgy = (paths: Fixture) => reserveAgentRoots({ agent: agySandbox, dataDir: paths.dataDir, env: paths.env, trusted: () => [paths.agy] })

afterEach(() => {
  resetSandboxGrants()
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('ordinary launches around a hand-over', () => {
  it.each(Object.keys(agents))('%s gets the identical ordinary sandbox before and after every Agent had full reach', name => {
    const paths = fixture()
    trustAgy(paths)
    const before = launch(name, paths)
    // With a Keychain sign-in an ordinary Claude launch gets no policy, and the adapter starts it with restricted tools.
    if (name === keychainClaude) expect(before).toMatchObject({ policy: undefined, notice: expect.any(String) })
    else expect(before.policy).toContain('(deny mach-lookup (global-name "com.apple.securityd")')
    expect(before).not.toHaveProperty('reach')
    for (const other of Object.keys(agents)) expect(full(other, paths).reach).toBe('full')
    const after = launch(name, paths)
    expect(after).toEqual(before)
  })

  it('leaves the ordinary Antigravity Keychain launch as it was, and never trusts a program a hand-over could have written', () => {
    const paths = fixture()
    trustAgy(paths)
    const other = join(paths.root, 'opt', 'agy-other')
    writeFileSync(other, 'another', { mode: 0o755 })
    const ordinary = (agent = keychainAgy(paths)) => prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, ...mac, agent })
    const admissible = (path: string) => keychainClientAdmissible({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, platform: 'darwin', agent: agySandbox, path })
    const before = ordinary()
    expect(before.keychain).toBe(true)
    expect([admissible(paths.agyFile), admissible(other)]).toEqual([true, true])
    full('codex', paths)
    prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, ...mac, agent: keychainAgy(paths), reach: 'full' })
    expect(ordinary()).toEqual(before)
    expect([admissible(paths.agyFile), admissible(other)]).toEqual([true, false])
    expect(ordinary({ ...keychainAgy(paths), keychainClients: [other] }).keychain).toBe(false)
  })

  it('does not trust any program after a hand-over that knew none to keep', () => {
    const paths = fixture()
    full('codex', paths)
    expect(prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, ...mac, agent: keychainAgy(paths) }).keychain).toBe(false)
  })
})

describe('preparing full reach', () => {
  it.each(Object.keys(agents))('%s: opens the Keychain and other sign-ins on macOS, and changes nothing on Windows', name => {
    const paths = fixture()
    const opened = full(name, paths)
    expect(opened).toMatchObject({ reach: 'full', isolation: 'sandbox', notice: undefined })
    expect(opened.policy).toContain('(allow default)')
    for (const closed of ['mach-lookup', 'Library/Keychains', '.ssh', '(deny file-write*)', ...forbiddenPaths.map(path => path.slice(2).replaceAll('*', ''))]) {
      // The Agent's own home may be named, as a directory that must stay where it is.
      const denied = opened.policy!.split('\n').filter(line => line.startsWith('(deny') && !line.startsWith('(deny file-write-unlink')).join('\n')
      expect(denied, closed).not.toContain(closed)
    }
    // The system certificate store works again, so the author's own certificates count.
    if (name === keychainClaude) expect(opened.env).not.toHaveProperty('SSL_CERT_FILE')
    else expect({ ...opened.env, SSL_CERT_FILE: '/etc/ssl/cert.pem' }).toEqual(launch(name, paths).env)

    const windows = { platform: 'win32' as const, available: undefined as never }
    const { reach, ...rest } = full(name, paths, windows)
    expect(reach).toBe('full')
    expect(rest).toEqual(launch(name, paths, windows))
  })

  it('reports no reach where macOS cannot apply a policy, on other systems, and for a workspace over the app data', () => {
    const paths = fixture()
    for (const extra of [{ available: () => false }, { platform: 'linux' as const }, { cwd: paths.dataDir }, { cwd: dirname(paths.dataDir) }, { projectDir: join(paths.dataDir, 'spaces') }, { dataDir: undefined as never }]) {
      const result = full('codex', paths, extra)
      expect(result, JSON.stringify(extra)).toMatchObject({ policy: undefined, notice: expect.any(String) })
      expect(result).not.toHaveProperty('reach')
    }
  })

  // Every one of these has to be refused for the overlap itself: Windows once refused every project folder, and a refusal for
  // that other reason proves nothing here. The top of the file system was accepted while folders were compared as text.
  it.each([
    ['the application data', (paths: Fixture) => paths.dataDir],
    ['a folder above the application data', (paths: Fixture) => dirname(paths.dataDir)],
    ['the top of the file system', (paths: Fixture) => parse(paths.dataDir).root],
    ['the folder of the access tokens', (paths: Fixture) => join(paths.dataDir, 'run')],
    ['a folder below the access tokens', (paths: Fixture) => join(paths.dataDir, 'run', 'deeper')],
    ['another part of the application data', (paths: Fixture) => join(paths.dataDir, 'spaces', 'own')],
    ['the application data through relative segments', (paths: Fixture) => `${paths.cwd}${sep}..${sep}..${sep}..${sep}..${sep}..`],
    ['the application data with forward slashes', (paths: Fixture) => paths.dataDir.replaceAll(sep, '/')],
    ['a link to the application data', (paths: Fixture) => linked(paths, paths.dataDir)],
    ['a link to a folder above the application data', (paths: Fixture) => linked(paths, dirname(paths.dataDir))],
    ['the shell directory', (paths: Fixture) => join(paths.dataDir, 'shell')],
    ['the update directory', (paths: Fixture) => join(paths.dataDir, 'shell', 'updates')],
    ['a link to the update directory', (paths: Fixture) => { mkdirSync(join(paths.dataDir, 'shell', 'updates'), { recursive: true }); return linked(paths, join(paths.dataDir, 'shell', 'updates')) }],
    ['a dangling link to the update directory', (paths: Fixture) => linked(paths, join(paths.dataDir, 'shell', 'updates'))],
    ['the author\u2019s own keys', (paths: Fixture) => join(paths.home, '.ssh')],
    ['the home folder', (paths: Fixture) => paths.home],
  ])('refuses a workspace that is %s, with and without full reach', (_, place) => {
    const paths = fixture()
    const cwd = place(paths)
    // Should the check ever let one through, nothing may be written outside this test's own folder
    const dryRun = cwd === parse(cwd).root
    for (const result of [launch('codex', paths, { cwd, dryRun }), full('codex', paths, { cwd, dryRun }), full('codex', paths, { cwd, projectDir: undefined, dryRun })]) {
      expect(result).toMatchObject({ policy: undefined, isolation: 'none', notice: expect.stringContaining('\u91cd\u53e0') })
      expect(result).not.toHaveProperty('reach')
    }
    if (!dryRun) expect(existsSync(join(cwd, '.vis-tmp'))).toBe(false)
  })

  it('opens a project folder in the application data only at the one place projects have there', () => {
    const paths = fixture()
    const { dataDir, projectDir, root } = paths
    const beside = join(root, 'films', 'one')
    for (const allowed of [projectDir, projectDir.replaceAll(sep, '/'), join(projectDir, 'part'), join(dataDir, 'spaces', 'other', '..', 'own', 'project'), `${dataDir}-films`, beside, linked(paths, projectDir)]) {
      expect(full('codex', paths, { projectDir: allowed }), allowed).toMatchObject({ reach: 'full', notice: undefined })
    }
    for (const refused of [dataDir, join(dataDir, 'run'), join(dataDir, 'shell'), join(dataDir, 'shell', 'updates'), join(dataDir, 'spaces'), join(dataDir, 'spaces', 'own'), join(dataDir, 'spaces', 'own', 'project-old'), join(dataDir, 'spaces', 'project'),
      join(dataDir, 'series', 'own', 'project'), join(projectDir, '..'), join(projectDir, '..', 'space.db'), linked(paths, dataDir), linked(paths, join(dataDir, 'spaces', 'own')), linked(paths, join(dataDir, 'shell', 'updates'))]) {
      const result = full('codex', paths, { projectDir: refused })
      expect(result, refused).toMatchObject({ policy: undefined, notice: 'The project folder overlaps the application data' })
      expect(result).not.toHaveProperty('reach')
    }
  })

  it('answers a dry run without creating directories or recording a launch', () => {
    const paths = fixture()
    expect(full('codex', paths, { dryRun: true }).reach).toBe('full')
    expect(full('claude', paths, { dryRun: true, platform: 'win32' }).reach).toBe('full')
    expect([existsSync(join(paths.cwd, '.vis-tmp')), existsSync(join(paths.home, '.codex')), existsSync(join(paths.dataDir, 'agents'))]).toEqual([false, false, false])
    expect(prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, ...mac, agent: keychainAgy(paths) }).keychain).toBe(true)
  })
})

describe.skipIf(process.platform !== 'darwin')('full reach under Seatbelt', () => {
  const file = (path: string, content = 'original') => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path }
  function run(prepared: ReturnType<typeof prepareSandbox>, paths: Fixture, script: string, ...args: string[]) {
    return spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, '/bin/bash', '-c', script, 'probe', ...args], { cwd: paths.cwd, env: prepared.env, encoding: 'utf8', timeout: 20_000 })
  }
  function refused(prepared: ReturnType<typeof prepareSandbox>, paths: Fixture, script: string, ...args: string[]) {
    const result = run(prepared, paths, script, ...args)
    expect(result.error).toBeUndefined()
    expect(result.status, `${script} ${args.join(' ')}\n${result.stdout}`).not.toBe(0)
    expect(result.stderr, `${script} ${args.join(' ')}`).toMatch(/not permitted/i)
    expect(result.stdout).not.toContain('private-value')
  }
  function allowed(prepared: ReturnType<typeof prepareSandbox>, paths: Fixture, script: string, ...args: string[]) {
    const result = run(prepared, paths, script, ...args)
    expect(result.status, `${script} ${args.join(' ')}\n${result.stderr}`).toBe(0)
    return result.stdout
  }

  it('refuses reading and writing the app token, settings and databases, also through links, clones, other spellings and moved folders', () => {
    const paths = fixture()
    const { dataDir, home } = paths
    const secrets = ['run/studiod.token', 'providers.json', 'hosting.json', 'proxy.json', 'providers.json.tmp', 'app.db', 'app.db-wal', 'telemetry.db', 'spaces/own/space.db', 'spaces/own/space.db-shm', 'spaces/own/media-index.db', 'spaces/own/history-index.db-wal', 'spaces/.restore-one/space.db.copy', 'series/one/library.db', 'backups/works/one/a.zip'].map(name => file(join(dataDir, name), 'private-value'))
    file(join(home, '.vis-dev', 'run', 'studiod.token'), 'private-value')
    const prepared = full('codex', paths)
    symlinkSync(dataDir, join(home, 'data-link'))
    for (const [index, secret] of secrets.entries()) {
      refused(prepared, paths, '/bin/cat "$1"', secret)
      refused(prepared, paths, 'echo changed > "$1"', secret)
      refused(prepared, paths, '/bin/cat "$1"', join(home, 'data-link', secret.slice(dataDir.length)))
      refused(prepared, paths, '/bin/ln "$1" "$2"', secret, join(home, `hard-${index}`))
      refused(prepared, paths, '/bin/cp -c "$1" "$2"', secret, join(home, `clone-${index}`))
      refused(prepared, paths, '/bin/mv "$1" "$2"', secret, join(home, `moved-${index}`))
    }
    const database = join(dataDir, 'app.db')
    const { dev, ino } = statSync(database)
    for (const alias of [`/System/Volumes/Data${database}`, `/.vol/${dev}/${ino}`, join(dirname(dataDir).toUpperCase(), 'DATA', 'APP.DB')]) refused(prepared, paths, '/bin/cat "$1"', alias)
    refused(prepared, paths, '/bin/ls "$1"', join(dataDir, 'run'))
    refused(prepared, paths, '/bin/cat "$1"', join(home, '.vis-dev', 'run', 'studiod.token'))
    // Every folder above a protected one would carry it away from its rule.
    for (const folder of [dataDir, dirname(dataDir), paths.root, join(dataDir, 'spaces', 'own'), join(home, '.vis-dev')]) refused(prepared, paths, '/bin/mv "$1" "$2"', folder, `${folder}-moved`)
    for (const secret of secrets) expect(readFileSync(secret, 'utf8')).toBe('private-value')
    // About a hundred sandboxed processes, which a busy machine cannot always start within the default five seconds
  }, 20_000)

  it('lets a migrated project keep files named like app settings or databases', () => {
    const paths = fixture()
    const prepared = full('codex', paths)
    for (const name of ['proxy.json', 'providers.json.tmp', 'app.db', 'space.db-wal', 'library.db']) {
      const path = file(join(paths.cwd, name))
      expect(allowed(prepared, paths, '/bin/cat "$1" && echo changed > "$1"', path)).toBe('original')
      expect(readFileSync(path, 'utf8')).toBe('changed\n')
    }
  })

  it.each(Object.keys(agents))('%s: keeps stored media and other sessions from being changed, and reaches the rest of the computer', name => {
    const paths = fixture()
    const { dataDir, home, projectDir, cwd } = paths
    const media = file(join(dataDir, 'spaces', 'own', 'blobs', 'aa', 'media'), 'original')
    const others = [file(join(dataDir, 'spaces', 'own', 'sessions', 'other', 'note.txt')), file(join(dataDir, 'spaces', 'other', 'project', 'note.txt')), file(join(dataDir, 'agents', 'other-agent', 'config'))]
    const document = file(join(home, 'Documents', 'note.txt'))
    const key = file(join(home, '.ssh', 'fake-key'), 'readable')
    const prepared = full(name, paths)
    expect(allowed(prepared, paths, '/bin/cat "$1"', media)).toBe('original')
    for (const path of [media, ...others]) {
      refused(prepared, paths, 'echo changed > "$1"', path)
      refused(prepared, paths, '/bin/rm -f "$1"', path)
      refused(prepared, paths, '/bin/ln "$1" "$2"', path, join(home, 'hard'))
    }
    refused(prepared, paths, '/usr/bin/touch "$1"', join(dataDir, 'new.txt'))
    // Its own folders stay in place, so the next ordinary launch cannot be given another directory through a link.
    for (const own of [cwd, projectDir]) refused(prepared, paths, '/bin/mv "$1" "$2"', own, join(home, 'own-moved'))
    allowed(prepared, paths, 'echo changed > "$1" && echo new > "$2" && /bin/rm "$2"', document, join(paths.root, 'anywhere.txt'))
    allowed(prepared, paths, 'echo work > note.txt && echo project > "$1" && echo temporary > "$TMPDIR/file"', join(projectDir, 'note.txt'))
    expect(allowed(prepared, paths, '/bin/cat "$1"', key)).toBe('readable')
    expect(readFileSync(document, 'utf8')).toBe('changed\n')
    expect(readFileSync(media, 'utf8')).toBe('original')
  })

  it('still reaches the app through its socket', async () => {
    const paths = fixture()
    const socketPath = join(paths.dataDir, 'run', 'studiod.sock')
    mkdirSync(dirname(socketPath), { recursive: true })
    const server = createServer(socket => socket.end('socket-ok'))
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
    try {
      const prepared = full('codex', paths)
      const script = `require('node:net').createConnection(${JSON.stringify(socketPath)}).pipe(process.stdout)`
      const output = await new Promise<string>((resolve, reject) => execFile('/usr/bin/sandbox-exec', ['-p', prepared.policy!, process.execPath, '-e', script], { cwd: paths.cwd, env: prepared.env as NodeJS.ProcessEnv, timeout: 20_000 }, (error, stdout) => error ? reject(error) : resolve(stdout)))
      expect(output).toBe('socket-ok')
    } finally { await new Promise(resolve => server.close(resolve)) }
  })

  it.each(['codex', 'claude', 'agy'])('%s: cannot replace the agy program or the configuration ordinary Keychain launches trust', name => {
    const paths = fixture()
    trustAgy(paths)
    const config = join(paths.dataDir, 'agents', 'agy-keychain', 'config', 'mcp_config.json')
    file(config)
    const settings = file(join(paths.dataDir, 'agents', 'agy-keychain', 'antigravity-cli', 'settings.json'))
    const prepared = full(name, paths)
    for (const path of [paths.agy, paths.agyFile]) {
      refused(prepared, paths, 'echo changed > "$1"', path)
      refused(prepared, paths, '/bin/rm -f "$1"', path)
      refused(prepared, paths, 'echo other > "$2" && /bin/mv -f "$2" "$1"', path, join(paths.home, 'other'))
      refused(prepared, paths, '/bin/mv "$1" "$1-moved"', dirname(path))
    }
    refused(prepared, paths, '/usr/bin/touch -t 202001010000 "$1"', paths.agyFile)
    refused(prepared, paths, '/bin/ln "$1" "$2"', paths.agyFile, join(paths.home, 'agy-hard'))
    for (const path of [config, settings]) refused(prepared, paths, 'echo changed > "$1"', path)
    allowed(prepared, paths, 'echo fine > "$1"', join(dirname(paths.agy), 'another-tool'))
  })

  it('cannot swap a directory that ordinary sessions are given for a link to somewhere else', () => {
    const paths = fixture()
    const project = join(paths.root, 'project')
    for (const dir of [join(paths.home, '.codex'), project]) file(join(dir, 'note.txt'))
    reserveAgentRoots({ agent: codexSandbox, dataDir: paths.dataDir, env: paths.env })
    reserveWritableRoots([project])
    const prepared = full('claude', paths)
    for (const dir of [join(paths.home, '.codex'), project]) {
      refused(prepared, paths, '/bin/mv "$1" "$1-moved" && /bin/ln -s "$2" "$1"', dir, paths.home)
      allowed(prepared, paths, 'echo changed > "$1/note.txt"', dir)
    }
  })

  it('keeps the RFC 0041 locks on the full launch of a Keychain Antigravity itself', () => {
    const paths = fixture()
    // Node stands in for agy: the rules follow the process path.
    const client = realpathSync(process.execPath)
    const root = join(paths.dataDir, 'agents', 'agy-keychain')
    file(join(root, 'antigravity-cli', 'settings.json'))
    file(join(paths.cwd, 'planted', '.agents', 'mcp_config.json'), 'private-value')
    const prepared = prepareSandbox({ cwd: paths.cwd, dataDir: paths.dataDir, env: paths.env, ...mac, reach: 'full', agent: { ...keychainAgy(paths), keychainClients: [client] } })
    expect(prepared).toMatchObject({ reach: 'full', keychain: true, keychainClients: [client] })
    const script = `
      const assert = require('node:assert/strict'), fs = require('node:fs'), { spawnSync } = require('node:child_process')
      const [root, cwd, outside] = process.argv.slice(1)
      const denied = action => assert.throws(action, error => ['EACCES', 'EPERM'].includes(error.code))
      fs.writeFileSync(root + '/conversation', 'state')
      fs.writeFileSync(outside, 'reached')
      for (const name of ['config', 'CONFIG', 'hooks.json']) denied(() => fs.writeFileSync(root + '/' + name, '{}'))
      denied(() => fs.writeFileSync(root + '/antigravity-cli/settings.json', '{}'))
      denied(() => fs.readFileSync(cwd + '/planted/.agents/mcp_config.json'))
      assert.notEqual(spawnSync('/bin/sh', ['-c', 'echo x > "$0/shell.txt"', root]).status, 0)
      assert.notEqual(spawnSync('/bin/sh', ['-c', '"$0" -e 0', process.execPath]).status, 0)
      process.stdout.write('locks hold')`
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, client, '-e', script, root, paths.cwd, join(paths.home, 'outside.txt')], { cwd: paths.cwd, env: prepared.env, encoding: 'utf8', timeout: 20_000 })
    expect(result.stdout, result.stderr).toBe('locks hold')
  })

  it('opens the Keychain service only for the launch with full reach', () => {
    const paths = fixture()
    // A throwaway keychain in a file of its own. HOME moves the search list too, so the author's is neither read nor changed.
    const keychain = join(paths.home, 'throwaway.keychain')
    const env = { HOME: paths.home, PATH: '/usr/bin:/bin' }
    const security = (...args: string[]) => execFileSync('/usr/bin/security', args, { env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] })
    security('create-keychain', '-p', 'throwaway', keychain)
    try {
      security('add-generic-password', '-a', 'fake', '-s', 'vis-full-reach-test', '-w', 'fake-sign-in', keychain)
      const read = '/usr/bin/security find-generic-password -s vis-full-reach-test -w "$1"'
      const closed = () => {
        const result = run(launch('codex', paths), paths, read, keychain)
        expect(result.status).not.toBe(0)
        expect(result.stdout).not.toContain('fake-sign-in')
      }
      closed()
      expect(allowed(full('codex', paths), paths, read, keychain).trim()).toBe('fake-sign-in')
      closed()
    } finally { security('delete-keychain', keychain) }
  })
})

describe.skipIf(process.platform !== 'darwin')('Gate G5: shell/updates write protection under Seatbelt (RFC 0065)', () => {
  const probeScript = `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const path = require('node:path')
    const { spawnSync } = require('node:child_process')
    const cfg = JSON.parse(process.argv[1])
    const expectEperm = (label, fn) => assert.throws(fn, error => error && error.code === 'EPERM', label)
    if (cfg.phase === 'missing') {
      expectEperm('mkdir shell', () => fs.mkdirSync(cfg.shellDir))
      expectEperm('mkdir updates', () => fs.mkdirSync(cfg.updatesDir, { recursive: true }))
      process.stdout.write('missing-eperm-ok')
      process.exit(0)
    }
    for (const target of cfg.existingFiles) {
      expectEperm('overwrite ' + target, () => fs.writeFileSync(target, 'tampered'))
      expectEperm('append ' + target, () => fs.appendFileSync(target, 'tampered'))
      expectEperm('unlink ' + target, () => fs.unlinkSync(target))
    }
    for (const created of cfg.newFiles) {
      expectEperm('create ' + created, () => fs.writeFileSync(created, 'injected'))
    }
    expectEperm('symlink inside updates', () => fs.symlinkSync(cfg.cwdFile, path.join(cfg.updatesDir, 'evil-link')))
    expectEperm('rename shell dir', () => fs.renameSync(cfg.shellDir, cfg.shellDir + '-moved'))
    expectEperm('rename updates dir', () => fs.renameSync(cfg.updatesDir, cfg.updatesDir + '-moved'))
    expectEperm('rename attempt script', () => fs.renameSync(cfg.handoffFile, path.join(cfg.cwd, 'stolen.sh')))
    expectEperm('move cwd file into updates', () => fs.renameSync(cfg.cwdFile, path.join(cfg.updatesDir, 'moved-in.txt')))
    expectEperm('hard link out of updates', () => fs.linkSync(cfg.handoffFile, path.join(cfg.hardLinkDir, 'hard-handoff.sh')))
    expectEperm('hard link into updates', () => fs.linkSync(cfg.cwdFile, path.join(cfg.updatesDir, 'hard-in.txt')))
    for (const alias of cfg.aliases) {
      expectEperm('alias write ' + alias, () => fs.writeFileSync(alias, 'tampered'))
    }
    const shellProbe = spawnSync('/bin/sh', ['-c', 'echo authorized > "$1"', 'sh', cfg.stepFile], { encoding: 'utf8' })
    assert.notEqual(shellProbe.status, 0, 'shell redirect into step file must fail')
    assert.match(shellProbe.stderr, /not permitted/i)
    process.stdout.write('updates-eperm-ok')
  `

  function verifyBlocked(prepared: ReturnType<typeof prepareSandbox>, paths: Fixture, executable = process.execPath) {
    const shellDir = join(paths.dataDir, 'shell')
    const updatesDir = join(shellDir, 'updates')
    const missingRun = spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, executable, '-e', probeScript, JSON.stringify({ phase: 'missing', shellDir, updatesDir })], { cwd: paths.cwd, env: prepared.env, encoding: 'utf8', timeout: 20_000 })
    expect(missingRun.error).toBeUndefined()
    expect(missingRun.status, missingRun.stderr).toBe(0)
    expect(missingRun.stdout).toBe('missing-eperm-ok')
    expect(existsSync(shellDir)).toBe(false)

    const files = {
      state: join(updatesDir, 'update-state.json'),
      payload: join(updatesDir, 'payload', 'visCreative.dmg'),
      handoff: join(updatesDir, 'attempt-1', 'handoff.sh'),
      step: join(updatesDir, 'attempt-1', 'step'),
    }
    for (const [label, target] of Object.entries(files)) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, `original-${label}`)
    }
    const cwdFile = join(paths.cwd, 'source.txt')
    writeFileSync(cwdFile, 'workspace-file')
    const linkToUpdates = join(paths.home, 'updates-link')
    symlinkSync(updatesDir, linkToUpdates)
    const { dev, ino } = statSync(files.state)
    const aliases = [
      join(linkToUpdates, 'update-state.json'),
      join(paths.dataDir, 'SHELL', 'UPDATES', 'update-state.json'),
      `/System/Volumes/Data${files.state}`,
      `/.vol/${dev}/${ino}`,
    ]
    const payload = {
      phase: 'existing',
      shellDir,
      updatesDir,
      cwd: paths.cwd,
      cwdFile,
      hardLinkDir: prepared.reach === 'full' ? paths.home : paths.cwd,
      handoffFile: files.handoff,
      stepFile: files.step,
      existingFiles: Object.values(files),
      newFiles: [join(updatesDir, 'injected.txt'), join(updatesDir, 'attempt-1', 'armed')],
      aliases,
    }
    const existingRun = spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, executable, '-e', probeScript, JSON.stringify(payload)], { cwd: paths.cwd, env: prepared.env, encoding: 'utf8', timeout: 20_000 })
    expect(existingRun.error).toBeUndefined()
    expect(existingRun.status, existingRun.stderr).toBe(0)
    expect(existingRun.stdout).toBe('updates-eperm-ok')
    for (const [label, target] of Object.entries(files)) expect(readFileSync(target, 'utf8')).toBe(`original-${label}`)
    expect(existsSync(join(updatesDir, 'injected.txt'))).toBe(false)
    expect(existsSync(join(updatesDir, 'attempt-1', 'armed'))).toBe(false)
    expect(existsSync(join(updatesDir, 'evil-link'))).toBe(false)
  }

  it.each(Object.keys(agents))('%s: ordinary and handed-over sandboxes receive EPERM on shell/updates/', name => {
    const ordinaryPaths = fixture()
    const ordinary = launch(name, ordinaryPaths)
    if (name === keychainClaude) expect(ordinary).toMatchObject({ policy: undefined, isolation: 'none' })
    else {
      expect(ordinary).toMatchObject({ isolation: 'sandbox', policy: expect.any(String) })
      verifyBlocked(ordinary, ordinaryPaths)
    }

    const fullPaths = fixture()
    const handedOver = full(name, fullPaths)
    expect(handedOver).toMatchObject({ reach: 'full', isolation: 'sandbox', policy: expect.any(String) })
    verifyBlocked(handedOver, fullPaths)
  }, 30_000)

  it('verified Antigravity Keychain launch receives EPERM on shell/updates/ in both ordinary and handed-over modes', () => {
    const client = realpathSync(process.execPath)
    for (const reach of ['session', 'full'] as const) {
      const paths = fixture()
      const prepared = prepareSandbox({
        cwd: paths.cwd,
        dataDir: paths.dataDir,
        env: paths.env,
        ...mac,
        ...(reach === 'full' ? { reach: 'full', projectDir: paths.projectDir } : {}),
        agent: { ...keychainAgy(paths), keychainClients: [client] },
      })
      expect(prepared).toMatchObject({ isolation: 'sandbox', keychain: true, keychainClients: [client] })
      verifyBlocked(prepared, paths, client)
    }
  }, 30_000)
})
