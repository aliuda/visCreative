import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { isWithin, pathsOverlap, segmentsWithin } from './containment'

const ENVIRONMENT = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'] as const

// macOS: the native call returns the stored spelling, while JS realpath keeps a case alias such as /Users/me/DATA. Elsewhere
// the JS call stays, since the native one rewrites mapped and substituted drives on Windows.
const realpath = process.platform === 'darwin' ? realpathSync.native : realpathSync

// For nonexistent paths, still resolve existing parent symlinks and dangling symlinks so /var, /private/var or a link
// whose target does not exist yet cannot bypass the policy.
function canonical(path: string): string {
  const seen = new Set<string>()
  const step = (target: string): string => {
    const absolute = resolve(target)
    if (existsSync(absolute)) return realpath(absolute)
    try {
      if (lstatSync(absolute).isSymbolicLink()) {
        if (seen.has(absolute)) return absolute
        seen.add(absolute)
        return step(resolve(dirname(absolute), readlinkSync(absolute)))
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
    const parent = dirname(absolute)
    return parent === absolute ? absolute : join(step(parent), basename(absolute))
  }
  return step(path)
}

function homePaths(home: string, entries: readonly string[]) {
  const paths: string[] = []
  const patterns: { directory: string; regex: string }[] = []
  for (const path of new Set(entries)) {
    const expanded = path.startsWith('~/') ? join(home, path.slice(2)) : resolve(path)
    const name = basename(expanded)
    if (!name.includes('*')) { paths.push(expanded); continue }
    const directory = dirname(expanded)
    const regex = '/' + [...name].map(char => char === '*' ? '[^/]*' : /[a-zA-Z0-9_-]/.test(char) ? char : `[${char}]`).join('') + '$'
    patterns.push({ directory, regex })
    const match = new RegExp(regex)
    // Resolve existing backup symlinks, while the regex also protects future names.
    if (existsSync(directory)) paths.push(...readdirSync(directory).filter(entry => match.test('/' + entry)).map(entry => join(directory, entry)))
  }
  return { paths, patterns }
}

function agentPrivatePaths(home: string, agent: SandboxAgent) {
  const own = `~/${agent.runtimeDirectory}`
  return homePaths(home, (agent.forbiddenPaths ?? []).filter(path => path !== own && !path.startsWith(own + '/') && !agent.runtimePaths?.some(entry => path === `~/${entry}`)))
}

function agentRuntimePaths(home: string, agent: SandboxAgent) {
  return homePaths(home, (agent.runtimePaths ?? []).map(path => `~/${path}`))
}

function runtimePattern(pattern: { directory: string; regex: string }): string {
  // Seatbelt treats escaped operators differently from JS; character classes preserve literal directory names.
  const directory = [...canonical(pattern.directory)].map(char => {
    if (char === '[' || char === ']') return `[${char}]`
    if (char === '^') return '[\\^]'
    if (char === '\\') return '[\\\\]'
    return /[.*+?${}()|]/.test(char) ? `[${char}]` : char
  }).join('')
  return `^${directory}${pattern.regex}`
}

export type SandboxAgent = {
  envPassthrough: readonly string[]
  runtimeDirectory: string
  runtimeHomeVariable?: string
  /** Opt in to a fixed application-owned runtime directory. */
  dataRuntimeDirectory?: 'agents/claude' | 'agents/agy' | 'agents/agy-keychain'
  /** Protect application-managed files from the Agent and its subprocesses. */
  readOnlyRuntimeFiles?: readonly string[]
  /** Additional home-relative runtime files, including backup-name patterns. */
  runtimePaths?: readonly string[]
  forbiddenPaths?: readonly string[]
  /**
   * macOS only: canonical executables that may start /usr/bin/security against the user's login Keychain. Entries that are
   * not canonical, or that any sandbox could write or replace, are dropped. Leave unset unless the Agent's own sign-in lives
   * in the Keychain.
   */
  keychainClients?: readonly string[]
  /**
   * With keychainClients: runtime-relative files and directories that configure programs a client starts itself, such as
   * MCP servers, hooks and plugins. Nothing in the sandbox may write them, or remove the directories above them, while the
   * Keychain is open. A link on the way, or a name outside [A-Za-z0-9._-], keeps the Keychain closed.
   */
  keychainLockedPaths?: readonly string[]
  /**
   * With keychainClients: name prefixes, such as `.agent`, that nothing in the sandbox may read or write anywhere while the
   * Keychain is open. For configuration that processes outside this sandbox can write, like a workspace other sessions share.
   */
  keychainHiddenNames?: readonly string[]
  /**
   * macOS only: lets the Agent allocate pseudo-terminals for the commands it runs itself, as agy's run_command does. Leave
   * unset unless the Agent cannot run commands without one.
   */
  allowPty?: boolean
}

const DEFAULT_SANDBOX_AGENT: SandboxAgent = { envPassthrough: [], runtimeDirectory: '.codex', runtimeHomeVariable: 'CODEX_HOME' }
const DATA_RUNTIME_DIRECTORIES = new Set(['agents/claude', 'agents/agy', 'agents/agy-keychain'])

function readOnlyRuntimeRules(runtimeHome: string, files: readonly string[]) {
  if (!files.length) return []
  const root = canonical(runtimeHome)
  const parents = new Set<string>()
  const paths = new Set<string>()
  for (const file of files) {
    const parts = file.split(/[\\/]/)
    if (win32.parse(file).root || /[:\0]/.test(file) || parts.some(part => !part || part === '.' || part === '..')) {
      throw new Error('Unsafe read-only Agent runtime file')
    }
    let path = root
    for (const part of parts) {
      parents.add(path)
      path = join(path, part)
      try {
        if (lstatSync(path).isSymbolicLink()) throw new Error('Unsafe read-only Agent runtime file')
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      path = canonical(path)
      const fromRoot = relative(root, path)
      if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) throw new Error('Unsafe read-only Agent runtime file')
    }
    paths.add(path)
  }
  const literals = (entries: Set<string>) => [...entries].map(path => `(literal ${JSON.stringify(path)})`).join(' ')
  // A rename or unlink of any ancestor can remove or replace the protected file.
  return [`(deny file-write* ${literals(paths)})`, `(deny file-write-unlink ${literals(parents)})`]
}

const KEYCHAIN_TOOL = '/usr/bin/security'

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const inside = (path: string, root: string) => isWithin(root, path)
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

// APFS compares names after full Unicode case folding (probed on macOS 27): CONFIG, con\uFB01g and hoo\u212As.json, with a
// ligature or a Kelvin sign, open the same entries as the ASCII names. Seatbelt on macOS 27 also matched those spellings in
// probes, but that is undocumented, so the rules spell out every form that folds to them rather than rely on it. Escapes keep
// look-alikes such as the Kelvin sign and an ASCII K from being confused in review.
const LETTER_FOLDS: Record<string, string> = { s: '\u017F', k: '\u212A' }
const LIGATURES: Record<string, readonly string[]> = {
  ffi: ['\uFB03'], ffl: ['\uFB04'], ff: ['\uFB00'], fi: ['\uFB01'], fl: ['\uFB02'], ss: ['\u00DF', '\u1E9E'], st: ['\uFB05', '\uFB06'],
}
function folded(name: string): string {
  if (!name) return ''
  const char = name[0]!
  const lower = char.toLowerCase()
  const first = /[a-z]/i.test(char) ? (LETTER_FOLDS[lower] ? `(${lower}|${lower.toUpperCase()}|${LETTER_FOLDS[lower]})` : `[${lower}${lower.toUpperCase()}]`) : /[0-9_-]/.test(char) ? char : `[${char}]`
  const options = [first + folded(name.slice(1))]
  for (const [ascii, forms] of Object.entries(LIGATURES)) {
    if (name.toLowerCase().startsWith(ascii)) options.push(`(${forms.join('|')})${folded(name.slice(ascii.length))}`)
  }
  return options.length === 1 ? options[0]! : `(${options.join('|')})`
}
const literalRegex = (path: string) => [...path].map(char => /[A-Za-z0-9_/-]/.test(char) || char.charCodeAt(0) > 127 ? char : `[${char === '\\' || char === '^' ? `\\${char}` : char}]`).join('')

type KeychainAccess = { clients: string[]; locked: string[]; parents: string[]; hidden: string[] }

const identity = (path: string) => { try { const info = statSync(path); return `${info.dev}:${info.ino}` } catch { return undefined } }
/** The path and every directory above it, each with its filesystem identity, which case and Unicode aliases share. */
function ancestors(path: string): { path: string; id: string | undefined }[] {
  const chain: { path: string; id: string | undefined }[] = []
  for (let current = path; ; current = dirname(current)) {
    chain.push({ path: current, id: identity(current) })
    if (dirname(current) === current) return chain
  }
}

type Pattern = { directory: string; regex: string }
/**
 * Everything a sandbox in this process was allowed to write: workspaces, runtime homes and runtime files, plus the roots
 * studiod reserves at startup (effective runtime homes of every registered Agent, project directories and workspaces). A
 * Keychain client under any of them could be replaced by a sandboxed process, so it never qualifies. Kept for the life of
 * the process: a process started under an earlier grant may still be running.
 */
const grants: { roots: Set<string>; patterns: Map<string, Pattern>; trusted: Set<() => readonly string[]>; keptFromFull?: Set<string> } = { roots: new Set(), patterns: new Map(), trusted: new Set() }

function grant(dataDir: string | undefined, paths: readonly string[], patterns: readonly Pattern[] = []) {
  const data = dataDir ? canonical(dataDir) : undefined
  // Anything under the data directory is covered by the data directory itself, which keeps the set small.
  for (const path of paths.map(canonical)) grants.roots.add(data && inside(path, data) ? data : path)
  for (const pattern of patterns) {
    const entry = { directory: canonical(pattern.directory), regex: pattern.regex }
    grants.patterns.set(`${entry.directory}\0${entry.regex}`, entry)
  }
}

/** studiod: directories sandboxes may be given later, such as project directories and existing workspaces. */
export function reserveWritableRoots(paths: readonly string[]) { grant(undefined, paths) }

/**
 * studiod: an Agent's effective runtime home and files under this environment, as its sandbox would grant them. trusted names
 * the executables that ordinary sessions let into the Keychain, looked up again at each launch with full reach, which may not
 * write them (RFC 0062).
 */
export function reserveAgentRoots(options: { agent: SandboxAgent; env?: Record<string, string | undefined>; dataDir?: string; trusted?: () => readonly string[] }) {
  if (options.trusted) grants.trusted.add(options.trusted)
  const source = options.env ?? process.env
  const { home, runtimeHome } = homes(options.agent, source, options.dataDir)
  const runtime = agentRuntimePaths(home, options.agent)
  grant(options.dataDir, [runtimeHome, ...runtime.paths], runtime.patterns)
}

/** Tests only: forget every grant. */
export function resetSandboxGrants() { grants.roots.clear(); grants.patterns.clear(); grants.trusted.clear(); delete grants.keptFromFull }

function homes(agent: SandboxAgent, source: Record<string, string | undefined>, dataDir: string | undefined, platform = process.platform) {
  const home = canonical(source.HOME ?? (platform === 'win32' ? source.USERPROFILE : undefined) ?? homedir())
  const dataHome = dataDir && agent.dataRuntimeDirectory ? join(dataDir, agent.dataRuntimeDirectory) : undefined
  const runtimeHome = canonical((agent.runtimeHomeVariable ? source[agent.runtimeHomeVariable] : undefined) ?? dataHome ?? join(home, agent.runtimeDirectory))
  return { home, runtimeHome }
}

/**
 * Whether a canonical executable lies outside everything a sandbox may write: this launch's workspace, data and runtime
 * directories, other Agents' homes, and every grant above. The path must already be canonical: a client is never
 * resolved again after it was checked, so a link changed in between cannot select another file.
 */
function clientCheck(cwd: string, dataDir: string, home: string, runtimeHome: string, agent: SandboxAgent): (path: string) => boolean {
  const runtime = agentRuntimePaths(home, agent)
  // Other Agents write their own homes (forbiddenPaths), so a client there is no safer than one in this Agent's.
  const others = agentPrivatePaths(home, agent)
  const roots = [...new Set([cwd, dataDir, runtimeHome, ...runtime.paths, ...others.paths].map(canonical).concat([...grants.roots]))]
  const rootIds = new Set(roots.map(identity).filter(Boolean))
  const patterns = [...runtime.patterns, ...others.patterns, ...grants.patterns.values()].map(pattern => ({ id: identity(pattern.directory), directory: canonical(pattern.directory), match: new RegExp(pattern.regex, 'i') }))
  // APFS also folds compatibility forms such as the long s and the Kelvin sign, which a case-insensitive regex alone misses.
  const fold = (name: string) => name.normalize('NFKC').toUpperCase().toLowerCase()
  return path => {
    if (!isAbsolute(path) || path.includes('\0') || path === KEYCHAIN_TOOL) return false
    try {
      if (realpath(path) !== path || !lstatSync(path).isFile()) return false
    } catch { return false }
    // A launch with full reach could write every file except those it was explicitly kept from.
    if (grants.keptFromFull && !grants.keptFromFull.has(path)) return false
    if (roots.some(root => inside(path, root))) return false
    // Strings miss a root spelled through another case or Unicode alias, or reached through a hard-linked directory.
    const chain = ancestors(path)
    if (chain.some(({ id }) => id !== undefined && rootIds.has(id))) return false
    return !chain.some(({ path: child }, index) => {
      const parent = chain[index + 1]
      return parent !== undefined && patterns.some(pattern => (parent.path === pattern.directory || (pattern.id !== undefined && parent.id === pattern.id)) && pattern.match.test('/' + fold(basename(child))))
    })
  }
}

/**
 * The same check prepareSandbox applies to keychainClients, for callers that must reject a client before they spend time
 * verifying it. False wherever the sandbox would drop it, and off macOS.
 */
export function keychainClientAdmissible(options: { cwd: string; agent: SandboxAgent; dataDir?: string; env?: Record<string, string | undefined>; path: string; platform?: NodeJS.Platform }): boolean {
  if ((options.platform ?? process.platform) !== 'darwin' || !options.dataDir) return false
  const { home, runtimeHome } = homes(options.agent, options.env ?? process.env, options.dataDir)
  return clientCheck(canonical(options.cwd), canonical(options.dataDir), home, runtimeHome, options.agent)(options.path)
}

/**
 * Keychain clients that are regular files outside every path a sandbox can write and outside the data directory, with the
 * runtime paths to lock and names to hide while they may use the Keychain. Anything unsafe closes the Keychain entirely.
 */
function keychainAccess(cwd: string, dataDir: string, home: string, runtimeHome: string, agent: SandboxAgent): KeychainAccess {
  const admissible = clientCheck(cwd, dataDir, home, runtimeHome, agent)
  const clients = new Set((agent.keychainClients ?? []).filter(admissible))
  const closed: KeychainAccess = { clients: [], locked: [], parents: [], hidden: [] }
  if (!clients.size) return closed
  const root = canonical(runtimeHome)
  const locked = new Set<string>()
  const parents = new Set<string>()
  for (const entry of agent.keychainLockedPaths ?? []) {
    const parts = entry.split('/')
    if (parts.some(part => !SAFE_NAME.test(part) || part === '.' || part === '..')) return closed
    let path = root
    for (const [index, part] of parts.entries()) {
      path = join(path, part)
      // Seatbelt matches resolved paths, so a link here would leave its own name, and whatever it points to next, writable.
      try { if (lstatSync(path).isSymbolicLink()) return closed } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return closed }
      if (index < parts.length - 1) parents.add(path)
    }
    locked.add(`^${literalRegex(root)}/${parts.map(folded).join('/')}(/|$)`)
  }
  const hidden = new Set<string>()
  const own = [canonical(cwd), root, ...clients].flatMap(path => path.split(sep).map(part => part.toLowerCase()))
  for (const name of agent.keychainHiddenNames ?? []) {
    if (!SAFE_NAME.test(name) || name === '.' || name === '..') return closed
    // Hiding a name the workspace, runtime directory or client lies under would only break the launch.
    if (own.some(part => part.startsWith(name.toLowerCase()))) return closed
    hidden.add(`/${folded(name)}[^/]*(/|$)`)
  }
  return { clients: [...clients], locked: [...locked], parents: [...parents], hidden: [...hidden] }
}

// The Keychain allows /usr/bin/security to read every item it created, visCreative's provider keys included, without a prompt.
// So only the listed Agent executables may start it (never their commands or shells), and only that real system binary
// may reach securityd or the login Keychain files; copies and other programs stay blocked. securityd UI prompts stay denied.
// A client also starts programs itself, such as MCP servers, with arguments from its configuration, so that configuration
// stays out of the Agent's reach: only the clients write their runtime directory, nothing writes the locked paths or moves
// the directories above them, nothing reads or writes the hidden names anywhere, and only the outer sandbox-exec may start a
// client (sandbox-exec cannot run nested inside a sandbox).
function keychainRules(home: string, runtimeHome: string, access: KeychainAccess): string[] {
  const { clients } = access
  if (!clients.length) return []
  const tool = JSON.stringify(KEYCHAIN_TOOL)
  return [
    `(deny process-exec* (literal ${tool}))`,
    `(allow process-exec* (require-all (literal ${tool}) ${byClients(clients)}))`,
    ...clientStartRules(clients),
    `(allow mach-lookup (require-all (process-path ${tool}) (global-name "com.apple.SecurityServer")))`,
    // Writes persist refreshed sign-in tokens; the user Keychain only, never /Library/Keychains.
    `(allow file-read* file-write* (require-all (process-path ${tool}) (subpath ${JSON.stringify(canonical(join(home, 'Library/Keychains')))})))`,
    ...clientConfigurationRules(runtimeHome, access),
  ]
}

const byClients = (clients: readonly string[]) => `(require-any ${clients.map(path => `(process-path ${JSON.stringify(path)})`).join(' ')})`

function clientStartRules(clients: readonly string[]): string[] {
  const files = clients.map(path => `(literal ${JSON.stringify(path)})`).join(' ')
  return [
    `(deny process-exec* ${files})`,
    `(allow process-exec* (require-all (require-any ${files}) (process-path ${JSON.stringify(SANDBOX_EXEC)})))`,
  ]
}

function clientConfigurationRules(runtimeHome: string, { clients, locked, parents, hidden }: KeychainAccess): string[] {
  return [
    `(deny file-write* (require-all (subpath ${JSON.stringify(canonical(runtimeHome))}) (require-not ${byClients(clients)})))`,
    ...(locked.length ? [`(deny file-write* ${locked.map(regex => `(regex #${JSON.stringify(regex)})`).join(' ')})`] : []),
    ...(parents.length ? [`(deny file-write-unlink ${parents.map(path => `(literal ${JSON.stringify(path)})`).join(' ')})`] : []),
    ...(hidden.length ? [`(deny file-read* file-write* ${hidden.map(regex => `(regex #${JSON.stringify(regex)})`).join(' ')})`] : []),
  ]
}

// TIOCSTI, _IOW('t', 114, char): it queues input on a terminal as if it were typed there.
const TIOCSTI = 2147578994
const PTY_SLAVE = '(regex #"^/dev/ttys[0-9]+$")'

// Opening /dev/ptmx grants this sandbox the com.apple.sandbox.pty extension for the new slave only, so every other
// terminal, the author's own included (same user, 0620), can no longer be read, written or controlled, as in Apple's
// application.sb. Never allow the slaves without the extension. Agents run detached, without a controlling terminal, and
// TIOCSTI stays denied on every file, the commands' own terminals included.
function ptyRules(agent: SandboxAgent): string[] {
  if (!agent.allowPty) return []
  return [
    `(deny file-read-data file-write* file-ioctl ${PTY_SLAVE})`,
    '(allow file-write-data (literal "/dev/ptmx"))',
    `(allow file-read-data file-write-data file-ioctl (require-all ${PTY_SLAVE} (extension "com.apple.sandbox.pty")))`,
    `(deny file-ioctl (ioctl-command ${TIOCSTI}))`,
  ]
}

export function buildSandboxPolicy(cwd: string, dataDir: string, home: string, runtimeHome: string, agent: SandboxAgent = DEFAULT_SANDBOX_AGENT, access = keychainAccess(cwd, dataDir, home, runtimeHome, agent)): string {
  const quote = (path: string) => JSON.stringify(canonical(path))
  const protectedAgent = agentPrivatePaths(home, agent)
  const runtime = agentRuntimePaths(home, agent)
  const privatePaths = [join(dataDir, 'run'), join(dataDir, 'providers.json'), join(home, '.vis-dev/run'), join(home, '.ssh'), ...protectedAgent.paths, join(home, 'Library/Keychains'), '/Library/Keychains']
  return [
    '(version 1)',
    '(allow default)',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))',
    // A fixed regex avoids Seatbelt's distinct escaping rules; same-named backups deeper under home are also private.
    `(deny file-read* ${privatePaths.map(path => `(subpath ${quote(path)})`).join(' ')} (require-all (subpath ${quote(dataDir)}) (regex #"/(app|telemetry)[.]db[^/]*$")) (require-all (subpath ${quote(join(dataDir, 'spaces'))}) (regex #"/space[.]db[^/]*$"))${protectedAgent.patterns.map(pattern => ` (require-all (subpath ${quote(pattern.directory)}) (regex #${JSON.stringify(pattern.regex)}))`).join('')})`,
    '(deny file-write*)',
    `(allow file-write* (subpath ${quote(cwd)}) (subpath ${quote(runtimeHome)})${runtime.paths.map(path => ` (literal ${quote(path)})`).join('')}${runtime.patterns.map(pattern => ` (require-all (subpath ${quote(pattern.directory)}) (regex #${JSON.stringify(runtimePattern(pattern))}))`).join('')} (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`,
    // Before the Keychain and managed-file rules, which must keep the last word on the paths they protect.
    ...ptyRules(agent),
    ...keychainRules(home, runtimeHome, access),
    ...readOnlyRuntimeRules(runtimeHome, agent.readOnlyRuntimeFiles ?? []),
  ].join('\n')
}

// Journals and copies stay private. A migrated project below spaces/<id>/project owns its own same-named files.
const APP_FILES = '/((providers|hosting|proxy)[.]json|(app|telemetry)[.]db|spaces/[^/]+/(space|history-index|media-index)[.]db|series/[^/]+/library[.]db)[^/]*$'

/**
 * RFC 0062: the author's own reach, the login Keychain and other sign-ins included, except direct access to the app's own files
 * and the locks an ordinary Keychain launch of agy relies on. This stops mistakes and direct access, not a determined program:
 * macOS starts what `open`, launchd or an already running program launches outside this policy.
 */
function fullReachPolicy(paths: { cwd: string; dataDir: string; home: string; runtimeHome: string; projectDir?: string | undefined }, agent: SandboxAgent, access: KeychainAccess, trusted: readonly string[]): string {
  const { cwd, dataDir, home, runtimeHome, projectDir } = paths
  const list = (kind: 'literal' | 'subpath', entries: Iterable<string>) => [...new Set(entries)].map(path => `(${kind} ${JSON.stringify(path)})`).join(' ')
  const data = list('subpath', [dataDir])
  const own = [cwd, runtimeHome, ...(projectDir ? [projectDir] : [])].filter(path => inside(path, dataDir))
  const tokens = [join(dataDir, 'run'), join(home, '.vis-dev', 'run')].map(canonical)
  // The name an executable is found under as well as the file it leads to, since replacing a link replaces the program.
  const programs = trusted.flatMap(path => [join(canonical(dirname(path)), basename(path)), canonical(path)])
  // Renaming a directory above a protected path would move it out from under its rule.
  const above = [dataDir, ...tokens, ...programs].flatMap(path => ancestors(dirname(path)).map(entry => entry.path))
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-write* ${data})`,
    ...(own.length ? [`(allow file-write* ${list('subpath', own)})`] : []),
    `(deny file-read* file-write* ${list('subpath', [...tokens, join(dataDir, 'backups')])} (regex #${JSON.stringify(runtimePattern({ directory: dataDir, regex: APP_FILES }))}))`,
    ...(programs.length ? [`(deny file-write* ${list('literal', programs)})`] : []),
    // Ordinary sandboxes follow links, so a link in place of a directory they are given would hand them another one.
    `(deny file-write-unlink ${list('literal', [...above, cwd, runtimeHome, ...own, ...grants.roots])})`,
    ...(access.clients.length ? [...clientStartRules(access.clients), ...clientConfigurationRules(runtimeHome, access)] : []),
    ...readOnlyRuntimeRules(runtimeHome, agent.readOnlyRuntimeFiles ?? []),
  ].join('\n')
}

export type PreparedSandbox = {
  env: Record<string, string | undefined>
  policy: string | undefined
  notice: string | undefined
  isolation: 'sandbox' | 'none'
  /** The narrow exception for keychainClients is in force. A launch with full reach has the Keychain either way. */
  keychain: boolean
  /** Only on a launch that got full reach (RFC 0062); a caller that asked for it refuses to start without this. */
  reach?: 'full'
  /** With keychain: the verified canonical executables; a Keychain launch starts one of them and never looks it up again. */
  keychainClients?: readonly string[]
}

export function prepareSandbox(options: {
  cwd: string
  agent?: SandboxAgent
  dataDir?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  available?: (path: string) => boolean
  /**
   * RFC 0062: full opens everything, the login Keychain included, except direct access to the app's token, settings and
   * databases and writes to its data directory. On macOS a caller must check that a policy came back and refuse the launch
   * without one. Session, the default, must stay exactly as it is, also after a full launch in the same process.
   */
  reach?: 'session' | 'full'
  /** With full reach: the session's project, which stays writable when it lies in the data directory. */
  projectDir?: string | undefined
  /** Answer whether this launch would work, without creating directories or recording what it could write. */
  dryRun?: boolean
}): PreparedSandbox {
  const full = options.reach === 'full'
  // Other Agents' homes and sign-ins are within the author's own reach.
  const agent = full ? { ...(options.agent ?? DEFAULT_SANDBOX_AGENT), forbiddenPaths: [] } : options.agent ?? DEFAULT_SANDBOX_AGENT
  const platform = options.platform ?? process.platform
  const source = options.env ?? process.env
  const env: Record<string, string | undefined> = Object.fromEntries([...ENVIRONMENT, ...agent.envPassthrough].flatMap(key => {
    const value = platform === 'win32' ? Object.entries(source).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1] : source[key]
    return value === undefined ? [] : [[key, value]]
  }))
  const fallback = (notice: string) => ({ env, policy: undefined, notice, isolation: 'none' as const, keychain: false })
  if (agent.dataRuntimeDirectory !== undefined && !DATA_RUNTIME_DIRECTORIES.has(agent.dataRuntimeDirectory)) {
    return fallback('Agent runtime directory is unsafe; keeping restricted tools')
  }
  const { home, runtimeHome } = homes(agent, { ...source, USERPROFILE: env.USERPROFILE }, options.dataDir, platform)
  if (agent.runtimeHomeVariable) env[agent.runtimeHomeVariable] = runtimeHome
  const available = options.available ?? existsSync
  let dataRuntime = false
  if (agent.dataRuntimeDirectory) {
    if (!options.dataDir) return fallback('Agent runtime directory is unavailable; keeping restricted tools')
    const dataDir = canonical(options.dataDir)
    const expected = join(dataDir, agent.dataRuntimeDirectory)
    let safe = runtimeHome === expected
    for (const directory of [join(dataDir, 'agents'), expected]) {
      try {
        const info = lstatSync(directory)
        if (info.isSymbolicLink() || !info.isDirectory()) safe = false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') safe = false
      }
    }
    if (!safe) return fallback('Agent runtime directory is unsafe; keeping restricted tools')
    dataRuntime = true
  }
  if (platform === 'win32') {
    if (dataRuntime && !options.dryRun) { mkdirSync(runtimeHome, { recursive: true, mode: 0o700 }); chmodSync(runtimeHome, 0o700) }
    return { env, policy: undefined, notice: undefined, isolation: 'none' as const, keychain: false, ...(full ? { reach: 'full' as const } : {}) }
  }
  if (!options.dataDir) return fallback('未配置密钥隔离目录，保持只读模式')
  if ((options.platform ?? process.platform) !== 'darwin' || !available('/usr/bin/sandbox-exec')) return fallback('系统不支持密钥隔离沙箱，保持只读模式')
  if (!full && !available('/etc/ssl/cert.pem')) return fallback('缺少 /etc/ssl/cert.pem 根证书，保持只读模式')
  const cwd = canonical(options.cwd)
  const dataDir = canonical(options.dataDir)
  const protectedAgent = agentPrivatePaths(home, agent)
  const runtime = agentRuntimePaths(home, agent)
  const restricted = [join(dataDir, 'run'), join(home, '.vis-dev/run'), join(home, '.ssh'), ...protectedAgent.paths, join(home, 'Library/Keychains'), '/Library/Keychains']
  const overlapsBackup = (path: string) => protectedAgent.patterns.some(pattern => path.startsWith(pattern.directory + sep) && new RegExp(pattern.regex.slice(0, -1) + '(?:/|$)').test(path.split(sep).join('/')))
  const parts = segmentsWithin(dataDir, cwd)
  // Preserve workspaces of old sessions and migrated projects, and admit private discovery probes (spaces/<id>/probes/<kind>/<probe>);
// application databases and runtime directories cannot be writable workspaces.
  const isLegacyWorkspace = parts?.[0] === 'spaces' && Boolean(parts[1]) && ((parts[2] === 'sessions' && Boolean(parts[3])) || (parts[2] === 'project' && parts[3] === 'workspaces' && Boolean(parts[4])) || (parts[2] === 'probes' && Boolean(parts[3]) && Boolean(parts[4])))
  if ((parts && !isLegacyWorkspace) || [cwd, runtimeHome, ...runtime.paths].some(path => overlapsBackup(canonical(path))) || restricted.some(path => [cwd, runtimeHome, ...runtime.paths].some(runtimePath => pathsOverlap(canonical(runtimePath), canonical(path)))) || inside(dataDir, cwd) || (!dataRuntime && pathsOverlap(dataDir, runtimeHome)) || runtime.paths.some(path => pathsOverlap(dataDir, canonical(path)))) {
    return fallback('工作目录或 Agent 配置目录与密钥目录重叠，保持只读模式')
  }
  const projectDir = full && options.projectDir ? canonical(options.projectDir) : undefined
  const project = projectDir ? segmentsWithin(dataDir, projectDir) : undefined
  if (project && !(project[0] === 'spaces' && project[1] && project[2] === 'project')) return fallback('The project folder overlaps the application data')
  if (!options.dryRun) {
    mkdirSync(join(cwd, '.vis-tmp'), { recursive: true, mode: 0o700 })
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
    if (dataRuntime) chmodSync(runtimeHome, 0o700)
  }
  env.TMPDIR = canonical(join(cwd, '.vis-tmp'))
  // zsh writes here-documents under TMPPREFIX (default /tmp/zsh), not TMPDIR, and /tmp is not writable here.
  env.TMPPREFIX = join(env.TMPDIR, 'zsh')
  // After blocking securityd, use public PEM root certificates; never disable TLS verification.
  if (!full) env.SSL_CERT_FILE = '/etc/ssl/cert.pem'
  // Admit clients against earlier grants only: this sandbox's own roots are checked directly.
  const access = keychainAccess(cwd, dataDir, home, runtimeHome, agent)
  const trusted = full ? [...[...grants.trusted].flatMap(find => find()), ...access.clients] : []
  if (!options.dryRun) {
    grant(dataDir, [cwd, runtimeHome, ...runtime.paths, ...(projectDir ? [projectDir] : [])], runtime.patterns)
    if (full) grants.keptFromFull = new Set(trusted.map(canonical).filter(path => grants.keptFromFull?.has(path) ?? true))
  }
  const policy = full ? fullReachPolicy({ cwd, dataDir, home, runtimeHome, projectDir }, agent, access, trusted) : buildSandboxPolicy(cwd, dataDir, home, runtimeHome, agent, access)
  return { env, policy, notice: undefined, isolation: 'sandbox' as const, keychain: access.clients.length > 0, ...(full ? { reach: 'full' as const } : {}), ...(access.clients.length ? { keychainClients: access.clients } : {}) }
}
