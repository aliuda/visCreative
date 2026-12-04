import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decodeProcLink, loadHandlePathProvider, nativeProvider, openUploadSource, pinUploadRoots, UploadRefusal,
  type HandlePathProvider, type OpenedSource, type UploadRoots,
} from './upload-containment'
import { createSnapshot, ftypBrands, liveSnapshots, magicMatches, prepareSnapshotDir, sweepStaleSnapshots, writeFully } from './upload-snapshot'
import { fakeProvider } from './upload-test-helpers'

const WIN = process.platform === 'win32'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)])
const cleanup: (() => void)[] = []
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c() })

function sandbox(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-upload-')))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function file(path: string, bytes: Buffer = PNG) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, bytes)
  return path
}
/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const linkDir = (target: string, path: string) => symlinkSync(target, path, WIN ? 'junction' : 'dir')
function tryFileLink(target: string, path: string): boolean {
  try { symlinkSync(target, path, 'file'); return true } catch { return false }
}

const coded = (code: string) => Object.assign(new Error(code), { code })

async function pinned(roots: string[], provider: HandlePathProvider = fakeProvider()): Promise<UploadRoots> {
  const pinnedRoots = await pinUploadRoots(roots, { provider })
  cleanup.push(() => pinnedRoots.close())
  return pinnedRoots
}

async function refusal(promise: Promise<OpenedSource>): Promise<{ reason: string; rule: string }> {
  try {
    const opened = await promise
    closeSync(opened.fd)
  } catch (error) {
    if (error instanceof UploadRefusal) return { reason: error.reason, rule: error.rule }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('upload roots at startup', () => {
  it('disables every root when the open-handle facility is unavailable or missing (N30b)', async () => {
    const dir = sandbox()
    const roots = await pinUploadRoots([join(dir, 'a'), join(dir, 'b')], { unavailable: 'no facility here' })
    expect(roots.roots).toEqual([])
    expect(roots.disabled).toContain('no facility here')
    expect(await loadHandlePathProvider('freebsd')).toHaveProperty('unavailable')
    expect(await loadHandlePathProvider('win32', [join(dir, 'missing.node')])).toHaveProperty('unavailable')
    expect(await loadHandlePathProvider('darwin', [join(dir, 'missing.node')])).toHaveProperty('unavailable')
    expect(nativeProvider('win32', undefined)).toHaveProperty('unavailable')
    // A helper without the Windows open functions is not enough on Windows
    expect(nativeProvider('win32', { handlePath: () => 'C:\\x' })).toHaveProperty('unavailable')
    // macOS needs openBeneath: a pathname open could pass through a root swapped for a moment
    expect(nativeProvider('darwin', { handlePath: () => '/x' })).toHaveProperty('unavailable')
    expect(nativeProvider('darwin', { handlePath: () => '/x', openBeneath: () => 3 })).toHaveProperty('provider')
    // Without --upload-root there is nothing to refuse and nothing to say
    expect((await pinUploadRoots([], { unavailable: 'x' })).disabled).toBeUndefined()
  })

  it('disables every root when the facility fails on one root, or a root is missing, a file, or overlaps another', async () => {
    const dir = sandbox()
    for (const name of ['a', 'b', 'a/inner', 'up', 'up2']) mkdirSync(join(dir, name), { recursive: true })
    file(join(dir, 'f.png'))
    const failing = fakeProvider((path, fd) => { if (path.endsWith('b')) throw coded('ENOSYS'); return path })
    expect((await pinUploadRoots([join(dir, 'a'), join(dir, 'b')], { provider: failing })).roots).toEqual([])
    for (const set of [[join(dir, 'missing')], [join(dir, 'f.png')], [join(dir, 'a'), join(dir, 'a', 'inner')], [join(dir, 'a'), join(dir, 'a')]]) {
      const roots = await pinUploadRoots(set, { provider: fakeProvider() })
      expect(roots.roots, set.join(' ')).toEqual([])
      expect(roots.disabled).toMatch(/^Upload roots are disabled/)
    }
    expect((await pinUploadRoots(['https://example.com/up'], { provider: fakeProvider() })).roots).toEqual([])
    // Sharing a name prefix is not overlap: components, not strings
    const siblings = await pinned([join(dir, 'up'), join(dir, 'up2')])
    expect(siblings.roots).toHaveLength(2)
  })

  it('accepts a top-level directory such as /media, and refuses only the file system itself', async () => {
    const dir = sandbox()
    mkdirSync(join(dir, 'media'))
    // A POSIX facility that sees the directory as /media and the file system as /
    const posixAt = (parts: string[]) => fakeProvider(undefined, { fsRootParts: 0, components: () => parts })
    const top = await pinned([join(dir, 'media')], posixAt(['media']))
    expect(top.roots).toHaveLength(1)
    expect(top.disabled).toBeUndefined()
    const whole = await pinUploadRoots([join(dir, 'media')], { provider: posixAt([]) })
    expect(whole.roots).toEqual([])
    expect(whole.disabled).toContain('a whole drive or file system cannot be an upload root')
    // On Windows the drive is the one component that names a file system: C:\ is refused, C:\media is not
    const winAt = (parts: string[]) => fakeProvider(undefined, { fsRootParts: 1, components: () => parts })
    expect((await pinned([join(dir, 'media')], winAt(['C:', 'media']))).roots).toHaveLength(1)
    expect((await pinUploadRoots([join(dir, 'media')], { provider: winAt(['C:']) })).roots).toEqual([])
  })
})

describe('Linux handle paths', () => {
  it('refuses a kernel path that is not valid UTF-8, and keeps a literal U+FFFD distinct from it (N30b)', () => {
    const invalid = Buffer.from([0x2f, 0x61, 0xff])
    expect(() => decodeProcLink(invalid)).toThrow(expect.objectContaining({ code: 'EILSEQ' }))
    // A lone continuation byte or an overlong slash is refused the same way, never folded into another name
    expect(() => decodeProcLink(Buffer.from([0x2f, 0x80]))).toThrow(expect.objectContaining({ code: 'EILSEQ' }))
    expect(() => decodeProcLink(Buffer.from([0x2f, 0xc0, 0xaf]))).toThrow(expect.objectContaining({ code: 'EILSEQ' }))
    expect(decodeProcLink(Buffer.from('/a\uFFFD', 'utf8'))).toBe('/a\uFFFD')
    expect(decodeProcLink(Buffer.from('/up/a.png'))).toBe('/up/a.png')
    expect(() => decodeProcLink(Buffer.from('/up/a.png (deleted)'))).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(() => decodeProcLink(Buffer.from('pipe:[123]'))).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })
})

describe('opening a supplied path', () => {
  it('opens a contained regular file, relative or absolute, and names it from the handle path', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'shots', 'a.png'))
    const roots = await pinned([join(dir, 'up')])
    for (const path of ['shots/a.png', join(dir, 'up', 'shots', 'a.png')]) {
      const opened = await openUploadSource(path, 'image', roots)
      expect(opened).toMatchObject({ name: 'a.png', extension: '.png', kind: 'image', mime: 'image/png' })
      closeSync(opened.fd)
    }
  })

  it('refuses outside paths, dot segments, sibling prefixes, links, non-regular files and a missing root locally (N30)', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    file(join(dir, 'up', '.env'))
    file(join(dir, 'up', '.git', 'x.png'))
    file(join(dir, 'up2', 'b.png'))
    file(join(dir, 'out', 's.png'))
    mkdirSync(join(dir, 'up', 'dir.png'))
    linkDir(join(dir, 'out'), join(dir, 'up', 'j'))
    const roots = await pinned([join(dir, 'up')])
    const cases: [string, string][] = [
      [join(dir, 'out', 's.png'), 'outside_root'],
      ['../out/s.png', 'dot_segment'],
      ['.env', 'dot_segment'],
      ['.git/x.png', 'dot_segment'],
      [join(dir, 'up2', 'b.png'), 'outside_root'],
      ['j/s.png', 'outside_root'],
      ['dir.png', 'not_regular'],
      ['nope.png', 'not_found'],
      ['https://example.com/a.png', 'url'],
      [WIN ? '\\\\localhost\\c$\\a.png' : '//localhost/a.png', 'network_path'],
    ]
    if (tryFileLink(join(dir, 'up', 'a.png'), join(dir, 'up', 'inside.png'))) cases.push(['inside.png', 'link'])
    if (tryFileLink(join(dir, 'out', 's.png'), join(dir, 'up', 'outside.png'))) cases.push(['outside.png', 'outside_root'])
    for (const [path, rule] of cases) expect(await refusal(openUploadSource(path, 'image', roots)), path).toMatchObject({ rule })
    // Without a usable root nothing is opened at all
    const none = await pinUploadRoots([], { provider: fakeProvider() })
    expect(await refusal(openUploadSource('a.png', 'image', none))).toEqual({ reason: 'cloud.upload_unavailable', rule: 'no_upload_root' })
    const several = await pinned([join(dir, 'up'), join(dir, 'out')])
    expect(await refusal(openUploadSource('a.png', 'image', several))).toMatchObject({ rule: 'ambiguous_root' })
  })

  it('refuses a kind or extension that does not match, and SVG', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    file(join(dir, 'up', 'v.svg'), Buffer.from('<svg/>'))
    file(join(dir, 'up', 'm.glb'), Buffer.from('glTF'))
    const roots = await pinned([join(dir, 'up')])
    expect(await refusal(openUploadSource('a.png', 'video', roots))).toEqual({ reason: 'cloud.upload_kind_mismatch', rule: 'kind' })
    expect(await refusal(openUploadSource('v.svg', 'image', roots))).toMatchObject({ rule: 'kind' })
    expect(await refusal(openUploadSource('m.glb', 'image', roots))).toMatchObject({ rule: 'kind' })
  })

  it('decides on the handle path: a swap outside, a case-distinct sibling, or a replaced root is refused (N30b)', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'sub', 'a.png'))
    // What the kernel would report if an intermediate directory had been swapped for a link around the open
    const swapped = await pinned([join(dir, 'up')], fakeProvider((path, fd) => path.endsWith('a.png') ? join(dir, 'out', 'a.png') : path))
    expect(await refusal(openUploadSource('sub/a.png', 'image', swapped))).toMatchObject({ rule: 'outside_root' })
    // A case-sensitive parent holding `Up` beside the authorized `up`: exact-case comparison refuses it
    const recased = await pinned([join(dir, 'up')], fakeProvider((path, fd) => path.endsWith('a.png') ? path.replace(`${join(dir, 'up')}`, join(dir, 'Up')) : path))
    expect(await refusal(openUploadSource('sub/a.png', 'image', recased))).toMatchObject({ rule: 'outside_root' })
    const hidden = await pinned([join(dir, 'up')], fakeProvider((path, fd) => path.endsWith('a.png') ? join(dir, 'up', '.cache', 'a.png') : path))
    expect(await refusal(openUploadSource('sub/a.png', 'image', hidden))).toMatchObject({ rule: 'dot_segment' })

    const roots = await pinned([join(dir, 'up')])
    renameSync(join(dir, 'up'), join(dir, 'up-old'))
    file(join(dir, 'up', 'sub', 'a.png'))
    expect(await refusal(openUploadSource('sub/a.png', 'image', roots))).toMatchObject({ rule: 'root_changed' })
  })
})

const real = await loadHandlePathProvider()
const realProvider = 'provider' in real ? real.provider : undefined

/**
 * Where an intermediate directory swapped for a link is caught. Windows opens by full path, follows the junction, and
 * refuses on the handle path. Linux and macOS open each directory beneath the held one with O_DIRECTORY | O_NOFOLLOW,
 * so the open itself fails with ENOTDIR or ELOOP, depending on which check a kernel version makes first. Either way
 * nothing is admitted.
 */
function swappedDirRules(): string[] {
  return WIN ? ['outside_root'] : ['link', 'not_found']
}

describe.skipIf(!realProvider)('opening through the real open-handle facility', () => {
  const provider = realProvider!

  it('pins a root whose handle path matches its real path, and opens a contained file', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    const roots = await pinned([join(dir, 'up')], provider)
    expect(roots.roots).toHaveLength(1)
    expect(provider.components(roots.roots[0]!.handlePath)).toEqual(provider.components(realpathSync.native(join(dir, 'up'))))
    const opened = await openUploadSource('a.png', 'image', roots)
    expect(opened.name).toBe('a.png')
    closeSync(opened.fd)
  })

  it('refuses an intermediate directory swapped for a link to outside between the checks and the open (N30b)', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'sub', 'a.png'))
    file(join(dir, 'out', 'a.png'))
    const roots = await pinned([join(dir, 'up')], provider)
    const swap = () => {
      renameSync(join(dir, 'up', 'sub'), join(dir, 'up', 'sub-old'))
      linkDir(join(dir, 'out'), join(dir, 'up', 'sub'))
    }
    const refused = await refusal(openUploadSource('sub/a.png', 'image', roots, { beforeOpen: swap }))
    expect(refused.reason).toBe('cloud.upload_path_refused')
    expect(swappedDirRules()).toContain(refused.rule)
  })

  it('refuses a final link or reparse point without following it', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    const roots = await pinned([join(dir, 'up')], provider)
    // The advisory realpath sees a file inside the root; the open itself must still refuse the link
    const swap = () => {
      renameSync(join(dir, 'up', 'a.png'), join(dir, 'up', 'b.png'))
      if (!tryFileLink(join(dir, 'up', 'b.png'), join(dir, 'up', 'a.png'))) throw new Error('no symlink privilege')
    }
    const result = await refusal(openUploadSource('a.png', 'image', roots, { beforeOpen: swap })).catch(error => error as Error)
    if (result instanceof Error && result.message === 'no symlink privilege') return
    expect(result).toMatchObject({ rule: 'link' })
  })

  it.skipIf(!WIN)('pins a Windows root: it cannot be renamed or replaced while held', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    const roots = await pinned([join(dir, 'up')], provider)
    expect(() => renameSync(join(dir, 'up'), join(dir, 'up-old'))).toThrow()
    const opened = await openUploadSource('a.png', 'image', roots)
    closeSync(opened.fd)
    // Released on close, so the bridge never keeps a directory locked after it exits
    roots.close()
    renameSync(join(dir, 'up'), join(dir, 'up-old'))
  })

  it.skipIf(WIN)('refuses a root replaced around the open: the file is looked up beneath the held root, then the root is re-read', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    file(join(dir, 'decoy', 'a.png'), Buffer.concat([PNG, Buffer.from('decoy')]))
    const roots = await pinned([join(dir, 'up')], provider)
    // Moved away and a decoy put in its place by name: the lookup still starts at the held directory, never at `up`
    const replace = () => {
      renameSync(join(dir, 'up'), join(dir, 'up-old'))
      renameSync(join(dir, 'decoy'), join(dir, 'up'))
    }
    expect(await refusal(openUploadSource('a.png', 'image', roots, { beforeOpen: replace }))).toMatchObject({ rule: 'root_changed' })
  })

  it.skipIf(WIN)('refuses a root swapped out for the open and restored before the final check (N30b)', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    file(join(dir, 'decoy', 'a.png'), Buffer.concat([PNG, Buffer.from('decoy')]))
    const roots = await pinned([join(dir, 'up')], provider)
    const held = roots.roots[0]!
    // A provider that restores the original root the moment the file is open, so the root looks unchanged afterwards
    const restoring: HandlePathProvider = {
      ...provider,
      async openBeneath(root, parts) {
        renameSync(join(dir, 'up'), join(dir, 'up-old'))
        renameSync(join(dir, 'decoy'), join(dir, 'up'))
        try { return await provider.openBeneath(root, parts) } finally {
          renameSync(join(dir, 'up'), join(dir, 'decoy'))
          renameSync(join(dir, 'up-old'), join(dir, 'up'))
        }
      },
    }
    const opened = await openUploadSource('a.png', 'image', { ...roots, provider: restoring })
    try {
      // Whatever was opened came from the held directory, never from the decoy that held the name for a moment
      const bytes = Buffer.alloc(64)
      const count = readSync(opened.fd, bytes, 0, 64, 0)
      expect(bytes.subarray(0, count).toString('latin1')).not.toContain('decoy')
      expect(opened.root).toBe(held)
    } finally {
      closeSync(opened.fd)
    }
  })

  it('keeps case-distinct siblings apart, Media versus media (N30b)', async ctx => {
    const dir = sandbox()
    const parent = join(dir, 'cs')
    mkdirSync(parent)
    if (WIN && spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', parent, 'enable'], { stdio: 'ignore' }).status !== 0) return ctx.skip()
    mkdirSync(join(parent, 'Media'))
    try { mkdirSync(join(parent, 'media')) } catch { return ctx.skip() }
    file(join(parent, 'Media', 'sub', 'x.png'))
    file(join(parent, 'media', 'x.png'), Buffer.concat([PNG, Buffer.from('other')]))
    const roots = await pinned([join(parent, 'Media')], provider)
    // As supplied, the unauthorized sibling never matches the root
    expect(await refusal(openUploadSource(join(parent, 'media', 'x.png'), 'image', roots))).toMatchObject({ rule: 'outside_root' })
    // The sibling swapped in around the open
    const swap = () => {
      renameSync(join(parent, 'Media', 'sub'), join(parent, 'Media', 'sub-old'))
      linkDir(join(parent, 'media'), join(parent, 'Media', 'sub'))
    }
    // On Windows the kernel path differs from the root only by case, and that is enough; on POSIX the open fails first
    const refused = await refusal(openUploadSource('sub/x.png', 'image', roots, { beforeOpen: swap }))
    expect(refused.reason).toBe('cloud.upload_path_refused')
    expect(swappedDirRules()).toContain(refused.rule)
  })

  it.skipIf(WIN)('refuses a FIFO without blocking on it', async ctx => {
    const dir = sandbox()
    mkdirSync(join(dir, 'up'))
    if (spawnSync('mkfifo', [join(dir, 'up', 'pipe.png')]).status !== 0) return ctx.skip()
    const roots = await pinned([join(dir, 'up')], provider)
    expect(await refusal(openUploadSource('pipe.png', 'image', roots))).toMatchObject({ rule: 'not_regular' })
  })

  it.skipIf(!WIN)('refuses a file another program holds open for writing', async () => {
    const dir = sandbox()
    file(join(dir, 'up', 'a.png'))
    const roots = await pinned([join(dir, 'up')], provider)
    const writer = openSync(join(dir, 'up', 'a.png'), 'r+')
    try {
      expect(await refusal(openUploadSource('a.png', 'image', roots))).toMatchObject({ rule: 'busy' })
    } finally {
      closeSync(writer)
    }
  })
})

describe('snapshots (N30c)', () => {
  function source(path: string, kind: 'image' | 'audio' | 'video' = 'image'): OpenedSource {
    const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
    const extension = name.slice(name.lastIndexOf('.'))
    return { fd: openSync(path, 'r'), name, extension, kind, mime: 'image/png', root: undefined as never }
  }
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const snapshots = (dir: string) => readdirSync(dir).filter(name => name.endsWith('.snap'))

  it('copies once; every part and the hash come from the snapshot, not the source', async () => {
    const dir = sandbox()
    const bytes = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024 + 5, 3)])
    const path = file(join(dir, 'a.png'), bytes)
    const snap = await createSnapshot(source(path), dir)
    expect(snap).toMatchObject({ size: bytes.length, sha256: sha(bytes), name: 'a.png', kind: 'image' })
    expect(statSync(snap.path).size).toBe(bytes.length)
    // The source changes afterwards; the parts do not
    writeFileSync(path, Buffer.concat([PNG, Buffer.alloc(10, 9)]))
    const partSize = 1024 * 1024
    const parts = await Promise.all(Array.from({ length: Math.ceil(bytes.length / partSize) }, (_, i) => snap.readPart(i, partSize)))
    expect(sha(Buffer.concat(parts))).toBe(snap.sha256)
    if (!WIN) {
      expect(statSync(snap.path).mode & 0o777).toBe(0o600)
    }
    expect(liveSnapshots()).toContain(snap.path)
    await snap.dispose()
    expect(existsSync(snap.path)).toBe(false)
    expect(liveSnapshots()).not.toContain(snap.path)
    await expect(snap.readPart(0, partSize)).rejects.toThrow()
  })

  it('refuses a source that grows, shrinks or is rewritten during the copy, and leaves no snapshot', async () => {
    const dir = sandbox()
    const changes: [string, (path: string) => void][] = [
      ['grows', path => appendFileSync(path, Buffer.alloc(100, 1))],
      ['shrinks', path => truncateSync(path, 40)],
      ['rewritten', path => utimesSync(path, new Date(), new Date(Date.now() + 60_000))],
    ]
    for (const [label, change] of changes) {
      const path = file(join(dir, `${label}.png`), Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 2)]))
      let changed = false
      const result = await createSnapshot(source(path), dir, { onChunk: () => { if (!changed) { changed = true; change(path) } } }).catch(error => error as UploadRefusal)
      expect(result, label).toBeInstanceOf(UploadRefusal)
      expect((result as UploadRefusal).rule, label).toBe('source_changed')
    }
    expect(snapshots(dir)).toEqual([])
  })

  it('refuses wrong magic bytes, an empty file, and a file over the kind limit before copying it', async () => {
    const dir = sandbox()
    const cases: [string, Buffer | number, string][] = [
      ['text.png', Buffer.from('not really a png at all'), 'magic'],
      ['tiny.png', Buffer.from([0x89, 0x50]), 'magic'],
      ['empty.png', Buffer.alloc(0), 'empty'],
      ['huge.png', 50 * 1024 ** 2 + 1, 'too_large'],
    ]
    for (const [name, content, rule] of cases) {
      const path = join(dir, 'src', name)
      if (typeof content === 'number') { file(path, PNG); truncateSync(path, content) } else file(path, content)
      const result = await createSnapshot(source(path), dir).catch(error => error as UploadRefusal)
      expect((result as UploadRefusal).rule, name).toBe(rule)
    }
    expect(snapshots(dir)).toEqual([])
  })

  it('sniffs magic bytes per extension', () => {
    const head = (...parts: (string | number[])[]) => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)), 16)
    const good: [string, Buffer][] = [
      ['.png', PNG], ['.jpg', head([0xff, 0xd8, 0xff, 0xe0])], ['.gif', head('GIF89a')], ['.webp', head('RIFF', [0, 0, 0, 0], 'WEBP')],
      ['.mp4', head([0, 0, 0, 0x18], 'ftypisom')], ['.mov', head([0, 0, 0, 8], 'wide')], ['.webm', head([0x1a, 0x45, 0xdf, 0xa3])],
      ['.mp3', head('ID3')], ['.mp3', head([0xff, 0xfb])], ['.wav', head('RIFF', [0, 0, 0, 0], 'WAVE')], ['.m4a', head([0, 0, 0, 0x20], 'ftypM4A ')],
      ['.aac', head([0xff, 0xf1])], ['.ogg', head('OggS')], ['.flac', head('fLaC')],
    ]
    for (const [extension, bytes] of good) expect(magicMatches(extension, bytes), extension).toBe(true)
    expect(magicMatches('.png', head([0xff, 0xd8, 0xff]))).toBe(false)
    expect(magicMatches('.wav', head('RIFF', [0, 0, 0, 0], 'WEBP'))).toBe(false)
    expect(magicMatches('.svg', head('<svg'))).toBe(false)
    expect(magicMatches('.glb', head('glTF'))).toBe(false)
  })

  it('admits an ISO BMFF file only when its brand is the declared kind: no still image passes as video', () => {
    const box = (major: string, ...compatible: string[]) => {
      const size = 16 + 4 * compatible.length
      const out = Buffer.alloc(64)
      out.writeUInt32BE(size, 0)
      out.write(`ftyp${major}`, 4, 'latin1')
      compatible.forEach((brand, i) => out.write(brand, 16 + 4 * i, 'latin1'))
      return out
    }
    expect(ftypBrands(box('avif', 'mif1', 'miaf'))).toEqual(['avif', 'mif1', 'miaf'])
    // Still images: AVIF and HEIC are ISO BMFF too, and are refused for every audio or video extension
    for (const image of [box('avif', 'mif1', 'miaf'), box('heic', 'mif1', 'heic'), box('mif1', 'heic')]) {
      for (const extension of ['.mp4', '.m4v', '.mov', '.m4a']) expect(magicMatches(extension, image), `${image.toString('latin1', 8, 12)} ${extension}`).toBe(false)
    }
    // A generic major brand cannot hide an image either
    expect(magicMatches('.mp4', box('isom', 'avif', 'mif1'))).toBe(false)
    // Video and audio go where they belong
    expect(magicMatches('.mp4', box('isom', 'isom', 'iso2', 'avc1', 'mp41'))).toBe(true)
    expect(magicMatches('.mp4', box('mp42', 'isom'))).toBe(true)
    expect(magicMatches('.mov', box('qt  ', 'qt  '))).toBe(true)
    expect(magicMatches('.m4v', box('M4V ', 'M4V ', 'M4A ', 'mp42'))).toBe(true)
    expect(magicMatches('.m4a', box('M4A ', 'M4A ', 'mp42', 'isom'))).toBe(true)
    expect(magicMatches('.mp4', box('M4A ', 'mp42', 'isom'))).toBe(false)
    expect(magicMatches('.m4a', box('M4V ', 'mp42'))).toBe(false)
    // An unknown major brand falls back to the first known compatible one; no known brand at all is refused
    expect(magicMatches('.mp4', box('zzzz', 'avc1'))).toBe(true)
    expect(magicMatches('.mp4', box('zzzz', 'yyyy'))).toBe(false)
  })

  it('finishes a short write, and fails a write that makes no progress', async () => {
    const written: Buffer[] = []
    const short = { async write(buffer: Buffer, offset: number, length: number, position: number) {
      // Writes at most three bytes at a time, at the position asked for
      const count = Math.min(3, length)
      written[position] = Buffer.from(buffer.subarray(offset, offset + count))
      return { bytesWritten: count, buffer }
    } }
    await writeFully(short as never, Buffer.from('abcdefgh'), 10)
    expect(Object.keys(written).map(Number)).toEqual([10, 13, 16])
    expect(Buffer.concat(written.filter(Boolean)).toString()).toBe('abcdefgh')
    const stuck = { async write(buffer: Buffer) { return { bytesWritten: 0, buffer } } }
    await expect(writeFully(stuck as never, Buffer.from('a'), 0)).rejects.toThrow('could not be written')
  })

  it('reads every part from the snapshot it created, even if that name is replaced afterwards', async () => {
    const dir = sandbox()
    const bytes = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024 + 7, 4)])
    const snap = await createSnapshot(source(file(join(dir, 'a.png'), bytes)), dir)
    try {
      // Someone unlinks the snapshot and puts other bytes under its name (Node opens with delete sharing on Windows too)
      rmSync(snap.path)
      writeFileSync(snap.path, Buffer.alloc(bytes.length, 0xee))
      const partSize = 1024 * 1024
      const parts = []
      for (let i = 0; i < Math.ceil(bytes.length / partSize); i++) parts.push(await snap.readPart(i, partSize))
      expect(sha(Buffer.concat(parts))).toBe(snap.sha256)
    } finally {
      await snap.dispose()
    }
    expect(existsSync(snap.path)).toBe(false)
  })

  it('prepares a private snapshot directory and refuses one that is a link', () => {
    const dir = sandbox()
    prepareSnapshotDir(join(dir, 'snaps'))
    if (!WIN) expect(statSync(join(dir, 'snaps')).mode & 0o777).toBe(0o700)
    mkdirSync(join(dir, 'elsewhere'))
    linkDir(join(dir, 'elsewhere'), join(dir, 'linked'))
    expect(() => prepareSnapshotDir(join(dir, 'linked'))).toThrow()
  })

  it('sweeps snapshots of bridges that are gone, and old ones, but leaves live bridges alone', () => {
    const dir = sandbox()
    const name = (pid: number) => `${pid}-${'0'.repeat(32)}.snap`
    // Find a PID that is not running
    let dead = 4_000_000
    while ((() => { try { process.kill(dead, 0); return true } catch (error) { return (error as { code?: string }).code === 'EPERM' } })()) dead++
    const liveOther = process.ppid
    file(join(dir, name(dead)))
    file(join(dir, name(process.pid)))
    file(join(dir, name(liveOther)))
    file(join(dir, `${liveOther}-${'1'.repeat(32)}.snap`))
    utimesSync(join(dir, `${liveOther}-${'1'.repeat(32)}.snap`), new Date(0), new Date(0))
    file(join(dir, 'notes.txt'))
    expect(sweepStaleSnapshots(dir)).toBe(3)
    expect(readdirSync(dir).sort()).toEqual([name(liveOther), 'notes.txt'].sort())
    expect(sweepStaleSnapshots(join(dir, 'missing'))).toBe(0)
  })
})
