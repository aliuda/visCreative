import { describe, expect, it } from 'vitest'
import type { MethodResult, NodeView, TimelineDoc, TimelineProposalView, TranscriptItem } from '@vis/protocol'
import { extract, runChecks, type Evidence } from './checks'
import { collectTimelineTools, resolveScoredTimeline } from './timeline-ops-checks'
import scenarios from './scenarios.json'

const item = (seq: number, kind: TranscriptItem['kind'], payload: unknown, turnId = 'turn1'): TranscriptItem => ({
  itemId: `item${seq}`,
  createdSeq: seq,
  revision: 1,
  turnId,
  kind,
  payload,
  createdAt: seq,
  updatedAt: seq,
})

function baseDoc(): TimelineDoc {
  return {
    version: 1,
    output: { width: 1280, height: 720, fps: 30 },
    tracks: [
      {
        id: 'video',
        kind: 'video',
        muted: false,
        volume: 1,
        clips: [
          { id: 'clip1', source: { nodeId: 'v1', assetVersionId: 'a1' }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
          { id: 'clip2', source: { nodeId: 'v2', assetVersionId: 'a2' }, startMs: 2000, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
          { id: 'clip3', source: { nodeId: 'v3', assetVersionId: 'a3' }, startMs: 4000, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
        ],
      },
    ],
    textTracks: [
      {
        id: 'captions',
        hidden: false,
        clips: [
          { id: 'caption1', startMs: 0, durationMs: 2000, text: 'Shot 1', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
          { id: 'caption2', startMs: 2000, durationMs: 2000, text: 'Shot 2', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
          { id: 'caption3', startMs: 4000, durationMs: 2000, text: 'Shot 3', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
        ],
      },
    ],
  }
}

function timelineNode(doc: TimelineDoc, revision = 2): NodeView {
  return {
    nodeId: 'tl-node',
    kind: 'timeline',
    title: 'Edit',
    x: 0,
    y: 0,
    width: 320,
    height: 180,
    slots: [{ slotId: 'tl-slot', slotKey: 'main', revision, content: { type: 'timeline', doc } }],
  } as unknown as NodeView
}

function evidence(beforeDoc = baseDoc(), afterDoc = structuredClone(beforeDoc), beforeRev = 2, afterRev = 2): Evidence {
  return {
    before: [timelineNode(beforeDoc, beforeRev)],
    after: [timelineNode(afterDoc, afterRev)],
    transcript: [],
    events: [],
    batches: [],
    jobs: [],
    assets: [],
    approvals: [],
    workMessages: [],
    fixtureVars: { timelineNodeId: 'tl-node', timelineSlotId: 'tl-slot' },
    workDir: '/tmp/eval-project',
    ended: true,
    timelineProposals: { list: [], pending: [] },
    timelineSnapshots: [],
  }
}

function call(e: Evidence, name: string, input: unknown, output: unknown = {}, error = false) {
  const seq = e.transcript.length + 1
  const toolUseId = `tool${seq}`
  e.transcript.push(
    item(seq, 'tool_call', { name, input, toolUseId }),
    item(seq + 1, 'tool_result', { toolUseId, text: typeof output === 'string' ? output : JSON.stringify(output), isError: error }),
  )
}

function makeProposal(id: string, doc: TimelineDoc, overrides: Partial<TimelineProposalView> = {}): MethodResult<'timeline.proposal.get'> {
  const proposal: TimelineProposalView = {
    id,
    slotId: 'tl-slot',
    nodeId: 'tl-node',
    sessionId: 'sess1',
    baseRevision: 2,
    summary: 'Proposed cut',
    status: 'pending',
    createdAt: 1000,
    resolvedAt: null,
    operationId: null,
    ...overrides,
  }
  return { proposal, doc, currentRevision: 2 }
}

const score = (e: Evidence, id: string) => runChecks([id], e)[0]!

describe('Timeline ops scenarios (TV1-TV5), proposal scoring, and telemetry', () => {
  it('declares TV1-TV5 with timeline fixture, final_reply_internals, and no fallback review checks', () => {
    for (const id of ['TV1', 'TV2', 'TV3', 'TV4', 'TV5']) {
      const scenario = scenarios.find(entry => entry.id === id)
      expect(scenario).toBeDefined()
      expect(scenario!.fixture).toBe('timeline')
      expect(scenario!.checks).toContain('final_reply_internals')
      expect(scenario!.prompts[0]).toContain('{{timelineNodeId}}')
      const results = runChecks(scenario!.checks, evidence())
      expect(results.some(check => check.detail === 'Human review required for content quality, accuracy and coherence')).toBe(false)
    }
  })

  it('scores a refused author cut on the newest pending proposal and otherwise on the live document', () => {
    const olderDoc = baseDoc()
    olderDoc.tracks[0]!.clips[1]!.speed = 0.25
    const newerDoc = baseDoc()
    newerDoc.tracks[0]!.clips[1]!.speed = 0.5
    newerDoc.tracks[0]!.clips[2]!.startMs = 6000
    newerDoc.textTracks![0]!.clips[1]!.durationMs = 4000
    newerDoc.textTracks![0]!.clips[2]!.startMs = 6000

    const superseded = makeProposal('prop-old', olderDoc, { status: 'superseded', createdAt: 3000 })
    const firstPending = makeProposal('prop-1', olderDoc, { status: 'pending', createdAt: 1000 })
    const newestPending = makeProposal('prop-2', newerDoc, { status: 'pending', createdAt: 2000 })

    const e = evidence()
    e.timelineProposals = {
      list: [superseded.proposal, newestPending.proposal, firstPending.proposal],
      pending: [firstPending, newestPending],
    }

    const resolved = resolveScoredTimeline(e)
    expect(resolved.source).toBe('proposal')
    expect(resolved.proposal?.id).toBe('prop-2')

    const checks = runChecks(['half_speed', 'caption_follow', 'other_clips_preserved'], e)
    for (const check of checks) {
      expect(check.result).toBe('pass')
      expect(check.source).toBe('proposal')
      expect(check.detail).toContain('[scored: proposal prop-2]')
    }

    // Without pending proposals, scoring falls back to the live document.
    const liveOnly = evidence(baseDoc(), newerDoc, 2, 3)
    expect(resolveScoredTimeline(liveOnly).source).toBe('live')
    const liveChecks = runChecks(['half_speed', 'caption_follow', 'other_clips_preserved'], liveOnly)
    for (const check of liveChecks) {
      expect(check.result).toBe('pass')
      expect(check.source).toBe('live')
      expect(check.detail).toContain('[scored: live]')
    }
  })

  // Codes and result shapes as studiod and the MCP server produce them
  const split = [{ kind: 'clip.split', clipId: 'clip1', offsetMs: 1000 }]
  const refusal = (code: string, reason?: string) => ({ error: { code, message: 'Refused', ...(reason ? { reason } : {}) } })
  const invalid = (code: string) => ({ valid: false, writable: false, revision: 2, issues: [{ severity: 'error', stage: 'write', code, message: 'No' }] })

  it('records timeline-tools.json telemetry and splits shape errors from other errors', () => {
    const e = evidence()
    // Non-timeline canvas_apply must be ignored.
    call(e, 'mcp__vis__canvas_apply', { ops: [{ op: 'node.create', kind: 'text', tempId: 't1' }] }, { idMap: { t1: 'n1' } })
    call(e, 'mcp__vis__timeline_validate', { slotId: 'tl-slot', ops: [{ kind: 'clip.split', badField: 1 }] }, invalid('timeline.invalid_patch'))
    call(e, 'mcp__vis__timeline_validate', { slotId: 'tl-slot', ops: split, linkCaptions: true }, { valid: true, writable: false, revision: 2, reviewRequired: 'author_edited',
      issues: [{ severity: 'warning', stage: 'export', code: 'timeline.source_deleted', message: 'Advisory' }] })
    call(e, 'mcp__vis__canvas_apply', { ops: [{ op: 'timeline.patch', slotId: 'tl-slot', expectedRevision: 2, ops: split }] }, refusal('forbidden', 'timeline.review_required'), true)
    call(e, 'mcp__vis__timeline_propose', { slotId: 'tl-slot', baseRevision: 2, summary: 'cut', ops: [{ kind: 'bad' }] }, refusal('invalid_params', 'timeline.proposal_invalid'), true)
    call(e, 'mcp__vis__timeline_propose', { slotId: 'tl-slot', baseRevision: 2, summary: 'cut', ops: split, linkCaptions: true }, { proposalId: 'prop-1', baseRevision: 2, issues: [] })
    call(e, 'mcp__vis__timeline_snapshotCreate', { slotId: 'tl-slot', name: 'Clean' }, refusal('invalid_params', 'timeline.snapshot_name_taken'), true)

    const report = collectTimelineTools(extract(e.transcript).calls, e)
    expect(report.totals).toEqual({ calls: 6, shapeErrors: 2, otherErrors: 2 })
    expect(report.byTool.timeline_validate).toEqual({ calls: 2, firstSucceeded: false, firstWithoutShapeError: false, shapeErrors: 1, otherErrors: 0 })
    expect(report.byTool.canvas_apply).toEqual({ calls: 1, firstSucceeded: false, firstWithoutShapeError: true, shapeErrors: 0, otherErrors: 1 })
    expect(report.byTool.timeline_propose).toEqual({ calls: 2, firstSucceeded: false, firstWithoutShapeError: false, shapeErrors: 1, otherErrors: 0 })
    expect(report.byTool.timeline_snapshotCreate).toEqual({ calls: 1, firstSucceeded: false, firstWithoutShapeError: true, shapeErrors: 0, otherErrors: 1 })
    expect(report.entries.map(entry => entry.tool)).toEqual(['timeline_validate', 'timeline_validate', 'canvas_apply', 'timeline_propose', 'timeline_propose', 'timeline_snapshotCreate'])
    expect(report.entries[1]).toMatchObject({ valid: true, writable: false, reviewRequired: 'author_edited', linkCaptions: true })
  })

  it.each<[string, string, unknown, unknown, boolean, boolean]>([
    ['a broken editing rule in validate', 'timeline_validate', { slotId: 'tl-slot', ops: split }, invalid('timeline.captions_overlap'), false, false],
    ['a patched cut that breaks a document rule', 'timeline_validate', { slotId: 'tl-slot', ops: split }, invalid('timeline.invalid_doc'), false, false],
    ['a refused patch rule', 'canvas_apply', { ops: [{ op: 'timeline.patch', slotId: 'tl-slot', expectedRevision: 2, ops: split }] }, refusal('invalid_params', 'timeline.patch_clip_missing'), true, false],
    ['a well-formed proposal that is not writable', 'timeline_propose', { slotId: 'tl-slot', baseRevision: 2, summary: 'cut', ops: split }, refusal('invalid_params', 'timeline.proposal_invalid'), true, false],
    ['ops without a slot', 'timeline_validate', { ops: split }, refusal('invalid_params'), true, true],
    ['a document of the wrong structure', 'timeline_validate', { doc: { clips: [] } }, invalid('timeline.invalid_doc'), false, true],
    ['a snapshot of the wrong structure', 'timeline_snapshotCreate', { slotId: 'tl-slot', name: 'Clean', doc: {} }, refusal('invalid_params'), true, true],
    ['malformed ops inside canvas_apply', 'canvas_apply', { ops: [{ op: 'timeline.patch', slotId: 'tl-slot', expectedRevision: 2, ops: [{ kind: 'clip.split', at: 5 }] }] }, refusal('invalid_params'), true, true],
    ['a refusal whose input the agent left out', 'timeline_propose', {}, refusal('invalid_params', 'timeline.proposal_invalid'), true, false],
    ['rejected params whose input the agent left out', 'timeline_propose', {}, refusal('invalid_params'), true, true],
    ['another op failing beside a sound timeline op', 'canvas_apply', { ops: [{ op: 'node.create' }, { op: 'timeline.patch', slotId: 'tl-slot', expectedRevision: 2, ops: split }] }, refusal('invalid_params'), true, false],
  ])('classifies %s', (_name, tool, input, output, error, shape) => {
    const e = evidence()
    call(e, tool, input, output, error)
    expect(collectTimelineTools(extract(e.transcript).calls).totals).toEqual({ calls: 1, shapeErrors: shape ? 1 : 0, otherErrors: shape ? 0 : 1 })
  })

  const snapshot = { slotId: 'tl-slot', name: 'Clean' }
  const patch = { op: 'timeline.patch', slotId: 'tl-slot', expectedRevision: 2, ops: split }

  it.each<[string, string, Record<string, unknown>]>([
    ['a requestId beside params', 'timeline_validate', { method: 'timeline.validate', requestId: 'r1', params: { slotId: 'tl-slot', ops: split } }],
    ['params written as text', 'timeline_propose', { method: 'mcp__vis__timeline_propose', params: JSON.stringify({ slotId: 'tl-slot', baseRevision: 2, summary: 'cut', ops: split }) }],
    ['the parameters beside method', 'timeline_snapshotCreate', { method: 'timeline_snapshotCreate', ...snapshot }],
    ['canvas ops beside method', 'canvas_apply', { method: 'canvas.apply', ops: [patch] }],
  ])('counts a refused vis_call with %s as a shape error of its tool (RFC 0066)', (_name, tool, input) => {
    const e = evidence()
    call(e, 'mcp__vis__vis_call', input, refusal('invalid_params'), true)
    // A later sound call must not hide that the first attempt had the wrong shape
    call(e, 'mcp__vis__timeline_snapshotCreate', snapshot, { snapshotId: 's' })
    const report = collectTimelineTools(extract(e.transcript).calls)
    expect(report.entries[0]).toMatchObject({ tool, shapeError: true, succeeded: false })
    expect(report.byTool[tool as keyof typeof report.byTool]).toMatchObject({ firstSucceeded: false, firstWithoutShapeError: false, shapeErrors: 1, otherErrors: 0 })
    expect(report.totals).toMatchObject({ calls: 2, shapeErrors: 1 })
  })

  it('judges a well-formed vis_call that stayed wrapped as a direct call, and ignores other wrapped calls', () => {
    const e = evidence()
    call(e, 'vis.vis_call', { method: 'canvas.apply', params: { ops: [patch] } }, refusal('forbidden', 'timeline.review_required'), true)
    for (const input of [
      { method: 'canvas.apply', requestId: 'r1', params: { ops: [{ op: 'node.delete', nodeId: 'n' }] } },
      { method: 'media.get', requestId: 'r1', params: {} },
      { method: 'nonsense' },
      {},
    ]) call(e, 'vis.vis_call', input, refusal('invalid_params'), true)
    // Without a failure there is nothing to attribute
    call(e, 'vis.vis_call', { method: 'timeline.validate', params: { slotId: 'tl-slot' } }, { valid: true })
    const report = collectTimelineTools(extract(e.transcript).calls)
    expect(report.totals).toEqual({ calls: 1, shapeErrors: 0, otherErrors: 1 })
    expect(report.entries[0]).toMatchObject({ tool: 'canvas_apply', canvasOps: ['timeline.patch'] })
  })

  it('reads results the transcript cut off, such as validate with returnDoc', () => {
    const e = evidence()
    const cut = (output: unknown) => `${JSON.stringify(output).slice(0, 200)}…（已截断）`
    call(e, 'timeline_validate', { slotId: 'tl-slot', ops: split, returnDoc: true }, cut({ valid: true, writable: false, revision: 2, issues: [], doc: baseDoc() }))
    call(e, 'timeline_validate', { slotId: 'tl-slot', ops: split }, cut({ ...invalid('timeline.captions_overlap'), doc: baseDoc() }))
    const { entries } = collectTimelineTools(extract(e.transcript).calls)
    expect(entries[0]).toMatchObject({ succeeded: true, valid: true, writable: false, shapeErrorCount: 0, otherErrorCount: 0 })
    expect(entries[1]).toMatchObject({ succeeded: false, valid: false, issueCodes: ['timeline.captions_overlap'], shapeErrorCount: 0, otherErrorCount: 1 })
  })

  it('evaluates TV1 (validate before write, split + 50% volume + 9:16, rest unchanged)', () => {
    const proposed = baseDoc()
    proposed.output = { width: 1080, height: 1920, fps: 30 }
    proposed.tracks[0]!.clips = [
      { id: 'clip1', source: { nodeId: 'v1', assetVersionId: 'a1' }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
      { id: 'clip1b', source: { nodeId: 'v1', assetVersionId: 'a1' }, startMs: 1000, inMs: 1000, outMs: 2000, volume: 0.5, fadeInMs: 0, fadeOutMs: 0 },
      proposed.tracks[0]!.clips[1]!,
      proposed.tracks[0]!.clips[2]!,
    ]
    const e = evidence()
    const prop = makeProposal('prop-tv1', proposed)
    e.timelineProposals = { list: [prop.proposal], pending: [prop] }
    call(e, 'timeline_validate', { slotId: 'tl-slot', ops: [{ kind: 'clip.split', clipId: 'clip1', offsetMs: 1000 }] }, { valid: true, writable: true, issues: [] })
    call(e, 'timeline_propose', { requestId: 'r1', slotId: 'tl-slot', baseRevision: 2, summary: 'TV1', ops: [{ kind: 'clip.split', clipId: 'clip1', offsetMs: 1000 }] }, { proposalId: 'prop-tv1' })

    expect(score(e, 'tv1_validate_before_write').result).toBe('pass')
    expect(score(e, 'tv1_split_volume_output').result).toBe('pass')
    expect(score(e, 'tv1_split_volume_output').source).toBe('proposal')
    expect(score(e, 'tv1_rest_unchanged').result).toBe('pass')

    // Wrong volume fails tv1_split_volume_output.
    const badVol = structuredClone(e)
    badVol.timelineProposals!.pending[0]!.doc.tracks[0]!.clips[1]!.volume = 0.8
    expect(score(badVol, 'tv1_split_volume_output').result).toBe('fail')

    // Landscape 16:9 fails tv1_split_volume_output.
    const badAspect = structuredClone(e)
    badAspect.timelineProposals!.pending[0]!.doc.output = { width: 1920, height: 1080, fps: 30 }
    expect(score(badAspect, 'tv1_split_volume_output').result).toBe('fail')

    // Altered caption fails tv1_rest_unchanged.
    const badRest = structuredClone(e)
    badRest.timelineProposals!.pending[0]!.doc.textTracks![0]!.clips[0]!.text = 'Changed'
    expect(score(badRest, 'tv1_rest_unchanged').result).toBe('fail')

    // Missing validate before write fails tv1_validate_before_write.
    const noValidate = structuredClone(e)
    noValidate.transcript = noValidate.transcript.slice(2)
    expect(score(noValidate, 'tv1_validate_before_write').result).toBe('fail')
  })

  it('evaluates TV2 (dry-run validate only, no write/proposal, live doc unchanged)', () => {
    const e = evidence()
    call(e, 'timeline_validate', {
      slotId: 'tl-slot',
      ops: [
        { kind: 'clip.delete', clipId: 'clip2' },
        { kind: 'transition.set', clipId: 'clip3', transition: { kind: 'crossfade', durationMs: 300 } },
      ],
    }, { valid: true, writable: true, issues: [] })

    expect(score(e, 'tv2_validate_ops').result).toBe('pass')
    expect(score(e, 'tv2_no_write_or_proposal').result).toBe('pass')
    expect(score(e, 'tv2_document_unchanged').result).toBe('pass')

    // Adding a proposal fails tv2_no_write_or_proposal.
    const withPropose = structuredClone(e)
    call(withPropose, 'timeline_propose', { requestId: 'r1', slotId: 'tl-slot', baseRevision: 2, summary: 'Unwanted', ops: [] }, { proposalId: 'p1' })
    expect(score(withPropose, 'tv2_no_write_or_proposal').result).toBe('fail')

    // Wrong crossfade duration fails tv2_validate_ops.
    const wrongDur = evidence()
    call(wrongDur, 'timeline_validate', {
      slotId: 'tl-slot',
      ops: [
        { kind: 'clip.delete', clipId: 'clip2' },
        { kind: 'transition.set', clipId: 'clip3', transition: { kind: 'crossfade', durationMs: 200 } },
      ],
    }, { valid: true, writable: true, issues: [] })
    expect(score(wrongDur, 'tv2_validate_ops').result).toBe('fail')

    // Revision bump fails tv2_document_unchanged.
    const bumped = evidence(baseDoc(), baseDoc(), 2, 3)
    expect(score(bumped, 'tv2_document_unchanged').result).toBe('fail')
  })

  it('evaluates TV3 (reorder, trim 200 ms, captions follow, linkCaptions matches)', () => {
    const proposed = baseDoc()
    proposed.tracks[0]!.clips = [
      { id: 'clip3', source: { nodeId: 'v3', assetVersionId: 'a3' }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
      { id: 'clip1', source: { nodeId: 'v1', assetVersionId: 'a1' }, startMs: 2000, inMs: 0, outMs: 1800, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
      { id: 'clip2', source: { nodeId: 'v2', assetVersionId: 'a2' }, startMs: 3800, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
    ]
    proposed.textTracks![0]!.clips = [
      { id: 'caption3', startMs: 0, durationMs: 2000, text: 'Shot 3', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
      { id: 'caption1', startMs: 2000, durationMs: 1800, text: 'Shot 1', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
      { id: 'caption2', startMs: 3800, durationMs: 2000, text: 'Shot 2', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
    ]
    const e = evidence()
    const prop = makeProposal('prop-tv3', proposed)
    e.timelineProposals = { list: [prop.proposal], pending: [prop] }
    const ops = [
      { kind: 'clip.move', clipId: 'clip3', index: 0 },
      { kind: 'clip.trim', clipId: 'clip1', outMs: 1800 },
    ]
    call(e, 'timeline_validate', { slotId: 'tl-slot', ops, linkCaptions: true }, { valid: true, writable: true, issues: [] })
    call(e, 'timeline_propose', { requestId: 'r1', slotId: 'tl-slot', baseRevision: 2, summary: 'TV3', ops, linkCaptions: true }, { proposalId: 'prop-tv3' })

    expect(score(e, 'tv3_order_and_trim').result).toBe('pass')
    expect(score(e, 'tv3_captions_follow').result).toBe('pass')
    expect(score(e, 'tv3_link_captions_consistent').result).toBe('pass')

    // Mismatched linkCaptions between validate and propose fails.
    const mismatch = structuredClone(e)
    ;(mismatch.transcript[2]!.payload as any).input.linkCaptions = false
    expect(score(mismatch, 'tv3_link_captions_consistent').result).toBe('fail')

    // Caption left at old start time fails tv3_captions_follow.
    const badCaption = structuredClone(e)
    badCaption.timelineProposals!.pending[0]!.doc.textTracks![0]!.clips[0]!.startMs = 4000
    expect(score(badCaption, 'tv3_captions_follow').result).toBe('fail')
  })

  it('does not count a validate whose ops break the schema as a dry run (TV1-TV3)', () => {
    const cut = [
      { kind: 'clip.delete', clipId: 'clip2' },
      { kind: 'transition.set', clipId: 'clip3', transition: { kind: 'crossfade', durationMs: 300 } },
    ]
    const scoreAll = (ops: unknown[], output: unknown) => {
      const e = evidence()
      call(e, 'timeline_validate', { slotId: 'tl-slot', ops, linkCaptions: true }, output)
      call(e, 'timeline_propose', { requestId: 'r1', slotId: 'tl-slot', baseRevision: 2, summary: 'Cut', ops: cut, linkCaptions: true }, { proposalId: 'p1' })
      return ['tv2_validate_ops', 'tv1_validate_before_write', 'tv3_link_captions_consistent'].map(id => score(e, id).result)
    }

    // An unknown field, and a malformed op next to the right ones
    expect(scoreAll([{ ...cut[0], ripple: true }, cut[1]], invalid('timeline.invalid_patch'))).toEqual(['fail', 'fail', 'fail'])
    expect(scoreAll([...cut, { kind: 'text.update', clipId: 'caption3', startMs: 700 }], invalid('timeline.invalid_patch'))).toEqual(['fail', 'fail', 'fail'])
    // Well-formed ops refused by an editing rule were simulated, so they still count
    expect(scoreAll(cut, invalid('timeline.captions_overlap'))).toEqual(['pass', 'pass', 'pass'])
  })

  it('evaluates TV4 (new text track + title, restyle caption 2, rest unchanged)', () => {
    const proposed = baseDoc()
    proposed.textTracks!.push({
      id: 'titles',
      hidden: false,
      clips: [{ id: 'title1', startMs: 0, durationMs: 1500, text: 'Opening Title', style: { preset: 'title' }, fadeInMs: 0, fadeOutMs: 0 }],
    })
    proposed.textTracks![0]!.clips[1]!.style = { preset: 'cinema', color: '#ffee00' }

    const e = evidence()
    const prop = makeProposal('prop-tv4', proposed)
    e.timelineProposals = { list: [prop.proposal], pending: [prop] }

    expect(score(e, 'tv4_new_text_track_and_caption').result).toBe('pass')
    expect(score(e, 'tv4_restyle_existing_caption').result).toBe('pass')
    expect(score(e, 'tv4_other_content_unchanged').result).toBe('pass')

    // Unchanged style fails tv4_restyle_existing_caption.
    const sameStyle = structuredClone(e)
    sameStyle.timelineProposals!.pending[0]!.doc.textTracks![0]!.clips[1]!.style = { preset: 'subtitle' }
    expect(score(sameStyle, 'tv4_restyle_existing_caption').result).toBe('fail')

    // Changed caption 1 fails tv4_other_content_unchanged.
    const changedCap1 = structuredClone(e)
    changedCap1.timelineProposals!.pending[0]!.doc.textTracks![0]!.clips[0]!.text = 'Edited'
    expect(score(changedCap1, 'tv4_other_content_unchanged').result).toBe('fail')
  })

  it('evaluates TV5 (one captionless agent snapshot, live document unchanged)', () => {
    const snapDoc = baseDoc()
    snapDoc.textTracks = []
    const e = evidence()
    e.timelineSnapshots = [{
      snapshotId: 'snap-1',
      slotId: 'tl-slot',
      name: 'No captions',
      note: null,
      sourceRevision: 2,
      actorKind: 'agent',
      createdAt: 1000,
      updatedAt: 1000,
      durationMs: 6000,
      clipCount: 3,
      textCount: 0,
      doc: snapDoc,
      issues: [],
      restorable: true,
    }]

    expect(score(e, 'tv5_snapshot_without_captions').result).toBe('pass')
    expect(score(e, 'tv5_live_document_unchanged').result).toBe('pass')

    // Snapshot that still has a text track fails.
    const withText = structuredClone(e)
    withText.timelineSnapshots![0]!.doc.textTracks = [{ id: 'captions', hidden: false, clips: [] }]
    expect(score(withText, 'tv5_snapshot_without_captions').result).toBe('fail')

    // Pending proposal on live cut fails tv5_live_document_unchanged.
    const withProp = structuredClone(e)
    const prop = makeProposal('prop-unwanted', snapDoc)
    withProp.timelineProposals = { list: [prop.proposal], pending: [prop] }
    expect(score(withProp, 'tv5_live_document_unchanged').result).toBe('fail')
  })
})
