import { execFile } from 'node:child_process'
import { closeSync, lstatSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// The official agy CLI is signed with Google's Developer ID under the identifier `cli` (`codesign -dr -` on 1.5.20). Other
// Google products share the team, such as Antigravity.app's agy-desktop-helper, so the identifier is required as well.
const CLI_REQUIREMENT = 'anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"'
const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca])

/**
 * Where agy 1.5.20 reads programs to start itself: MCP servers, hooks, plugins and sidecars. Probed with `--gemini-dir` and
 * `--include-default-customizations=false`: config/mcp_config.json, config/plugins/<name>/mcp_config.json (config.json then
 * enables the plugin) and, at prompt time, the workspace's .agents/mcp_config.json, .agent/mcp_config.json and
 * .agent/plugins/<name>/mcp_config.json all started their servers. The other names come from agy's own documentation.
 * Runtime entries are relative to the Gemini directory, which only agy writes, and stay locked while the Keychain is open.
 */
export const agyRuntimeCustomizations = ['config', 'plugins', 'hooks.json', 'mcp_config.json', 'antigravity-cli/plugins', 'antigravity-cli/hooks.json'] as const
/**
 * Other sessions share a work item's directory and every session can write the project, so agy may not read any `.agent*`
 * name (`.agents` and `.agent` included) while the Keychain is open. Workspace skills and rules are hidden with them.
 */
export const agyHiddenNames = ['.agent'] as const

export type KeychainProbe = {
  /** First bytes of a regular file, or undefined when it cannot be read. */
  head(path: string): Buffer | undefined
  /** True when the file is the official agy CLI, signed by Google. */
  signedByGoogle(path: string): Promise<boolean>
}

function head(path: string): Buffer | undefined {
  let fd: number | undefined
  try {
    if (!statSync(path).isFile()) return
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(4)
    return buffer.subarray(0, readSync(fd, buffer, 0, 4, 0))
  } catch { return } finally { if (fd !== undefined) closeSync(fd) }
}

/**
 * Checks signatures off the event loop: a cold check of agy reads the whole binary, and a stuck codesign must not stall
 * studiod. Concurrent checks of one file share a single run; only verdicts are remembered, never timeouts or spawn failures.
 */
export function signatureVerifier(codesign = '/usr/bin/codesign', timeoutMs = 10_000): (path: string) => Promise<boolean> {
  const verdicts = new Map<string, boolean>()
  const running = new Map<string, Promise<boolean>>()
  return path => {
    let key: string
    try {
      const info = statSync(path)
      key = `${path}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
    } catch { return Promise.resolve(false) }
    const known = verdicts.get(key)
    if (known !== undefined) return Promise.resolve(known)
    const pending = running.get(key)
    if (pending) return pending
    // Verifying the signature also covers the code pages, so a modified copy of an official build is refused.
    const check = new Promise<boolean>(resolve => {
      execFile(codesign, ['--verify', `-R=${CLI_REQUIREMENT}`, path], { timeout: timeoutMs }, error => {
        const verdict = !error || (typeof error.code === 'number' && !error.killed)
        if (verdict) {
          if (verdicts.size > 64) verdicts.clear()
          verdicts.set(key, !error)
        }
        resolve(!error)
      })
    }).finally(() => running.delete(key))
    running.set(key, check)
    return check
  }
}

const defaultProbe: KeychainProbe = { head, signedByGoogle: signatureVerifier() }
const isMachO = (bytes: Buffer) => bytes.length >= 4 && MACH_O.has(bytes.readUInt32BE(0))

export type AgyKeychainClient = { path: string; dev: number; ino: number; size: number; mtimeMs: number }

function fileIdentity(path: string): AgyKeychainClient | undefined {
  try {
    const info = statSync(path)
    return info.isFile() ? { path, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } : undefined
  } catch { return }
}
const sameFile = (left: AgyKeychainClient, right: AgyKeychainClient | undefined) => right !== undefined
  && left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs

/**
 * The official agy executable that may read its own sign-in from the macOS Keychain, or why there is none. The client is
 * the canonical path that was verified with the identity of the file that passed, and the launch must start that file.
 * A path any sandbox could write is refused before it is verified (`location`), and a file replaced while codesign ran is
 * refused after. A wrapper script never qualifies: Seatbelt sees the shell, and letting a shell start agy would let any
 * approved command do the same. Undefined outside macOS.
 */
export async function agyKeychainClient(command: string, options: { platform?: NodeJS.Platform; probe?: Partial<KeychainProbe>; admissible?: (path: string) => boolean } = {}): Promise<{ client: AgyKeychainClient } | { blocked: 'wrapper' | 'unsigned' | 'location' } | undefined> {
  if ((options.platform ?? process.platform) !== 'darwin') return
  const probe = { ...defaultProbe, ...options.probe }
  let path: string
  // The native call returns the stored spelling, so case aliases of one file resolve to the same client path.
  try { path = realpathSync.native(command) } catch { return { blocked: 'unsigned' } }
  if (!isAbsolute(command)) return { blocked: 'unsigned' }
  if (options.admissible && !options.admissible(path)) return { blocked: 'location' }
  const before = fileIdentity(path)
  const bytes = before ? probe.head(path) : undefined
  if (!before || !bytes) return { blocked: 'unsigned' }
  if (bytes.subarray(0, 2).toString('latin1') === '#!') return { blocked: 'wrapper' }
  if (!isMachO(bytes) || !await probe.signedByGoogle(path)) return { blocked: 'unsigned' }
  // codesign ran asynchronously: the path must still name the file that was checked.
  try { if (realpathSync.native(path) !== path) return { blocked: 'unsigned' } } catch { return { blocked: 'unsigned' } }
  return sameFile(before, fileIdentity(path)) ? { client: before } : { blocked: 'unsigned' }
}

const isLink = (path: string) => { try { return lstatSync(path).isSymbolicLink() } catch { return false } }
const reset = new Set<string>()

/**
 * Removes what earlier processes may have left in the Keychain runtime directory for agy to start, once per directory and
 * studiod process, before the first Keychain launch there; agy extracts its bundled plugins again. Only Keychain launches
 * use that directory, and their own sandboxes lock these paths, so later launches keep what agy wrote. False when a
 * directory on the way is a link.
 */
export function resetAgyCustomizations(root: string): boolean {
  if (reset.has(root)) return true
  for (const dir of [join(root, '..'), root, join(root, 'antigravity-cli')]) if (isLink(dir)) return false
  for (const name of [...agyRuntimeCustomizations, 'antigravity-cli/builtin']) rmSync(join(root, name), { recursive: true, force: true })
  reset.add(root)
  return true
}
