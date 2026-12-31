import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync, openSync, readSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import { PLUGIN_MAX_BYTES as LIMIT, type PluginProblem } from '@vis/protocol'

const FILE = 'plugin.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function refuse({ code, path }: PluginProblem): never {
  throw VisError.of('invalid_params', `plugins.${code}`, path ? { path } : {}, 'Cannot use this plugin. Check the folder and manifest, then reload.')
}

export function safeFiles<T>(fn: () => T): T {
  try { return fn() } catch (error) {
    if (error instanceof VisError) throw error
    return refuse({ code: 'unsafe_file' })
  }
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

function regular(info: BigIntStats, expected?: BigIntStats) {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n ||
    (expected && (!same(expected, info) || expected.ctimeNs !== info.ctimeNs || expected.size !== info.size))) {
    refuse({ code: 'unsafe_file' })
  }
}

function read(path: string) {
  // Windows lacks O_NOFOLLOW. Check both the path and the open handle on every platform.
  const before = lstatSync(path, { bigint: true })
  regular(before)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    regular(fstatSync(fd, { bigint: true }), before)
    const bytes = Buffer.alloc(LIMIT + 1)
    let count = 0
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null)
      if (!n) break
      count += n
    }
    if (count > LIMIT) refuse({ code: 'too_large' })
    regular(fstatSync(fd, { bigint: true }), before)
    regular(lstatSync(path, { bigint: true }), before)
    return bytes.subarray(0, count)
  } finally { closeSync(fd) }
}

function flushDirectory(path: string) {
  if (process.platform === 'win32') return
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Keep each anchor through its last use, including the gap between preview and replacement. */
export class PluginFolder {
  readonly path: string
  private readonly anchor: BigIntStats

  constructor(path: string, private readonly parent?: PluginFolder) {
    this.path = resolve(path)
    this.anchor = lstatSync(this.path, { bigint: true })
    this.check()
  }

  check() {
    this.parent?.check()
    const info = lstatSync(this.path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || !same(this.anchor, info)) refuse({ code: 'unsafe_file' })
  }

  matches(other?: PluginFolder) {
    return !!other && same(this.anchor, other.anchor)
  }

  private use<T>(fn: () => T): T {
    this.check()
    try { return fn() } finally { this.check() }
  }

  child(name: string, create = false): PluginFolder | null {
    return this.use(() => {
      const path = join(this.path, name)
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        if (!create) return null
        mkdirSync(path, { mode: 0o700 })
      }
      const folder = new PluginFolder(path, this)
      // Even a case-insensitive volume must use the exact spelling of a plugin ID.
      if (basename(realpathSync.native(path)) !== name) refuse({ code: 'invalid_id' })
      return folder
    })
  }

  names(limit: number, ignoredFiles?: ReadonlySet<string>) {
    return this.use(() => {
      const names: string[] = []
      const dir = opendirSync(this.path)
      try {
        while (names.length <= limit) {
          const entry = dir.readSync()
          if (!entry) break
          if (entry.isFile() && ignoredFiles?.has(entry.name)) continue
          names.push(entry.name)
        }
      } finally { dir.closeSync() }
      return names.sort()
    })
  }

  manifest() {
    const bytes = this.use(() => read(join(this.path, FILE)))
    return { bytes, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` }
  }

  stage(name: string, bytes: Buffer) {
    return this.use(() => {
      const path = join(this.path, name)
      mkdirSync(path, { mode: 0o700 })
      const stage = new PluginFolder(path, this)
      stage.use(() => {
        writeFileSync(join(path, FILE), bytes, { flag: 'wx', mode: 0o600, flush: true })
        flushDirectory(path)
      })
      flushDirectory(this.path)
      return stage
    })
  }

  move(parent: PluginFolder, name: string) {
    this.check()
    const path = join(parent.path, name)
    parent.check()
    if (lstatSync(path, { throwIfNoEntry: false })) refuse({ code: 'changed' })
    renameSync(this.path, path)
    this.parent!.check()
    const moved = new PluginFolder(path, parent)
    if (!same(moved.anchor, this.anchor)) refuse({ code: 'changed' })
    flushDirectory(this.parent!.path)
    flushDirectory(parent.path)
    return moved
  }

  // Recovery may hold folders the author created. Never recursively delete unrelated files.
  private discard() {
    const names = this.names(1)
    if (names.length) {
      if (names.length !== 1 || names[0] !== FILE) return
      const path = join(this.path, FILE)
      regular(lstatSync(path, { bigint: true }))
      this.use(() => unlinkSync(path))
    }
    this.check()
    rmdirSync(this.path)
  }

  cleanup(id?: string) {
    const prefix = id ? `${id}-` : ''
    const matches: PluginFolder[] = []
    for (const name of this.names(1024)) {
      if (!name.startsWith(prefix) || !UUID.test(name.slice(prefix.length))) continue
      try {
        const folder = this.child(name)
        if (folder) matches.push(folder)
      } catch { /* Leave unknown entries alone. */ }
    }
    // A rename updates ctime, unlike the modification time of the original manifest.
    matches.sort((a, b) => Number(b.anchor.ctimeNs - a.anchor.ctimeNs))
    for (const folder of matches.slice(id ? 3 : 0)) {
      try { folder.discard() } catch { /* A later cleanup can retry a locked folder. */ }
    }
  }
}
