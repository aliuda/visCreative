import * as fs from 'node:fs'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_IMAGE_LIMITS, type ResolvedAssetPath } from '@vis/protocol'
import { createAssetStore } from '@vis/assets'
import { eq, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { resolveAssetPaths } from './asset-paths'
import { issueLocalImages, localImage } from './local-images'

// Pass-through spies, so a test can make one call fail the way a locked file does
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, statSync: vi.fn(actual.statSync), readSync: vi.fn(actual.readSync) }
})

let dir: string
let host: Parameters<typeof resolveAssetPaths>[0]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-asset-paths-'))
  let clock = 1000
  host = { db: openSpaceDb(':memory:'), assets: createAssetStore({ blobsDir: join(dir, 'blobs'), now: () => ++clock }) }
})
afterEach(() => {
  host.db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function register(text = 'image', assetId?: string, kind: 'image' | 'video' | 'audio' = 'image') {
  const staged = await host.assets.stageBytes(Buffer.from(text))
  return { ...host.assets.registerVersion(host.db, { staged, kind, mime: `${kind}/${kind === 'video' ? 'mp4' : 'png'}`, origin: 'import', displayName: 'Project image', ...(assetId ? { assetId } : {}) }), path: host.assets.blobPath(staged.hash) }
}

it('resolves multiple distinct and repeated hashes in one query, keeping the newest match for each', async () => {
  const first = await register('first')
  const second = await register('second')
  const latest = await register('first', first.assetId)
  const select = vi.spyOn(host.db, 'select')
  const result = resolveAssetPaths(host, { paths: [first.path, second.path, first.path, join(dir, 'missing')] })
  expect(select).toHaveBeenCalledTimes(1)
  expect(result.results.map(asset => asset?.assetVersionId ?? null)).toEqual([latest.assetVersionId, second.assetVersionId, latest.assetVersionId, null])
  select.mockRestore()
})

it('skips the database query when no path is a valid canonical blob', () => {
  const select = vi.spyOn(host.db, 'select')
  expect(resolveAssetPaths(host, { paths: [join(dir, 'missing')] })).toEqual({ results: [null] })
  expect(select).not.toHaveBeenCalled()
  select.mockRestore()
})

it('resolves registered blob paths to IDs in input order without returning paths or invented frame provenance', async () => {
  const image = await register()
  const video = await register('video', undefined, 'video')
  expect(resolveAssetPaths(host, { paths: [video.path, join(dir, 'missing'), image.path, video.path] })).toEqual({ results: [
    { assetId: video.assetId, assetVersionId: video.assetVersionId, kind: 'video', displayName: 'Project image' },
    null,
    { assetId: image.assetId, assetVersionId: image.assetVersionId, kind: 'image', displayName: 'Project image' },
    { assetId: video.assetId, assetVersionId: video.assetVersionId, kind: 'video', displayName: 'Project image' },
  ] })
  expect(resolveAssetPaths(host, { paths: [image.path] }).results[0]?.assetId).toBe(host.assets.getVersion(host.db, image.assetVersionId)!.assetId)
})

it('chooses the newest version sharing a blob and skips versions belonging to archived assets', async () => {
  const first = await register()
  const next = await register('image', first.assetId)
  const newest = await register()
  expect(resolveAssetPaths(host, { paths: [first.path] }).results[0]?.assetVersionId).toBe(newest.assetVersionId)
  host.db.update(s.assets).set({ archivedAt: 2000 }).where(eq(s.assets.id, newest.assetId)).run()
  expect(resolveAssetPaths(host, { paths: [first.path] }).results[0]?.assetVersionId).toBe(next.assetVersionId)
  host.db.update(s.assets).set({ archivedAt: 2000 }).where(eq(s.assets.id, first.assetId)).run()
  expect(resolveAssetPaths(host, { paths: [first.path] })).toEqual({ results: [null] })
})

it('returns null for outside paths, missing blobs, parent traversal, wrong shards, non-hex names and unregistered hashes', async () => {
  const image = await register()
  const hash = host.assets.getVersion(host.db, image.assetVersionId)!.blobHash
  const outside = join(dir, hash)
  copyFileSync(image.path, outside)
  const nonHex = join(dirname(image.path), 'g'.repeat(64))
  copyFileSync(image.path, nonHex)
  const wrongShard = join(host.assets.blobsDir, 'wrong', hash)
  mkdirSync(dirname(wrongShard))
  copyFileSync(image.path, wrongShard)
  const unregistered = join(dirname(image.path), `${hash.slice(0, 2)}${'0'.repeat(62)}`)
  copyFileSync(image.path, unregistered)
  const traversal = `${dirname(image.path)}${sep}..${sep}..${sep}${hash}`
  rmSync(image.path)
  expect(resolveAssetPaths(host, { paths: [outside, image.path, traversal, wrongShard, nonHex, unregistered] })).toEqual({ results: [null, null, null, null, null, null] })
})

it('returns null for a symlink inside the blob directory whose realpath points outside', async () => {
  const image = await register()
  const outside = join(dir, 'outside.png')
  writeFileSync(outside, 'outside')
  rmSync(image.path)
  symlinkSync(outside, image.path, 'file')
  expect(resolveAssetPaths(host, { paths: [image.path] })).toEqual({ results: [null] })
})

it('resolves a symlink outside the blob directory when its realpath is a registered blob', async () => {
  const image = await register()
  const link = join(dir, 'linked-image.png')
  symlinkSync(image.path, link, 'file')
  expect(resolveAssetPaths(host, { paths: [link] })).toEqual({ results: [{ assetId: image.assetId, assetVersionId: image.assetVersionId, kind: 'image', displayName: 'Project image' }] })
})

it('resolves symlink parent traversal according to the file the operating system opens', async () => {
  const image = await register()
  const hash = host.assets.getVersion(host.db, image.assetVersionId)!.blobHash
  const outside = join(dir, 'outside')
  mkdirSync(join(outside, 'deep'), { recursive: true })
  mkdirSync(join(outside, hash.slice(0, 2)))
  copyFileSync(image.path, join(outside, hash.slice(0, 2), hash))
  const link = join(host.assets.blobsDir, 'link')
  symlinkSync(join(outside, 'deep'), link, 'junction')
  const traversal = `${link}${sep}..${sep}${hash.slice(0, 2)}${sep}${hash}`
  // Windows normalizes .. before following links, so this path opens the registered blob.
  const expected = process.platform === 'win32'
    ? { assetId: image.assetId, assetVersionId: image.assetVersionId, kind: 'image', displayName: 'Project image' }
    : null
  expect(resolveAssetPaths(host, { paths: [traversal] })).toEqual({ results: [expected] })
})

it('returns null for non-visual assets and for a project with no blob directory yet', async () => {
  expect(resolveAssetPaths(host, { paths: [join(dir, 'missing')] })).toEqual({ results: [null] })
  const audio = await register('audio', undefined, 'audio')
  expect(resolveAssetPaths(host, { paths: [audio.path] })).toEqual({ results: [null] })
})

describe('local images inside the session roots or viewed by its Agent (RFC 0051 amendment)', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  let local: Parameters<typeof issueLocalImages>[0]
  let root: string
  let work: string
  let outside: string
  let seq = 0
  // What an adapter writes when the model received an image: the grant for paths outside the roots
  const view = (sessionId: string, path: string, kind: 'tool_call' | 'tool_result' = 'tool_call') => host.db.insert(s.transcriptEntries).values({
    sessionId, itemId: `item-${++seq}`, createdSeq: seq, revision: 1, kind, payload: { name: 'read', viewedImages: [{ path }] }, createdAt: 1, updatedAt: 1,
  }).run()
  beforeEach(() => {
    root = join(dir, 'project')
    work = join(dir, 'custom-workdir')
    outside = join(dir, 'outside')
    for (const folder of [root, work, outside]) mkdirSync(folder, { recursive: true })
    for (const id of ['session', 'other']) host.db.insert(s.sessions).values({ id, agentKind: 'codex', title: id, createdAt: 1 }).run()
    local = { db: host.db, rootPath: root, workDir: sessionId => { if (sessionId !== 'session') throw new Error('Session does not exist'); return work } }
  })
  const issue = (paths: string[], registered: (ResolvedAssetPath | null)[] = paths.map(() => null)) => issueLocalImages(local, 'session', paths, registered)

  it('issues opaque handles for images in the project root and working directory, as paths or file URLs', () => {
    writeFileSync(join(root, 'board.png'), png)
    writeFileSync(join(work, 'draft.png'), png)
    const [board, draft, url] = issue([join(root, 'board.png'), join(work, 'draft.png'), pathToFileURL(join(work, 'draft.png')).href])
    expect(board).toEqual({ handle: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/), displayName: 'board.png' })
    expect(draft?.displayName).toBe('draft.png')
    expect(url?.handle).toBe(draft?.handle)
    expect(localImage(local, { handle: board!.handle })).toMatchObject({ path: realpathSync.native(join(root, 'board.png')), size: png.length })
  })

  it('refuses outside paths, traversal, other sessions, relative and network paths, non-images, SVG and oversize files', () => {
    writeFileSync(join(outside, 'secret.png'), png)
    writeFileSync(join(work, 'notes.png'), 'not an image')
    writeFileSync(join(work, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(work, 'huge.png'), Buffer.concat([png, Buffer.alloc(LOCAL_IMAGE_LIMITS.bytes)]))
    writeFileSync(join(work, 'ok.png'), png)
    const traversal = `${work}${sep}..${sep}outside${sep}secret.png`
    expect(issue([join(outside, 'secret.png'), traversal, join(work, 'notes.png'), join(work, 'vector.svg'), join(work, 'huge.png'), 'ok.png', '\\\\attacker\\share\\a.png', '//attacker/share/a.png', 'https://example.com/a.png']))
      .toEqual([null, null, null, null, null, null, null, null, null])
    expect(issueLocalImages(local, 'other', [join(work, 'ok.png')], [null])).toEqual([null])
  })

  it('shows an image the Agent viewed anywhere, but not an unviewed file next to it, nor for another session', () => {
    writeFileSync(join(outside, 'viewed.png'), png)
    writeFileSync(join(outside, 'unviewed.png'), png)
    view('session', join(outside, 'viewed.png'), 'tool_result')
    view('other', join(outside, 'unviewed.png'))
    const [viewed, unviewed] = issue([join(outside, 'viewed.png'), join(outside, 'unviewed.png')])
    expect(viewed?.displayName).toBe('viewed.png')
    expect(unviewed).toBeNull()
    // The way the Agent wrote it in prose (forward slashes, file URL) names the same viewed file
    expect(issue([pathToFileURL(join(outside, 'viewed.png')).href])[0]?.handle).toBe(viewed!.handle)
    expect(localImage(local, { handle: viewed!.handle }).size).toBe(png.length)
    // A handle is bound to its session's grant: the other session never viewed this file
    expect(issueLocalImages(local, 'other', [join(outside, 'viewed.png')], [null])).toEqual([null])
  })

  it('keeps the content checks for viewed paths and refuses a viewed path later swapped to another file', () => {
    writeFileSync(join(outside, 'fake.png'), 'not an image')
    writeFileSync(join(outside, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(outside, 'secret.png'), png)
    writeFileSync(join(outside, 'swap.png'), png)
    for (const name of ['fake.png', 'vector.svg', 'missing.png', 'swap.png']) view('session', join(outside, name))
    view('session', '\\\\attacker\\share\\a.png')
    expect(issue([join(outside, 'fake.png'), join(outside, 'vector.svg'), join(outside, 'missing.png'), '\\\\attacker\\share\\a.png'])).toEqual([null, null, null, null])
    const [swap] = issue([join(outside, 'swap.png')])
    rmSync(join(outside, 'swap.png'))
    symlinkSync(join(outside, 'secret.png'), join(outside, 'swap.png'), 'file')
    expect(() => localImage(local, { handle: swap!.handle })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('keeps the project root for a session whose working directory is gone, and grants nothing to an unknown session', () => {
    writeFileSync(join(root, 'board.png'), png)
    // 'other' exists but its working directory cannot be resolved in this fixture
    expect(issueLocalImages(local, 'other', [join(root, 'board.png')], [null])[0]?.displayName).toBe('board.png')
    expect(issueLocalImages(local, 'nobody', [join(root, 'board.png')], [null])).toEqual([null])
  })

  it('does not let a Kelvin sign in a viewed path grant the ASCII k file next to it', () => {
    writeFileSync(join(outside, 'k.png'), png)
    view('session', join(outside, 'K.png'))
    expect(issue([join(outside, 'k.png')])).toEqual([null])
    // ASCII case still folds on Windows, where NTFS ignores it
    view('session', join(outside, 'UPPER.png'))
    writeFileSync(join(outside, 'upper.png'), png)
    expect(issue([join(outside, 'upper.png')])[0] === null).toBe(process.platform !== 'win32')
  })

  it('turns permission and read errors into a plain refusal that names no path', () => {
    writeFileSync(join(work, 'locked.png'), png)
    const [ok] = issue([join(work, 'locked.png')])
    const eperm = () => { throw Object.assign(new Error(`EPERM: operation not permitted, stat '${join(work, 'locked.png')}'`), { code: 'EPERM' }) }
    vi.mocked(fs.statSync).mockImplementationOnce(eperm)
    expect(issue([join(work, 'locked.png')])).toEqual([null])
    vi.mocked(fs.statSync).mockImplementationOnce(eperm)
    let error: unknown
    try { localImage(local, { handle: ok!.handle }) } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'not_found' })
    expect(String((error as Error).message)).not.toContain('locked.png')
    writeFileSync(join(work, 'unreadable.png'), png)
    vi.mocked(fs.readSync).mockImplementationOnce(eperm)
    expect(issue([join(work, 'unreadable.png')])).toEqual([null])
  })

  it('lets a registered version win over a local image at the same path', () => {
    writeFileSync(join(work, 'ok.png'), png)
    expect(issue([join(work, 'ok.png')], [{ assetId: 'a', assetVersionId: 'v', kind: 'image' }])).toEqual([null])
  })

  it('refuses a link inside the roots that escapes them, both when issuing and after a later swap', () => {
    writeFileSync(join(outside, 'secret.png'), png)
    symlinkSync(join(outside, 'secret.png'), join(work, 'link.png'), 'file')
    symlinkSync(outside, join(work, 'escape'), 'junction')
    expect(issue([join(work, 'link.png'), join(work, 'escape', 'secret.png')])).toEqual([null, null])
    writeFileSync(join(work, 'swap.png'), png)
    const [swap] = issue([join(work, 'swap.png')])
    rmSync(join(work, 'swap.png'))
    symlinkSync(join(outside, 'secret.png'), join(work, 'swap.png'), 'file')
    expect(() => localImage(local, { handle: swap!.handle })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('refuses unknown and expired handles', () => {
    writeFileSync(join(work, 'ok.png'), png)
    const [ok] = issueLocalImages(local, 'session', [join(work, 'ok.png')], [null], 1000)
    expect(() => localImage(local, { handle: 'a'.repeat(24) })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(localImage(local, { handle: ok!.handle }, 2000).size).toBe(png.length)
    expect(() => localImage(local, { handle: ok!.handle }, 2000 + 13 * 3600 * 1000)).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it.runIf(process.platform === 'win32')('matches roots regardless of letter case and refuses another drive on Windows', () => {
    writeFileSync(join(work, 'ok.png'), png)
    const [upper] = issue([join(work, 'ok.png').toUpperCase()])
    expect(upper?.displayName.toLowerCase()).toBe('ok.png')
    const otherDrive = `${work[0]!.toUpperCase() === 'Z' ? 'Y' : 'Z'}${work.slice(1)}${sep}ok.png`
    expect(issue([otherDrive])).toEqual([null])
  })
})
