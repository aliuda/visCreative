import { z } from 'zod'
import { Id } from './common'
import { EvidenceWaitMs, SilenceParams } from './operations'
import { TimelineDoc, TimelineExportRange } from './timeline'

const Ms = z.int().nonnegative()
const Mode = z.enum(['frames', 'sheet', 'audio'])
const Slot = z.strictObject({ nodeId: Id, slotId: Id, revision: z.int().positive() })
const Source = z.union([Slot, z.strictObject({ snapshotId: Id }), z.strictObject({ candidate: z.literal(true) })])

const params = z.strictObject({
  ...Slot.partial().shape,
  snapshotId: Id.optional(),
  doc: TimelineDoc.optional(),
  mode: Mode,
  atMs: z.array(Ms).min(1).max(16).optional(),
  range: TimelineExportRange.optional(),
  count: z.int().min(2).max(24).optional(),
  silence: SilenceParams.optional(),
  waitMs: EvidenceWaitMs.optional(),
}).superRefine((p, ctx) => {
  const slot = p.nodeId !== undefined || p.slotId !== undefined || p.revision !== undefined
  if (Number(slot) + Number(p.snapshotId !== undefined) + Number(p.doc !== undefined) !== 1 ||
      (slot && (p.nodeId === undefined || p.slotId === undefined))) {
    ctx.addIssue({ code: 'custom', message: 'timeline.inspect_source: supply nodeId and slotId, snapshotId, or doc' })
  }
  if ((p.mode === 'frames') !== (p.atMs !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['atMs'], message: 'atMs is required only for frames' })
  }
  if (p.mode === 'frames' && p.range) ctx.addIssue({ code: 'custom', path: ['range'], message: 'range requires sheet or audio' })
  if (p.mode !== 'sheet' && p.count !== undefined) ctx.addIssue({ code: 'custom', path: ['count'], message: 'count requires sheet' })
  if (p.mode !== 'audio' && p.silence) ctx.addIssue({ code: 'custom', path: ['silence'], message: 'silence requires audio' })
})

const ready = {
  status: z.literal('ready'), source: Source, docHash: z.string().regex(/^[a-f0-9]{16}$/), durationMs: Ms,
}
const dimensions = { width: z.int().positive(), height: z.int().positive() }
const instant = { atMs: Ms, frameIndex: z.int().nonnegative(), frameStartMs: Ms }
const Level = z.number().nullable()
const result = z.union([
  z.strictObject({
    status: z.literal('pending'), mode: Mode, source: Source, retryAfterMs: Ms, progress: z.number().optional(),
  }),
  z.strictObject({
    ...ready, mode: z.literal('frames'), ...dimensions, fps: z.number().positive(),
    frames: z.array(z.strictObject({ ...instant, path: z.string() })).min(1).max(16),
  }),
  z.strictObject({
    ...ready, mode: z.literal('sheet'), ...dimensions, range: TimelineExportRange, path: z.string(),
    columns: z.int().positive(), rows: z.int().positive(),
    tiles: z.array(z.strictObject({ ...instant, label: z.string() })).min(2).max(24),
  }),
  z.strictObject({
    ...ready, mode: z.literal('audio'), range: TimelineExportRange, measuredAt: z.literal('mix'), windowMs: z.int().positive(),
    integratedLufs: Level, loudnessRangeLu: Level, truePeakDbtp: Level,
    samplePeakDbfs: Level, fullScaleSamples: z.int().nonnegative(),
    windows: z.array(z.strictObject({ startMs: Ms, peakDbfs: Level, shortTermLufs: Level })).max(240),
    silences: z.array(TimelineExportRange),
    unavailable: z.array(z.enum(['truePeak', 'integrated', 'loudnessRange'])).optional(),
  }),
])

export const timelineInspect = { params, result }

const reviewImagesParams = z.strictObject({
  proposalId: Id.optional(), slotId: Id.optional(), revision: z.int().positive().optional(),
  mode: z.enum(['sheet', 'frames']), count: z.int().min(2).max(12).optional(),
  atMs: z.array(Ms).min(1).max(4).optional(), waitMs: EvidenceWaitMs.optional(),
}).superRefine((p, ctx) => {
  const slot = p.slotId !== undefined || p.revision !== undefined
  if (Number(p.proposalId !== undefined) + Number(slot) !== 1 || (slot && (p.slotId === undefined || p.revision === undefined))) {
    ctx.addIssue({ code: 'custom', message: 'timeline.review_images_source: supply proposalId, or slotId and revision' })
  }
  if ((p.mode === 'frames') !== (p.atMs !== undefined)) ctx.addIssue({ code: 'custom', path: ['atMs'], message: 'atMs is required only for frames' })
  if (p.mode !== 'sheet' && p.count !== undefined) ctx.addIssue({ code: 'custom', path: ['count'], message: 'count requires sheet' })
})
const reviewImagesResult = z.strictObject({
  status: z.enum(['ready', 'pending']), retryAfterMs: z.int().nonnegative().optional(),
  images: z.array(z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{24}$/), mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), atMs: z.array(Ms).max(12) })).max(4).optional(),
})
export const timelineReviewImages = { params: reviewImagesParams, result: reviewImagesResult }
