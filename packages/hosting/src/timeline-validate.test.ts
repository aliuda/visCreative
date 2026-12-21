import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService, validateTimelineRequest } from '@vis/canvas-core'
import type { TimelinePatchOp } from '@vis/protocol'
import { openSpaceDb } from '@vis/storage'
import { enqueueTimelineExport, renderProjectTimeline } from './index'

// 0024f I3: what timeline.validate reports as an export blocker is what the export path refuses, found without ffmpeg

it('agrees with the export path on patched revisions: empty timelines, missing files and unusable fonts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-validate-'))
  const db = openSpaceDb(':memory:')
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
  const store = { db, assets }
  try {
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const user = { kind: 'user' } as const
    let serial = 0
    const register = async (kind: 'video' | 'font', bytes: string) => assets.registerVersion(db, {
      staged: await assets.stageBytes(Buffer.from(bytes)), kind, mime: kind === 'font' ? 'font/ttf' : 'video/mp4', origin: 'import', ...(kind === 'video' ? { durationMs: 2000, width: 64, height: 64 } : {}),
    }).assetVersionId
    const shot = await register('video', 'shot bytes')
    const sourceId = canvas.apply(user, { requestId: 'source', ops: [{ op: 'node.create', tempId: 'shot', kind: 'video', content: { assetVersionId: shot } }] }).idMap.shot!
    const nodeId = canvas.apply(user, { requestId: 'timeline', ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', content: { timelineFrom: [sourceId] } }] }).idMap.cut!
    const slot = () => canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
    const patch = (ops: TimelinePatchOp[]) => canvas.apply(user, { requestId: `patch-${++serial}`, ops: [{ op: 'timeline.patch', slotId: slot().slotId, expectedRevision: slot().revision, ops }] })
    const probe = { blobExists: (hash: string) => statSync(assets.blobPath(hash), { throwIfNoEntry: false })?.isFile() ?? false, builtinFontExists: () => true }
    const validate = () => db.transaction(tx => validateTimelineRequest(tx, { slotId: slot().slotId, doc: (slot().content as { doc: Record<string, unknown> }).doc }, probe))
    // Stops before ffmpeg: every refusal below happens while sources and fonts are resolved
    const tools = { builtinFontPath: () => join(dir, 'missing.ttf'), detectEncoder: () => { throw new Error('reached the encoder') }, render: () => { throw new Error('reached the renderer') } }
    const exportCode = async () => {
      try {
        await renderProjectTimeline(db, assets, { slotId: slot().slotId, expectedRevision: slot().revision }, {}, tools)
      } catch (error) {
        return (error as { details?: { reason?: string }; message: string }).details?.reason ?? (error as Error).message
      }
      return 'exported'
    }

    const content = slot().content
    if (content.type !== 'timeline') throw new Error('Expected a timeline')
    const clipId = content.doc.tracks[0]!.clips[0]!.id
    const textId = 'title'
    patch([{ kind: 'text.add', id: textId, startMs: 0, durationMs: 500, text: 'Opening title' }])
    expect(validate()).toMatchObject({ valid: true, writable: true })
    expect(enqueueTimelineExport(store, { requestId: 'export-1', nodeId, slotId: slot().slotId, revision: slot().revision })).toMatchObject({ taskId: expect.any(String) })
    probe.builtinFontExists = () => false
    expect(validate()).toMatchObject({ valid: false, writable: true, issues: [{ stage: 'export', code: 'media.font_missing', clipId: textId }] })
    expect(await exportCode()).toBe('media.font_missing')

    const font = await register('font', 'font without a family')
    patch([{ kind: 'text.update', clipId: textId, fields: { style: { preset: 'subtitle', font: { assetVersionId: font } } } }])
    expect(validate()).toMatchObject({ valid: false, writable: true, issues: [{ stage: 'export', code: 'timeline.font_missing', clipId: textId }] })
    expect(await exportCode()).toBe('timeline.font_missing')

    rmSync(assets.blobPath(assets.getVersion(db, shot)!.blobHash))
    expect(validate().issues.map(issue => issue.code)).toEqual(['timeline.source_missing', 'timeline.font_missing'])
    expect(await exportCode()).toBe('timeline.source_missing')

    patch([{ kind: 'clip.delete', clipId }, { kind: 'text.delete', clipId: textId }])
    expect(validate()).toMatchObject({ valid: false, writable: true, issues: [{ stage: 'export', code: 'timeline.empty' }] })
    expect(() => enqueueTimelineExport(store, { requestId: 'export-2', nodeId, slotId: slot().slotId, revision: slot().revision })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.empty' }) }))
  } finally { db.$client.close(); rmSync(dir, { recursive: true, force: true }) }
})
