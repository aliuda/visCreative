import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agyAvailability, resolveAgy } from './resolve'

let dir: string
const windows = process.platform === 'win32'
const executable = windows ? 'agy.exe' : 'agy'

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-agy-lookup-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function install(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '', { mode: 0o755 })
  return path
}

it('prefers the explicit and environment overrides, and fails closed on a bad override', () => {
  const bin = join(dir, 'bin')
  const fromPath = install(join(bin, executable))
  const envPath = install(join(dir, 'override', executable))
  const explicit = install(join(dir, 'explicit', executable))
  const env = { PATH: `"${bin}"`, VIS_AGY_PATH: ` ${envPath} ` }
  expect(resolveAgy({ env, homeDir: dir, agyPath: ` ${explicit} ` })).toBe(explicit)
  expect(resolveAgy({ env, homeDir: dir })).toBe(envPath)
  expect(agyAvailability({ env: { ...env, VIS_AGY_PATH: join(dir, 'missing') }, homeDir: dir })).toEqual({ available: false, reason: 'executable_missing' })
  expect(resolveAgy({ env: { PATH: env.PATH }, homeDir: dir })).toBe(fromPath)
  expect(agyAvailability({ env, homeDir: dir })).toEqual({ available: true })
})

it('skips an empty quoted PATH entry without searching the current directory', () => {
  install(join(dir, executable))
  const bin = join(dir, 'bin')
  const expected = install(join(bin, executable))
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir)
  try {
    expect(resolveAgy({ env: { PATH: `""${delimiter}${bin}` }, homeDir: dir })).toBe(expected)
  } finally { cwd.mockRestore() }
})

it('uses the official per-user install directory when PATH is empty', () => {
  const local = join(dir, 'local')
  const path = install(windows ? join(local, 'agy', 'bin', executable) : join(dir, '.local', 'bin', executable))
  expect(resolveAgy({ env: { PATH: '', LOCALAPPDATA: local }, homeDir: dir })).toBe(path)
  if (windows) {
    const defaultPath = install(join(dir, 'AppData', 'Local', 'agy', 'bin', executable))
    expect(resolveAgy({ env: { Path: '', UserProfile: dir } })).toBe(defaultPath)
  }
})

it('rejects directories and Windows command wrappers as overrides', () => {
  expect(resolveAgy({ agyPath: dir, env: {} })).toBeUndefined()
  if (windows) expect(resolveAgy({ agyPath: install(join(dir, 'agy.cmd')), env: {} })).toBeUndefined()
})
