import { isUtf8 } from 'node:buffer'
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { skillKey, type GlobalSkillView, type SkillView } from '@vis/protocol'
import { isWithin } from '@vis/workbench-core'
import { declaredSkillName, parseSkillMetadata } from './filesystem'

type Reason = Extract<GlobalSkillView['reason'], 'project' | 'projectProblem' | 'projectFile'>
const STRENGTH: Record<Reason, number> = { project: 3, projectProblem: 2, projectFile: 1 }
const MAX_BYTES = 2 * 1024 * 1024
// Of a larger file only the start is read, which is where a name is
const HEADER_BYTES = 64 * 1024
// Codex also finds SKILL.md in nested folders; the bounds keep a dependency tree inside a skill from slowing every turn.
const MAX_DEPTH = 6
const MAX_DIRECTORIES = 2000

function start(path: string): Buffer {
  const file = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(HEADER_BYTES)
    return bytes.subarray(0, readSync(file, bytes, 0, HEADER_BYTES, 0))
  } finally { closeSync(file) }
}

/** The name counts even when the description or the body is damaged; only an intact file is valid. */
function metadata(path: string): { name: string; valid: boolean } | undefined {
  try {
    const info = statSync(path)
    if (!info.isFile()) return undefined
    const whole = info.size <= MAX_BYTES
    const bytes = whole ? readFileSync(path) : start(path)
    const text = bytes.toString('utf8')
    let described = false
    try { described = Boolean(parseSkillMetadata(text).description) } catch { /* A damaged field */ }
    const name = declaredSkillName(text)
    return { name, valid: whole && isUtf8(bytes) && described && Boolean(name) }
  } catch { return undefined }
}

/**
 * Names a project keeps for itself, by key, for deciding which Global skills stay out (RFC 0033 step c). Undefined when the
 * skills folder cannot be read or is a link, so nobody can tell. What counts: the name in a readable SKILL.md; for a damaged
 * folder its own name, any name still readable in it, and the name its origin was pinned with; and names in files only some
 * Agents discover by themselves, nested SKILL.md files and Markdown files directly in the folder. A damaged folder that says
 * nothing about its name can keep only the folder's name.
 */
export function projectSkillNames(rootPath: string, locals: readonly SkillView[], pinnedName: (directory: string) => string | undefined): Map<string, Reason> | undefined {
  const root = join(rootPath, 'skills')
  const names = new Map<string, Reason>()
  const hold = (name: string | undefined, reason: Reason) => {
    if (!name) return
    const key = skillKey(name)
    if (STRENGTH[reason] > STRENGTH[names.get(key) ?? 'projectFile'] || !names.has(key)) names.set(key, reason)
  }
  let entries
  let realRoot
  try {
    const info = lstatSync(root)
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    entries = readdirSync(root, { withFileTypes: true })
    realRoot = realpathSync(root)
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? names : undefined }
  for (const skill of locals) hold(skill.name, 'project')
  const pending: { path: string; depth: number }[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const path = join(root, entry.name)
    if (entry.isFile()) { if (/\.md$/i.test(entry.name)) hold(metadata(path)?.name, 'projectFile'); continue }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const file = join(path, 'SKILL.md')
    const found = metadata(file)
    let readable = false
    try { readable = !entry.isSymbolicLink() && !!found?.valid && isWithin(realRoot, realpathSync(file)) } catch { /* Missing or unreadable */ }
    if (readable) hold(found!.name, 'project')
    else { hold(entry.name, 'projectProblem'); hold(found?.name, 'projectProblem'); hold(pinnedName(path), 'projectProblem') }
    if (entry.isDirectory()) pending.push({ path, depth: 1 })
  }
  for (let visited = 0; pending.length && visited < MAX_DIRECTORIES; visited++) {
    const { path, depth } = pending.shift()!
    let children
    try { children = readdirSync(path, { withFileTypes: true }) } catch { continue }
    for (const child of children) {
      if (child.name.startsWith('.')) continue
      if (child.isDirectory() && depth < MAX_DEPTH) pending.push({ path: join(path, child.name), depth: depth + 1 })
      else if (depth > 1 && child.isFile() && child.name === 'SKILL.md') hold(metadata(join(path, child.name))?.name, 'projectFile')
    }
  }
  return names
}
