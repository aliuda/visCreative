import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, join, resolve } from 'node:path'

export type ResolveAgyOptions = {
  agyPath?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

function executable(path: string): boolean {
  if (process.platform === 'win32' && extname(path).toLowerCase() !== '.exe') return false
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

/** Locate the installed binary without launching it or inspecting Antigravity settings. */
export function resolveAgy(options: ResolveAgyOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const windows = process.platform === 'win32'
  const lookup = (key: string) => windows
    ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : env[key]
  const override = options.agyPath ?? lookup('VIS_AGY_PATH')
  if (override !== undefined) {
    const trimmedOverride = override.trim()
    if (!trimmedOverride) return
    const path = resolve(trimmedOverride)
    return executable(path) ? path : undefined
  }
  const name = windows ? 'agy.exe' : 'agy'
  for (const dir of (lookup('PATH') ?? '').split(delimiter)) {
    const cleaned = dir.replace(/^"|"$/g, '')
    if (!cleaned) continue
    const path = resolve(cleaned, name)
    if (executable(path)) return path
  }
  const home = options.homeDir ?? lookup(windows ? 'USERPROFILE' : 'HOME') ?? homedir()
  const path = windows ? join(lookup('LOCALAPPDATA') || join(home, 'AppData', 'Local'), 'agy', 'bin', name) : join(home, '.local', 'bin', name)
  return executable(path) ? path : undefined
}

export function agyAvailability(options: ResolveAgyOptions = {}): { available: boolean; reason?: string } {
  return resolveAgy(options) ? { available: true } : { available: false, reason: 'executable_missing' }
}
