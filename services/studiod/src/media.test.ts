import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssetStore, createFfmpegMedia, readSourceFacts, type MediaInfo, type MediaTools } from '@vis/assets'
import { openSpaceDb, spaceSchema as s } from '@vis/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importLocalImage, issueLocalImages } from './local-images'
import { assetView, importAgentFile, importAsset } from './media'
import type { SpaceHost } from './space-host'

vi.mock('@vis/assets', async original => ({ ...await original<typeof import('@vis/assets')>(), readSourceFacts: vi.fn(async () => { throw new Error('No timecode reader') }) }))
const readFacts = vi.mocked(readSourceFacts)

const available = (() => {
  try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()

describe.skipIf(!available)('Asset frame rate registration', () => {
  let dir: string
  let host: SpaceHost
  const media = createFfmpegMedia()
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis asset fps '))
    host = { db: openSpaceDb(':memory:'), assets: createAssetStore({ blobsDir: join(dir, 'blobs') }) } as SpaceHost
  })
  afterEach(() => { host.db.$client.close(); rmSync(dir, { recursive: true, force: true }) })

  it.each([['25', 25], ['30000/1001', 29.97]] as const)('imports and reads a %s fps video', async (rate, expected) => {
    const path = join(dir, 'source video.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=64x48:rate=${rate}:duration=1`, '-c:v', 'libx264', '-y', path], { shell: false })
    const version = await importAsset(host, media, { requestId: 'video', path })
    expect(version.fps).toBe(expected)
    expect(assetView(host, host.db, version.assetVersionId).fps).toBe(expected)
    expect(host.assets.getVersion(host.db, version.assetVersionId)?.fps).toBe(expected)
  })

  it.each(['image', 'audio'] as const)('omits fps for an imported %s', async kind => {
    const path = join(dir, kind === 'image' ? 'still.png' : 'sound.wav')
    const args = kind === 'image' ? ['-i', 'color=size=64x48', '-frames:v', '1'] : ['-i', 'sine=duration=1']
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', ...args, '-y', path], { shell: false })
    const version = await importAsset(host, media, { requestId: kind, path })
    expect(version).not.toHaveProperty('fps')
    expect(host.assets.getVersion(host.db, version.assetVersionId)?.fps).toBeNull()
  })

  it('deduplicates content-addressed imports across temporary paths and rejects an incorrect hash', async () => {
    const first = join(dir, 'first.png')
    const second = join(dir, 'second.png')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x48', '-frames:v', '1', '-y', first], { shell: false })
    copyFileSync(first, second)
    const contentHash = createHash('sha256').update(readFileSync(first)).digest('hex')
    const original = await importAsset(host, media, { requestId: 'hash-import', path: first, contentHash, displayName: 'first.png' })
    expect(await importAsset(host, media, { requestId: 'hash-import', path: second, contentHash, displayName: 'second.png' })).toEqual(original)
    await expect(importAsset(host, media, { requestId: 'wrong-hash', path: first, contentHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('reads legacy versions without inventing a source rate', async () => {
    const version = host.assets.registerVersion(host.db, { staged: await host.assets.stageBytes(Buffer.from('old video')), kind: 'video', mime: 'video/mp4', origin: 'import' })
    expect(assetView(host, host.db, version.assetVersionId)).not.toHaveProperty('fps')
  })
})

describe('What an import remembers about its file (RFC 0058 2.4)', () => {
  let dir: string
  let host: SpaceHost
  const probe = vi.fn<MediaTools['probe']>()
  const media = { probe, paths: { ffprobePath: '/tools/ffprobe' } } as unknown as MediaTools
  const video: MediaInfo = { kind: 'video', mime: 'video/quicktime', durationMs: 2000, fps: 25 }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis import facts '))
    for (const folder of ['client day one', 'assets', 'session']) mkdirSync(join(dir, folder))
    host = { db: openSpaceDb(':memory:'), assets: createAssetStore({ blobsDir: join(dir, 'blobs') }), rootPath: dir, workDir: () => join(dir, 'session') } as unknown as SpaceHost
    probe.mockReset().mockResolvedValue(video)
    readFacts.mockReset().mockResolvedValue({ kind: 'video', startTimecode: '01:00:00:00' })
  })
  afterEach(() => { host.db.$client.close(); rmSync(dir, { recursive: true, force: true }) })
  const file = (...name: string[]) => { const path = join(dir, ...name); writeFileSync(path, name.join('/')); return path }
  const stored = (assetVersionId: string) => {
    const { sourceFilename, startTimecode } = host.assets.getVersion(host.db, assetVersionId)!
    return { sourceFilename, startTimecode }
  }

  it('keeps the file name of a path without its folders, and the timecode read once after the probe', async () => {
    const path = file('client day one', 'A001.mov')
    const { assetVersionId } = await importAsset(host, media, { requestId: 'a', path, displayName: 'Opening' })
    expect(stored(assetVersionId)).toEqual({ sourceFilename: 'A001.mov', startTimecode: '01:00:00:00' })
    expect(readFacts.mock.calls).toEqual([[path, { tools: { ffprobePath: '/tools/ffprobe' }, expectedMime: 'video/quicktime', signal: expect.any(AbortSignal) }]])
    expect(probe.mock.invocationCallOrder[0]).toBeLessThan(readFacts.mock.invocationCallOrder[0]!)
    expect(JSON.stringify(host.db.select().from(s.assetVersions).all()) + JSON.stringify(host.db.select().from(s.assets).all())).not.toContain('client day one')
  })

  it.each([['A001.mov', 'A001.mov'], ['/footage/client/A001.mov', 'A001.mov'], ['C:\\footage\\A001.mov', 'A001.mov'], ['/footage/', null]])('keeps the name an upload states (%j), never the temporary one', async (sourceFilename, expected) => {
    const { assetVersionId } = await importAsset(host, media, { requestId: 'a', path: file('upload.mov'), sourceFilename })
    expect(stored(assetVersionId).sourceFilename).toBe(expected)
  })

  it('stores an empty timecode for a file that states none and null when the read fails, which never fails the import', async () => {
    probe.mockResolvedValue({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    readFacts.mockResolvedValueOnce({ kind: 'audio', startTimecode: '' })
    expect(stored((await importAsset(host, media, { requestId: 'a', path: file('a.wav') })).assetVersionId).startTimecode).toBe('')
    readFacts.mockRejectedValueOnce(new Error('ffprobe failed'))
    expect(stored((await importAsset(host, media, { requestId: 'b', path: file('b.wav') })).assetVersionId)).toEqual({ sourceFilename: 'b.wav', startTimecode: null })
  })

  it('never looks for timecode in pictures and names Agent imports by their file', async () => {
    probe.mockResolvedValue({ kind: 'image', mime: 'image/png', width: 1, height: 1 })
    const { assetVersionId } = await importAgentFile(host, media, 'session', { requestId: 'a', path: file('assets', 'board.png') })
    expect(stored(assetVersionId)).toEqual({ sourceFilename: 'board.png', startTimecode: null })
    expect(readFacts).not.toHaveBeenCalled()
  })

  it('keeps the original name of an image imported through a handle', async () => {
    probe.mockResolvedValue({ kind: 'image', mime: 'image/png', width: 1, height: 1 })
    host.db.insert(s.sessions).values({ id: 'session', agentKind: 'codex', title: 'Look', createdAt: 1 }).run()
    const path = file('session', 'look 01.png')
    writeFileSync(path, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
    const { handle } = issueLocalImages(host, 'session', [path], [null])[0]!
    expect(stored((await importLocalImage(host, media, { requestId: 'a', handle })).assetVersionId).sourceFilename).toBe('look 01.png')
  })
})
