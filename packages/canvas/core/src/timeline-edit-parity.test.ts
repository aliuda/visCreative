import { describe, expect, it } from 'vitest'
import {
  editTimeline, timelineEditDocs, timelineEditVectors, vectorBounds, vectorIds,
  type TimelineEditVector,
} from '@vis/protocol'
import { patchTimelineDoc, type PatchContext } from './timeline-patch'

const parityVectors = timelineEditVectors.filter(
  (vector): vector is TimelineEditVector & { patch: NonNullable<TimelineEditVector['patch']> } => vector.patch !== undefined,
)

function makePatchContext(): PatchContext {
  const nextId = vectorIds()
  return {
    resolveSource(source) {
      const assetVersionId = source.assetVersionId ?? `v_${source.nodeId}`
      const bounds = vectorBounds({ nodeId: source.nodeId, assetVersionId })
      return { assetVersionId, kind: bounds.kind, durationMs: bounds.durationMs ?? null }
    },
    sourceOf(assetVersionId) {
      const bounds = vectorBounds({ nodeId: '', assetVersionId })
      return { assetVersionId, kind: bounds.kind, durationMs: bounds.durationMs ?? null }
    },
    newId: nextId,
  }
}

describe('RFC 0058 2.1 editTimeline vs patchTimelineDoc parity', () => {
  it('covers all 6 Agent patch parity entries in timeline-edit-vectors', () => {
    expect(parityVectors).toHaveLength(6)
  })

  it.each(parityVectors)('$name', ({ doc: docKey, edit, linkCaptions = true, patch }) => {
    const input = timelineEditDocs[docKey]
    const editResult = editTimeline(input, edit, { boundsOf: vectorBounds, newId: vectorIds(), linkCaptions })
    expect(editResult.ok).toBe(true)
    if (!editResult.ok) return

    const patched = patchTimelineDoc(input, patch.ops, makePatchContext(), { linkCaptions: patch.linkCaptions })
    expect(patched.doc).toEqual(editResult.doc)
  })
})
