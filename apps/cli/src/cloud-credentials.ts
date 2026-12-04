// RFC C019 §4.6: a cloud MCP credential is the triple { origin, grantId, token }, and every lookup is keyed by the configured
// (origin, grantId) pair, so one machine holding grants for two servers can never send a token to the wrong origin.
// Nothing here ever puts the token in argv, the environment of a child process, an error message or a log line.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MCP_GRANT_ID_RE, MCP_TOKEN_RE } from '@vis/protocol'

export type CloudCredential = { origin: string; grantId: string; token: string }
export type CredentialSource = 'file' | 'env'

export class CloudCredentialError extends Error {
  constructor(readonly reason: string, message: string) { super(message) }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1'])

/**
 * Canonical origin: https (http only for localhost/127.0.0.1 with --dev), lowercase IDNA ASCII host, default port elided,
 * and nothing after the authority. Rejected input is never echoed, since a confused user may paste a token here.
 */
export function canonicalOrigin(input: string, options: { dev?: boolean } = {}): string {
  const invalid = () => new CloudCredentialError('cloud.invalid_server', 'The --server value must be an origin such as https://viscreative.example')
  if (!input || input.length > 2048 || /[\s\\\x00-\x1f\x7f@?#]/.test(input)) throw invalid()
  // Judge the raw text: URL parsing would fold a path such as /area/.. back into '/'
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]+\/?$/.test(input)) throw invalid()
  let url: URL
  try { url = new URL(input) } catch { throw invalid() }
  if (url.username || url.password || url.search || url.hash || !url.hostname || (url.pathname !== '/' && url.pathname !== '')) throw invalid()
  // A trailing path segment such as "https://host/x" was rejected above; "https://host/" and "https://host" are the same origin
  if (url.protocol === 'http:') {
    if (!options.dev || !LOOPBACK.has(url.hostname)) {
      throw new CloudCredentialError('cloud.insecure_server', 'Plain http is allowed only for localhost or 127.0.0.1 with --dev')
    }
  } else if (url.protocol !== 'https:') throw invalid()
  // WHATWG URL already lowercases the host, converts IDNA to ASCII and drops the scheme's default port
  return `${url.protocol}//${url.host}`
}

export function assertGrantId(grantId: string): string {
  if (!MCP_GRANT_ID_RE.test(grantId)) throw new CloudCredentialError('cloud.invalid_grant', 'The --grant value must look like mg_ followed by 26 letters a-z or digits 2-7')
  return grantId
}

export function assertToken(token: string): string {
  if (!MCP_TOKEN_RE.test(token)) throw new CloudCredentialError('cloud.invalid_token', 'The token must be vcm_ followed by 43 base64url characters')
  return token
}

// -- File store ---------------------------------------------------------------------------

/** Protects the token at rest. POSIX relies on 0600/0700 permissions; Windows uses DPAPI for the current user. */
export type TokenProtector = {
  kind: 'none' | 'dpapi'
  protect(token: string, entropy: string): Promise<string>
  unprotect(sealed: string, entropy: string): Promise<string>
}

export type CredentialStoreOptions = {
  env: Record<string, string | undefined>
  platform?: NodeJS.Platform
  /** Overrides the protector, for tests on platforms without DPAPI */
  protector?: TokenProtector
}

type StoredRecord = { version: 1; origin: string; grantId: string; protection: 'none' | 'dpapi'; token: string }

export function credentialDir(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const base = env.XDG_CONFIG_HOME || (platform === 'win32' ? env.APPDATA || join(homedir(), 'AppData', 'Roaming') : join(homedir(), '.config'))
  return join(base, 'vis', 'mcp-grants')
}

export function credentialFile(origin: string, grantId: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const name = createHash('sha256').update(`${origin}\0${grantId}`).digest('hex')
  return join(credentialDir(env, platform), `${name}.json`)
}

// DPAPI entropy ties the sealed token to its record, so a sealed value copied into another grant's file does not open
const entropyOf = (origin: string, grantId: string) => `viscreative-mcp-grant\0${origin}\0${grantId}`

function protectorFor(options: CredentialStoreOptions): TokenProtector {
  if (options.protector) return options.protector
  return (options.platform ?? process.platform) === 'win32' ? dpapiProtector : plainProtector
}

const plainProtector: TokenProtector = {
  kind: 'none',
  async protect(token) { return token },
  async unprotect(sealed) { return sealed },
}

export async function saveCredential(credential: CloudCredential, options: CredentialStoreOptions): Promise<string> {
  const platform = options.platform ?? process.platform
  assertToken(credential.token)
  const protector = protectorFor(options)
  const dir = credentialDir(options.env, platform)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (platform !== 'win32') chmodSync(dir, 0o700)
  const record: StoredRecord = {
    version: 1, origin: credential.origin, grantId: credential.grantId, protection: protector.kind,
    token: await protector.protect(credential.token, entropyOf(credential.origin, credential.grantId)),
  }
  const file = credentialFile(credential.origin, credential.grantId, options.env, platform)
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw new CloudCredentialError('cloud.store_failed', `Cannot write the credential file: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)
  }
  return file
}

async function readFileCredential(origin: string, grantId: string, options: CredentialStoreOptions): Promise<CloudCredential | undefined> {
  const platform = options.platform ?? process.platform
  const file = credentialFile(origin, grantId, options.env, platform)
  let stat
  try { stat = lstatSync(file) } catch { return undefined }
  if (!stat.isFile()) throw new CloudCredentialError('cloud.store_invalid', 'The credential file is not a regular file')
  if (platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new CloudCredentialError('cloud.store_insecure', 'The credential file is readable by other users; log in again to rewrite it with mode 0600')
  }
  let record: Partial<StoredRecord>
  try { record = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new CloudCredentialError('cloud.store_invalid', 'The credential file cannot be read; run vis mcp --cloud login again') }
  // The file name is only a hash; the content must name the same pair or it belongs to someone else
  if (record.version !== 1 || record.origin !== origin || record.grantId !== grantId || typeof record.token !== 'string') {
    throw new CloudCredentialError('cloud.store_mismatch', 'The stored credential does not match this --server and --grant')
  }
  const protector = protectorFor(options)
  if (record.protection !== protector.kind) throw new CloudCredentialError('cloud.store_invalid', 'The credential file was written by another platform; run vis mcp --cloud login again')
  let token: string
  try {
    token = await protector.unprotect(record.token, entropyOf(origin, grantId))
  } catch (error) {
    if (error instanceof CloudCredentialError) throw error
    throw new CloudCredentialError('cloud.store_failed', 'Could not use the credential protector')
  }
  if (!MCP_TOKEN_RE.test(token)) throw new CloudCredentialError('cloud.store_invalid', 'The stored credential is malformed; run vis mcp --cloud login again')
  return { origin, grantId, token }
}

/**
 * Lookup in RFC order for the configured pair: the credential file, then the CI variables. The CI variables are used only
 * when their origin and grant equal the configured ones after canonicalization.
 */
export async function loadCredential(origin: string, grantId: string, options: CredentialStoreOptions & { dev?: boolean }): Promise<{ credential: CloudCredential; source: CredentialSource; warning?: string }> {
  const stored = await readFileCredential(origin, grantId, options)
  if (stored) return { credential: stored, source: 'file' }
  const { VIS_CLOUD_MCP_TOKEN: token, VIS_CLOUD_MCP_ORIGIN: envOrigin, VIS_CLOUD_MCP_GRANT: envGrant } = options.env
  if (token !== undefined) {
    let matches = false
    try { matches = !!envOrigin && !!envGrant && canonicalOrigin(envOrigin, options) === origin && envGrant === grantId } catch { matches = false }
    if (!matches) throw new CloudCredentialError('cloud.env_mismatch', 'VIS_CLOUD_MCP_TOKEN needs VIS_CLOUD_MCP_ORIGIN and VIS_CLOUD_MCP_GRANT equal to --server and --grant')
    if (!MCP_TOKEN_RE.test(token)) throw new CloudCredentialError('cloud.invalid_token', 'VIS_CLOUD_MCP_TOKEN is malformed')
    return { credential: { origin, grantId, token }, source: 'env', warning: 'Using VIS_CLOUD_MCP_TOKEN from the environment; this is meant for CI only' }
  }
  throw new CloudCredentialError('cloud.not_logged_in', `No saved token for ${grantId} on ${origin}; run: vis mcp --cloud login --grant ${grantId} --server ${origin}`)
}

/** Removes only the record for this exact pair. */
export function deleteCredential(origin: string, grantId: string, options: CredentialStoreOptions): boolean {
  const file = credentialFile(origin, grantId, options.env, options.platform ?? process.platform)
  try { lstatSync(file) } catch { return false }
  rmSync(file, { force: true })
  return true
}

// -- Windows DPAPI -------------------------------------------------------------------------

function invalidDpapiCredential(): CloudCredentialError {
  return new CloudCredentialError('cloud.store_invalid', 'The stored credential cannot be decrypted; run vis mcp --cloud login again')
}

function isDpapiBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
}

/**
 * Seals with DPAPI (CurrentUser scope) through Windows PowerShell. The script is a constant, so Script Block Logging can
 * record it without recording a secret. The action and base64 payload lines arrive on stdin.
 */
export const dpapiProtector: TokenProtector = {
  kind: 'dpapi',
  async protect(token, entropy) { return dpapi('protect', Buffer.from(token, 'utf8').toString('base64'), entropy) },
  async unprotect(sealed, entropy) {
    if (!isDpapiBase64(sealed)) throw invalidDpapiCredential()
    return Buffer.from(await dpapi('unprotect', sealed, entropy), 'base64').toString('utf8')
  },
}

const DPAPI_PHASE = {
  input: 'input',
  assembly: 'assembly load',
  crypto: 'DPAPI call',
  output: 'output',
}
const DPAPI_DECRYPT_REJECTED = 3

// Loading the framework assembly directly avoids the module discovery triggered by Add-Type.
export const DPAPI_SCRIPT = "$ErrorActionPreference = 'Stop'; try { "
  + `[Console]::Error.WriteLine('${DPAPI_PHASE.input}'); `
  + '$in = [Console]::In; $action = $in.ReadLine(); $data = [Convert]::FromBase64String($in.ReadLine()); $entropy = [Convert]::FromBase64String($in.ReadLine()); '
  + `[Console]::Error.WriteLine('${DPAPI_PHASE.assembly}'); `
  + "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); "
  + "$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser; "
  + `[Console]::Error.WriteLine('${DPAPI_PHASE.crypto}'); `
  + "if ($action -eq 'protect') { $out = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope) } "
  + "elseif ($action -eq 'unprotect') { "
  + 'try { $out = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope) } '
  + `catch [Security.Cryptography.CryptographicException] { exit ${DPAPI_DECRYPT_REJECTED} } } else { exit 2 }; `
  + `[Console]::Error.WriteLine('${DPAPI_PHASE.output}'); `
  + '[Console]::Out.Write([Convert]::ToBase64String($out)); exit 0 } catch { exit 1 }'

// Only what PowerShell needs to start; VIS_CLOUD_MCP_* and every other parent variable stay behind
const DPAPI_ENV_KEYS = ['SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE'] as const
const DPAPI_TIMEOUT_MS = 10_000

/** The system Windows PowerShell by absolute path (never a name the workspace could shadow), its constant argv and env. */
export function dpapiLaunch(env: Record<string, string | undefined> = process.env): { file: string; args: string[]; env: Record<string, string> } {
  const file = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!existsSync(file)) throw new Error('Windows PowerShell was not found')
  const childEnv: Record<string, string> = {}
  for (const key of DPAPI_ENV_KEYS) if (env[key]) childEnv[key] = env[key]
  // The constant script goes in argv as UTF-16LE base64. Only Console.In consumes the input data.
  return { file, args: ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', Buffer.from(DPAPI_SCRIPT, 'utf16le').toString('base64')], env: childEnv }
}

function dpapi(action: 'protect' | 'unprotect', base64: string, entropy: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const launch = dpapiLaunch()
    const input = `${action}\n${base64}\n${Buffer.from(entropy, 'utf8').toString('base64')}\n`
    const child = execFile(launch.file, launch.args, {
      env: launch.env, windowsHide: true, timeout: DPAPI_TIMEOUT_MS, maxBuffer: 16 * 1024,
    }, (error, stdout, stderr) => {
      const result = stdout.trim()
      if (!error && isDpapiBase64(result)) {
        resolve(result)
        return
      }
      // PowerShell errors can contain input. Only fixed phase names may enter an error message.
      const lines = stderr.split(/\r?\n/)
      const stage = Object.values(DPAPI_PHASE).findLast(phase => lines.includes(phase)) ?? 'startup'
      if (action === 'unprotect' && error?.code === DPAPI_DECRYPT_REJECTED && stage === DPAPI_PHASE.crypto) {
        reject(invalidDpapiCredential())
        return
      }
      const timedOut = error?.killed && error.signal === 'SIGTERM' && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      reject(new CloudCredentialError('cloud.store_failed', `DPAPI helper ${timedOut ? 'timed out' : 'failed'} during ${stage}`))
    })
    // An early process exit can close stdin mid-write. execFile reports that exit separately.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  }).catch(error => {
    if (error instanceof CloudCredentialError) throw error
    throw new CloudCredentialError('cloud.store_failed', 'DPAPI helper failed during startup')
  })
}
