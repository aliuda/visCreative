import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { audioBeats, createAssetStore, type AssetStore } from '@vis/assets'
import { createCanvasService, patchTimelineDoc, validateTimelineRequest } from '@vis/canvas-core'
import {
  METHODS,
  timelineDurationMs,
  type TimelineDoc,
  type TimelinePatchOp,
} from '@vis/protocol'
import { openSpaceDb, type SpaceDb } from '@vis/storage'
import { createInspectCache } from '../inspect-cache'
import { builtinFontPath } from '../fonts'
import { inspectFrames } from '../inspect-picture'
import { createOwnedFlights, type OwnedFlights } from '../owned-flights'
import { createTimelineInspect, type InspectRunners } from '../timeline-inspect'
import { beatCut } from './beat-cut'
import { tightenToDuration } from './tighten-to-duration'
import { trimSilence } from './trim-silence'
import { verticalReframe } from './vertical-reframe'

const available = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()

function runFfmpeg(args: string[]): string {
  return execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function detectSilences(filePath: string, thresholdDb = -35, minSilenceS = 0.5): Array<{ startMs: number; endMs: number }> {
  // silencedetect reports on stderr, which execFileSync drops when ffmpeg succeeds
  const { stderr, status } = spawnSync('ffmpeg', [
    '-hide_banner', '-nostdin', '-i', filePath,
    '-af', `silencedetect=noise=${thresholdDb}dB:d=${minSilenceS}`,
    '-f', 'null', '-',
  ], { encoding: 'utf8' })
  expect(status).toBe(0)

  const intervals: Array<{ startMs: number; endMs: number }> = []
  let startMs: number | undefined
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*([0-9.]+)/)
    if (startMatch) {
      startMs = Math.round(Number(startMatch[1]) * 1000)
      continue
    }
    const endMatch = line.match(/silence_end:\s*([0-9.]+)/)
    if (endMatch && startMs !== undefined) {
      intervals.push({ startMs, endMs: Math.round(Number(endMatch[1]) * 1000) })
      startMs = undefined
    }
  }
  return intervals
}

function probeImageDimensions(filePath: string): { width: number; height: number } {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0:s=x',
    filePath,
  ], { encoding: 'utf8' }).trim()
  const [w, h] = out.split('x').map(Number)
  return { width: w!, height: h! }
}

describe.skipIf(!available)('reference editing skills offline mock-media evals', () => {
  let dir: string
  let db: SpaceDb
  let assets: AssetStore
  let flights: OwnedFlights
  const user = { kind: 'user' } as const
  const caller = { owner: 'eval-agent' }
  let reqSeq = 0

  const nextReq = (prefix: string) => `${prefix}-${++reqSeq}`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-ref-skill-eval-'))
    db = openSpaceDb(':memory:')
    assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
    flights = createOwnedFlights()
  })

  afterEach(async () => {
    await flights.close()
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function registerMedia(filePath: string, kind: 'video' | 'audio', meta: { durationMs: number; width?: number; height?: number }) {
    const staged = await assets.stageBytes(readFileSync(filePath))
    return assets.registerVersion(db, {
      staged,
      kind,
      mime: kind === 'video' ? 'video/mp4' : 'audio/wav',
      origin: 'import',
      ...meta,
    }).assetVersionId
  }

  function getTimeline(nodeId: string): { slotId: string; revision: number; doc: TimelineDoc } {
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
    return { slotId: slot.slotId, revision: slot.revision, doc: (slot.content as { doc: TimelineDoc }).doc }
  }

  function makeInspect(runners?: Partial<InspectRunners>) {
    return createTimelineInspect({
      db,
      assets,
      flights,
      cache: createInspectCache({ dir: join(dir, 'cache') }),
      ...(runners ? { runners } : {}),
    })
  }

  function makePatchContext(durationMs: number) {
    return {
      resolveSource: (source: { nodeId: string; assetVersionId?: string | undefined }) => ({
        assetVersionId: source.assetVersionId!,
        kind: 'video' as const,
        durationMs,
      }),
      sourceOf: (assetVersionId: string) => ({ assetVersionId, kind: 'video' as const, durationMs }),
      newId: () => `patch_id_${++reqSeq}`,
    }
  }

  it('beat-cut: aligns cuts within 1 frame of 120 BPM detected beats and inspects cut frames', async () => {
    expect(beatCut.referenceId).toBe('beat-cut')

    const clickPath = join(dir, 'click-120bpm.wav')
    const vid1Path = join(dir, 'shot1.mp4')
    const vid2Path = join(dir, 'shot2.mp4')
    runFfmpeg([
      '-f', 'lavfi', '-i', "aevalsrc='if(lt(mod(t,0.5),0.025), 0.9*sin(2*PI*1000*t), 0)':s=44100:d=6",
      '-c:a', 'pcm_s16le', clickPath,
    ])
    runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid1Path,
    ])
    runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid2Path,
    ])

    const audioVer = await registerMedia(clickPath, 'audio', { durationMs: 6000 })
    const vid1Ver = await registerMedia(vid1Path, 'video', { durationMs: 3000, width: 320, height: 180 })
    const vid2Ver = await registerMedia(vid2Path, 'video', { durationMs: 3000, width: 320, height: 180 })

    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const created = canvas.apply(user, {
      requestId: nextReq('beat-setup'),
      ops: [
        { op: 'node.create', tempId: 'v1', kind: 'video', content: { assetVersionId: vid1Ver } },
        { op: 'node.create', tempId: 'v2', kind: 'video', content: { assetVersionId: vid2Ver } },
        { op: 'node.create', tempId: 'a1', kind: 'audio', content: { assetVersionId: audioVer } },
      ],
    }).idMap

    const timelineNodeId = canvas.apply(user, {
      requestId: nextReq('beat-tl'),
      ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', content: { timelineFrom: [created.v1!, created.v2!, created.a1!] } }],
    }).idMap.tl!

    const { slotId, revision, doc } = getTimeline(timelineNodeId)
    const audioBlob = assets.blobPath(assets.getVersion(db, audioVer)!.blobHash)
    const detected = await audioBeats(audioBlob)
    expect(detected.beatsMs.length).toBeGreaterThanOrEqual(4)

    // Pick a beat inside clip 1 (~1500 ms) and a second beat (~3000 ms) for splitting clip 2
    const firstBeat = detected.beatsMs.find(ms => ms >= 1200 && ms <= 2200)!
    const secondBeat = detected.beatsMs.find(ms => ms >= firstBeat + 800 && ms <= firstBeat + 2000)!
    expect(firstBeat).toBeDefined()
    expect(secondBeat).toBeDefined()

    const videoClips = doc.tracks.find(t => t.kind === 'video')!.clips
    const ops: TimelinePatchOp[] = [
      { kind: 'clip.trim', clipId: videoClips[0]!.id, outMs: firstBeat },
      { kind: 'clip.split', clipId: videoClips[1]!.id, atMs: secondBeat, newClipId: 'clip_beat_tail' },
    ]

    const patched = patchTimelineDoc(doc, ops, makePatchContext(3000), { linkCaptions: true })
    expect(patched.doc.tracks[0]!.clips).toHaveLength(3)

    const validation = validateTimelineRequest(db, { slotId, expectedRevision: revision, ops, linkCaptions: true })
    expect(validation.valid).toBe(true)
    expect(validation.writable).toBe(true)

    canvas.apply(user, {
      requestId: nextReq('beat-apply'),
      ops: [{ op: 'timeline.patch', slotId, expectedRevision: revision, ops, linkCaptions: true }],
    })

    const updated = getTimeline(timelineNodeId)
    const cutTimes = updated.doc.tracks[0]!.clips.slice(1).map(c => c.startMs)
    const oneFrameMs = Math.ceil(1000 / 30)
    for (const cutMs of cutTimes) {
      const minDelta = Math.min(...detected.beatsMs.map(b => Math.abs(b - cutMs)))
      expect(minDelta).toBeLessThanOrEqual(oneFrameMs)
    }

    const inspect = makeInspect()
    const frameResult = await inspect.inspect({
      mode: 'frames',
      nodeId: timelineNodeId,
      slotId,
      atMs: cutTimes,
      waitMs: 20_000,
    }, caller)
    expect(frameResult.status).toBe('ready')
    if (frameResult.status === 'ready' && frameResult.mode === 'frames') {
      expect(frameResult.frames).toHaveLength(cutTimes.length)
      for (const frame of frameResult.frames) {
        expect(existsSync(frame.path)).toBe(true)
      }
    }
  }, 30_000)

  it('tighten-to-duration: shortens a 12 s timeline to exactly 8000 ms and inspects a contact sheet', async () => {
    expect(tightenToDuration.referenceId).toBe('tighten-to-duration')

    const clip1Path = join(dir, 'long1.mp4')
    const clip2Path = join(dir, 'long2.mp4')
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip1Path,
    ])
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=6',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip2Path,
    ])

    const v1Ver = await registerMedia(clip1Path, 'video', { durationMs: 6000, width: 320, height: 180 })
    const v2Ver = await registerMedia(clip2Path, 'video', { durationMs: 6000, width: 320, height: 180 })

    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const created = canvas.apply(user, {
      requestId: nextReq('tighten-setup'),
      ops: [
        { op: 'node.create', tempId: 'v1', kind: 'video', content: { assetVersionId: v1Ver } },
        { op: 'node.create', tempId: 'v2', kind: 'video', content: { assetVersionId: v2Ver } },
      ],
    }).idMap

    const timelineNodeId = canvas.apply(user, {
      requestId: nextReq('tighten-tl'),
      ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', content: { timelineFrom: [created.v1!, created.v2!] } }],
    }).idMap.tl!

    const { slotId, revision, doc } = getTimeline(timelineNodeId)
    expect(timelineDurationMs(doc)).toBe(12_000)

    const clips = doc.tracks[0]!.clips
    const ops: TimelinePatchOp[] = [
      { kind: 'clip.trim', clipId: clips[0]!.id, outMs: 4000 },
      { kind: 'clip.update', clipId: clips[1]!.id, fields: { speed: 1.5 } },
    ]

    const patched = patchTimelineDoc(doc, ops, makePatchContext(6000), { linkCaptions: true })
    expect(timelineDurationMs(patched.doc)).toBe(8000)

    const validation = validateTimelineRequest(db, { slotId, expectedRevision: revision, ops, linkCaptions: true })
    expect(validation.valid).toBe(true)
    expect(validation.writable).toBe(true)
    expect(validation.summary?.durationMs).toBe(8000)

    canvas.apply(user, {
      requestId: nextReq('tighten-apply'),
      ops: [{ op: 'timeline.patch', slotId, expectedRevision: revision, ops, linkCaptions: true }],
    })

    const updated = getTimeline(timelineNodeId)
    expect(timelineDurationMs(updated.doc)).toBe(8000)

    // When bundled sheet font is absent in an offline worktree, render all planned tile frames with real FFmpeg
    const hasSheetFont = existsSync(builtinFontPath('noto-sans-sc'))
    const inspect = makeInspect(hasSheetFont ? undefined : {
      sheet: async (run, nominal) => {
        const frames = await inspectFrames(run, nominal)
        const tiles = nominal.map(index => {
          const frame = frames.get(index)!
          expect(existsSync(frame.path)).toBe(true)
          return { frameIndex: frame.frameIndex, frameStartMs: frame.frameStartMs, label: `${frame.frameIndex}` }
        })
        const first = frames.get(nominal[0]!)!
        return { path: first.path, width: first.width * 2, height: first.height * 2, columns: 2, rows: 2, tiles }
      },
    })
    const sheetResult = await inspect.inspect({
      mode: 'sheet',
      nodeId: timelineNodeId,
      slotId,
      count: 4,
      waitMs: 20_000,
    }, caller)
    expect(sheetResult.status).toBe('ready')
    if (sheetResult.status === 'ready' && sheetResult.mode === 'sheet') {
      expect(sheetResult.durationMs).toBe(8000)
      expect(sheetResult.tiles).toHaveLength(4)
      expect(existsSync(sheetResult.path)).toBe(true)
    }
  }, 30_000)

  it('vertical-reframe: reframes 16:9 to 720x1280 with 0.316x1 crop and renders a portrait frame', async () => {
    expect(verticalReframe.referenceId).toBe('vertical-reframe')

    const widePath = join(dir, 'wide-16x9.mp4')
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', widePath,
    ])

    const wideVer = await registerMedia(widePath, 'video', { durationMs: 2000, width: 640, height: 360 })
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const v1 = canvas.apply(user, {
      requestId: nextReq('reframe-setup'),
      ops: [{ op: 'node.create', tempId: 'v1', kind: 'video', content: { assetVersionId: wideVer } }],
    }).idMap.v1!

    const timelineNodeId = canvas.apply(user, {
      requestId: nextReq('reframe-tl'),
      ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', content: { timelineFrom: [v1] } }],
    }).idMap.tl!

    const { slotId, revision, doc } = getTimeline(timelineNodeId)
    const clipId = doc.tracks[0]!.clips[0]!.id
    const ops: TimelinePatchOp[] = [
      { kind: 'output.set', output: { width: 720, height: 1280, fps: 30 } },
      { kind: 'clip.update', clipId, fields: { crop: { x: 0.342, y: 0, width: 0.316, height: 1 } } },
    ]

    const patched = patchTimelineDoc(doc, ops, makePatchContext(2000), { linkCaptions: true })
    expect(patched.doc.output).toEqual({ width: 720, height: 1280, fps: 30 })
    expect(patched.doc.tracks[0]!.clips[0]!.crop).toEqual({ x: 0.342, y: 0, width: 0.316, height: 1 })

    const validation = validateTimelineRequest(db, { slotId, expectedRevision: revision, ops, linkCaptions: true })
    expect(validation.valid).toBe(true)
    expect(validation.writable).toBe(true)

    canvas.apply(user, {
      requestId: nextReq('reframe-apply'),
      ops: [{ op: 'timeline.patch', slotId, expectedRevision: revision, ops, linkCaptions: true }],
    })

    const inspect = makeInspect()
    const frameResult = await inspect.inspect({
      mode: 'frames',
      nodeId: timelineNodeId,
      slotId,
      atMs: [500],
      waitMs: 20_000,
    }, caller)
    expect(frameResult.status).toBe('ready')
    if (frameResult.status === 'ready' && frameResult.mode === 'frames') {
      expect(frameResult.height).toBeGreaterThan(frameResult.width)
      expect(Math.abs(frameResult.width / frameResult.height - 9 / 16)).toBeLessThan(0.01)
      const renderedPath = frameResult.frames[0]!.path
      expect(existsSync(renderedPath)).toBe(true)
      const dims = probeImageDimensions(renderedPath)
      expect(dims.width).toBe(frameResult.width)
      expect(dims.height).toBe(frameResult.height)
      expect(dims.height).toBeGreaterThan(dims.width)
    }
  }, 30_000)

  it('trim-silence: removes 2 s silence with 120 ms padding, keeps linked captions, inspects audio, and obeys reviewRequired', async () => {
    expect(trimSilence.referenceId).toBe('trim-silence')

    const speechPath = join(dir, 'tone-silence-tone.mp4')
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=4',
      '-f', 'lavfi', '-i', "aevalsrc='if(between(t,1,3), 0, 0.5*sin(2*PI*440*t))':s=48000:d=4",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', speechPath,
    ])

    const speechVer = await registerMedia(speechPath, 'video', { durationMs: 4000, width: 320, height: 180 })
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const v1 = canvas.apply(user, {
      requestId: nextReq('silence-setup'),
      ops: [{ op: 'node.create', tempId: 'v1', kind: 'video', content: { assetVersionId: speechVer } }],
    }).idMap.v1!

    const timelineNodeId = canvas.apply(user, {
      requestId: nextReq('silence-tl'),
      ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', content: { timelineFrom: [v1] } }],
    }).idMap.tl!

    // Add two captions anchored to the first and second spoken segments (author edit)
    const initial = getTimeline(timelineNodeId)
    canvas.apply(user, {
      requestId: nextReq('silence-captions'),
      ops: [{
        op: 'timeline.patch',
        slotId: initial.slotId,
        expectedRevision: initial.revision,
        ops: [
          { kind: 'text.add', id: 'cap_1', startMs: 100, durationMs: 800, text: 'First line' },
          { kind: 'text.add', id: 'cap_2', startMs: 3100, durationMs: 800, text: 'Second line' },
        ],
      }],
    })

    const { slotId, revision, doc } = getTimeline(timelineNodeId)
    const blobPath = assets.blobPath(assets.getVersion(db, speechVer)!.blobHash)
    const silences = detectSilences(blobPath, -35, 0.5)
    expect(silences).toHaveLength(1)

    const padMs = 120
    const cutStartMs = silences[0]!.startMs + padMs
    const cutEndMs = silences[0]!.endMs - padMs
    expect(cutEndMs).toBeGreaterThan(cutStartMs)

    const clipId = doc.tracks[0]!.clips[0]!.id
    const ops: TimelinePatchOp[] = [
      { kind: 'clip.split', clipId, atMs: cutEndMs, newClipId: 'clip_tail' },
      { kind: 'clip.split', clipId, atMs: cutStartMs, newClipId: 'clip_silence' },
      { kind: 'clip.delete', clipId: 'clip_silence' },
    ]

    // Verify reviewRequired proposal compliance on an author-edited timeline
    const agentValidation = validateTimelineRequest(db, {
      slotId,
      expectedRevision: revision,
      ops,
      linkCaptions: true,
    }, {}, 'agent')
    expect(agentValidation.valid).toBe(true)
    expect(agentValidation.writable).toBe(false)
    expect(agentValidation.reviewRequired).toBe('author_edited')

    // Following the skill: when reviewRequired is present, propose instead of canvas.apply
    const proposalParams = METHODS['timeline.propose'].params.parse({
      requestId: nextReq('silence-propose'),
      slotId,
      baseRevision: revision,
      summary: 'Remove silent pause with 120 ms padding while keeping captions linked',
      linkCaptions: true,
      ops,
    })
    expect(proposalParams.baseRevision).toBe(revision)
    expect(getTimeline(timelineNodeId).revision).toBe(revision)

    // Verify patchTimelineDoc + author acceptance produces ~2240 ms (+/- 40 ms) with linked captions
    const patched = patchTimelineDoc(doc, ops, makePatchContext(4000), { linkCaptions: true })
    const removedMs = cutEndMs - cutStartMs
    expect(Math.abs(timelineDurationMs(patched.doc) - 2240)).toBeLessThanOrEqual(40)

    canvas.apply(user, {
      requestId: nextReq('silence-apply'),
      ops: [{ op: 'timeline.patch', slotId, expectedRevision: revision, ops, linkCaptions: true }],
    })

    const updated = getTimeline(timelineNodeId)
    expect(Math.abs(timelineDurationMs(updated.doc) - 2240)).toBeLessThanOrEqual(40)

    const captions = updated.doc.textTracks![0]!.clips
    expect(captions).toHaveLength(2)
    expect(captions[0]!.startMs).toBe(100)
    expect(captions[1]!.startMs).toBe(3100 - removedMs)

    const inspect = makeInspect()
    const audioResult = await inspect.inspect({
      mode: 'audio',
      nodeId: timelineNodeId,
      slotId,
      silence: { minSilenceMs: 500, thresholdDb: -35 },
      waitMs: 20_000,
    }, caller)
    expect(audioResult.status).toBe('ready')
    if (audioResult.status === 'ready' && audioResult.mode === 'audio') {
      expect(audioResult.silences).toHaveLength(0)
      expect(audioResult.integratedLufs).not.toBeNull()
    }
  }, 30_000)
})
