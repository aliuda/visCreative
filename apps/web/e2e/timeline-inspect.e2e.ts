import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TimelineDoc } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { openSqliteFile, spaceSchema as s } from '../../../packages/storage/src/index'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { exportProjectPackage } from '../../../services/studiod/src/project-package'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { removeTempDir } from './platform'

// Replace only the external recognizer. Extraction, queueing, normalization and caching stay real.
const recognize = vi.hoisted(() => vi.fn(async () => ({
  language: 'en', segments: [{ startMs: 500, endMs: 3500, text: 'one two three four five six',
    words: 'one two three four five six'.split(' ').map((word, i) => ({ word, startMs: 500 + i * 500, endMs: 900 + i * 500 })) }],
})))
vi.mock('../../../packages/assets/src/index', async original => ({
  ...await original<typeof import('../../../packages/assets/src/index')>(),
  findLocalWhisper: () => ({ flavor: 'mlx', path: 'fake' }), runLocalWhisper: recognize,
}))

const root = fileURLToPath(new URL('../../../', import.meta.url))
const rid = () => crypto.randomUUID()
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', ...args], { windowsHide: true, maxBuffer: 4 * 1024 ** 2 })
const pixels = (path: string) => ffmpeg('-i', path, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1')
const range = { startMs: 0, endMs: 6000 }
let dir: string
let daemon: Studiod
let admin: StudiodLink
let spaceId: string
let cut: { nodeId: string; slotId: string; revision: number }
let doc: TimelineDoc
let click: { nodeId: string; slotId: string }
let speech: typeof click

const edits = () => daemon.spaces.get(spaceId)!.db.select({ type: s.events.type }).from(s.events).all().filter(e => /^(canvas|slot|asset)\./.test(e.type))
const transcript = async (sessionId: string) => (await admin.call('session.getTranscript', { sessionId })).items
const notices = async (sessionId: string) => (await transcript(sessionId)).filter(item => item.kind === 'notice' && item.payload.code === 'agent_evidence_shared')
async function agent() {
  const { sessionId } = await admin.call('session.create', { requestId: rid(), agentKind: 'codex' })
  let count = 0
  async function call(args: object, tool = 'timeline_inspect') {
    await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: 'inspect-cut ' + JSON.stringify({ tool, args }), refs: [] })
    const replies = async () => (await transcript(sessionId)).filter(item => item.kind === 'assistant_text')
    await expect.poll(async () => (await replies()).length, { timeout: 30_000 }).toBe(++count)
    const text = (await replies()).at(-1)!.payload.text as string
    expect(text).toMatch(/^\{/)
    return JSON.parse(text)
  }
  return { sessionId, call }
}

describe('Timeline evidence through Codex and the local MCP server', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-inspect-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'inspect-e2e', secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } },
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'),
        visMcp: { command: process.execPath, args: [join(root, 'apps/cli/dist/vis.mjs'), 'mcp'] } }) },
    })
    spaceId = daemon.spaces.create('Inspect').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const colors = join(dir, 'colors.mp4')
    ffmpeg(...['red', 'green', 'blue'].flatMap(c => ['-f', 'lavfi', '-i', 'color=' + c + ':s=640x360:r=30:d=2']),
      '-filter_complex', 'concat=n=3:v=1:a=0', '-c:v', 'libx264', '-preset', 'ultrafast', colors)
    const clicks = join(dir, 'click.wav')
    ffmpeg('-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.5*sin(2*PI*2000*t)\\,0):s=44100:d=6', clicks)
    const talk = join(dir, 'speech.wav')
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=5', talk)
    const source = async (path: string, kind: 'video' | 'audio') => {
      const { assetVersionId } = await admin.call('asset.import', { requestId: rid(), path })
      const { idMap } = await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'source', kind, content: { assetVersionId } }] })
      const nodeId = idMap.source!
      const slotId = (await admin.call('canvas.get', { nodeIds: [nodeId] })).nodes[0]!.slots[0]!.slotId
      return { nodeId, slotId, assetVersionId }
    }
    const video = await source(colors, 'video')
    const music = await source(clicks, 'audio')
    const voice = await source(talk, 'audio')
    click = music
    speech = voice
    const { idMap } = await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline' }] })
    const nodeId = idMap.cut!
    const slot = (await admin.call('canvas.get', { nodeIds: [nodeId] })).nodes[0]!.slots[0]!
    const clip = (id: string, { nodeId, assetVersionId }: typeof video, startMs = 0) => ({
      id, source: { nodeId, assetVersionId }, startMs, inMs: 0, outMs: 6000 - startMs, volume: 1, fadeInMs: 0, fadeOutMs: 0,
    })
    doc = { version: 1, tracks: [
      { id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip('shot', video)] },
      { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('click', music)] },
      { id: 'voice', kind: 'audio', muted: false, volume: 1, clips: [clip('talk', voice, 1000)] },
    ], textTracks: [{ id: 'titles', hidden: false, clips: [{ id: 'title', startMs: 1000, durationMs: 1500,
      text: 'TITLE A', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }] }
    const saved = await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc }] })
    cut = { nodeId, slotId: slot.slotId, revision: saved.slotRevisions[slot.slotId]! }
  })
  afterAll(async () => {
    admin?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('pins pending reads, shows the composite and repeated tiles, and leaves the saved edit alone', async () => {
    const before = edits()
    const { call, sessionId } = await agent()
    const args = { mode: 'frames', nodeId: cut.nodeId, slotId: cut.slotId, atMs: [500, 1500, 2100, 5999] }
    const pending = await call({ ...args, waitMs: 0 })
    expect(pending).toMatchObject({ status: 'pending', source: cut })
    expect(await notices(sessionId)).toHaveLength(0)
    const ready = await call({ ...args, revision: pending.source.revision, waitMs: 25_000 })
    expect(ready).toMatchObject({ status: 'ready', source: cut, frames: [15, 45, 63, 179].map((frameIndex, i) => ({
      frameIndex, frameStartMs: [500, 1500, 2100, 5967][i],
    })) })
    const frames: Buffer[] = ready.frames.map((f: { path: string }) => pixels(f.path))
    const white = (rgb: Buffer) => rgb.some((v, i) => i % 3 === 0 && v > 200 && rgb[i + 1]! > 200 && rgb[i + 2]! > 200)
    expect(frames.map(white)).toEqual([false, true, true, false])
    expect(frames.map((rgb: Buffer) => rgb.subarray(0, 3).indexOf(Math.max(...rgb.subarray(0, 3))))).toEqual([0, 0, 1, 2])
    expect((await transcript(sessionId)).filter(item => item.kind === 'tool_call' && item.payload.name === 'view_image')).toHaveLength(4)
    expect(await notices(sessionId)).toHaveLength(1)
    const sheet = await call({ ...cut, mode: 'sheet', count: 6 })
    expect(sheet).toMatchObject({ status: 'ready', columns: 3, rows: 2, width: 960, height: 408, tiles: Array.from({ length: 6 }, (_, i) => ({ label: '00:00:0' + i + '.500' })) })
    const tiles = pixels(sheet.path)
    const colors = Array.from({ length: 6 }, (_, i) => {
      const x = (i % 3 + 0.5) * sheet.width / 3
      const y = (Math.floor(i / 3) + 0.5) * sheet.height / 2
      const offset = 3 * (Math.floor(y) * sheet.width + Math.floor(x))
      const pixel = tiles.subarray(offset, offset + 3)
      return pixel.indexOf(Math.max(...pixel))
    })
    expect(colors).toEqual([0, 0, 1, 1, 2, 2])
    const tiny = await call({ ...cut, mode: 'sheet', count: 4, range: { startMs: 0, endMs: 100 } })
    expect(tiny.tiles.map((tile: { frameIndex: number }) => tile.frameIndex)).toEqual([0, 1, 1, 2])
    const rgb = pixels(tiny.path)
    for (const y of [0.25, 0.75]) for (const x of [0.25, 0.75]) {
      expect(rgb[3 * (Math.floor(y * tiny.height) * tiny.width + Math.floor(x * tiny.width))]).toBeGreaterThan(200)
    }
    const mix = await call({ ...cut, mode: 'audio' })
    expect(mix).toMatchObject({ status: 'ready', measuredAt: 'mix', fullScaleSamples: 0, range })
    expect(Number.isFinite(mix.integratedLufs)).toBe(true)
    expect(mix.samplePeakDbfs).toBeLessThan(0)
    expect(mix.windows.map((w: { startMs: number }) => w.startMs)).toEqual([0, 1000, 2000, 3000, 4000, 5000])
    const candidate = structuredClone(doc)
    candidate.textTracks![0]!.clips[0]!.startMs = 3000
    const preview = await call({ doc: candidate, mode: 'frames', atMs: [1000] })
    expect(white(pixels(preview.frames[0].path))).toBe(false)
    expect(await notices(sessionId)).toHaveLength(1)
    expect(edits()).toEqual(before)
    expect((await admin.call('canvas.get', { nodeIds: [cut.nodeId] })).nodes[0]!.slots[0]!.revision).toBe(cut.revision)
  }, 90_000)

  it('reads source beats and cached speech in another session and strips both histories from the package', async () => {
    const host = daemon.spaces.get(spaceId)!
    const { call, sessionId } = await agent()
    const before = edits()
    const beats = await call({ ...click, operation: 'audio.beats' }, 'media_analyze')
    expect(Math.abs(beats.bpm - 120)).toBeLessThanOrEqual(2)
    expect(beats.beatsMs.length).toBeGreaterThan(8)
    for (let i = 1; i < beats.beatsMs.length; i++) expect(Math.abs(beats.beatsMs[i] - beats.beatsMs[i - 1] - 500)).toBeLessThan(30)
    const partial = await call({ ...speech, operation: 'speech.transcript', params: { range: { startMs: 0, endMs: 4000 } } }, 'media_analyze')
    expect(partial).toMatchObject({ status: 'ready', provenance: { cached: false, engine: 'local' } })
    expect(recognize).toHaveBeenCalledTimes(1)
    const params = { range: { startMs: 0, endMs: 5000 } }
    await admin.call('media.transcribe', { ...speech, ...params, engine: 'local' })
    const result = await call({ ...speech, operation: 'speech.transcript', params }, 'media_analyze')
    expect(result).toMatchObject({ status: 'ready', provenance: { cached: true, engine: 'local' } })
    expect(result.segments[0].words.map((entry: { word: string }) => entry.word)).toEqual('one two three four five six'.split(' '))
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(edits()).toEqual(before)
    expect(await notices(sessionId)).toHaveLength(1)
    const pkg = await exportProjectPackage({ db: host.db, blobPath: hash => host.assets.blobPath(hash), projectName: 'Inspection', targetDir: dir, includeHistory: true, productVersion: 'test' })
    const copy = openSqliteFile(join(pkg.path, 'project.db'), { readonly: true })
    try {
      for (const table of ['media_transcripts', 'transcript_entries', 'sessions']) expect(copy.prepare('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 })
    } finally { copy.close() }
  }, 60_000)

  it('preserves audio-only output when the explicit range spans the entire video', async () => {
    const task = await admin.call('media.process', { requestId: rid(), operation: 'timeline.export', nodeId: cut.nodeId, slotId: cut.slotId,
      expectedRevision: cut.revision, params: { range, audioOnly: true, quality: 'high' }, waitMs: 30_000 })
    expect(task.status).toBe('succeeded')
    const asset = await admin.call('asset.get', { assetVersionId: task.assetVersionIds[0] })
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', asset.path], { windowsHide: true })
    expect(streams.toString().trim()).toBe('audio')
  }, 40_000)
})
