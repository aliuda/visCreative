import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { SkillContent } from '@vis/protocol'
import { isWithin, pathsOverlap } from '@vis/workbench-core'
import { parseSkillMetadata } from './filesystem'

const OWNER_FILE = '.vis-owner.json'
const OWNER_TEXT = `${JSON.stringify({ owner: 'vis-creative', kind: 'skill-globals', format: 1 })}\n`
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const GENERATION = new RegExp(`^gen-${UUID}$`)
const VERSION = /^[a-f0-9]{64}$/

/**
 * Existing parents are resolved even when the path is missing, so a link above it cannot hide an overlap, and neither can a
 * link whose target does not exist yet. Throws when the system cannot say where the path leads.
 */
function canonical(path: string): string {
  const absolute = resolve(path)
  try { return realpathSync.native(absolute) } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return realpathSync(absolute) // Some Windows volumes refuse only the native call
    if (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) return canonical(resolve(dirname(absolute), readlinkSync(absolute)))
    const parent = dirname(absolute)
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute))
  }
}

/** A regular file with one name holding exactly these bytes; links could change it through another path. */
function holds(path: string, bytes: Buffer): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false })
  return !!info?.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size === bytes.length && readFileSync(path).equals(bytes)
}

/** Folders projects are known to use. Incomplete means some project could not say, so nothing here may be trusted or removed. */
export type RecordedPaths = { paths: readonly string[]; complete: boolean }

/** One physical entry, even where the disk stores another spelling than the one asked for. */
function sameEntry(a: string, b: string): boolean {
  const [left, right] = [lstatSync(a, { bigint: true }), lstatSync(b, { bigint: true })]
  return left.dev === right.dev && left.ino === right.ino
}

export type SkillProjection = ReturnType<typeof createSkillProjection>

/**
 * The files Agents read for Global skills (RFC 0033 step c). They are disposable copies in a folder the app owns, so an
 * Agent never gets the path of the library, whose files are the only copy of the author's text. Each daemon run writes into
 * a fresh generation: a version a turn started with stays in place, and leftovers of earlier runs are removed file by file,
 * never as a tree, because a project could have been placed here before the folder had this meaning.
 */
export function createSkillProjection(dataDir: string, recordedPaths: () => RecordedPaths = () => ({ paths: [], complete: true })) {
  const root = join(canonical(dataDir), 'skill-globals')
  const generation = join(root, `gen-${randomUUID()}`)
  let started = false
  let blocked = false
  // Only a file this process created is ours to remove, whatever its name looks like
  const temporaries = new Set<string>()

  function overlaps(path: string): boolean {
    let target
    try { target = canonical(path) } catch { target = resolve(path) }
    return pathsOverlap(root, target)
  }
  function reserve(paths: readonly string[]) {
    if (blocked) return
    blocked = paths.some(path => { try { return pathsOverlap(root, canonical(path)) } catch { return true } })
  }

  function realDirectory(path: string, create = false) {
    let info = lstatSync(path, { throwIfNoEntry: false })
    if (!info && create) { mkdirSync(path, { mode: 0o700 }); info = lstatSync(path) }
    if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('The Global skill folder is not a private directory')
  }
  /** Ours when it carries our marker, or when it is new or empty and can take one. */
  function owned(create: boolean): boolean {
    const marker = join(root, OWNER_FILE)
    const info = lstatSync(root, { throwIfNoEntry: false })
    if (!info) {
      if (!create) return false
      mkdirSync(root, { mode: 0o700 })
    } else if (!info.isDirectory() || info.isSymbolicLink()) return false
    if (holds(marker, Buffer.from(OWNER_TEXT))) return true
    if (!create || readdirSync(root).length) return false
    writeFileSync(marker, OWNER_TEXT, { flag: 'wx', mode: 0o600 })
    return true
  }

  /** Reads only: throws when this version cannot be kept here, and tells whether its exact bytes already are. */
  function inspect(version: string, name: string, bytes: Buffer): boolean {
    start()
    if (blocked) throw new Error('A project or work directory overlaps the Global skill folder')
    if (!VERSION.test(version)) throw new Error('Invalid skill version')
    const missing = (path: string) => !lstatSync(path, { throwIfNoEntry: false })
    if (missing(root)) return false
    realDirectory(root)
    if (!owned(false) && readdirSync(root).length) throw new Error('The Global skill folder belongs to something else')
    if (missing(generation)) return false
    realDirectory(generation)
    const versionDir = join(generation, version)
    if (missing(versionDir)) return false
    realDirectory(versionDir)
    // Native scanners read everything below this folder, so anything beside the skill makes it unusable. Two spellings of one
    // name can be two folders, so the only entry has to be the folder itself, not just something that reads the same.
    const entries = readdirSync(versionDir)
    if (!entries.length) return false
    const nameDir = join(versionDir, name)
    realDirectory(nameDir)
    if (entries.length > 1 || !sameEntry(join(versionDir, entries[0]!), nameDir)) throw new Error('Unexpected files beside a Global skill')
    if (!isWithin(generation, realpathSync.native(nameDir))) throw new Error('A Global skill folder leads elsewhere')
    if (readdirSync(nameDir).some(entry => entry !== 'SKILL.md' && !temporaries.has(join(nameDir, entry)))) throw new Error('Unexpected files beside a Global skill')
    const target = join(nameDir, 'SKILL.md')
    // A wrong file is replaced at dispatch; a folder cannot be
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error('A folder is in the place of a Global skill')
    return holds(target, bytes)
  }

  /**
   * Removes what earlier runs wrote. A version folder goes only when all of it is what prepare() leaves behind: one folder with
   * the skill's name holding one file, whose bytes match the version and give that name. Anything else stays as it is.
   */
  function collect() {
    const attempt = (fn: () => void) => { try { fn() } catch { /* Locked, changed or not ours: a later start tries again. */ } }
    const directories = (path: string, matches: RegExp) => readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && matches.test(entry.name)).map(entry => entry.name)
    for (const old of directories(root, GENERATION)) attempt(() => {
      const oldGeneration = join(root, old)
      if (oldGeneration === generation) return
      for (const version of directories(oldGeneration, VERSION)) attempt(() => {
        const versionDir = join(oldGeneration, version)
        const names = readdirSync(versionDir)
        if (names.length === 1) {
          const nameDir = join(versionDir, names[0]!)
          realDirectory(nameDir)
          if (readdirSync(nameDir).join('/') !== 'SKILL.md') return
          const path = join(nameDir, 'SKILL.md')
          const info = lstatSync(path)
          if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return
          const bytes = readFileSync(path)
          if (createHash('sha256').update(bytes).digest('hex') !== version || !isUtf8(bytes)) return
          // As for a dispatch: the folder prepare() would use has to be there and be this one, not another spelling of its name
          const { success, data: name } = SkillContent.shape.name.safeParse(parseSkillMetadata(bytes.toString('utf8')).name)
          if (!success) return // join() would turn a name like ./notes into this very folder
          const expected = join(versionDir, name)
          realDirectory(expected)
          if (!sameEntry(expected, nameDir)) return
          unlinkSync(path)
          rmdirSync(nameDir)
        }
        rmdirSync(versionDir) // Fails, and leaves everything, when there is more
      })
      rmdirSync(oldGeneration)
    })
  }

  /** Once per daemon run, under its lock: check every recorded project first, then tidy what earlier runs left. */
  function start() {
    if (started) return
    started = true
    const recorded = recordedPaths()
    reserve(recorded.paths)
    if (!recorded.complete) blocked = true
    if (blocked) return
    try { if (owned(false)) collect() } catch { /* Best effort; prepare() decides whether the folder can be used. */ }
  }
  if (lstatSync(root, { throwIfNoEntry: false })) start()

  return {
    /** Where a version is read from; the file exists only after prepare(). */
    pathOf: (version: string, name: string) => join(generation, version, name, 'SKILL.md'),
    overlaps,
    /** Directories an Agent may write. An overlap turns Global skills off instead of touching either side. */
    reserve,
    blocked() { start(); return blocked },
    inspect,
    /** Writes the verified bytes, or confirms they are already there. One attempt: a locked file must not stall the daemon. */
    prepare(version: string, name: string, bytes: Buffer): void {
      if (inspect(version, name, bytes)) return
      if (!owned(true)) throw new Error('The Global skill folder belongs to something else')
      realDirectory(generation, true)
      const versionDir = join(generation, version)
      realDirectory(versionDir, true)
      const nameDir = join(versionDir, name)
      realDirectory(nameDir, true)
      const discard = (path: string) => { rmSync(path, { force: true }); temporaries.delete(path) }
      for (const path of temporaries) if (dirname(path) === nameDir) discard(path)
      const temporary = join(nameDir, `.tmp-${randomUUID()}`)
      temporaries.add(temporary)
      try {
        writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
        renameSync(temporary, join(nameDir, 'SKILL.md'))
      } finally { discard(temporary) }
      if (!inspect(version, name, bytes)) throw new Error('A Global skill changed while it was written')
    },
  }
}
