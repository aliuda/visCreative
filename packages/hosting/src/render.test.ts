import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssetStore, type AssetStore } from '@vis/assets'
import type { TextClip, TimelineClip, TimelineDoc } from '@vis/protocol'
import { openSpaceDb } from '@vis/storage'
import { resolveTimelineInputs } from './index'

// A minimal OpenType file whose only name record is the Windows family name.
function font(family: string) {
  const name = Buffer.from(family, 'utf16le').swap16()
  const table = Buffer.alloc(18 + name.length)
  table.writeUInt16BE(1, 2)
  table.writeUInt16BE(18, 4)
  table.writeUInt16BE(3, 6)
  table.writeUInt16BE(1, 8)
  table.writeUInt16BE(0x409, 10)
  table.writeUInt16BE(1, 12)
  table.writeUInt16BE(name.length, 14)
  name.copy(table, 18)
  const bytes = Buffer.alloc(28 + table.length)
  bytes.writeUInt32BE(0x00010000)
  bytes.writeUInt16BE(1, 4)
  bytes.write('name', 12)
  bytes.writeUInt32BE(28, 20)
  bytes.writeUInt32BE(table.length, 24)
  table.copy(bytes, 28)
  return bytes
}

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `clip-${id}-${overrides.startMs ?? 0}`, source: { nodeId: `node-${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const text = (id: string, style: TextClip['style']): TextClip => ({ id, startMs: 0, durationMs: 500, text: 'Title', style, fadeInMs: 0, fadeOutMs: 0 })
const reason = (r: string) => expect.objectContaining({ details: expect.objectContaining({ reason: r }) })

describe('resolveTimelineInputs', () => {
  let dir: string
  let db: ReturnType<typeof openSpaceDb>
  let assets: AssetStore
  const register = async (bytes: Buffer, input: { kind: 'video' | 'audio' | 'font'; durationMs?: number; width?: number; height?: number; fontFamily?: string }) => assets.registerVersion(db, {
    staged: await assets.stageBytes(bytes), mime: input.kind === 'font' ? 'font/ttf' : input.kind === 'audio' ? 'audio/mp4' : 'video/mp4', origin: 'import', ...input,
  }).assetVersionId
  const builtin = () => join(dir, 'builtin.ttf')
  const tools = { builtinFontPath: builtin }
  const resolve = (doc: TimelineDoc, opts: { audioOnly?: boolean; signal?: AbortSignal } = {}) => resolveTimelineInputs(db, assets, doc, opts, tools)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hosted-inputs-'))
    db = openSpaceDb(':memory:')
    assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
    writeFileSync(builtin(), font('Builtin Sans'))
  })
  afterEach(() => {
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('resolves each source and font once, with the stored dimensions and family', async () => {
    const shot = await register(Buffer.from('shot'), { kind: 'video', durationMs: 2000, width: 64, height: 48 })
    const song = await register(Buffer.from('song'), { kind: 'audio', durationMs: 3000 })
    const face = await register(font('Asset Serif'), { kind: 'font', fontFamily: 'Asset Serif' })
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        { id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip(shot), clip(shot, { startMs: 1000 })] },
        { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip(song)] },
      ],
      textTracks: [{ id: 'subtitles', hidden: false, clips: [text('a', { preset: 'subtitle' }), text('b', { preset: 'subtitle' }), text('c', { preset: 'subtitle', font: { assetVersionId: face } })] }],
    }
    const { sources, fonts } = await resolve(doc)
    expect([...sources.keys()]).toEqual([shot, song])
    expect(sources.get(shot)).toEqual({ kind: 'video', path: assets.blobPath(assets.getVersion(db, shot)!.blobHash), durationMs: 2000, width: 64, height: 48 })
    expect(sources.get(song)).toEqual({ kind: 'audio', path: assets.blobPath(assets.getVersion(db, song)!.blobHash), durationMs: 3000 })
    expect([...fonts.values()]).toEqual([{ path: builtin(), family: 'Builtin Sans' }, { path: assets.blobPath(assets.getVersion(db, face)!.blobHash), family: 'Asset Serif' }])
  })

  it('skips caption fonts for an audio-only render, even when they are missing', async () => {
    const song = await register(Buffer.from('song'), { kind: 'audio', durationMs: 3000 })
    rmSync(builtin())
    const doc: TimelineDoc = { version: 1, tracks: [{ id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip(song)] }], textTracks: [{ id: 'subtitles', hidden: false, clips: [text('a', { preset: 'subtitle' })] }] }
    expect((await resolve(doc, { audioOnly: true })).fonts.size).toBe(0)
    await expect(resolve(doc)).rejects.toThrow(reason('media.font_missing'))
  })

  it('refuses missing blobs, font clips and unusable caption fonts', async () => {
    const shot = await register(Buffer.from('shot'), { kind: 'video', durationMs: 2000, width: 64, height: 48 })
    const face = await register(font('Asset Serif'), { kind: 'font', fontFamily: 'Asset Serif' })
    const nameless = await register(font('Nameless'), { kind: 'font' })
    const video = (id: string): TimelineDoc => ({ version: 1, tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip(id)] }] })
    const titled = (style: TextClip['style']): TimelineDoc => ({ ...video(shot), textTracks: [{ id: 'subtitles', hidden: false, clips: [text('a', style)] }] })
    await expect(resolve(video('absent'))).rejects.toThrow(reason('timeline.source_missing'))
    await expect(resolve(video(face))).rejects.toThrow(reason('timeline.source_kind'))
    await expect(resolve(titled({ preset: 'subtitle', font: { assetVersionId: nameless } }))).rejects.toThrow(reason('timeline.font_missing'))
    await expect(resolve(titled({ preset: 'subtitle', font: { assetVersionId: shot } }))).rejects.toThrow(reason('timeline.font_missing'))
    rmSync(assets.blobPath(assets.getVersion(db, shot)!.blobHash))
    await expect(resolve(video(shot))).rejects.toThrow(reason('timeline.source_missing'))
  })

  it('stops when the signal is aborted', async () => {
    const shot = await register(Buffer.from('shot'), { kind: 'video', durationMs: 2000, width: 64, height: 48 })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(resolve({ version: 1, tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip(shot)] }] }, { signal: controller.signal })).rejects.toThrow('cancelled')
  })
})
