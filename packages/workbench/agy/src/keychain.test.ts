import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agyKeychainClient, agyRuntimeCustomizations, resetAgyCustomizations, signatureVerifier } from './keychain'

// The real one, counted: a launch counts here before the system has started anything
vi.mock('node:child_process', async load => {
  const actual = await load<typeof import('node:child_process')>()
  return { ...actual, execFile: vi.fn(actual.execFile) }
})

let dir: string
const machO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])
const signed = new Set<string>()
const probe = { signedByGoogle: async (path: string) => signed.has(path) }
const darwin = { platform: 'darwin' as const, probe }

function file(name: string, content: string | Buffer, mode = 0o755) {
  const path = join(dir, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content, { mode })
  return path
}

const identity = (path: string) => { const info = statSync(path); return { path, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } }

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-agy-keychain-')))
  signed.clear()
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

it('trusts a Google-signed agy binary directly or through a symlink, naming the canonical file', async () => {
  const binary = file('libexec/agy', machO)
  signed.add(binary)
  expect(await agyKeychainClient(binary, darwin)).toEqual({ client: identity(binary) })
  const link = join(dir, 'bin-agy')
  symlinkSync(binary, link)
  expect(await agyKeychainClient(link, darwin)).toEqual({ client: identity(binary) })
})

it.runIf(process.platform === 'darwin')('names a case alias by its stored spelling, the path the launch then starts', async () => {
  const binary = file('LibExec/agy', machO)
  signed.add(binary)
  expect(await agyKeychainClient(join(dir, 'libexec/AGY'), darwin)).toEqual({ client: identity(binary) })
})

it('refuses a path any sandbox could write before it runs codesign', async () => {
  const binary = file('libexec/agy', machO)
  signed.add(binary)
  const checked: string[] = []
  const counting = { signedByGoogle: async (path: string) => { checked.push(path); return signed.has(path) } }
  // The runtime passes the sandbox's own admission check; here it names the canonical path it was given.
  const seen: string[] = []
  expect(await agyKeychainClient(join(dir, 'libexec/../libexec/agy'), { platform: 'darwin', probe: counting, admissible: path => { seen.push(path); return false } })).toEqual({ blocked: 'location' })
  expect(seen).toEqual([binary])
  expect(checked).toEqual([])
})

it('refuses a file that was replaced or relinked while codesign ran', async () => {
  const binary = file('libexec/agy', machO)
  const other = file('libexec/agy-other', machO)
  const swap = (change: () => void) => ({ signedByGoogle: async () => { change(); return true } })
  expect(await agyKeychainClient(binary, { platform: 'darwin', probe: swap(() => { renameSync(other, binary) }) })).toEqual({ blocked: 'unsigned' })
  file('libexec/agy-other', machO)
  expect(await agyKeychainClient(binary, { platform: 'darwin', probe: swap(() => { rmSync(binary); symlinkSync(other, binary) }) })).toEqual({ blocked: 'unsigned' })
})

it('names a wrapper script as the reason even when it execs the signed binary', async () => {
  const real = file('libexec/agy-real', machO)
  signed.add(real)
  // Seatbelt would see the shell start agy, and allowing that would let any approved command start it too.
  expect(await agyKeychainClient(file('bin/agy', `#!/bin/sh\nREAL_BIN="${real}"\nexec "$REAL_BIN" "$@"\n`), darwin)).toEqual({ blocked: 'wrapper' })
})

it('refuses unsigned binaries, plain files, relative and missing commands, and is silent elsewhere', async () => {
  const real = file('libexec/agy-real', machO)
  expect(await agyKeychainClient(real, darwin)).toEqual({ blocked: 'unsigned' })
  signed.add(real)
  expect(await agyKeychainClient(file('bin/text', `exec "${real}"\n`), darwin)).toEqual({ blocked: 'unsigned' })
  expect(await agyKeychainClient('libexec/agy-real', darwin)).toEqual({ blocked: 'unsigned' })
  expect(await agyKeychainClient(join(dir, 'missing'), darwin)).toEqual({ blocked: 'unsigned' })
  for (const platform of ['linux', 'win32'] as const) expect(await agyKeychainClient(real, { platform, probe })).toBeUndefined()
})

it.runIf(process.platform === 'darwin')('verifies the real signature with codesign', async () => {
  // The test runner's Node binary is a Mach-O without Google's Developer ID.
  expect(await agyKeychainClient(realpathSync(process.execPath))).toEqual({ blocked: 'unsigned' })
})

// Antigravity.app ships this helper signed by Google's team under another identifier; the team alone must not qualify it.
const helper = '/Applications/Antigravity.app/Contents/Resources/bin/agy-desktop-helper'
it.runIf(process.platform === 'darwin' && existsSync(helper))('refuses another Google-signed binary that is not the agy CLI', async () => {
  const team = spawnSync('/usr/bin/codesign', ['--verify', '-R=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"', helper], { stdio: 'ignore' })
  expect(team.status).toBe(0)
  expect(await agyKeychainClient(helper)).toEqual({ blocked: 'unsigned' })
})

const cli = join(homedir(), '.local/libexec/agy-real')
it.runIf(process.platform === 'darwin' && existsSync(cli))('accepts the official agy CLI', async () => {
  expect(await agyKeychainClient(cli)).toEqual({ client: identity(realpathSync.native(cli)) })
})

// A stand-in for codesign that records each run and exits with the status named in the target file. It is a POSIX shell
// script, which Windows cannot execute; codesign itself only ever runs on macOS.
const posix = process.platform !== 'win32'
function fakeCodesign(delay: number) {
  const log = join(dir, 'codesign.log')
  const script = file('bin/codesign', `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$*" >> '${log}'\nsleep ${delay}\nexit "$(cat "$last")"\n`)
  return { script, runs: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] }
}

it.runIf(posix)('runs codesign off the event loop, once for concurrent checks, and remembers only verdicts', async () => {
  const { script, runs } = fakeCodesign(0.3)
  const verify = signatureVerifier(script, 5_000)
  const target = file('agy', '0')
  let ticked = false
  setTimeout(() => { ticked = true }, 20)
  const checks = [verify(target), verify(target), verify(target)]
  await new Promise(resolve => setTimeout(resolve, 60))
  // The timer fired while codesign was still running.
  expect(ticked).toBe(true)
  expect(await Promise.all(checks)).toEqual([true, true, true])
  expect(runs()).toHaveLength(1)
  expect(runs()[0]).toContain('-R=anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"')
  expect(await verify(target)).toBe(true)
  expect(runs()).toHaveLength(1)
  // A changed file is checked again, and a refusal is a verdict too.
  writeFileSync(target, '3')
  expect(await verify(target)).toBe(false)
  expect(await verify(target)).toBe(false)
  expect(runs()).toHaveLength(2)
  // So is one rewritten in place with the same size and its old modification time.
  const same = file('agy-same', '0')
  const time = new Date('2026-01-01T00:00:00Z')
  utimesSync(same, time, time)
  const before = identity(same)
  expect(await verify(same)).toBe(true)
  writeFileSync(same, '3')
  utimesSync(same, time, time)
  expect(identity(same)).toEqual(before)
  expect(await verify(same)).toBe(false)
  expect(await verify(join(dir, 'missing'))).toBe(false)
})

it.runIf(posix)('fails closed when codesign times out or cannot start, and checks again next time', async () => {
  // It hangs as long as this file is there, and would accept the target
  const hanging = file('hanging', '')
  const script = file('bin/codesign', `#!/bin/sh\nfor last; do :; done\nwhile [ -e '${hanging}' ]; do sleep 0.05; done\nexit "$(cat "$last")"\n`)
  const target = file('agy', '0')
  const verify = signatureVerifier(script, 300)
  const launches = () => vi.mocked(execFile).mock.calls.filter(([command]) => command === script).length
  expect(await verify(target)).toBe(false)
  expect(launches()).toBe(1)
  expect(await verify(target)).toBe(false)
  expect(launches()).toBe(2)
  // macOS can be slow to start a script it has not seen before, so the released one may need another try
  rmSync(hanging)
  await vi.waitFor(async () => expect(await verify(target)).toBe(true), 3_000)
  expect(await signatureVerifier(join(dir, 'no-codesign'))(target)).toBe(false)
})

it('resets planted runtime configuration once and keeps the rest of agy state', () => {
  const root = join(dir, 'data/agents/agy-keychain')
  for (const entry of [...agyRuntimeCustomizations.map(entry => `${entry}/x`), 'antigravity-cli/builtin/plugins/swarm/sidecar.json']) file(`data/agents/agy-keychain/${entry}`, '{}')
  file('data/agents/agy-keychain/antigravity-cli/settings.json', '{}')
  file('data/agents/agy-keychain/antigravity-cli/conversations/c.db', '')
  expect(resetAgyCustomizations(root)).toBe(true)
  for (const entry of [...agyRuntimeCustomizations, 'antigravity-cli/builtin']) expect(existsSync(join(root, entry))).toBe(false)
  expect(existsSync(join(root, 'antigravity-cli/settings.json'))).toBe(true)
  expect(existsSync(join(root, 'antigravity-cli/conversations/c.db'))).toBe(true)
  // Only Keychain launches, with these paths locked, use the directory, so later launches keep what agy extracted again.
  file('data/agents/agy-keychain/antigravity-cli/builtin/keep.txt', '')
  expect(resetAgyCustomizations(root)).toBe(true)
  expect(existsSync(join(root, 'antigravity-cli/builtin/keep.txt'))).toBe(true)
})

it('refuses to reset through a linked runtime directory', () => {
  const outside = file('outside/config/mcp_config.json', '{}')
  mkdirSync(join(dir, 'data/agents'), { recursive: true })
  symlinkSync(join(dir, 'outside'), join(dir, 'data/agents/agy-keychain'))
  expect(resetAgyCustomizations(join(dir, 'data/agents/agy-keychain'))).toBe(false)
  expect(existsSync(outside)).toBe(true)
})
