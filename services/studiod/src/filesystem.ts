import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { skillKey, type MethodParams, type MethodResult, type SkillView } from '@vis/protocol'
import { VisError } from '@vis/domain'
import { PICKER_TIMEOUT_MS, pickWindowsDirectory } from './windows-directory-picker'
import { runPowerShell, type WindowsCommandRunner } from './windows-process'

const run = promisify(execFile)

export function validateDirectory(path: string): MethodResult<'fs.validateDirectory'> {
  if (!isAbsolute(path)) return { valid: false, error: 'Enter an absolute path' }
  try {
    if (statSync(path).isDirectory()) {
      accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK)
      return { valid: true }
    }
  } catch {
    // Missing paths are not accepted as existing directories.
  }
  return { valid: false, error: 'Directory does not exist or is not readable and writable' }
}

export function createDirectoryPicker({ platform = process.platform, runWindows = runPowerShell, timeoutMs = PICKER_TIMEOUT_MS }: {
  platform?: NodeJS.Platform
  runWindows?: WindowsCommandRunner
  timeoutMs?: number
} = {}) {
  let pending: Promise<MethodResult<'fs.pickDirectory'>> | undefined
  return {
    async pick(p: MethodParams<'fs.pickDirectory'>, signal: AbortSignal): Promise<MethodResult<'fs.pickDirectory'>> {
      const fake = process.env.VIS_PICK_DIRECTORY
      if (fake) return fake === 'cancel' ? { cancelled: true, unsupported: false } : { path: fake, cancelled: false, unsupported: false }
      if (platform !== 'win32') return pickDirectoryOnOtherPlatforms(p, platform)
      if (signal.aborted) return { cancelled: true, unsupported: false }
      // Requests from different tabs may target different forms. Only the initiating request gets the selected path.
      if (pending) throw VisError.of('busy', 'fs.picker_busy', {}, 'A folder picker is already open')
      pending = pickWindowsDirectory(p.defaultPath ?? '', runWindows, timeoutMs, signal)
      try { return await pending }
      finally { pending = undefined }
    },
    async waitForIdle() { await pending },
  }
}

async function pickDirectoryOnOtherPlatforms(p: MethodParams<'fs.pickDirectory'>, platform: NodeJS.Platform): Promise<MethodResult<'fs.pickDirectory'>> {
  if (platform !== 'darwin') return { cancelled: false, unsupported: true }
  const escape = (value: string) => JSON.stringify(value)
  const defaultPath = p.defaultPath && validateDirectory(p.defaultPath).valid ? ` default location (POSIX file ${escape(p.defaultPath)})` : ''
  try {
    const { stdout } = await run('osascript', ['-e', `POSIX path of (choose folder with prompt "选择工作区目录"${defaultPath})`])
    return { path: stdout.trim(), cancelled: false, unsupported: false }
  } catch (error) {
    if ((error as { stderr?: string }).stderr?.includes('(-128)')) return { cancelled: true, unsupported: false }
    return { cancelled: false, unsupported: true }
  }
}

// shortcut: Only parse strings in skill metadata; switch to a full parser when supporting more YAML types.
function metadataField(frontmatter: string, key: string): string {
  const value = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(frontmatter)?.[1]?.trim()
  if (!value) return ''
  if (/^[>|][-+]?$/.test(value)) {
    const block = new RegExp(`^${key}:[^\\n]*\\n((?:[ \\t]+[^\\n]*(?:\\n|$))+)`, 'm').exec(frontmatter)?.[1] ?? ''
    return block.trim().replace(/\s*\n\s*/g, value.startsWith('>') ? ' ' : '\n')
  }
  if (value.startsWith('"')) {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'string' ? parsed : ''
  }
  if (value.startsWith("'")) return /^'(.*)'(?:\s+#.*)?$/.exec(value)?.[1]?.replace(/''/g, "'") ?? ''
  return value.replace(/\s+#.*$/, '')
}

export function parseSkillMetadata(text: string): { name: string; description: string } {
  const source = text.replace(/^\uFEFF/, '')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1]
  if (!frontmatter) return { name: '', description: '' }
  return { name: metadataField(frontmatter, 'name'), description: metadataField(frontmatter, 'description') }
}

/** The name a file gives itself even when the rest of it is damaged. The text may be only the start of the file. */
export function declaredSkillName(text: string): string {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)(?:\r?\n---(?:\r?\n|$)|$)/.exec(text)?.[1]
  try { return header ? metadataField(header, 'name') : '' } catch { return '' }
}

/**
 * Read only immediate subdirectories under project skills, without recursively scanning the user workspace. `strict` is for
 * projects that also get Global skills, where every name has to mean one text: files that are not UTF-8 are left out, and the
 * first folder keeps a name however it is spelled. Without Global skills projects list as they always did.
 */
export function listProjectSkills(rootPath: string, options: { strict?: boolean } = {}): SkillView[] {
  const root = join(rootPath, 'skills')
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const names = new Set<string>()
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(root, entry.name, 'SKILL.md')
    try {
      const resolved = realpathSync(path)
      const rel = relative(realpathSync(root), resolved)
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return []
      const bytes = readFileSync(path)
      if (options.strict && !isUtf8(bytes)) return []
      const { name, description } = parseSkillMetadata(bytes.toString('utf8'))
      const key = options.strict ? skillKey(name) : name
      if (!name || !description || names.has(key)) return []
      names.add(key)
      return [{ name, description, path: resolved }]
    } catch { return [] }
  })
}

/** open shows the folder's contents (Windows otherwise selects the folder in its parent; macOS opens it either way) */
export async function reveal(path: string, options: { open?: boolean; platform?: NodeJS.Platform; run?: (command: string, args: string[]) => Promise<unknown> } = {}): Promise<MethodResult<'fs.reveal'>> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'win32') return { ok: true, path, revealed: false }
  try {
    await (options.run ?? run)(platform === 'win32' ? 'explorer.exe' : 'open', platform === 'win32' ? [options.open ? path : `/select,${path}`] : [path])
  } catch (error) {
    // explorer.exe exits with 1 even when the window opened
    if (platform !== 'win32' || (error as { code?: unknown }).code !== 1) throw error
  }
  return { ok: true, path, revealed: true }
}
