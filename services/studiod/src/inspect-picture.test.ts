import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssetStore, probeTimelineSource, type ToolSpawner } from '@vis/assets'
import type { TimelineDoc } from '@vis/protocol'
import { currentSeq, openSpaceDb } from '@vis/storage'
import { builtinFontPath } from './fonts'
import { artifactKey, createInspectCache } from './inspect-cache'
import { inspectFrames, inspectSheet } from './inspect-picture'
import { createMediaLimiter, MediaScheduler } from './media-tasks'
import { createOwnedFlights } from './owned-flights'
import { createTimelineInspect, type InspectRun } from './timeline-inspect'

const version = spawnSync('ffmpeg', ['-version'], { windowsHide: true, encoding: 'utf8' })
const available = version.status === 0 && !/^ffmpeg version n?[1-6]\./.test(version.stdout) && spawnSync('ffprobe', ['-version'], { windowsHide: true }).status === 0
const captions = available && existsSync(builtinFontPath('noto-sans-sc')) &&
  /^\s*\S+\s+ass\s+V->V\b/m.test(execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', windowsHide: true }))
const fps = 30000 / 1001
const doc: TimelineDoc = { version: 1, tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [
  { id: 'shot', source: { nodeId: 'shot', assetVersionId: 'version' }, startMs: 0, inMs: 0, outMs: 3000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
] }] }
const reason = (reason: string) => expect.objectContaining({ details: expect.objectContaining({ reason }) })

describe.skipIf(!available)('inspection picture cache and render slot', () => {
  let dir: string
  let cacheDir: string
  let run: InspectRun
  let launches: number
  let jobs: { graph: string; stage: string; output: string }[]
  const launch: ToolSpawner = (tool, args, access) => {
    launches++
    if (tool === 'ffprobe') throw new Error('The prepared source was probed again')
    const graph = args.indexOf('-/filter_complex')
    if (graph >= 0) {
      const file = args[graph + 1]!
      jobs.push({ graph: readFileSync(file, 'utf8'), stage: dirname(file), output: access.outputDir! })
    }
    return spawn(tool, args, { windowsHide: true, ...(access.fontsDir ? { cwd: dirname(access.fontsDir) } : {}) })
  }

  beforeEach(async () => {
    jobs = []
    launches = 0
    dir = mkdtempSync(join(tmpdir(), 'vis-inspect-picture-test-'))
    cacheDir = join(dir, 'cache')
    const path = join(dir, 'source.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30000/1001:d=3', '-c:v', 'mpeg4', path], { windowsHide: true })
    const source = { kind: 'video' as const, path, ...await probeTimelineSource(path) }
    const limiter = createMediaLimiter(new MediaScheduler(1), {}, () => false, () => { throw new Error('Unexpected interruption') })
    run = {
      prep: {
        doc, docHash: 'doc', keyBase: 'content', durationMs: 3000, sources: new Map([['version', source]]), paths: [path], fonts: new Map(),
        picture: { fps, frameRate: '30000/1001', width: 320, height: 180 }, ffmpegPath: 'ffmpeg', spawn: launch,
      },
      cache: createInspectCache({ dir: cacheDir }), signal: new AbortController().signal, progress: () => {}, limit: limiter.limit,
    }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('rechecks overlapping requests on dequeue, renders only missing indices and publishes relative metadata', async () => {
    const first = await inspectFrames({
      ...run,
      limit: async task => {
        await inspectFrames(run, [2, 15])
        return run.limit(task)
      },
    }, [15, 29])
    expect(jobs).toHaveLength(2)
    expect(launches).toBe(2)
    expect(jobs[0]!.graph).toContain("select='eq(n\\,2)+eq(n\\,15)'")
    expect(jobs[1]!.graph).toContain("select='eq(n\\,29)'")
    expect(jobs.every(job => !existsSync(job.stage) && !existsSync(job.output))).toBe(true)
    const key = artifactKey('content', 'frame', 15)
    // Named by timecode, so the frames of one call are told apart on their tiles and after an import
    const path = join(cacheDir, key, 'frame-00-00-00.501.jpg')
    expect(first.get(15)).toEqual({ path, frameIndex: 15, frameStartMs: 501, width: 320, height: 180 })
    expect(JSON.parse(readFileSync(join(cacheDir, key, 'meta.json'), 'utf8'))).toEqual({
      files: ['frame-00-00-00.501.jpg'], frameIndex: 15, frameStartMs: 501, fps, width: 320, height: 180,
    })
    expect(first.get(29)!.path).toBe(join(cacheDir, artifactKey('content', 'frame', 29), 'frame-00-00-00.968.jpg'))
    const hit = await inspectFrames({ ...run, limit: () => { throw new Error('Cache hits need no slot') } }, [2, 15, 29])
    expect(hit.get(15)).toEqual(first.get(15))
    rmSync(path)
    expect((await inspectFrames(run, [15, 29])).get(15)).toEqual(first.get(15))
    expect(existsSync(path)).toBe(true)
    expect(jobs[2]!.graph).toContain("select='eq(n\\,15)'")
    expect(readdirSync(cacheDir)).toHaveLength(3)
  }, 20_000)

  it('still answers from a frame cached under the earlier fixed name', async () => {
    const legacy = await run.cache.publish(artifactKey('content', 'frame', 15), async target => {
      writeFileSync(join(target, 'frame.jpg'), readFileSync(run.prep.paths[0]!).subarray(0, 16))
      return { files: ['frame.jpg'], frameIndex: 15, frameStartMs: 501, fps, width: 320, height: 180 }
    })
    const hit = await inspectFrames({ ...run, limit: () => { throw new Error('Cache hits need no slot') } }, [15])
    expect(hit.get(15)!.path).toBe(join(legacy.dir, 'frame.jpg'))
  })

  it.skipIf(!captions)('reuses frames across modes and rechecks identical sheets inside the slot without dropping repeated tiles', async () => {
    const cached = await inspectFrames(run, [1, 15])
    const indices = [1, 15, 1, 29, 29]
    const [sheet, other] = await Promise.all([inspectSheet(run, indices), inspectSheet(run, indices)])
    expect(other).toEqual(sheet)
    expect(jobs).toHaveLength(3)
    expect(jobs[1]!.graph).toContain("select='eq(n\\,29)'")
    expect(jobs[2]!.graph).toContain('xstack=inputs=5')
    expect(sheet).toMatchObject({ width: 960, height: 408, columns: 3, rows: 2 })
    expect(sheet.tiles.map(tile => tile.frameIndex)).toEqual(indices)
    expect(sheet.tiles.map(tile => tile.label)).toEqual(['00:00:00.033', '00:00:00.501', '00:00:00.033', '00:00:00.968', '00:00:00.968'])
    expect(existsSync(sheet.path)).toBe(true)
    const meta = readFileSync(join(dirname(sheet.path), 'meta.json'), 'utf8')
    expect(sheet.path.endsWith('sheet-00-00-00.033-to-00-00-00.968.jpg')).toBe(true)
    expect(JSON.parse(meta)).toEqual({ files: ['sheet-00-00-00.033-to-00-00-00.968.jpg'], tiles: sheet.tiles, columns: 3, rows: 2, width: 960, height: 408 })
    expect((await inspectSheet(run, [...indices].reverse())).path).not.toBe(sheet.path)
    expect(jobs).toHaveLength(4)
    rmSync(cached.get(1)!.path)
    expect(await inspectSheet({ ...run, limit: () => { throw new Error('Complete sheets do not need their inputs') } }, indices)).toEqual(sheet)
  }, 20_000)

  it.skipIf(!captions)('resolves 200ms on a 210ms black base to the actual last frame, keeping caller times and sharing the last JPEG', async () => {
    const db = openSpaceDb(':memory:')
    const flights = createOwnedFlights()
    try {
      const service = createTimelineInspect({
        db, flights, cache: run.cache, assets: createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' }), tools: { spawn: launch },
      })
      const title: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'text', hidden: false, clips: [
        { id: 'caption', startMs: 0, durationMs: 210, text: 'Title', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
      ] }] }
      const before = currentSeq(db)
      const caller = { owner: 'owner' }
      const frames = (atMs: number[]) => service.inspect({ mode: 'frames', doc: title, atMs }, caller)
      const result = await frames([200, 0, 199, 200])
      if (result.status !== 'ready' || result.mode !== 'frames') throw new Error('Expected frames')
      const last = result.frames[0]!
      expect(last).toMatchObject({ atMs: 200, frameIndex: 5, frameStartMs: 167 })
      expect(result.frames).toEqual([last, { atMs: 0, frameIndex: 0, frameStartMs: 0, path: expect.any(String) }, { ...last, atMs: 199 }, last])
      expect(await frames([200])).toMatchObject({ frames: [last] })
      expect(await frames([199])).toMatchObject({ frames: [{ ...last, atMs: 199 }] })
      expect(jobs).toHaveLength(1)
      const sheet = await service.inspect({ mode: 'sheet', doc: title, range: { startMs: 200, endMs: 210 }, count: 2 }, caller)
      expect(sheet).toMatchObject({ status: 'ready', mode: 'sheet', columns: 2, rows: 1, tiles: [202, 207].map(atMs => ({
        atMs, frameIndex: 5, frameStartMs: 167, label: '00:00:00.167',
      })) })
      expect(jobs).toHaveLength(2)
      expect(jobs[1]!.graph).toContain('split=2')
      rmSync(last.path)
      expect(await frames([200])).toMatchObject({ frames: [last] })
      expect(existsSync(last.path)).toBe(true)
      expect(jobs).toHaveLength(3)
      expect(currentSeq(db)).toBe(before)
    } finally {
      await flights.close()
      db.$client.close()
    }
  }, 30_000)

  it('propagates a full cache and removes both staging and rendered files', async () => {
    const cache = createInspectCache({ dir: cacheDir, maxBytes: 1 })
    await expect(inspectFrames({ ...run, cache }, [10])).rejects.toEqual(reason('media.inspect_cache_full'))
    expect(jobs).toHaveLength(1)
    expect(existsSync(jobs[0]!.stage)).toBe(false)
    expect(existsSync(jobs[0]!.output)).toBe(false)
    expect(readdirSync(cacheDir)).toEqual([])
  }, 20_000)

  it('cancels the last owner mid-render and drains the process before cleaning up without publishing', async () => {
    const flights = createOwnedFlights()
    let killed = false
    const cancel: ToolSpawner = (tool, args, access) => {
      const graph = args.indexOf('-/filter_complex')
      if (graph === -1) return launch(tool, args, access)
      jobs.push({ graph: readFileSync(args[graph + 1]!, 'utf8'), stage: dirname(args[graph + 1]!), output: access.outputDir! })
      // A realtime 15 s source is still running when the cancel lands. Windows stops the tree through taskkill
      // asynchronously, so the real one-frame render could finish first and hide whether it was stopped.
      const child = spawn(tool, ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'color=s=64x64:d=15', '-f', 'null', '-'], { windowsHide: true })
      child.once('spawn', () => flights.cancelSession('owner'))
      // taskkill leaves the handle's killed flag unset; the 15 s source exits 0 only when left to finish
      child.once('close', code => { killed = process.platform === 'win32' ? code !== 0 : child.killed })
      return child
    }
    try {
      const pending = flights.run('key', 'owner', signal => inspectFrames({ ...run, signal, prep: { ...run.prep, spawn: cancel } }, [60]), { waitMs: 10_000, timeoutMs: 20_000 })
      await expect(pending).rejects.toEqual(reason('media.cancelled'))
    } finally { await flights.close() }
    expect(killed).toBe(true)
    expect(jobs).toHaveLength(1)
    expect(existsSync(jobs[0]!.stage)).toBe(false)
    expect(existsSync(jobs[0]!.output)).toBe(false)
    expect(existsSync(cacheDir)).toBe(false)
  }, 20_000)
})
