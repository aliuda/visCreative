import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAssetStore, newAssetIds } from '@vis/assets'
import { createCanvasService } from '@vis/canvas-core'
import { openSpaceDb, readEventsAfter } from '@vis/storage'
import { enqueueTimelineExport, failTimelineExport, finishTimelineExport, readMediaTask, runTimelineExport } from './index'

it('runs only after claim, uses the supplied launcher, and replays completion without duplicating the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-export-'))
  const db = openSpaceDb(':memory:')
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
  const store = { db, assets }
  try {
    const source = join(dir, 'source.wav')
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc', '-t', '1', source], { windowsHide: true })
    const { assetVersionId } = assets.registerVersion(db, { staged: await assets.stageFile(source), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 1000 })
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const user = { kind: 'user' } as const
    const sourceId = canvas.apply(user, { requestId: 'source', ops: [{ op: 'node.create', tempId: 'audio', kind: 'audio', content: { assetVersionId } }] }).idMap.audio!
    const nodeId = canvas.apply(user, { requestId: 'timeline', ops: [{ op: 'node.create', tempId: 'timeline', kind: 'timeline', content: { timelineFrom: [sourceId] } }] }).idMap.timeline!
    const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
    const input = { requestId: 'export', nodeId, slotId: slot.slotId, revision: slot.revision }
    const { taskId } = enqueueTimelineExport(store, input)
    expect(enqueueTimelineExport(store, input)).toEqual({ taskId })
    expect(readMediaTask(db, taskId).status).toBe('queued')
    const calls: string[] = []
    const result = await runTimelineExport(store, taskId, {
      plan: 'encode-only', builtinFontPath: () => { throw new Error('Unexpected font') },
      spawn(tool, args) {
        calls.push(tool)
        expect(args).not.toContain('concat')
        return spawn(tool, args, { windowsHide: true })
      },
    })
    try {
      expect(calls).toContain('ffmpeg')
      expect(calls).toContain('ffprobe')
      const output = result.outputs[0]!
      const completion = { staged: await assets.stageFile(output.path), ids: newAssetIds(), mime: output.mime, kind: 'audio' as const }
      const first = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, completion)
      const restaged = await assets.stageFile(output.path)
      const release = vi.spyOn(assets, 'discardStaged')
      expect(finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...completion, staged: restaged })).toEqual(first)
      expect(release.mock.calls[0]?.[1]).toBe(restaged)
      expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...completion, ids: newAssetIds() })).toThrow()
      expect(readEventsAfter(db, 0).filter(event => event.type === 'mediaTask.stateChanged').map(event => (event.payload as { status: string }).status)).toEqual(['queued', 'running', 'succeeded'])
      const refused = enqueueTimelineExport(store, { ...input, requestId: 'refused' })
      expect(failTimelineExport(store, refused.taskId, 'cloud.export_quota')).toMatchObject({ status: 'failed', error: { code: 'cloud.export_quota' } })
    } finally { await result.dispose() }
  } finally { db.$client.close(); rmSync(dir, { recursive: true, force: true }) }
})
