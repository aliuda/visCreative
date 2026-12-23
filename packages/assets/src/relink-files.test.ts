import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { VisError } from '@vis/domain'
import { createAssetStore } from './assets'
import { createFfmpegMedia } from './media'
import { findMediaFiles, hashFile, readSourceFacts } from './relink-files'
import { makeTempDir } from './temp-dir'

const execFileAsync = promisify(execFile)

async function runFfmpeg(args: string[]) {
  await execFileAsync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args])
}

async function hasFfmpeg() {
  try {
    await execFileAsync('ffmpeg', ['-version'])
    await execFileAsync('ffprobe', ['-version'])
    return true
  } catch {
    return false
  }
}

const ffmpegAvailable = await hasFfmpeg()

describe('relink-files', () => {
  let root: string

  beforeAll(async () => {
    root = await makeTempDir('vis-relink-files-')
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  describe('hashFile', () => {
    it('matches stageFile SHA-256 for empty, small and multi-chunk files', async () => {
      const store = createAssetStore({ blobsDir: join(root, 'blobs') })
      const emptyPath = join(root, 'empty.bin')
      const smallPath = join(root, 'small.bin')
      const largePath = join(root, 'large.bin')
      await writeFile(emptyPath, Buffer.alloc(0))
      await writeFile(smallPath, Buffer.from('relink-hash-check'))
      await writeFile(largePath, Buffer.alloc(192 * 1024, 0x5a))

      for (const filePath of [emptyPath, smallPath, largePath]) {
        const controller = new AbortController()
        const [hashed, staged] = await Promise.all([
          hashFile(filePath, controller.signal),
          store.stageFile(filePath),
        ])
        expect(hashed).toMatch(/^[a-f0-9]{64}$/)
        expect(hashed).toBe(staged.hash)
      }
    })

    it('rejects missing files with asset.file_not_found and respects AbortSignal', async () => {
      const missing = join(root, 'does-not-exist.mp4')
      await expect(hashFile(missing, new AbortController().signal)).rejects.toMatchObject({
        code: 'not_found',
        details: { reason: 'asset.file_not_found' },
      })

      const aborted = new AbortController()
      aborted.abort()
      const filePath = join(root, 'abort-hash.bin')
      await writeFile(filePath, Buffer.from('data'))
      await expect(hashFile(filePath, aborted.signal)).rejects.toMatchObject({
        code: 'unavailable',
        details: { reason: 'media.interrupted' },
      })
    })
  })

  describe('findMediaFiles', () => {
    it('walks media files deterministically, skips dots, symlinks, unknown extensions and excluded folders', async () => {
      const dir = join(root, 'walk-basic')
      const subA = join(dir, 'a')
      const subB = join(dir, 'b')
      const hiddenDir = join(dir, '.hidden')
      const blobsDir = join(dir, 'blobs')
      const cacheDir = join(dir, 'cache')
      await Promise.all([
        mkdir(subA, { recursive: true }),
        mkdir(subB, { recursive: true }),
        mkdir(hiddenDir, { recursive: true }),
        mkdir(blobsDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
      ])

      const fileTop = join(dir, 'z.wav')
      const fileA = join(subA, 'clip.mp4')
      const fileB = join(subB, 'still.png')
      await Promise.all([
        writeFile(fileTop, '1234'),
        writeFile(fileA, '123456'),
        writeFile(fileB, '12'),
        writeFile(join(dir, 'notes.txt'), 'ignored'),
        writeFile(join(dir, '.dot.mp4'), 'ignored'),
        writeFile(join(hiddenDir, 'inside.mp4'), 'ignored'),
        writeFile(join(blobsDir, 'blob.mp4'), 'ignored'),
        writeFile(join(cacheDir, 'proxy.mp4'), 'ignored'),
      ])

      // Symlink to a media file and symlink cycle back to root must never be followed.
      await symlink(fileA, join(dir, 'link-clip.mp4'))
      await symlink(dir, join(subA, 'cycle'))

      const opts = {
        maxEntries: 100,
        maxDepth: 5,
        skip: [blobsDir, 'cache'],
        signal: new AbortController().signal,
      }
      const first = await findMediaFiles([dir], opts)
      const second = await findMediaFiles([subB, dir, subA], opts)

      const expected = [
        { path: fileA, name: basename(fileA), size: 6 },
        { path: fileB, name: basename(fileB), size: 2 },
        { path: fileTop, name: basename(fileTop), size: 4 },
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

      expect(first).toEqual({ files: expected, truncated: false })
      expect(second).toEqual({ files: expected, truncated: false })
    })

    it('follows a link the author chose, once, and reports one that leads nowhere', async () => {
      const dir = join(await realpath(root), 'walk-link')
      const footage = join(dir, 'disk')
      await mkdir(footage, { recursive: true })
      const file = join(footage, 'clip.mp4')
      await writeFile(file, '123')
      // Junctions need no privilege on Windows
      await symlink(footage, join(dir, 'footage'), 'junction')
      await symlink(join(dir, 'unplugged'), join(dir, 'gone'), 'junction')
      const opts = { maxEntries: 100, maxDepth: 5, signal: new AbortController().signal }
      const found = { files: [{ path: file, name: 'clip.mp4', size: 3 }], truncated: false }
      expect(await findMediaFiles([join(dir, 'footage')], opts)).toEqual(found)
      expect(await findMediaFiles([join(dir, 'footage'), footage], opts)).toEqual(found)
      expect(await findMediaFiles([join(dir, 'footage')], { ...opts, skip: [footage] })).toEqual({ files: [], truncated: false })
      await expect(findMediaFiles([join(dir, 'gone')], opts)).rejects.toMatchObject({ details: { reason: 'asset.file_not_found' } })
    })

    it('enforces maxDepth and maxEntries with accurate truncation reporting', async () => {
      const dir = join(root, 'walk-limits')
      const level1 = join(dir, 'l1')
      const level2 = join(level1, 'l2')
      const skipDir = join(dir, 'blobs')
      await Promise.all([
        mkdir(level2, { recursive: true }),
        mkdir(skipDir, { recursive: true }),
      ])
      const f0 = join(dir, '0.mp4')
      const f1 = join(level1, '1.mp4')
      const f2 = join(level2, '2.mp4')
      await Promise.all([
        writeFile(f0, 'a'),
        writeFile(f1, 'bb'),
        writeFile(f2, 'ccc'),
        writeFile(join(skipDir, 'ignored.mp4'), 'xxxx'),
      ])

      const depth0 = await findMediaFiles([dir], {
        maxEntries: 50,
        maxDepth: 0,
        skip: [skipDir],
        signal: new AbortController().signal,
      })
      expect(depth0.truncated).toBe(true)
      expect(depth0.files.map(file => file.path)).toEqual([f0])

      const depth1 = await findMediaFiles([dir], {
        maxEntries: 50,
        maxDepth: 1,
        skip: [skipDir],
        signal: new AbortController().signal,
      })
      expect(depth1.truncated).toBe(true)
      expect(depth1.files.map(file => file.path)).toEqual([f0, f1].sort())

      const depth2 = await findMediaFiles([dir], {
        maxEntries: 50,
        maxDepth: 2,
        skip: [skipDir],
        signal: new AbortController().signal,
      })
      expect(depth2.truncated).toBe(false)
      expect(depth2.files.map(file => file.path)).toEqual([f0, f1, f2].sort())

      const capped = await findMediaFiles([dir], {
        maxEntries: 2,
        maxDepth: 5,
        skip: [skipDir],
        signal: new AbortController().signal,
      })
      expect(capped.truncated).toBe(true)
      expect(capped.files.length).toBeLessThanOrEqual(2)
    })

    it('rejects missing start paths, skips unreadable deeper directories and stops on abort', async () => {
      const missing = join(root, 'no-such-folder')
      await expect(findMediaFiles([missing], {
        maxEntries: 10,
        maxDepth: 2,
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        code: 'not_found',
        details: { reason: 'asset.file_not_found' },
      })

      const aborted = new AbortController()
      aborted.abort()
      await expect(findMediaFiles([root], {
        maxEntries: 10,
        maxDepth: 2,
        signal: aborted.signal,
      })).rejects.toMatchObject({
        code: 'unavailable',
        details: { reason: 'media.interrupted' },
      })

      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const permDir = join(root, 'walk-perm')
        const lockedStart = join(permDir, 'locked-start')
        const lockedChild = join(permDir, 'locked-child')
        const goodFile = join(permDir, 'ok.png')
        await mkdir(lockedStart, { recursive: true })
        await mkdir(lockedChild, { recursive: true })
        await writeFile(goodFile, 'ok')
        await writeFile(join(lockedChild, 'hidden.mp4'), 'no')
        await chmod(lockedStart, 0o000)
        await chmod(lockedChild, 0o000)
        try {
          await expect(findMediaFiles([lockedStart], {
            maxEntries: 10,
            maxDepth: 2,
            signal: new AbortController().signal,
          })).rejects.toMatchObject({
            code: 'invalid_params',
            details: { reason: 'asset.file_unreadable' },
          })

          const walked = await findMediaFiles([permDir], {
            maxEntries: 20,
            maxDepth: 3,
            signal: new AbortController().signal,
          })
          expect(walked.files.map(file => file.path)).toEqual([goodFile])
        } finally {
          await chmod(lockedStart, 0o755)
          await chmod(lockedChild, 0o755)
        }
      }
    })
  })

  describe.skipIf(!ffmpegAvailable)('readSourceFacts (real ffmpeg/ffprobe)', () => {
    const media = createFfmpegMedia()

    it('matches MediaTools.probe durationMs, kind and fps for generated MP4, MOV, WAV and PNG', async () => {
      const dir = join(root, 'media-samples')
      await mkdir(dir, { recursive: true })
      const mp4 = join(dir, 'sample.mp4')
      const mov = join(dir, 'sample.mov')
      const wav = join(dir, 'sample.wav')
      const png = join(dir, 'sample.png')

      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=1.375',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.375',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
        mp4,
      ])
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30:duration=1.2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        mov,
      ])
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.25',
        '-c:a', 'pcm_s16le',
        wav,
      ])
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'color=c=blue:size=128x96:duration=0.1',
        '-frames:v', '1',
        png,
      ])

      for (const filePath of [mp4, mov, wav, png]) {
        const signal = new AbortController().signal
        const [facts, probed] = await Promise.all([
          readSourceFacts(filePath, { signal }),
          media.probe(filePath, undefined, signal),
        ])
        expect(facts.kind).toBe(probed.kind)
        expect(facts.durationMs).toBe(probed.durationMs)
        expect(facts.fps).toBe(probed.fps)
        expect(facts.startTimecode).toBe('')
      }

      // Extensionless blob with expectedMime matches the original file.
      const blobCopy = join(dir, 'blob-no-ext')
      await copyFile(mp4, blobCopy)
      const [blobFacts, mp4Probed] = await Promise.all([
        readSourceFacts(blobCopy, { signal: new AbortController().signal, expectedMime: 'video/mp4' }),
        media.probe(mp4),
      ])
      expect(blobFacts.kind).toBe(mp4Probed.kind)
      expect(blobFacts.durationMs).toBe(mp4Probed.durationMs)
      expect(blobFacts.fps).toBe(mp4Probed.fps)
    })

    it('reads start timecode from real MOV tmcd track and container tags, and returns empty string without one', async () => {
      const dir = join(root, 'timecode-samples')
      await mkdir(dir, { recursive: true })
      const withTmcd = join(dir, 'tmcd.mov')
      const withFormat = join(dir, 'format.mov')
      const withoutTc = join(dir, 'none.mov')

      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=0.5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-timecode', '01:02:03:04',
        withTmcd,
      ])
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=0.5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-metadata', 'timecode=02:03:04:05',
        withFormat,
      ])
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=0.5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        withoutTc,
      ])

      const signal = new AbortController().signal
      expect((await readSourceFacts(withTmcd, { signal })).startTimecode).toBe('01:02:03:04')
      expect((await readSourceFacts(withFormat, { signal })).startTimecode).toBe('02:03:04:05')
      expect((await readSourceFacts(withoutTc, { signal })).startTimecode).toBe('')
    })

    it('rejects non-media files and extension mismatches like MediaTools.probe', async () => {
      const dir = join(root, 'invalid-media')
      await mkdir(dir, { recursive: true })
      const txt = join(dir, 'readme.txt')
      const badMp4 = join(dir, 'corrupt.mp4')
      const fakeMp4 = join(dir, 'actually-png.mp4')
      await writeFile(txt, 'hello')
      await writeFile(badMp4, 'not a video')
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'color=c=red:size=64x64:duration=0.1',
        '-frames:v', '1', '-f', 'image2', '-c:v', 'png',
        fakeMp4,
      ])

      const signal = new AbortController().signal
      await expect(readSourceFacts(txt, { signal })).rejects.toBeInstanceOf(VisError)
      await expect(readSourceFacts(txt, { signal })).rejects.toMatchObject({ details: { reason: 'asset.unsupported_extension' } })
      await expect(readSourceFacts(badMp4, { signal })).rejects.toMatchObject({ details: { reason: 'asset.media_probe_failed' } })
      await expect(readSourceFacts(fakeMp4, { signal })).rejects.toMatchObject({ details: { reason: 'asset.extension_mismatch' } })

      const aborted = new AbortController()
      aborted.abort()
      await expect(readSourceFacts(fakeMp4, { signal: aborted.signal })).rejects.toMatchObject({
        code: 'unavailable',
        details: { reason: 'media.interrupted' },
      })
    })
  })

  describe('readSourceFacts timecode priority', () => {
    it.skipIf(process.platform === 'win32')('prefers stream tag over tmcd track over container tag', async () => {
      const dir = join(root, 'fake-ffprobe')
      await mkdir(dir, { recursive: true })
      const fakeProbe = join(dir, 'ffprobe.mjs')
      const payloadFile = join(dir, 'payload.json')
      const dummyVideo = join(dir, 'clip.mov')
      await writeFile(dummyVideo, 'placeholder')
      await writeFile(fakeProbe, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
process.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'))
`, { mode: 0o755 })

      const cases: { name: string; payload: unknown; expected: string }[] = [
        {
          name: 'stream > tmcd > format',
          payload: {
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '24/1', r_frame_rate: '24/1', tags: { timecode: '10:00:00:00' } },
              { codec_type: 'data', codec_tag_string: 'tmcd', tags: { timecode: '20:00:00:00' } },
            ],
            format: { duration: '5.0', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', tags: { timecode: '30:00:00:00' } },
          },
          expected: '10:00:00:00',
        },
        {
          name: 'tmcd > format when stream tag absent or blank',
          payload: {
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '24/1', r_frame_rate: '24/1', tags: { timecode: '   ' } },
              { codec_type: 'data', codec_tag_string: 'tmcd', tags: { timecode: '20:00:00:00' } },
            ],
            format: { duration: '5.0', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', tags: { timecode: '30:00:00:00' } },
          },
          expected: '20:00:00:00',
        },
        {
          name: 'format when stream and tmcd absent',
          payload: {
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '24/1', r_frame_rate: '24/1' },
            ],
            format: { duration: '5.0', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', tags: { timecode: '30:00:00:00' } },
          },
          expected: '30:00:00:00',
        },
        {
          name: 'empty string when none present',
          payload: {
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '24/1', r_frame_rate: '24/1' },
            ],
            format: { duration: '5.0', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
          },
          expected: '',
        },
      ]

      for (const testCase of cases) {
        await writeFile(payloadFile, JSON.stringify(testCase.payload), 'utf8')
        const facts = await readSourceFacts(dummyVideo, {
          tools: { ffprobePath: fakeProbe },
          signal: new AbortController().signal,
        })
        expect(facts.startTimecode, testCase.name).toBe(testCase.expected)
        expect(facts.durationMs).toBe(5000)
        expect(facts.fps).toBe(24)
      }
    })
  })
})
