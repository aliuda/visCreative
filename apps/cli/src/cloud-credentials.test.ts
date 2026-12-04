import { ChildProcess, execFile } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, chmodSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalOrigin, assertGrantId, CloudCredentialError, credentialFile, deleteCredential, DPAPI_SCRIPT, dpapiLaunch, dpapiProtector, loadCredential, saveCredential, type TokenProtector,
} from './cloud-credentials'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return { ...original, execFile: vi.fn(original.execFile) }
})

const GRANT_A = `mg_${'a'.repeat(26)}`
const GRANT_B = `mg_${'b'.repeat(26)}`
// Fake tokens only; never a real grant
const tokenOf = (c: string) => `vcm_${c.repeat(43)}`

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-mcp-cred-'))
  dirs.push(dir)
  // A reversible stand-in for DPAPI so the binding matrix runs the same on every platform
  const protector: TokenProtector = {
    kind: process.platform === 'win32' ? 'dpapi' : 'none',
    async protect(token, entropy) { return Buffer.from(`${entropy}|${token}`).toString('base64') },
    async unprotect(sealed, entropy) {
      const [bound, token] = Buffer.from(sealed, 'base64').toString().split('|')
      if (bound !== entropy) throw new CloudCredentialError('cloud.store_invalid', 'Wrong entropy')
      return token!
    },
  }
  return { dir, options: { env: { XDG_CONFIG_HOME: dir } as Record<string, string | undefined>, protector } }
}

describe('cloud credential origin', () => {
  it('canonicalizes to scheme, lowercase ASCII host and non-default port only', () => {
    expect(canonicalOrigin('HTTPS://Cloud.Example:443/')).toBe('https://cloud.example')
    expect(canonicalOrigin('https://cloud.example:8443')).toBe('https://cloud.example:8443')
    expect(canonicalOrigin('https://bücher.example')).toBe('https://xn--bcher-kva.example')
    expect(canonicalOrigin('http://localhost:8787', { dev: true })).toBe('http://localhost:8787')
    expect(canonicalOrigin('http://127.0.0.1', { dev: true })).toBe('http://127.0.0.1')
  })

  it('refuses http without --dev or off loopback, paths, queries, fragments, credentials and other schemes', () => {
    for (const bad of ['http://localhost:8787', 'http://cloud.example', 'https://cloud.example/v1', 'https://cloud.example/?a=1', 'https://cloud.example/#x',
      'https://user:pw@cloud.example', 'ftp://cloud.example', 'cloud.example', ' https://cloud.example', 'https://cloud.example\\x', '']) {
      expect(() => canonicalOrigin(bad), bad).toThrow()
    }
    expect(() => canonicalOrigin('http://203.0.113.5', { dev: true })).toThrow()
    expect(() => canonicalOrigin('http://[::1]:80', { dev: true })).toThrow()
    // The message never echoes the input, which may be a misplaced token
    expect(() => canonicalOrigin(`https://x/${tokenOf('Z')}`)).toThrow(expect.objectContaining({ message: expect.not.stringContaining('vcm_') }))
    expect(() => assertGrantId('mg_short')).toThrow()
  })
})

describe('cloud credential store', () => {
  it('binds each record to its exact (origin, grant) pair across two origins', async () => {
    const { options } = store()
    const one = 'https://one.example'
    const two = 'https://two.example'
    await saveCredential({ origin: one, grantId: GRANT_A, token: tokenOf('A') }, options)
    await saveCredential({ origin: two, grantId: GRANT_A, token: tokenOf('B') }, options)
    expect((await loadCredential(one, GRANT_A, options)).credential.token).toBe(tokenOf('A'))
    expect((await loadCredential(two, GRANT_A, options)).credential.token).toBe(tokenOf('B'))
    await expect(loadCredential(one, GRANT_B, options)).rejects.toMatchObject({ reason: 'cloud.not_logged_in' })
    await expect(loadCredential('https://three.example', GRANT_A, options)).rejects.toMatchObject({ reason: 'cloud.not_logged_in' })

    // A record copied under another pair's file name is refused instead of sending origin one's token to origin two
    copyFileSync(credentialFile(one, GRANT_A, options.env), credentialFile(two, GRANT_A, options.env))
    await expect(loadCredential(two, GRANT_A, options)).rejects.toMatchObject({ reason: 'cloud.store_mismatch' })

    expect(deleteCredential(two, GRANT_A, options)).toBe(true)
    expect((await loadCredential(one, GRANT_A, options)).credential.token).toBe(tokenOf('A'))
    expect(deleteCredential(two, GRANT_A, options)).toBe(false)
  })

  it('seals the token at rest with entropy bound to the pair', async () => {
    const { options } = store()
    await saveCredential({ origin: 'https://one.example', grantId: GRANT_A, token: tokenOf('Q') }, options)
    const file = credentialFile('https://one.example', GRANT_A, options.env)
    const record = JSON.parse(readFileSync(file, 'utf8'))
    expect(record).toMatchObject({ version: 1, origin: 'https://one.example', grantId: GRANT_A })
    expect(readFileSync(file, 'utf8')).not.toContain(tokenOf('Q'))
  })

  it.skipIf(process.platform === 'win32')('uses 0600 files in a 0700 directory and refuses a file others can read', async () => {
    const { options } = store()
    await saveCredential({ origin: 'https://one.example', grantId: GRANT_A, token: tokenOf('A') }, { ...options, protector: undefined as never })
    const file = credentialFile('https://one.example', GRANT_A, options.env)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)
    chmodSync(file, 0o644)
    await expect(loadCredential('https://one.example', GRANT_A, { env: options.env })).rejects.toMatchObject({ reason: 'cloud.store_insecure' })
  })

  it('accepts the CI variables only when their origin and grant match the configured pair', async () => {
    const { options } = store()
    const env = (extra: Record<string, string>) => ({ ...options, env: { ...options.env, VIS_CLOUD_MCP_TOKEN: tokenOf('C'), ...extra } })
    const origin = 'https://cloud.example'
    await expect(loadCredential(origin, GRANT_A, env({}))).rejects.toMatchObject({ reason: 'cloud.env_mismatch' })
    await expect(loadCredential(origin, GRANT_A, env({ VIS_CLOUD_MCP_ORIGIN: origin }))).rejects.toMatchObject({ reason: 'cloud.env_mismatch' })
    await expect(loadCredential(origin, GRANT_A, env({ VIS_CLOUD_MCP_ORIGIN: 'https://evil.example', VIS_CLOUD_MCP_GRANT: GRANT_A }))).rejects.toMatchObject({ reason: 'cloud.env_mismatch' })
    await expect(loadCredential(origin, GRANT_A, env({ VIS_CLOUD_MCP_ORIGIN: origin, VIS_CLOUD_MCP_GRANT: GRANT_B }))).rejects.toMatchObject({ reason: 'cloud.env_mismatch' })
    const loaded = await loadCredential(origin, GRANT_A, env({ VIS_CLOUD_MCP_ORIGIN: 'HTTPS://Cloud.Example:443', VIS_CLOUD_MCP_GRANT: GRANT_A }))
    expect(loaded).toMatchObject({ source: 'env', credential: { token: tokenOf('C') }, warning: expect.stringContaining('CI') })
    expect(loaded.warning).not.toContain('vcm_')
  })

  // Allow all three calls to reach the helper's own 10-second deadline if PowerShell stalls.
  it.skipIf(process.platform !== 'win32')('round-trips through real DPAPI and refuses another pair\'s entropy', async () => {
    const options = { env: store().options.env }
    const origin = 'https://cloud.example'
    const file = await saveCredential({ origin, grantId: GRANT_A, token: tokenOf('D') }, options)
    const contents = readFileSync(file, 'utf8')
    expect(contents).not.toContain(tokenOf('D'))
    expect((await loadCredential(origin, GRANT_A, options)).credential.token).toBe(tokenOf('D'))
    // Update the copied record's metadata so only the DPAPI entropy check can reject it.
    writeFileSync(credentialFile(origin, GRANT_B, options.env), JSON.stringify({ ...JSON.parse(contents), grantId: GRANT_B }))
    await expect(loadCredential(origin, GRANT_B, options)).rejects.toMatchObject({
      reason: 'cloud.store_invalid', message: 'The stored credential cannot be decrypted; run vis mcp --cloud login again',
    })
  }, 35_000)

  it('rejects malformed DPAPI base64 as an invalid stored credential', async () => {
    await expect(dpapiProtector.unprotect('AAA', 'pair')).rejects.toMatchObject({ reason: 'cloud.store_invalid' })
  })

  it.skipIf(process.platform !== 'win32')('reports an unavailable PowerShell with valid DPAPI ciphertext', async () => {
    const { dir, options: { env } } = store()
    const origin = 'https://cloud.example'
    await saveCredential({ origin, grantId: GRANT_A, token: tokenOf('D') }, { env })

    vi.stubEnv('SystemRoot', join(dir, 'missing-windows'))
    try {
      await expect(loadCredential(origin, GRANT_A, { env })).rejects.toMatchObject({
        reason: 'cloud.store_failed', message: 'DPAPI helper failed during startup',
      })
    } finally {
      vi.unstubAllEnvs()
    }
  }, 15_000)

  it.skipIf(process.platform !== 'win32').each([
    { failure: 'launch failure', processError: { code: 'ENOENT' }, phase: '', message: 'DPAPI helper failed during startup' },
    { failure: 'maxBuffer overflow', processError: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGTERM' }, phase: 'DPAPI call', message: 'DPAPI helper failed during DPAPI call' },
    { failure: 'unexpected exit', processError: { code: 1 }, phase: 'DPAPI call', message: 'DPAPI helper failed during DPAPI call' },
    { failure: 'timeout', processError: { code: null, killed: true, signal: 'SIGTERM' }, phase: 'assembly load', message: 'DPAPI helper timed out during assembly load' },
  ] as const)('reports $failure with valid DPAPI ciphertext using only a fixed diagnostic', async ({ processError, phase, message }) => {
    const options = { env: store().options.env }
    const origin = 'https://cloud.example'
    const token = tokenOf('D')
    await saveCredential({ origin, grantId: GRANT_A, token }, options)

    vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
      const error = Object.assign(new Error(token), processError)
      queueMicrotask(() => callback?.(error, token, `${phase}\r\n${token}`))
      return new ChildProcess()
    })
    await expect(loadCredential(origin, GRANT_A, options)).rejects.toMatchObject({ reason: 'cloud.store_failed', message })
  }, 15_000)
})

describe('cloud credentials, round 2', () => {
  it('refuses paths and dot segments that URL parsing would fold away', () => {
    for (const bad of ['https://example.org/area/..', 'https://example.org/.', 'https://example.org/..', 'https://example.org//', 'https://example.org/%2e']) {
      expect(() => canonicalOrigin(bad), bad).toThrow()
    }
    expect(canonicalOrigin('https://example.org/')).toBe('https://example.org')
  })

  it.skipIf(process.platform !== 'win32')('launches the system PowerShell by absolute path with a constant script and a minimal env', () => {
    const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE, PATH: 'C:\workspace',
      VIS_CLOUD_MCP_TOKEN: tokenOf('E'), VIS_CLOUD_MCP_ORIGIN: 'https://x.example', DEEPSEEK_API_KEY: 'parent-secret' }
    const launch = dpapiLaunch(env)
    expect(launch.file.toLowerCase()).toBe(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase())
    expect(Object.keys(launch.env).sort()).toEqual(['SystemRoot', 'TEMP', 'USERPROFILE'])
    expect(JSON.stringify(launch)).not.toContain('vcm_')
    expect(JSON.stringify(launch)).not.toContain('parent-secret')
    // The program text never varies with the data, so Script Block Logging cannot capture a token
    expect(launch.args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand'])
    expect(Buffer.from(launch.args.at(-1)!, 'base64').toString('utf16le')).toBe(DPAPI_SCRIPT)
    expect(DPAPI_SCRIPT).not.toMatch(/FromBase64String\('/)
    expect(() => dpapiLaunch({ SystemRoot: 'C:\no-such-windows' })).toThrow()
  })
})
