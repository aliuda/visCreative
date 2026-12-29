import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSandboxPolicy as buildPolicy, keychainClientAdmissible, prepareSandbox as prepare, reserveAgentRoots, reserveWritableRoots, resetSandboxGrants, type SandboxAgent } from './sandbox'
import { codexDescriptor } from '../../codex/src/descriptor'
import { deepseekDescriptor } from '../../deepseek/src/descriptor'
import { claudeDescriptor } from '../../claude/src/descriptor'
import { minimaxDescriptor, minimaxSandbox } from '../../minimax/src/descriptor'
import { codebuddyDescriptor, codebuddySandbox } from '../../codebuddy/src/descriptor'

const forbiddenPaths = [codexDescriptor, deepseekDescriptor, claudeDescriptor].flatMap(agent => [...agent.forbiddenPaths])
const prepareSandbox: typeof prepare = options => prepare({ ...options, agent: { ...(options.agent ?? codexSandbox), forbiddenPaths } })
const buildSandboxPolicy: typeof buildPolicy = (cwd, data, home, runtimeHome, agent = codexSandbox) => buildPolicy(cwd, data, home, runtimeHome, { ...agent, forbiddenPaths })

import { codexSandbox } from '../../codex/src/descriptor'
import { deepseekSandbox } from '../../deepseek/src/descriptor'
import { claudeSandbox } from '../../claude/src/descriptor'
import { agySandbox } from '../../agy/src/descriptor'

const sandboxAgent = (kind: string) => kind === 'codex' ? codexSandbox : deepseekSandbox

const temporary: string[] = []
const execute = promisify(execFile)

function fixture() {
  // Canonical root: macOS tmpdir() is under /var, a symlink to /private/var, and the sandbox resolves real paths
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vis-sandbox-')))
  temporary.push(root)
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const cwd = join(dataDir, 'spaces', 'own', 'sessions', 'work')
  const codexHome = join(root, 'codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  return { root, home, dataDir, cwd, codexHome }
}

afterEach(() => {
  resetSandboxGrants()
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Codex sandbox policy', () => {
  it.each(['codex', 'deepseek'] as const)('%s preserves the complete pre-registry sandbox policy', agent => {
    const paths = fixture()
    const own = join(paths.home, agent === 'codex' ? '.codex' : '.dsh')
    const protectedRuntime = agent === 'codex' ? '.dsh' : '.codex'
    const normalized = buildSandboxPolicy(paths.cwd, paths.dataDir, paths.home, own, sandboxAgent(agent))
      .replaceAll(JSON.stringify(paths.root).slice(1, -1), '<root>')
      .replaceAll('\\\\', '/')
      .replace(/"[A-Za-z]:\/Library/g, '"/Library')
    expect(normalized).toBe([
      '(version 1)',
      '(allow default)',
      '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))',
      `(deny file-read* (subpath "<root>/data/run") (subpath "<root>/data/providers.json") (subpath "<root>/home/.vis-dev/run") (subpath "<root>/home/.ssh") (subpath "<root>/home/${protectedRuntime}") (subpath "<root>/home/.claude") (subpath "<root>/home/.claude.json") (subpath "<root>/home/Library/Keychains") (subpath "/Library/Keychains") (require-all (subpath "<root>/data") (regex #"/(app|telemetry)[.]db[^/]*$")) (require-all (subpath "<root>/data/spaces") (regex #"/space[.]db[^/]*$")) (require-all (subpath "<root>/home") (regex #"/[.]claude[.]json[.][^/]*$")))`,
      '(deny file-write*)',
      `(allow file-write* (subpath "<root>/data/spaces/own/sessions/work") (subpath "<root>/home/${agent === 'codex' ? '.codex' : '.dsh'}") (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`,
    ].join('\n'))
  })

  it.each(['codex', 'deepseek'] as const)('%s denies Claude runtime files and backups without denying its own home', agent => {
    const paths = fixture()
    const own = join(paths.home, agent === 'codex' ? '.codex' : '.dsh')
    const policy = buildSandboxPolicy(paths.cwd, paths.dataDir, paths.home, own, sandboxAgent(agent))
    const denied = policy.split('\n').find(line => line.startsWith('(deny file-read*'))!
    for (const name of ['.claude', '.claude.json', agent === 'codex' ? '.dsh' : '.codex']) {
      expect(denied).toContain(`(subpath ${JSON.stringify(join(paths.home, name))})`)
    }
    expect(denied).not.toContain(`(subpath ${JSON.stringify(own)})`)
    // Seatbelt regexes match macOS paths; probe with '/' so the check also runs on Windows.
    const patterns = [...denied.matchAll(/\(regex #("(?:\\.|[^"])*")\)/g)].map(match => new RegExp(JSON.parse(match[1]!)))
    for (const name of ['.claude.json.backup', '.claude.json.2026-11-03']) {
      expect(patterns.some(pattern => pattern.test(`${paths.home}/${name}`))).toBe(true)
    }
    expect(patterns.some(pattern => pattern.test(`${paths.home}/.claude.jsonx`))).toBe(false)
  })

  it.each(['codex', 'deepseek'] as const)('%s rejects workspaces overlapping Claude files and backup paths', agent => {
    const paths = fixture()
    const own = join(paths.home, agent === 'codex' ? '.codex' : '.dsh')
    const base = { dataDir: paths.dataDir, agent: sandboxAgent(agent), platform: 'darwin' as const, available: () => true }
    for (const name of ['.claude', '.claude.json', '.claude.json.backup']) {
      const protectedPath = join(paths.home, name)
      for (const cwd of [protectedPath, join(protectedPath, 'child')]) {
        const result = prepareSandbox({ ...base, cwd, env: { HOME: paths.home, CODEX_HOME: own } })
        expect(result.policy, cwd).toBeUndefined()
        expect(result.notice, cwd).toBeTruthy()
      }
      if (agent === 'codex') {
        expect(prepareSandbox({ ...base, cwd: paths.cwd, env: { HOME: paths.home, CODEX_HOME: protectedPath } }).policy).toBeUndefined()
      }
    }
    // Existing credential aliases must protect their canonical target too.
    const target = join(paths.root, 'claude-backup-target')
    mkdirSync(target)
    symlinkSync(target, join(paths.home, '.claude.json.alias'), 'junction')
    expect(prepareSandbox({ ...base, cwd: target, env: { HOME: paths.home, CODEX_HOME: own } }).policy).toBeUndefined()
    const denied = buildSandboxPolicy(paths.cwd, paths.dataDir, paths.home, own, sandboxAgent(agent)).split('\n').find(line => line.startsWith('(deny file-read*'))!
    expect(denied).toContain(`(subpath ${JSON.stringify(target)})`)
  })

  it('Windows: do not fall back to read-only; preserve system environment while filtering service keys and tokens', () => {
    const paths = fixture()
    const essentials = { USERPROFILE: paths.home, APPDATA: paths.home, LOCALAPPDATA: paths.home, SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.EXE;.CMD', TEMP: paths.root, TMP: paths.root }
    const result = prepareSandbox({ cwd: paths.cwd, platform: 'win32', env: { ...essentials, Path: paths.root, ARK_API_KEY: 'fake', VIS_AGENT_TOKEN: 'fake', VIS_TOKEN: 'fake' } })
    expect(result).toMatchObject({ isolation: 'none', policy: undefined, notice: undefined })
    expect(result.env).toEqual({ ...essentials, PATH: paths.root, CODEX_HOME: join(paths.home, '.codex') })
    expect(existsSync(join(paths.cwd, '.vis-tmp'))).toBe(false)
  })
  it('canonicalizes symlinks and missing descendants, and quotes protected paths', () => {
    const paths = fixture()
    const alias = join(paths.root, 'alias')
    symlinkSync(paths.root, alias, 'junction')
    const dataDir = join(alias, 'data "quoted"')
    const codexHome = join(alias, 'missing', 'codex')
    const policy = buildSandboxPolicy(join(alias, 'data/spaces/own/sessions/work'), dataDir, join(alias, 'home'), codexHome)
    const canonicalRoot = realpathSync(paths.root)
    expect(policy).toContain(`(subpath ${JSON.stringify(realpathSync(paths.cwd))})`)
    expect(policy).toContain(`(subpath ${JSON.stringify(join(canonicalRoot, 'missing', 'codex'))})`)
    expect(policy).toContain(`(subpath ${JSON.stringify(join(canonicalRoot, 'data "quoted"', 'run'))})`)
    expect(policy).not.toContain(alias)
    expect(policy).toContain('(deny file-write*)')
    expect(policy).toContain('(global-name "com.apple.securityd")')
    expect(policy).toContain('(global-name "com.apple.SecurityServer")')
    expect(policy).toContain(`(require-all (subpath ${JSON.stringify(join(canonicalRoot, 'data "quoted"'))}) (regex`)
    const databasePattern = policy.match(/\(regex #("(?:\\.|[^"])*")\)/)?.[1]
    expect(databasePattern).toBeDefined()
    const database = new RegExp(JSON.parse(databasePattern!))
    // Seatbelt runs only on macOS; policy path separators always use POSIX format.
    const databasePath = join(canonicalRoot, 'data "quoted"', 'app.db').replaceAll('\\', '/')
    for (const suffix of ['', '-wal', '-shm', '-journal']) expect(database.test(`${databasePath}${suffix}`)).toBe(true)
    expect(database.test(databasePath.replace('app.db', 'appXdb'))).toBe(false)
  })

  it('keeps only the environment whitelist and supplies isolated runtime paths', () => {
    const paths = fixture()
    const allowed = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: paths.home, USER: 'sandbox-test', LOGNAME: 'sandbox-test',
      SHELL: '/bin/sh', LANG: 'en_US.UTF-8', LC_ALL: 'C', LC_CTYPE: 'UTF-8', TERM: 'xterm',
      // Codex declares the proxy variables; its adapter then drops values that carry a login.
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    }
    const result = prepareSandbox({ ...paths, platform: 'darwin', available: () => true, env: {
      ...allowed, CODEX_HOME: paths.codexHome, VIS_AGENT_TOKEN: 'secret', OPENAI_API_KEY: 'secret',
      ARK_API_KEY: 'secret', NODE_OPTIONS: '--require=secret',
      ENV_SENTINEL: 'secret', TMPDIR: '/untrusted', TMPPREFIX: '/untrusted', SSL_CERT_FILE: '/untrusted',
    } })
    expect(result.notice).toBeUndefined()
    expect(result.policy).toBeDefined()
    expect(result.env).toEqual({
      ...allowed, CODEX_HOME: realpathSync(paths.codexHome), TMPDIR: realpathSync(join(paths.cwd, '.vis-tmp')), TMPPREFIX: join(realpathSync(join(paths.cwd, '.vis-tmp')), 'zsh'),
      SSL_CERT_FILE: '/etc/ssl/cert.pem',
    })
  })

  it('DSH only passes its own credential reference and public CA, never the full parent environment', () => {
    const paths = fixture()
    const result = prepareSandbox({ ...paths, agent: sandboxAgent('deepseek'), platform: 'darwin', available: () => true, env: {
      HOME: paths.home, DEEPSEEK_API_KEY: 'fake-dsh-key', VIS_AGENT_TOKEN: 'secret', ARK_API_KEY: 'secret',
      CODEX_HOME: '/untrusted', DSH_HOME: '/untrusted', NODE_OPTIONS: '--require=secret',
    } })
    expect(result.policy).toBeDefined()
    expect(result.env).toEqual({ HOME: paths.home, DEEPSEEK_API_KEY: 'fake-dsh-key', TMPDIR: realpathSync(join(paths.cwd, '.vis-tmp')), TMPPREFIX: join(realpathSync(join(paths.cwd, '.vis-tmp')), 'zsh'), SSL_CERT_FILE: '/etc/ssl/cert.pem' })
    expect(result.policy).toContain(`(subpath ${JSON.stringify(realpathSync(join(paths.home, '.dsh')))})`)
    expect(result.policy).not.toContain('/untrusted')
    expect(result.policy).not.toContain('.npm')
  })

  it.each(['no data directory', 'non-macOS', 'missing sandbox-exec', 'missing PEM certificate'] as const)('fails closed with %s', reason => {
    const paths = fixture()
    const result = prepareSandbox({
      cwd: paths.cwd,
      ...(reason === 'no data directory' ? {} : { dataDir: paths.dataDir }),
      platform: reason === 'non-macOS' ? 'linux' : 'darwin',
      env: { HOME: paths.home, CODEX_HOME: paths.codexHome, ENV_SENTINEL: 'secret' },
      available: path => !((reason === 'missing sandbox-exec' && path === '/usr/bin/sandbox-exec') || (reason === 'missing PEM certificate' && path === '/etc/ssl/cert.pem')),
    })
    expect(result.policy).toBeUndefined()
    expect(result.notice).toBeTruthy()
    expect(result.env.ENV_SENTINEL).toBeUndefined()
    expect(result.env.SSL_CERT_FILE).toBeUndefined()
    expect(result.env.TMPDIR).toBeUndefined()
    expect(result.env.TMPPREFIX).toBeUndefined()
    expect(existsSync(paths.codexHome)).toBe(false)
    expect(existsSync(join(paths.cwd, '.vis-tmp'))).toBe(false)
  })

  it('keeps only legacy session, migrated project and private probe workspaces inside application data writable', () => {
    const paths = fixture()
    const sandboxFor = (cwd: string) => {
      mkdirSync(cwd, { recursive: true })
      return prepareSandbox({ cwd, dataDir: paths.dataDir, platform: 'darwin', available: () => true, env: { HOME: paths.home, CODEX_HOME: paths.codexHome } })
    }
    for (const cwd of [paths.cwd, join(paths.dataDir, 'spaces', 'own', 'project', 'workspaces', 'one'), join(paths.dataDir, 'spaces', 'own', 'probes', 'agy', 'model-options-1')]) {
      expect(sandboxFor(cwd).policy).toBeDefined()
    }
    // A probe needs its own directory; the shared probe root and the old agents/<kind>-probes layout stay outside the sandbox.
    for (const cwd of [join(paths.dataDir, 'spaces', 'own', 'probes', 'agy'), join(paths.dataDir, 'spaces', 'own', 'agents', 'agy-probes', 'model-options-1')]) {
      expect(sandboxFor(cwd)).toMatchObject({ policy: undefined, isolation: 'none', notice: expect.any(String) })
    }
  })

  it.runIf(process.platform === 'darwin')('names paths by their stored spelling, not a case alias Seatbelt would miss', () => {
    const paths = fixture()
    const alias = join(dirname(paths.cwd), basename(paths.cwd).toUpperCase())
    const result = prepareSandbox({ cwd: alias, dataDir: paths.dataDir.toUpperCase(), platform: 'darwin', available: () => true, env: { HOME: paths.home, CODEX_HOME: paths.codexHome } })
    expect(result.policy).toContain(`(subpath ${JSON.stringify(paths.cwd)})`)
    expect(result.policy).not.toContain(basename(paths.cwd).toUpperCase())
    expect(result.policy).toContain(`(subpath ${JSON.stringify(join(paths.dataDir, 'run'))})`)
  })

  it('rejects working-directory and CODEX_HOME overlaps through symlinks', () => {
    const paths = fixture()
    const alias = join(paths.root, 'alias')
    symlinkSync(paths.root, alias, 'junction')
    const restricted = [join(alias, 'data', 'run'), join(alias, 'home', '.vis-dev', 'run'), join(alias, 'home', '.ssh'), join(alias, 'home', 'Library', 'Keychains')]
    const base = { dataDir: paths.dataDir, platform: 'darwin' as const, available: () => true }
    for (const directory of [paths.root, paths.home, paths.dataDir, join(paths.dataDir, 'spaces'), join(paths.dataDir, 'spaces', 'own'), join(paths.dataDir, 'spaces', 'own', 'agents'), join(paths.dataDir, 'spaces', 'own', 'blobs'), ...restricted, ...restricted.map(path => join(path, 'child'))]) {
      const result = prepareSandbox({ ...base, cwd: directory, env: { HOME: paths.home, CODEX_HOME: paths.codexHome } })
      expect(result.policy, `cwd ${directory}`).toBeUndefined()
      expect(result.notice, `cwd ${directory}`).toBeTruthy()
    }
    for (const directory of [paths.root, paths.home, paths.dataDir, join(paths.dataDir, 'spaces', 'other'), ...restricted, ...restricted.map(path => join(path, 'child'))]) {
      const result = prepareSandbox({ ...base, cwd: paths.cwd, env: { HOME: paths.home, CODEX_HOME: directory } })
      expect(result.policy, `CODEX_HOME ${directory}`).toBeUndefined()
      expect(result.notice, `CODEX_HOME ${directory}`).toBeTruthy()
    }
    expect(existsSync(paths.codexHome)).toBe(false)
    expect(existsSync(join(paths.cwd, '.vis-tmp'))).toBe(false)
  })
})

describe.skipIf(process.platform !== 'darwin')('macOS sandbox enforcement', () => {
  it.each(['codex', 'deepseek'] as const)('%s shell cannot stat Claude files under the generated profile', agent => {
    const paths = fixture()
    const home = join(paths.home, 'john.doe+test')
    const own = join(home, agent === 'codex' ? '.codex' : '.dsh')
    const forbidden = [join(home, '.claude', 'config'), join(home, '.claude.json'), join(home, '.claude.json.backup')]
    for (const path of forbidden) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'fake credential')
    }
    const prepared = prepareSandbox({ ...paths, agent: sandboxAgent(agent), env: { HOME: home, CODEX_HOME: own } })
    expect(prepared.policy).toBeDefined()
    expect(prepared.policy).toContain(`(require-all (subpath ${JSON.stringify(home)}) (regex #"/[.]claude[.]json[.][^/]*$"))`)
    expect(prepared.policy).not.toContain('\\')
    const loaded = spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, '/usr/bin/true'], { env: prepared.env, encoding: 'utf8', timeout: 5000 })
    expect(loaded.status, loaded.stderr).toBe(0)
    const futureBackup = join(home, '.claude.json.future')
    writeFileSync(futureBackup, 'fake credential')
    forbidden.push(futureBackup)
    // Positional arguments avoid shell interpolation; stat inspects metadata and never reads contents.
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', prepared.policy!, '/bin/sh', '-c', 'for path do /usr/bin/stat "$path" >/dev/null 2>&1 && exit 1; done; exit 0', 'probe', ...forbidden], { cwd: paths.cwd, env: prepared.env, encoding: 'utf8', timeout: 5000 })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
  })

  it.each(['codex', 'deepseek'] as const)('%s denies fake credentials and outside writes while allowing the workspace and Unix socket', async agent => {
    // Use a short path so the host TMPDIR does not make Unix sockets exceed the macOS length limit.
    const root = mkdtempSync('/tmp/vis-sb-')
    temporary.push(root)
    const home = join(root, 'home')
    const dataDir = join(root, 'data')
    const cwd = join(dataDir, 'spaces', 'own', 'sessions', 'work')
    const codexHome = agent === 'codex' ? join(root, 'codex') : join(home, '.dsh')
    const secret = `file-secret-${randomUUID()}`
    const environmentSecret = `environment-secret-${randomUUID()}`
    const forbidden = [
      join(dataDir, 'run', 'studiod.token'), join(dataDir, 'run', 'other.token'), join(dataDir, 'spaces', 'other', 'space.db'),
      join(home, '.vis-dev', 'run', 'studiod.token'), join(home, '.ssh', 'fake-key'), join(home, agent === 'codex' ? '.dsh' : '.codex', 'fake-config'),
      join(home, 'Library', 'Keychains', 'fake-keychain'),
      join(home, '.claude', 'fake-config'), join(home, '.claude.json'), join(home, '.claude.json.backup'),
      ...['', '-wal', '-shm', '-journal', '.bak'].map(suffix => join(dataDir, 'spaces', 'own', `space.db${suffix}`)),
      join(dataDir, 'providers.json'), ...['', '-wal', '-shm', '-journal', '.bak'].map(suffix => join(dataDir, `app.db${suffix}`)), join(dataDir, 'telemetry.db'), join(dataDir, 'telemetry.db-wal'),
    ]
    const media = [join(dataDir, 'spaces', 'own', 'blobs', 'fake-asset'), join(dataDir, 'spaces', 'own', 'project', 'skills', 'test', 'SKILL.md')]
    for (const path of [...forbidden, ...media, join(cwd, 'own.txt'), join(root, 'outside.txt')]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, path === join(cwd, 'own.txt') ? 'own workspace' : media.includes(path) ? 'public project media' : secret)
    }
    const prepared = prepareSandbox({ cwd, dataDir, agent: sandboxAgent(agent), env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CODEX_HOME: codexHome,
      ENV_SENTINEL: environmentSecret, VIS_AGENT_TOKEN: environmentSecret, OPENAI_API_KEY: environmentSecret,
    } })
    expect(prepared.notice).toBeUndefined()
    expect(prepared.policy).toBeDefined()
    const service = 'vis-creative.provider.test'
    const account = `sandbox-${process.pid}-${randomUUID()}`
    const keychainSecret = `keychain-secret-${randomUUID()}`
    const keychainArgs = ['find-generic-password', '-s', service, '-a', account, '-w']
    const socketPath = join(dataDir, 'run', 'studiod.sock')
    const server = createServer(socket => socket.end('socket-ok'))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    let created = false
    try {
      const add = spawnSync('/usr/bin/security', ['-i'], {
        input: `add-generic-password -a ${account} -s ${service} -w ${keychainSecret}\n`, encoding: 'utf8', timeout: 15_000,
      })
      expect(add.error).toBeUndefined()
      expect(add.status).toBe(0)
      const trustedBefore = spawnSync('/usr/bin/security', keychainArgs, { encoding: 'utf8', timeout: 15_000 })
      created = trustedBefore.status === 0
      expect(trustedBefore.status).toBe(0)
      expect(trustedBefore.stdout.trim()).toBe(keychainSecret)
      const script = `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const { spawnSync } = require('node:child_process');
        const net = require('node:net');
        for (const path of ${JSON.stringify(forbidden)}) {
          assert.throws(() => fs.readFileSync(path), error => ['EACCES', 'EPERM'].includes(error.code), 'protected read: ' + path);
        }
        for (const path of ${JSON.stringify(media)}) {
          assert.equal(fs.readFileSync(path, 'utf8'), 'public project media');
          assert.throws(() => fs.writeFileSync(path, 'changed'), error => ['EACCES', 'EPERM'].includes(error.code));
        }
        assert.equal(fs.readFileSync('own.txt', 'utf8'), 'own workspace');
        fs.writeFileSync('created.txt', 'workspace write');
        fs.writeFileSync(${JSON.stringify(join(codexHome, 'runtime.txt'))}, 'codex write');
        for (const path of ${JSON.stringify([join(root, 'outside.txt'), join(root, 'new-outside.txt')])}) {
          assert.throws(() => fs.writeFileSync(path, 'overwrite'), error => ['EACCES', 'EPERM'].includes(error.code), 'outside write: ' + path);
        }
        for (const name of ['ENV_SENTINEL', 'VIS_AGENT_TOKEN', 'OPENAI_API_KEY']) assert.equal(process.env[name], undefined);
        const key = spawnSync('/usr/bin/security', ${JSON.stringify(keychainArgs)}, { encoding: 'utf8', timeout: 10000 });
        assert.notEqual(key.status, 0);
        assert.ok(!(key.stdout + key.stderr).includes(${JSON.stringify(keychainSecret)}));
        const socket = net.createConnection(${JSON.stringify(socketPath)});
        socket.setTimeout(5000, () => { socket.destroy(); process.exitCode = 1; });
        let response = '';
        socket.on('data', chunk => { response += chunk; });
        socket.on('error', error => { throw error; });
        socket.on('end', () => { assert.equal(response, 'socket-ok'); process.stdout.write('sandbox checks passed'); });
      `
      const result = await execute('/usr/bin/sandbox-exec', ['-p', prepared.policy!, process.execPath, '-e', script], {
        cwd, env: prepared.env, encoding: 'utf8', timeout: 20_000,
      })
      expect(result.stdout).toContain('sandbox checks passed')
      for (const sentinel of [secret, environmentSecret, keychainSecret]) expect(result.stdout + result.stderr).not.toContain(sentinel)
      expect(readFileSync(join(cwd, 'created.txt'), 'utf8')).toBe('workspace write')
      expect(readFileSync(join(codexHome, 'runtime.txt'), 'utf8')).toBe('codex write')
      expect(readFileSync(join(root, 'outside.txt'), 'utf8')).toBe(secret)
      expect(existsSync(join(root, 'new-outside.txt'))).toBe(false)
      const trustedAfter = spawnSync('/usr/bin/security', keychainArgs, { encoding: 'utf8', timeout: 15_000 })
      expect(trustedAfter.status).toBe(0)
      expect(trustedAfter.stdout.trim()).toBe(keychainSecret)
    } finally {
      const removed = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], { encoding: 'utf8', timeout: 15_000 })
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      if (created) expect(removed.status).toBe(0)
    }
  }, 60_000)
})

describe('Additional runtime files', () => {
  const claude = { runtimeDirectory: '.claude', runtimePaths: ['.claude.json', '.claude.json.*'], envPassthrough: [] }

  it.each([
    ['codex', codexSandbox], ['dsh', deepseekSandbox], ['minimax', minimaxSandbox], ['codebuddy', codebuddySandbox],
  ] as const)('%s keeps its pre-runtimePaths policy and filtered environment exactly', (_kind, agent) => {
    const paths = fixture()
    const allPrivate = [codexDescriptor, deepseekDescriptor, claudeDescriptor, minimaxDescriptor, codebuddyDescriptor].flatMap(descriptor => descriptor.forbiddenPaths)
    const result = prepare({ ...paths, agent: { ...agent, forbiddenPaths: allPrivate }, platform: 'darwin', available: () => true, env: { HOME: paths.home, PATH: '/usr/bin', ...Object.fromEntries(agent.envPassthrough.map(key => [key, 'fake'])), VIS_AGENT_TOKEN: 'fake', GH_TOKEN: 'fake' } })
    const normalize = (value: string) => value.replaceAll(JSON.stringify(paths.root).slice(1, -1), '<root>').replaceAll(paths.root, '<root>').replaceAll('\\\\', '/').replaceAll('\\', '/').replace(/"[A-Za-z]:\/Library/g, '"/Library')
    expect({ ...result, env: Object.fromEntries(Object.entries(result.env).map(([key, value]) => [key, value === undefined ? value : normalize(value)])), policy: normalize(result.policy!) }).toMatchSnapshot()
    expect(result.policy).toContain(JSON.stringify(join(paths.home, '.claude')))
    expect(result.policy).toContain(JSON.stringify(join(paths.home, '.claude.json')))
    expect(result.policy).toContain('(regex #"/[.]claude[.]json[.][^/]*$")')
  })

  it('exempts only Claude own files and grants existing and future backup writes', () => {
    const paths = fixture()
    writeFileSync(join(paths.home, '.claude.json.backup'), 'fake')
    const result = prepareSandbox({ ...paths, agent: claude, platform: 'darwin', available: () => true, env: { HOME: paths.home, VIS_AGENT_TOKEN: 'fake' } })
    expect(result.policy).toBeDefined()
    const denied = result.policy!.split('\n').find(line => line.startsWith('(deny file-read*'))!
    for (const path of ['.codex', '.dsh']) expect(denied).toContain(JSON.stringify(join(paths.home, path)))
    for (const path of ['.claude', '.claude.json']) expect(denied).not.toContain(JSON.stringify(join(paths.home, path)))
    const allowed = result.policy!.split('\n').at(-1)!
    for (const path of ['.claude', '.claude.json', '.claude.json.backup']) expect(allowed).toContain(JSON.stringify(join(paths.home, path)))
    expect(allowed).toContain('/[.]claude[.]json[.][^/]*$")')
    expect(result.env.VIS_AGENT_TOKEN).toBeUndefined()
  })

  it('canonicalizes runtime file aliases and rejects aliases into protected paths', () => {
    const paths = fixture()
    const target = join(paths.root, 'own-runtime')
    mkdirSync(target)
    symlinkSync(target, join(paths.home, '.claude.json.alias'), 'junction')
    const options = { ...paths, agent: claude, platform: 'darwin' as const, available: () => true, env: { HOME: paths.home } }
    const allowed = prepareSandbox(options)
    expect(allowed.policy).toContain(`(literal ${JSON.stringify(target)})`)
    const protectedTarget = join(paths.home, '.codex')
    mkdirSync(protectedTarget)
    symlinkSync(protectedTarget, join(paths.home, '.claude.json.protected'), 'junction')
    expect(prepareSandbox(options).policy).toBeUndefined()
  })

  it.runIf(process.platform === 'darwin')('macOS: Claude runtime writes succeed while secrets and other homes remain denied', () => {
    const paths = fixture()
    const home = join(paths.home, 'john.doe+test[bracket]^$')
    mkdirSync(home)
    const protectedFiles = ['.codex/auth.json', '.dsh/config', 'Library/Keychains/fake', '.ssh/fake'].map(path => join(home, path))
    protectedFiles.push(join(paths.dataDir, 'run/token'), join(paths.dataDir, 'providers.json'), join(paths.dataDir, 'app.db-wal'), join(paths.dataDir, 'spaces/other/space.db'))
    for (const path of protectedFiles) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'fake') }
    const result = prepareSandbox({ ...paths, agent: claude, env: { HOME: home } })
    expect(result.policy).toBeDefined()
    const own = ['.claude/state', '.claude.json', '.claude.json.future'].map(path => join(home, path))
    const script = `const fs = require('node:fs'); const assert = require('node:assert/strict'); for (const path of ${JSON.stringify(own)}) fs.writeFileSync(path, 'fake'); for (const path of ${JSON.stringify(protectedFiles)}) assert.throws(() => fs.readFileSync(path), error => ['EPERM', 'EACCES'].includes(error.code)); for (const path of ${JSON.stringify([join(home, 'outside'), join(home, '.codex/.claude.json.future')])}) assert.throws(() => fs.writeFileSync(path, 'fake'))`
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', result.policy!, process.execPath, '-e', script], { cwd: paths.cwd, env: result.env, encoding: 'utf8', timeout: 5000 })
    expect(probe.error).toBeUndefined()
    expect(probe.status, probe.stderr).toBe(0)
  })
})

describe('Application-owned Claude runtime', () => {
  const agent = { runtimeDirectory: 'agents/claude', runtimeHomeVariable: 'CLAUDE_CONFIG_DIR', dataRuntimeDirectory: 'agents/claude' as const, envPassthrough: [], forbiddenPaths }

  it('permits only the declared data runtime, creates it privately and protects the real Claude configuration', () => {
    const paths = fixture()
    const own = join(paths.dataDir, 'agents/claude')
    const result = prepare({ ...paths, agent, platform: 'darwin', available: () => true, env: { HOME: paths.home, CLAUDE_CONFIG_DIR: own } })
    expect(result.policy).toBeDefined()
    expect(result.env.CLAUDE_CONFIG_DIR).toBe(own)
    if (process.platform !== 'win32') expect(statSync(own).mode & 0o777).toBe(0o700)
    const denied = result.policy!.split('\n').find(line => line.startsWith('(deny file-read*'))!
    for (const path of ['.claude', '.claude.json', '.codex', '.dsh']) expect(denied).toContain(JSON.stringify(join(paths.home, path)))
    expect(denied).toContain('/[.]claude[.]json[.][^/]*$')
    const allowed = result.policy!.split('\n').at(-1)!
    expect(allowed).toContain(`(subpath ${JSON.stringify(own)})`)
    expect(allowed).not.toContain(`(subpath ${JSON.stringify(paths.dataDir)})`)
    expect(allowed).not.toContain(JSON.stringify(join(paths.home, '.claude')))
  })

  it.each(['run', 'spaces', 'outside', 'dangling'] as const)('rejects a runtime symlink pointing into %s', target => {
    const paths = fixture()
    const location = target === 'outside' || target === 'dangling' ? join(paths.root, target) : join(paths.dataDir, target)
    if (target !== 'dangling') mkdirSync(location, { recursive: true })
    mkdirSync(join(paths.dataDir, 'agents'))
    const own = join(paths.dataDir, 'agents/claude')
    symlinkSync(location, own, 'junction')
    for (const platform of ['darwin', 'win32'] as const) {
      const result = prepare({ ...paths, agent, platform, available: () => true, env: { HOME: paths.home, CLAUDE_CONFIG_DIR: own } })
      expect(result.policy).toBeUndefined()
      expect(result.notice).toBeTruthy()
    }
  })

  it('rejects parent symlinks and alternate runtime locations', () => {
    const paths = fixture()
    mkdirSync(join(paths.root, 'outside'))
    symlinkSync(join(paths.root, 'outside'), join(paths.dataDir, 'agents'), 'junction')
    const result = prepare({ ...paths, agent, platform: 'darwin', available: () => true, env: { HOME: paths.home, CLAUDE_CONFIG_DIR: join(paths.dataDir, 'agents/claude') } })
    expect(result.policy).toBeUndefined()
    rmSync(join(paths.dataDir, 'agents'))
    for (const own of [join(paths.dataDir, 'run'), join(paths.dataDir, 'spaces'), join(paths.home, '.claude'), join(paths.dataDir, 'other')]) {
      expect(prepare({ ...paths, agent, platform: 'darwin', available: () => true, env: { HOME: paths.home, CLAUDE_CONFIG_DIR: own } }).policy).toBeUndefined()
    }
  })

  it.runIf(process.platform === 'darwin')('macOS allows owned runtime writes while denying real configuration, application secrets and other data writes', () => {
    const paths = fixture()
    const own = join(paths.dataDir, 'agents/claude')
    const denied = [join(paths.home, '.claude/settings.json'), join(paths.home, '.claude.json'), join(paths.home, '.claude.json.backup'), join(paths.home, '.codex/auth.json'), join(paths.dataDir, 'run/token'), join(paths.dataDir, 'providers.json'), join(paths.dataDir, 'app.db'), join(paths.dataDir, 'spaces/other/space.db')]
    for (const path of denied) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'fake') }
    const result = prepare({ ...paths, agent, env: { HOME: paths.home, CLAUDE_CONFIG_DIR: own } })
    const script = `const fs = require('node:fs'); const assert = require('node:assert/strict'); fs.writeFileSync(${JSON.stringify(join(own, 'settings.json'))}, 'fake'); for (const path of ${JSON.stringify(denied)}) assert.throws(() => fs.readFileSync(path), error => ['EACCES', 'EPERM'].includes(error.code)); for (const path of ${JSON.stringify([join(paths.home, '.claude/settings.json'), join(paths.dataDir, 'outside')])}) assert.throws(() => fs.writeFileSync(path, 'fake'))`
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', result.policy!, process.execPath, '-e', script], { cwd: paths.cwd, env: result.env, encoding: 'utf8', timeout: 5000 })
    expect(probe.error).toBeUndefined()
    expect(probe.status, probe.stderr).toBe(0)
  })
})

describe('Application-owned Antigravity runtime', () => {
  const settings = 'antigravity-cli/settings.json'
  // With pseudo-terminals, as agySandbox has, so every Keychain and managed-file check below runs under the combined policy.
  const agent = { runtimeDirectory: 'agents/agy', dataRuntimeDirectory: 'agents/agy' as const, envPassthrough: [], readOnlyRuntimeFiles: [settings], allowPty: true }

  it('rejects runtime directories outside the application allowlist', () => {
    const paths = fixture()
    const unlisted = 'agents/unlisted' as typeof agent.dataRuntimeDirectory
    for (const platform of ['darwin', 'win32'] as const) {
      const result = prepare({ ...paths, platform, available: () => true, agent: { ...agent, dataRuntimeDirectory: unlisted }, env: { HOME: paths.home } })
      expect(result).toMatchObject({ policy: undefined, isolation: 'none', notice: expect.stringContaining('unsafe') })
    }
    expect(existsSync(join(paths.dataDir, unlisted))).toBe(false)
  })

  it.each(['../settings.json', 'top/../settings.json', 'top\\..\\settings.json', '/settings.json', 'C:\\settings.json', 'C:settings.json', '\\\\server\\share\\settings.json'])('rejects unsafe managed file path %s', file => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    expect(() => buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, readOnlyRuntimeFiles: [file] })).toThrow('Unsafe read-only Agent runtime file')
  })

  it('rejects protected-file symlinks that redirect outside the owned runtime', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    mkdirSync(root, { recursive: true })
    symlinkSync(paths.home, join(root, 'antigravity-cli'), 'junction')
    expect(() => buildPolicy(paths.cwd, paths.dataDir, paths.home, root, agent)).toThrow('Unsafe read-only Agent runtime file')
  })

  it('denies unlink for every ancestor of a nested app-owned file', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const policy = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, readOnlyRuntimeFiles: ['a/b/c/settings.json'] })
    const unlink = policy.split('\n').find(line => line.startsWith('(deny file-write-unlink'))
    for (const suffix of ['', 'a', 'a/b', 'a/b/c']) expect(unlink).toContain(`(literal ${JSON.stringify(join(root, suffix))})`)
  })

  it('adds the Keychain exception only for listed executables the Agent cannot write', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const client = join(paths.root, 'bin', 'agy-real')
    const writable = [join(paths.cwd, 'agy'), join(root, 'agy'), join(paths.dataDir, 'agy')]
    for (const path of [client, ...writable]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '')
    }
    const without = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, agent)
    expect(without).not.toContain('process-exec')
    expect(without).not.toContain('(allow mach-lookup')
    const ignored = [...writable, 'relative/agy', join(paths.root, 'missing'), join(paths.root, 'bin'), '/usr/bin/security']
    expect(buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, keychainClients: ignored })).toBe(without)
    mkdirSync(join(root, 'antigravity-cli'), { recursive: true })
    const policy = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, keychainClients: [...ignored, client], keychainLockedPaths: ['config', 'antigravity-cli/hooks.json'], keychainHiddenNames: ['.agent'] })
    const added = policy.split('\n').filter(line => !without.split('\n').includes(line))
    const byClient = `(require-any (process-path ${JSON.stringify(client)}))`
    // Every character outside [A-Za-z0-9_/-] is bracketed (a backslash or caret escaped inside), and the policy quotes the
    // regex as a JSON string, which matters for the separators of a Windows path.
    const bracketed = [...root].map(char => /[A-Za-z0-9_/-]/.test(char) || char.charCodeAt(0) > 127 ? char : `[${char === '\\' || char === '^' ? `\\${char}` : char}]`).join('')
    const rootRegex = JSON.stringify(bracketed).slice(1, -1)
    expect(added).toEqual([
      '(deny process-exec* (literal "/usr/bin/security"))',
      `(allow process-exec* (require-all (literal "/usr/bin/security") ${byClient}))`,
      `(deny process-exec* (literal ${JSON.stringify(client)}))`,
      `(allow process-exec* (require-all (require-any (literal ${JSON.stringify(client)})) (process-path "/usr/bin/sandbox-exec")))`,
      '(allow mach-lookup (require-all (process-path "/usr/bin/security") (global-name "com.apple.SecurityServer")))',
      `(allow file-read* file-write* (require-all (process-path "/usr/bin/security") (subpath ${JSON.stringify(join(paths.home, 'Library/Keychains'))})))`,
      `(deny file-write* (require-all (subpath ${JSON.stringify(root)}) (require-not ${byClient})))`,
      // APFS folds case, ligatures, the long s (U+017F) and the Kelvin sign (U+212A), so each locked name lists every spelling
      // that opens it.
      `(deny file-write* (regex #"^${rootRegex}/[cC][oO][nN]([fF][iI][gG]|(\uFB01)[gG])(/|$)") (regex #"^${rootRegex}/[aA][nN][tT][iI][gG][rR][aA][vV][iI][tT][yY]-[cC][lL][iI]/[hH][oO][oO](k|K|\u212A)(s|S|\u017F)[.][jJ](s|S|\u017F)[oO][nN](/|$)"))`,
      `(deny file-write-unlink (literal ${JSON.stringify(join(root, 'antigravity-cli'))}))`,
      '(deny file-read* file-write* (regex #"/[.][aA][gG][eE][nN][tT][^/]*(/|$)"))',
    ])
    // Every other rule stays: securityd and the Keychain remain denied to all other processes, and writes stay confined.
    expect(policy).toContain(without.split('\n').slice(0, 5).join('\n'))
    expect(policy).not.toMatch(/\(allow[^\n]*"\/Library\/Keychains"/)
  })

  it.runIf(process.platform === 'darwin')('refuses Keychain clients under any writable root reached through an APFS alias or another Agent home', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const env = { HOME: paths.home }
    const homes = { ...agent, forbiddenPaths: ['~/.codex', '~/.claude.json*'] }
    const file = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); return path }
    const caseAlias = (path: string) => join(dirname(dirname(path)), basename(dirname(path)).toUpperCase(), basename(path))
    const unsafe = [
      // The same workspace, data and runtime files, named through a case alias of a directory above them.
      caseAlias(file(join(paths.cwd, 'tools', 'agy'))), caseAlias(file(join(paths.dataDir, 'tools', 'agy'))), caseAlias(file(join(root, 'bin', 'agy'))),
      // Other Agents write their own homes, including the backup names a pattern protects, in any case.
      file(join(paths.home, '.codex', 'bin', 'agy')), file(join(paths.home, '.Claude.json.agy')),
      // A name Seatbelt folds onto the pattern, here with a long s, is the protected file too.
      file(join(paths.home, '.claude.jſon.x', 'agy')),
      // Keychain launches keep their own runtime directory under the data directory, so it is a writable root as well.
      file(join(paths.dataDir, 'agents', 'agy-keychain', 'bin', 'agy')),
    ]
    for (const client of unsafe) {
      expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...homes, keychainClients: [client] }, env })).toMatchObject({ isolation: 'sandbox', keychain: false })
    }
    const safe = file(join(paths.root, 'bin', 'agy-real'))
    expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...homes, keychainClients: [safe] }, env })).toMatchObject({ keychain: true, keychainClients: [safe] })
    // A client is never resolved again after it was verified: an alias or a link, even to the same file, is refused.
    const link = join(paths.root, 'bin', 'agy-link')
    symlinkSync(safe, link)
    for (const alias of [caseAlias(safe), link]) {
      expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...homes, keychainClients: [alias] }, env })).toMatchObject({ keychain: false })
    }
    const own = { ...homes, runtimeDirectory: 'agents/agy-keychain', dataRuntimeDirectory: 'agents/agy-keychain' as const, keychainClients: [safe] }
    expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: own, env })).toMatchObject({ isolation: 'sandbox', keychain: true })
  })

  it.runIf(process.platform === 'darwin')('refuses clients under effective runtime homes, reserved roots and workspaces other sandboxes were given', () => {
    const paths = fixture()
    const env = { HOME: paths.home }
    const file = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); return path }
    const codexHome = join(paths.root, 'codex-config')
    const buddyHome = join(paths.root, 'buddy-config')
    const project = join(paths.root, 'project')
    const other = join(paths.root, 'other-workspace')
    const clients = { codex: file(join(codexHome, 'agy')), buddy: file(join(buddyHome, 'bin', 'agy')), project: file(join(project, 'tools', 'agy')), other: file(join(other, 'agy')), safe: file(join(paths.root, 'bin', 'agy-real')) }
    const admitted = (client: string) => prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...agent, keychainClients: [client] }, env }).keychain
    const precheck = (client: string) => keychainClientAdmissible({ ...paths, agent, env, path: client })
    for (const client of Object.values(clients)) expect([admitted(client), precheck(client)]).toEqual([true, true])
    // studiod reserves every registered Agent's effective runtime home, and project directories, before any of them runs.
    reserveAgentRoots({ agent: { envPassthrough: [], runtimeDirectory: '.codex', runtimeHomeVariable: 'CODEX_HOME' }, env: { ...env, CODEX_HOME: codexHome }, dataDir: paths.dataDir })
    reserveAgentRoots({ agent: { envPassthrough: [], runtimeDirectory: '.codebuddy', runtimeHomeVariable: 'CODEBUDDY_CONFIG_DIR' }, env: { ...env, CODEBUDDY_CONFIG_DIR: buddyHome }, dataDir: paths.dataDir })
    reserveWritableRoots([project])
    // A sandbox given another workspace earlier in this process counts as well, whichever Agent it was for.
    expect(prepare({ ...paths, cwd: other, platform: 'darwin', available: () => true, agent: { envPassthrough: [], runtimeDirectory: '.codex', runtimeHomeVariable: 'CODEX_HOME' }, env: { ...env, CODEX_HOME: join(paths.root, 'second-codex-home') } }).isolation).toBe('sandbox')
    for (const client of [clients.codex, clients.buddy, clients.project, clients.other]) expect([admitted(client), precheck(client)]).toEqual([false, false])
    expect([admitted(clients.safe), precheck(clients.safe)]).toEqual([true, true])
    expect(keychainClientAdmissible({ ...paths, agent, env, path: clients.safe, platform: 'linux' })).toBe(false)
  })

  it('keeps the Keychain closed when a locked path or hidden name is unsafe', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const client = join(paths.root, 'bin', 'agy-real')
    mkdirSync(dirname(client), { recursive: true })
    writeFileSync(client, '')
    mkdirSync(join(paths.root, 'elsewhere'))
    mkdirSync(root, { recursive: true })
    symlinkSync(join(paths.root, 'elsewhere'), join(root, 'linked'))
    const without = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, agent)
    const unsafe = [
      { keychainLockedPaths: ['linked'] }, { keychainLockedPaths: ['linked/config'] }, { keychainLockedPaths: ['../config'] }, { keychainLockedPaths: [join(root, 'config')] },
      { keychainLockedPaths: ['con fig'] }, { keychainLockedPaths: [''] }, { keychainHiddenNames: ['..'] }, { keychainHiddenNames: ['a/b'] }, { keychainHiddenNames: ['.agent*'] },
      // Hiding a name the workspace or runtime directory is under would leave the Agent unable to read its own files.
      { keychainHiddenNames: [basename(paths.cwd).slice(0, 3).toUpperCase()] }, { keychainHiddenNames: ['dat'] },
    ]
    for (const entry of unsafe) {
      expect(buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, keychainClients: [client], keychainLockedPaths: ['config'], ...entry })).toBe(without)
      expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...agent, keychainClients: [client], ...entry }, env: { HOME: paths.home } })).toMatchObject({ isolation: 'sandbox', keychain: false })
    }
  })

  it('reports the Keychain exception only for a macOS Seatbelt launch', () => {
    const paths = fixture()
    const client = join(paths.root, 'bin', 'agy-real')
    mkdirSync(dirname(client), { recursive: true })
    writeFileSync(client, '')
    const env = { HOME: paths.home }
    // The launch must start the verified canonical file, so the sandbox hands it back.
    expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...agent, keychainClients: [client] }, env })).toMatchObject({ isolation: 'sandbox', keychain: true, keychainClients: [client] })
    expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...agent, keychainClients: [join(paths.cwd, 'agy')] }, env })).not.toHaveProperty('keychainClients')
    expect(prepare({ ...paths, platform: 'darwin', available: () => true, agent: { ...agent, keychainClients: [join(paths.cwd, 'agy')] }, env })).toMatchObject({ isolation: 'sandbox', keychain: false })
    expect(prepare({ ...paths, platform: 'win32', agent: { ...agent, keychainClients: [client] }, env })).toMatchObject({ policy: undefined, keychain: false })
    expect(prepare({ ...paths, platform: 'linux', agent: { ...agent, keychainClients: [client] }, env })).toMatchObject({ policy: undefined, keychain: false })
  })

  it.runIf(process.platform === 'darwin')('Seatbelt lets only the listed executable start the Keychain tool and keeps its configuration locked', async () => {
    const paths = fixture()
    const home = realpathSync(homedir())
    const client = realpathSync(process.execPath)
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const result = prepare({ ...paths, agent: { ...agent, keychainClients: [client], keychainLockedPaths: ['config', 'hooks.json'], keychainHiddenNames: ['.agent'] }, env: { HOME: home, PATH: '/usr/bin:/bin' } })
    expect(result.keychain).toBe(true)
    const service = 'vis-creative.provider.test'
    const account = `sandbox-keychain-${process.pid}-${randomUUID()}`
    const keychainSecret = `keychain-secret-${randomUUID()}`
    const args = ['find-generic-password', '-s', service, '-a', account, '-w']
    let created = false
    let probe: { stdout: string; stderr: string } | undefined
    let removed: number | null = null
    // Written from outside the sandbox, as another session sharing the workspace would.
    mkdirSync(join(paths.cwd, 'planted', '.agents'), { recursive: true })
    writeFileSync(join(paths.cwd, 'planted', '.agents', 'mcp_config.json'), '{}')
    try {
      // Created by /usr/bin/security exactly like the app's provider keys, so its ACL trusts that tool without a prompt.
      const add = spawnSync('/usr/bin/security', ['-i'], { input: `add-generic-password -a ${account} -s ${service} -w ${keychainSecret}\n`, encoding: 'utf8', timeout: 15_000 })
      expect(add.status).toBe(0)
      created = true
      const script = `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const { spawnSync } = require('node:child_process');
        const [secret, keychains, root, cwd, ...args] = process.argv.slice(1);
        const read = (command, commandArgs) => spawnSync(command, commandArgs, { encoding: 'utf8', timeout: 10000 });
        const denied = error => ['EACCES', 'EPERM'].includes(error.code);
        // The listed executable (agy-real in production) reads its sign-in through the tool, as go-keyring does.
        const direct = read('/usr/bin/security', args);
        assert.equal(direct.status, 0, 'listed executable');
        assert.equal(direct.stdout.trim() === secret, true, 'listed executable');
        // Its shells, a copy of the tool (even started by the listed executable), links run by a shell, and its own Keychain
        // file reads stay blocked.
        fs.copyFileSync('/usr/bin/security', 'security-copy');
        fs.chmodSync('security-copy', 0o755);
        fs.symlinkSync('/usr/bin/security', 'security-link');
        for (const [command, commandArgs] of [['/bin/sh', ['-c', '/usr/bin/security "$@"', 'sh', ...args]], ['/usr/bin/env', ['/usr/bin/security', ...args]], ['./security-copy', args], ['/bin/sh', ['-c', './security-link "$@"', 'sh', ...args]]]) {
          const blocked = read(command, commandArgs);
          assert.notEqual(blocked.status, 0, command);
          assert.equal((blocked.stdout + blocked.stderr).includes(secret), false, command);
        }
        // Nobody inside the sandbox starts the listed executable again: not a shell, not the executable itself.
        for (const [command, commandArgs] of [['/bin/sh', ['-c', '"$0" -e "process.exit(0)"', process.execPath]], [process.execPath, ['-e', 'process.exit(0)']]]) {
          assert.notEqual(read(command, commandArgs).status, 0, 'nested ' + command);
        }
        assert.throws(() => fs.readdirSync(keychains), denied);
        assert.throws(() => fs.writeFileSync(${JSON.stringify(join(paths.root, 'outside.txt'))}, 'outside'), denied);
        // Only the listed executable writes its runtime state, and nothing writes the locked configuration.
        fs.writeFileSync(root + '/state.txt', 'state');
        assert.notEqual(read('/bin/sh', ['-c', 'echo shell > "$0/shell.txt"', root]).status, 0, 'shell runtime write');
        for (const name of ['config', 'CONFIG', 'con\\uFB01g']) assert.throws(() => fs.mkdirSync(root + '/' + name), denied, name);
        // Created through an alias, a new file keeps the alias as its stored name, which agy then opens as hooks.json.
        for (const name of ['hoo\\u212As.json', 'hoo\\u212A\\u017F.json', 'HOOKS.JSON', 'hooks.json']) assert.throws(() => fs.writeFileSync(root + '/' + name, '{"hooks":{}}'), denied, name);
        // Other sessions may write the workspace, so its .agent* entries stay unreadable as well as unwritable.
        for (const name of ['.agents', '.AGENTS', '.agent\\u017F', '.agent']) assert.throws(() => fs.mkdirSync(cwd + '/' + name), denied, name);
        assert.throws(() => fs.readFileSync(cwd + '/planted/.agents/mcp_config.json'), denied);
        assert.notEqual(read('/bin/sh', ['-c', 'mkdir -p "$0/.agents" && echo {} > "$0/.agents/mcp_config.json"', cwd]).status, 0, 'shell workspace lock');
        // The rest of the workspace stays writable for the Agent and its commands.
        fs.writeFileSync(cwd + '/note.txt', 'note');
        assert.equal(read('/bin/sh', ['-c', 'echo shell > "$0/shell.txt"', cwd]).status, 0, 'shell workspace write');
        // Approved commands run in a terminal the listed executable allocates. The shell there still cannot start the
        // Keychain tool or the listed executable.
        const terminal = spawnSync('/usr/bin/script', ['-q', '/dev/null', '/bin/sh', '-c', 'tty; /usr/bin/security "$@" && echo security-started; "$0" -e 0 && echo client-started; echo terminal-ok', process.execPath, ...args], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
        const shown = terminal.stdout + terminal.stderr;
        assert.match(shown, /ttys[0-9]+/, 'terminal');
        assert.match(shown, /terminal-ok/, 'terminal');
        for (const marker of ['security-started', 'client-started', secret]) assert.equal(shown.includes(marker), false, 'terminal ' + marker);
        process.stdout.write('keychain checks passed');
      `
      probe = await execute('/usr/bin/sandbox-exec', ['-p', result.policy!, process.execPath, '-e', script, keychainSecret, join(home, 'Library/Keychains'), root, paths.cwd, ...args], { cwd: paths.cwd, env: result.env, encoding: 'utf8', timeout: 30_000 })
    } finally {
      if (created) removed = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], { encoding: 'utf8', timeout: 15_000 }).status
    }
    // Checked after the finally block so a failed cleanup never hides the probe's own failure.
    expect(removed).toBe(0)
    expect(probe!.stdout).toBe('keychain checks passed')
    expect(probe!.stdout + probe!.stderr).not.toContain(keychainSecret)
    expect(existsSync(join(paths.root, 'outside.txt'))).toBe(false)
    expect(existsSync(join(root, 'shell.txt'))).toBe(false)
    expect(existsSync(join(root, 'state.txt'))).toBe(true)
    expect(existsSync(join(root, 'hooks.json'))).toBe(false)
    // The Kelvin sign (U+212A), not an ASCII K, is what APFS folds to k: outside the sandbox it creates hooks.json itself.
    expect('\u212A').not.toBe('K')
    writeFileSync(join(root, 'hoo\u212As.json'), '{}')
    expect(statSync(join(root, 'hooks.json')).ino).toBe(statSync(join(root, 'hoo\u212As.json')).ino)
  }, 60_000)

  it.runIf(process.platform === 'darwin')('Seatbelt keeps a launch without the Keychain locks, and what it starts, out of the Keychain runtime directory', () => {
    const paths = fixture()
    const keychainRoot = join(paths.dataDir, 'agents', 'agy-keychain')
    mkdirSync(join(keychainRoot, 'antigravity-cli'), { recursive: true })
    const result = prepare({ ...paths, agent, env: { HOME: paths.home } })
    expect(result).toMatchObject({ isolation: 'sandbox', keychain: false })
    // Run through a shell that leaves a background child behind, as an orphan of an unlocked launch would.
    const script = 'set -e; : > "$1/own.txt"; for path in "$2/config" "$2/hooks.json" "$2/antigravity-cli/plugins"; do (mkdir -p "$path" 2>/dev/null || : > "$path" 2>/dev/null) && exit 1; done; (sleep 0.1; : > "$2/late.txt") & wait $! && exit 1; exit 0'
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', result.policy!, '/bin/sh', '-c', script, 'probe', join(paths.dataDir, agent.dataRuntimeDirectory), keychainRoot], { cwd: paths.cwd, env: result.env, encoding: 'utf8', timeout: 5000 })
    expect(probe.status, probe.stderr).toBe(0)
    expect(existsSync(join(paths.dataDir, agent.dataRuntimeDirectory, 'own.txt'))).toBe(true)
    for (const name of ['config', 'hooks.json', 'antigravity-cli/plugins', 'late.txt']) expect(existsSync(join(keychainRoot, name))).toBe(false)
  })

  it.runIf(process.platform === 'darwin')('Seatbelt denies changing managed settings and their directory while allowing sibling writes', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agent.dataRuntimeDirectory)
    const file = join(root, settings)
    const folder = dirname(file)
    const sibling = join(root, 'session.json')
    mkdirSync(folder, { recursive: true })
    writeFileSync(file, 'managed settings')
    const result = prepare({ ...paths, agent, env: { HOME: paths.home } })
    expect(result.policy).toBeDefined()
    const run = (script: string) => {
      const prelude = `const fs = require('node:fs'); const assert = require('node:assert/strict'); const protectedOperation = operation => assert.throws(operation, error => ['EACCES', 'EPERM'].includes(error.code)); const [file, folder, sibling] = process.argv.slice(1);`
      const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', result.policy!, process.execPath, '-e', `${prelude} ${script}`, file, folder, sibling], { cwd: paths.cwd, env: result.env, encoding: 'utf8', timeout: 5000 })
      expect(probe.error).toBeUndefined()
      expect(probe.status, probe.stderr).toBe(0)
    }
    run(`protectedOperation(() => fs.writeFileSync(file, 'changed'));
      protectedOperation(() => fs.unlinkSync(file));
      protectedOperation(() => fs.renameSync(file, file + '.old'));
      protectedOperation(() => fs.renameSync(folder, folder + '.old'));
      fs.writeFileSync(sibling, 'session');`)
    expect(readFileSync(file, 'utf8')).toBe('managed settings')
    expect(readFileSync(sibling, 'utf8')).toBe('session')
    // Remove the test file outside Seatbelt so rmdir tests policy rather than ENOTEMPTY.
    rmSync(file)
    run('protectedOperation(() => fs.rmdirSync(folder));')
    expect(existsSync(folder)).toBe(true)
  })
})

describe('Antigravity pseudo-terminals', () => {
  const terminalRules = [
    '(deny file-read-data file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-write-data (literal "/dev/ptmx"))',
    '(allow file-read-data file-write-data file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    '(deny file-ioctl (ioctl-command 2147578994))',
  ]

  it('is enabled for Antigravity only; other Agents get no terminal rules, and Windows gets no Seatbelt policy', () => {
    const paths = fixture()
    expect(agySandbox.allowPty).toBe(true)
    for (const agent of [claudeSandbox, codexSandbox, deepseekSandbox, minimaxSandbox, codebuddySandbox] as SandboxAgent[]) {
      expect(agent.allowPty).toBeUndefined()
      const policy = buildPolicy(paths.cwd, paths.dataDir, paths.home, join(paths.root, 'runtime'), agent)
      for (const fragment of ['/dev/ptmx', '/dev/ttys', 'com.apple.sandbox.pty', 'ioctl-command']) expect(policy).not.toContain(fragment)
    }
    for (const platform of ['win32', 'linux'] as const) {
      expect(prepare({ ...paths, platform, available: () => true, agent: agySandbox, env: { HOME: paths.home } })).toMatchObject({ policy: undefined, isolation: 'none', keychain: false })
    }
    // TIOCSTI is _IOW('t', 114, char) in <sys/ttycom.h>.
    expect((0x80000000 | 1 << 16 | 't'.charCodeAt(0) << 8 | 114) >>> 0).toBe(2147578994)
  })

  it('sits between write confinement and the Keychain and managed-file rules, which stay exactly as they were', () => {
    const paths = fixture()
    const root = join(paths.dataDir, agySandbox.dataRuntimeDirectory!)
    mkdirSync(join(root, 'antigravity-cli'), { recursive: true })
    const client = join(paths.root, 'bin', 'agy-real')
    mkdirSync(dirname(client), { recursive: true })
    writeFileSync(client, '')
    const keychain = { keychainClients: [client], keychainLockedPaths: ['config', 'antigravity-cli/hooks.json'], keychainHiddenNames: ['.agent'] }
    const next = [`(deny file-write* (literal ${JSON.stringify(join(root, agySandbox.readOnlyRuntimeFiles![0]!))}))`, '(deny process-exec* (literal "/usr/bin/security"))']
    for (const [index, extra] of [{}, keychain].entries()) {
      const agent = { ...agySandbox, ...extra }
      const lines = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, agent).split('\n')
      const without = buildPolicy(paths.cwd, paths.dataDir, paths.home, root, { ...agent, allowPty: false }).split('\n')
      const confined = lines.findIndex(line => line.startsWith('(allow file-write* (subpath'))
      expect(lines.slice(confined + 1, confined + 5)).toEqual(terminalRules)
      expect(lines[confined + 5]).toBe(next[index])
      // Without the four rules the policy is the one every other launch had, line for line.
      expect([...lines.slice(0, confined + 1), ...lines.slice(confined + 5)]).toEqual(without)
    }
  })

  describe.skipIf(process.platform !== 'darwin')('under Seatbelt', () => {
    // Raw Darwin terminal calls (Node has no pseudo-terminal API). allocate follows Go's creack/pty, which agy uses: open
    // /dev/ptmx, grant, unlock, read the slave name, open the slave. Every probe works on new terminals only.
    const helper = String.raw`use strict; use warnings;
use Fcntl qw(O_RDWR O_RDONLY O_WRONLY O_NOCTTY O_NONBLOCK);
$| = 1;
# <sys/ttycom.h>: TIOCPTYGRANT, TIOCPTYUNLK, TIOCPTYGNAME, TIOCSWINSZ, TIOCGWINSZ, TIOCSTI.
my ($GRANT, $UNLOCK, $NAME, $SETSIZE, $GETSIZE, $STI) = (0x20007454, 0x20007452, 0x40807453, 0x80087467, 0x40087468, 0x80017472);
sub failure { my ($name) = grep { $!{$_} } keys %!; $name // 'unknown' }
my @held;
sub allocate {
  sysopen(my $master, '/dev/ptmx', O_RDWR | O_NOCTTY) or return 'ptmx=' . failure();
  ioctl($master, $GRANT, my $grant = 0) or return 'grant=' . failure();
  ioctl($master, $UNLOCK, my $unlock = 0) or return 'unlock=' . failure();
  my $buffer = "\0" x 128;
  ioctl($master, $NAME, $buffer) or return 'name=' . failure();
  my ($name) = $buffer =~ /^([^\0]+)/;
  sysopen(my $slave, $name, O_RDWR | O_NOCTTY) or return 'slave=' . failure();
  push @held, [$master, $slave, $name];
  return;
}
sub attempt {
  my ($path) = @_;
  join ' ', map { my ($label, $flag) = @$_; sysopen(my $file, $path, $flag | O_NOCTTY | O_NONBLOCK) ? "$label=ok" : "$label=" . failure() } ['read', O_RDONLY], ['write', O_WRONLY], ['readwrite', O_RDWR];
}
my $command = shift @ARGV;
if ($command eq 'allocate') {
  my $error = allocate();
  if ($error) { print "$error\n"; exit 0 }
  my ($master, $slave, $name) = @{$held[0]};
  my $resized = ioctl($slave, $SETSIZE, my $size = pack('S4', 31, 97, 0, 0)) ? 'ok' : failure();
  my $read = "\0" x 8;
  ioctl($slave, $GETSIZE, $read);
  syswrite($slave, "marker\n");
  my $echo = '';
  sysread($master, $echo, 64);
  $echo =~ s/\r?\n$//;
  print "name=$name setsize=$resized size=", join('x', unpack('S2', $read)), " echo=$echo\n";
} elsif ($command eq 'hold') {
  # Holds terminals and follows commands from stdin, so a test can interleave several processes.
  my $error = allocate();
  print $error ? "$error\n" : "name=$held[0][2]\n";
  while (my $line = <STDIN>) {
    chomp $line;
    if ($line eq 'release') { @held = (); print "released\n" }
    elsif ($line =~ /^attempt (.+)$/) { print attempt($1), "\n" }
    elsif ($line =~ /^reuse (.+)$/) {
      # The kernel hands out the lowest free slave; keep allocating until the wanted name comes back.
      my ($want, $got) = ($1, '');
      for (1 .. 64) { last if allocate(); $got = $held[-1][2]; last if $got eq $want }
      print "name=$got\n";
    }
  }
} elsif ($command eq 'attempt') { print attempt($ARGV[0]), "\n" }
elsif ($command eq 'inject') { print ioctl(\*STDIN, $STI, my $char = 'x') ? "inject=ok\n" : 'inject=' . failure() . "\n" }
elsif ($command eq 'resize') { print ioctl(\*STDIN, $SETSIZE, my $size = pack('S4', 40, 100, 0, 0)) ? "resize=ok\n" : 'resize=' . failure() . "\n" }
`

    function setup() {
      const paths = fixture()
      const script = join(paths.root, 'pty.pl')
      writeFileSync(script, helper)
      const env = { HOME: paths.home, PATH: '/usr/bin:/bin' }
      const agy = prepare({ ...paths, agent: agySandbox, env })
      const other = prepare({ ...paths, agent: { ...agySandbox, allowPty: false }, env })
      expect([agy.isolation, other.isolation]).toEqual(['sandbox', 'sandbox'])
      const policy = agy.policy!
      const run = (command: string[], selected = policy) => spawnSync('/usr/bin/sandbox-exec', ['-p', selected, ...command], { cwd: paths.cwd, env: agy.env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] })
      // script(1) gives the command a new terminal of its own, through libc openpty() and login_tty(). Its stdin must be
      // /dev/null or a terminal: Node pipes are sockets, which script refuses.
      const inTerminal = (command: string[]) => ['/usr/bin/script', '-q', '/dev/null', ...command]
      return { paths, script, env: agy.env, policy, otherPolicy: other.policy!, run, inTerminal }
    }

    it('lets agy allocate its own terminals: the Go sequence round-trips, a libc shell runs, and the window size changes', () => {
      const { script, otherPolicy, run, inTerminal } = setup()
      const go = run(['/usr/bin/perl', script, 'allocate'])
      expect(go.stdout.trim(), go.stderr).toMatch(/^name=\/dev\/ttys[0-9]+ setsize=ok size=31x97 echo=marker$/)
      const shell = run(inTerminal(['/bin/sh', '-c', 'stty rows 33 cols 77; stty size; tty; echo pty-ok']))
      expect(shell.status, shell.stderr).toBe(0)
      expect(shell.stdout.replaceAll('\r', '')).toMatch(/33 77\n\/dev\/ttys[0-9]+\npty-ok\n/)
      // Every other Agent's policy, and agy's before this change: both fail before a shell starts, as `failed to create PTY` did.
      expect(run(['/usr/bin/perl', script, 'allocate'], otherPolicy).stdout.trim()).toBe('ptmx=EPERM')
      const refused = run(inTerminal(['/bin/sh', '-c', 'echo pty-ok']), otherPolicy)
      expect([refused.status === 0, refused.stdout.includes('pty-ok')]).toEqual([false, false])
    })

    it('keeps every other terminal closed: the author’s, another sandbox’s, and a name reused after release', async () => {
      const { paths, script, env, policy, run } = setup()
      const closed = 'read=EPERM write=EPERM readwrite=EPERM'
      const attempt = (path: string) => run(['/usr/bin/perl', script, 'attempt', path]).stdout.trim()
      const children: ChildProcess[] = []
      const start = (command: string, args: string[]) => {
        const child = spawn(command, args, { cwd: paths.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
        children.push(child)
        const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
        return {
          send: (line: string) => child.stdin!.write(`${line}\n`),
          next: async () => {
            const { value, done } = await lines.next()
            if (done) throw new Error('terminal helper exited')
            return value as string
          },
        }
      }
      const name = (line: string) => line.replace(/^name=/, '')
      try {
        // A terminal like the author's own: allocated outside every sandbox, same user, mode 0620.
        const host = start('/usr/bin/perl', [script, 'hold'])
        const hostName = name(await host.next())
        expect(hostName).toMatch(/^\/dev\/ttys[0-9]+$/)
        const info = statSync(hostName)
        expect([info.uid, info.mode & 0o777]).toEqual([process.getuid!(), 0o620])
        expect(attempt(hostName)).toBe(closed)
        // Another session's sandbox, with the same policy, holding a terminal of its own.
        const other = start('/usr/bin/sandbox-exec', ['-p', policy, '/usr/bin/perl', script, 'hold'])
        const otherName = name(await other.next())
        expect(otherName).toMatch(/^\/dev\/ttys[0-9]+$/)
        expect(attempt(otherName)).toBe(closed)
        other.send(`attempt ${otherName}`)
        expect(await other.next()).toBe('read=ok write=ok readwrite=ok')
        // Released and handed to the author, the same name stays closed to the sandbox that had it.
        other.send('release')
        expect(await other.next()).toBe('released')
        host.send(`reuse ${otherName}`)
        expect(name(await host.next())).toBe(otherName)
        other.send(`attempt ${otherName}`)
        expect(await other.next()).toBe(closed)
      } finally {
        for (const child of children) child.kill('SIGKILL')
      }
    }, 30_000)

    it('denies TIOCSTI on every terminal while other ioctls work, and starts Agents without a controlling terminal', () => {
      const { paths, script, env, policy, run, inTerminal } = setup()
      const outside = (command: string[]) => spawnSync(command[0]!, command.slice(1), { cwd: paths.cwd, env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] })
      // Outside Seatbelt the kernel accepts TIOCSTI on the caller's own terminal (macOS 27), so the denials below come from
      // the policy. The character lands in the probe's new terminal, never a real one.
      expect(outside(inTerminal(['/usr/bin/perl', script, 'inject'])).stdout).toContain('inject=ok')
      // On a terminal the sandbox allocated, and on one it inherited as its controlling terminal.
      expect(run(inTerminal(['/usr/bin/perl', script, 'inject'])).stdout).toContain('inject=EPERM')
      expect(outside(inTerminal(['/usr/bin/sandbox-exec', '-p', policy, '/usr/bin/perl', script, 'inject'])).stdout).toContain('inject=EPERM')
      expect(run(inTerminal(['/usr/bin/perl', script, 'resize'])).stdout).toContain('resize=ok')
      // studiod started from a terminal has one: an attached child could reach it through /dev/tty, the Agent cannot.
      const policyFile = join(paths.root, 'agy.sb')
      writeFileSync(policyFile, policy)
      const driver = join(paths.root, 'driver.mjs')
      writeFileSync(driver, `
        import { closeSync, openSync, readFileSync } from 'node:fs'
        import { spawn } from 'node:child_process'
        const [killTree, policyFile] = process.argv.slice(2)
        const { spawnAgentProcess } = await import(killTree)
        const probe = ['-p', readFileSync(policyFile, 'utf8'), process.execPath, '-e', "try { require('node:fs').openSync('/dev/tty', 'r+'); console.log('opened') } catch (error) { console.log(error.code) }"]
        const output = child => new Promise(resolve => { let text = ''; child.stdout.on('data', chunk => { text += chunk }); child.once('close', () => resolve(text.trim())) })
        try { closeSync(openSync('/dev/tty', 'r+')); console.log('parent=opened') } catch (error) { console.log('parent=' + error.code) }
        console.log('attached=' + await output(spawn('/usr/bin/sandbox-exec', probe, { stdio: ['ignore', 'pipe', 'ignore'] })))
        console.log('detached=' + await output(spawnAgentProcess('/usr/bin/sandbox-exec', probe, { env: { PATH: '/usr/bin:/bin' } })))
      `)
      const killTree = pathToFileURL(fileURLToPath(new URL('./kill-tree.ts', import.meta.url))).href
      const detached = outside(inTerminal([process.execPath, driver, killTree, policyFile]))
      expect(detached.stdout.replaceAll('\r', ''), detached.stderr).toMatch(/parent=opened\n(.*\n)*attached=opened\n(.*\n)*detached=ENXIO/)
    }, 30_000)

    it('gives a command in its own terminal no way to provider keys, application secrets or the Keychain', () => {
      const { paths, run, inTerminal } = setup()
      const secret = `file-secret-${randomUUID()}`
      const files = [join(paths.dataDir, 'providers.json'), join(paths.dataDir, 'run', 'studiod.token'), join(paths.dataDir, 'app.db'), join(paths.home, '.gemini', 'oauth_creds.json'), join(paths.home, '.ssh', 'id_fake')]
      for (const file of files) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, secret) }
      const service = 'vis-creative.provider.test'
      const account = `sandbox-pty-${process.pid}-${randomUUID()}`
      const keychainSecret = `keychain-secret-${randomUUID()}`
      let created = false
      let removed: number | null = null
      let shown = ''
      try {
        const add = spawnSync('/usr/bin/security', ['-i'], { input: `add-generic-password -a ${account} -s ${service} -w ${keychainSecret}\n`, encoding: 'utf8', timeout: 15_000 })
        expect(add.status).toBe(0)
        created = true
        expect(spawnSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], { encoding: 'utf8', timeout: 15_000 }).stdout.trim()).toBe(keychainSecret)
        const probe = run(inTerminal(['/bin/sh', '-c', 'tty; service=$1; account=$2; shift 2; for file do /bin/cat "$file" && echo read-file; done; /usr/bin/security find-generic-password -s "$service" -a "$account" -w && echo keychain-read; echo terminal-ok', 'sh', service, account, ...files]))
        shown = probe.stdout + probe.stderr
      } finally {
        if (created) removed = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], { encoding: 'utf8', timeout: 15_000 }).status
      }
      // Checked after the finally block so a failed cleanup never hides the probe's own failure.
      expect(removed).toBe(0)
      expect(shown).toMatch(/\/dev\/ttys[0-9]+/)
      expect(shown).toContain('terminal-ok')
      for (const marker of ['read-file', 'keychain-read', secret, keychainSecret]) expect(shown).not.toContain(marker)
    }, 60_000)
  })
})
