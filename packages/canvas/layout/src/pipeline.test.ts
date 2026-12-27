import { expect, it } from 'vitest'
import { EMPTY_PREVIZ, EMPTY_SCRIPT, emptyPrevizPanel, PipelinePlan, type NodeView, type OrganizeFacts, type Shot, type SlotContent } from '@vis/protocol'
import { computeOrganizeReviewToken, organizePlanDigest, planOrganize, planPipelineOrganize } from './index'

const empty: OrganizeFacts = { version: 1, entities: [] }
const node = (nodeId: string, kind: NodeView['kind'], fields: Partial<NodeView> = {}): NodeView => ({
  nodeId, kind, x: 0, y: 0, w: 320, h: 320, z: 0, frameId: null, layoutRevision: 1, slots: [], ...fields,
})
function slots(content: SlotContent): NodeView['slots'] {
  return [{ slotId: 's', slotKey: 'main', revision: 1, contentType: content.type === 'asset' || content.type === 'empty' ? 'image' : content.type, content }]
}
const shot = (id: string): Shot => ({ id, rev: 1, transition: 'cut', description: id, characterIds: [], propIds: [] })
const script = (id: string, shots: Shot[] = []) => node(id, 'script', { slots: slots({ type: 'script', doc: { ...EMPTY_SCRIPT, shots } }) })
function cut(id: string, ...ids: string[]) {
  return node(id, 'timeline', { inputs: [...new Set(ids)], slots: slots({ type: 'timeline', doc: { version: 1, tracks: [
    { id: 'v', kind: 'video', muted: false, volume: 1, clips: ids.map((nodeId, i) => ({
      id: 'clip' + i, source: { nodeId, assetVersionId: 'v' }, startMs: i * 1000, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0,
    })) },
  ] } }) })
}
const setting = (entityId: string, rank: number, ...coverNodeIds: string[]): OrganizeFacts['entities'][number] => ({
  entityId, rank, kind: 'character', name: entityId, createdAt: 0, coverNodeIds, refNodeIds: [], members: [], sameAssetNodeIds: [], sceneViewStillMatches: [],
})
const zone = (plan: PipelinePlan, key: string) => plan.zones.find(z => z.key === key)!
function verify(nodes: NodeView[], facts = empty) {
  const plan = planPipelineOrganize({ nodes, facts })
  expect(PipelinePlan.parse(plan)).toEqual(plan)
  const reversed = [...nodes].reverse()
  const again = planPipelineOrganize({ nodes: reversed, facts })
  expect(again).toEqual(plan)
  expect(organizePlanDigest(again)).toBe(organizePlanDigest(plan))
  expect(computeOrganizeReviewToken(reversed, facts, again)).toBe(computeOrganizeReviewToken(nodes, facts, plan))
  const ids = plan.zones.flatMap(z => z.nodeIds)
  expect([...ids, ...plan.untouched].sort()).toEqual(nodes.map(n => n.nodeId).sort())
  const positions = new Map(plan.ops.map(op => [op.nodeId, op]))
  const post = nodes.map(n => ({ ...n, ...positions.get(n.nodeId) }))
  const next = planPipelineOrganize({ nodes: post, facts })
  expect(next.ops).toEqual([])
  expect(next.zones).toEqual(plan.zones)
  return { plan, at: (id: string) => post.find(n => n.nodeId === id)! }
}

it('walks the same sketch from raw links to partial settings to cast rows with a turnaround and voice', () => {
  const nodes = [
    ...['a', 'b', 'c'].map(id => node(id, 'text')), node('summary', 'text', { inputs: ['a', 'b', 'c'] }),
    { ...script('desk'), inputs: ['summary', 'portrait1', 'portrait2'] },
    node('portrait1', 'image'), node('portrait2', 'image', { inputs: ['turn'] }), node('turn', 'image', { title: 'Lead turnaround' }),
    node('v1', 'video', { inputs: ['turn'] }), node('v2', 'video', { inputs: ['turn'] }), node('v3', 'video', { inputs: ['v1'] }),
  ]
  const { plan, at } = verify(nodes)
  expect(plan.unclassifiedMediaNodeIds).toEqual(['portrait1', 'portrait2', 'turn'])
  expect(zone(plan, 'docs').rows.map(r => r.nodeIds)).toEqual([['a', 'b', 'c'], ['summary']])
  expect(at('a').x).toBeLessThan(at('summary').x)
  expect(at('summary').x).toBeLessThan(at('desk').x)
  expect(zone(plan, 'videos').rows.map(r => r.nodeIds)).toEqual([['v1', 'v3'], ['v2']])
  expect(at('v3').x).toBeGreaterThan(at('v1').x)
  expect(at('v3').y).toBe(at('v1').y)
  const lead = setting('lead', 0, 'portrait1')
  const facts: OrganizeFacts = { version: 1, entities: [lead, setting('second', 1, 'portrait2')] }
  expect(verify(nodes, facts).plan.unclassifiedMediaNodeIds).toEqual(['turn'])
  lead.members.push({ nodeId: 'turn', role: 'image' }, { nodeId: 'voice', role: 'voice' })
  const full = verify([...nodes, node('voice', 'audio')], facts)
  expect(full.plan.unclassifiedMediaNodeIds).toEqual([])
  expect(zone(full.plan, 'characters').rows.map(r => r.nodeIds)).toEqual([['portrait1', 'turn', 'voice'], ['portrait2']])
  expect(full.at('turn').x).toBeGreaterThan(full.at('portrait1').x)
  expect(full.at('voice').x).toBe(full.at('turn').x)
  expect(full.at('voice').y).toBeGreaterThan(full.at('turn').y)
})

it('places 115 mixed cards once across fixed frames, wrapped documents, scripts, subjects, shots and cuts', () => {
  const nodes = [
    node('frame', 'frame', { x: 1000, w: 1400, h: 1200 }), node('inside', 'frame', { frameId: 'frame', x: 1100, y: 100, w: 900, h: 800 }),
    { ...script('s0', [shot('zero')]), frameId: 'inside', x: 1200, y: 180 },
    node('note', 'text', { purpose: 'working', x: 980, y: 1360 }),
    script('s1', [shot('two'), shot('one')]), node('board', 'previz'), node('scene', 'scene'),
    cut('t', 'take0', 'free1', 'free2'), node('render', 'video', { exportOf: { timelineNodeId: 't', timelineRevision: 1 } }),
    ...Array.from({ length: 15 }, (_, i) => node('doc' + i, 'text', { inputs: ['source' + i] })),
    ...Array.from({ length: 15 }, (_, i) => node('source' + i, 'text', { y: 550 - i * 50 })),
    ...Array.from({ length: 18 }, (_, i) => node('take' + i, 'video', { shot: { scriptNodeId: 's1', shotId: i < 6 ? 'two' : 'one', role: 'video' } })),
    ...Array.from({ length: 20 }, (_, i) => node('free' + i, 'video', { inputs: i ? ['free' + (i - 1)] : ['s0'] })),
    ...Array.from({ length: 30 }, (_, i) => node('art' + i, 'image', { inputs: ['s1'], h: i === 1 ? 1560 : 240 })),
    ...Array.from({ length: 8 }, (_, i) => node('audio' + i, 'audio')),
  ]
  expect(nodes).toHaveLength(115)
  const lead = setting('lead', 0, 'art0')
  lead.members = [{ nodeId: 'audio0', role: 'voice' }, { nodeId: 'art1', role: 'image' }]
  const facts: OrganizeFacts = { version: 1, entities: [lead, { ...setting('prop', 1, 'art2'), kind: 'prop' }] }
  const { plan, at } = verify(nodes, facts)
  expect(plan.pinnedFrames).toHaveLength(2)
  expect(plan.untouched).toEqual(['frame', 'inside', 'note', 's0'])
  expect(plan.zones.map(z => z.key)).toEqual(['unlinked', 'docs', 'script', 'characters', 'props_scenes', 'other_assets', 'videos'])
  expect(plan.bounds?.x).toBe(1000)
  expect(at('audio0').x).toBeGreaterThan(at('art1').x)
  expect(at('take4').y).toBeGreaterThan(at('take0').y)
  expect(planOrganize({ mode: 'pipeline', nodes, facts, titles: { uncategorized: 'Other', untitledScript: 'Script' }, removeEmptyFrames: false })).toEqual(plan)
})

it('preserves panel votes, weak links, provenance, broken endpoints and nonrecursive subject evidence', () => {
  const lead = setting('lead', 0, 'seed', 'shared')
  const prop = { ...setting('prop', 1, 'prop', 'shared'), kind: 'prop' as const }
  const panels = ['a', 'b', 'b'].map((scriptNodeId, i) => ({ ...emptyPrevizPanel(String(i)),
    shot: { scriptNodeId, shotId: 's' }, sketch: 'sketch' }))
  const nodes = [
    script('a', [shot('s')]), script('b', [shot('s')]), node('board', 'previz', { slots: slots({ type: 'previz', doc: { ...EMPTY_PREVIZ, panels } }) }),
    node('weak', 'image', { slots: slots({ type: 'asset', assetVersionId: 'sketch', mime: 'image/png' }) }),
    node('seed', 'image'), node('prop', 'image'), node('shared', 'image'), node('block', 'video', { inputs: ['board'] }),
    node('broken', 'image', { inputs: ['missing'] }), node('child', 'image', { slots: [{ ...slots({ type: 'empty' })[0]!, source: { jobId: 'job', inputNodeIds: ['seed'] } }] }),
    node('grandchild', 'image', { inputs: ['child'] }), node('ambiguous', 'audio', { inputs: ['seed', 'prop'] }),
    node('chapter', 'text', { source: { workId: 'work', chapterId: 'chapter', revision: 1 } }),
    node('cat', 'image', { category: 'image' }), node('person', 'image', { category: '\u4eba\u7269' }),
    node('plain', 'audio'), node('note', 'text', { category: 'other' }),
  ]
  const { plan } = verify(nodes, { version: 1, entities: [lead, prop] })
  expect(plan.brokenRefs).toBe(1)
  expect(plan.inferredNodeIds).toEqual(['child'])
  expect(plan.unclassifiedMediaNodeIds).toEqual(['ambiguous', 'broken', 'grandchild', 'weak'])
  expect(zone(plan, 'script').rows[1]?.nodeIds).toEqual(['b', 'board', 'block'])
  expect(zone(plan, 'other_assets').rows.slice(0, 2)).toEqual([{ key: 'shared', nodeIds: ['shared'] }, { key: 'cat:image', nodeIds: ['cat'] }])
  expect(zone(plan, 'characters').nodeIds).toContain('person')
  expect(zone(plan, 'unlinked').nodeIds).toEqual(['plain'])
  expect(zone(plan, 'docs').nodeIds).toEqual(['chapter', 'note'])
})

it('orders keyframes and takes before cuts, then residual forks, merges, cycles and singles', () => {
  const output = (id: string, role: 'first' | 'last' | 'video', shotId = 'two') =>
    node(id, role === 'video' ? 'video' : 'image', { shot: { scriptNodeId: 'script', shotId, role } })
  const exportOf = { timelineNodeId: 'b', timelineRevision: 5 }
  const { plan, at } = verify([
    script('script', [shot('two'), shot('one')]), output('first', 'first'), output('last', 'last'),
    { ...output('take', 'video'), exportOf }, output('other', 'video', 'one'), output('unknown', 'video', 'deleted'),
    node('lost', 'video', { shot: { scriptNodeId: 'missing', shotId: 'two', role: 'video' } }),
    cut('b', 'take', 'used'), cut('a', 'used', 'early', 'used', 'take', 'whole', 'audio'),
    node('used', 'video'), node('early', 'video'), node('audio', 'audio'), node('whole', 'video', { exportOf }),
    node('excerpt', 'video', { exportOf: { ...exportOf, range: { startMs: 2, endMs: 3 } } }),
    node('root', 'video'), node('left', 'video', { inputs: ['root'] }), node('right', 'video', { inputs: ['root'] }),
    node('merge', 'video', { inputs: ['left', 'right', 'cycle'] }), node('cycle', 'video', { inputs: ['merge'] }),
    node('single', 'video', { inputs: ['first'] }),
  ])
  expect(zone(plan, 'videos').rows.map(row => row.nodeIds)).toEqual([
    ['first', 'last', 'take'], ['other'], ['unknown'], ['lost'], ['a', 'used', 'early', 'audio'], ['b', 'whole', 'excerpt'],
    ['root', 'left', 'right', 'cycle', 'merge'], ['single'],
  ])
  expect(plan.brokenRefs).toBe(2)
  expect(at('left').x).toBe(at('right').x)
  expect(at('left').x).toBeLessThan(at('merge').x)
})

it('pins malformed and stale members, ignores distant anchors and scans downward without drift', () => {
  const { plan } = verify([
    node('far', 'frame', { x: -50000 }), node('a', 'frame', { x: 600, frameId: 'b' }), node('b', 'frame', { x: 800, frameId: 'a' }),
    node('stale', 'image', { x: 650 }), node('work', 'text', { purpose: 'working' }),
    node('item', 'text', { x: 0.2, y: 0.4, inputs: ['far'] }), node('linked', 'image', { inputs: ['item'] }),
  ])
  expect(plan.bounds?.x).toBe(0)
  expect(plan.bounds?.y).toBeGreaterThanOrEqual(400)
  expect(plan.untouched).toEqual(['a', 'b', 'far', 'stale', 'work'])
  expect(verify([node('f', 'frame'), node('child', 'image', { frameId: 'f' })]).plan.bounds).toBeNull()
  expect(() => planPipelineOrganize({ nodes: [], facts: { ...empty, truncated: true } })).toThrow(/complete/)
})

it('distinguishes projected pointers from legacy assets and keeps exact scene matches in the setting row', () => {
  const asset = { id: 'hero', rev: 1, name: 'Portrait', kind: 'character' as const, description: '', imageNodeId: 'changed' }
  const scene = { ...setting('set', 1, 'cover'), kind: 'scene' as const,
    sceneViewStillMatches: [{ sceneNodeId: 'scene', viewId: 'v', assetVersionId: 'still' }] }
  const { plan } = verify([
    node('current', 'script', { slots: slots({ type: 'script', doc: { ...EMPTY_SCRIPT, castIds: ['hero'], assets: [asset] } }) }),
    node('legacy', 'script', { slots: slots({ type: 'script', doc: { version: 1, rev: 1, shots: [], assets: [{ ...asset, imageNodeId: 'legacy-card' }] } }) }),
    node('changed', 'image'), node('legacy-card', 'image'), node('true-cover', 'image'), node('scene', 'scene'), node('cover', 'image'),
  ], { version: 1, entities: [setting('hero', 0, 'true-cover'), scene] })
  expect(plan.unclassifiedMediaNodeIds).toEqual(['changed'])
  expect(zone(plan, 'characters').rows.map(r => r.nodeIds)).toEqual([['true-cover'], ['legacy-card']])
  expect(zone(plan, 'props_scenes').rows).toEqual([{ key: 'entity:set', nodeIds: ['cover', 'scene'] }])
})

it('deduplicates mirrored edges for affinity and clears protruding descendants', () => {
  const { plan } = verify([
    node('left', 'frame', { x: 800, w: 600, h: 500 }), node('right', 'frame', { x: 1800, w: 700, h: 500 }),
    node('left-card', 'image', { x: 900, frameId: 'left' }),
    node('right-card', 'image', { x: 2000, y: 450, frameId: 'right' }),
    node('output', 'video', { inputs: ['left-card', 'right-card'], slots: [
      { ...slots({ type: 'empty' })[0]!, source: { jobId: 'job', inputNodeIds: ['left-card'] } },
    ] }),
  ])
  expect(plan.bounds).toMatchObject({ x: 1800, y: 930 })
})

it('condenses deep text cycles without recursive traversal and keeps external-script sources upstream', () => {
  const texts = Array.from({ length: 3500 }, (_, i) => node('n' + i, 'text', { inputs: ['n' + ((i + 3499) % 3500)] }))
  const plan = planPipelineOrganize({ nodes: [...texts, node('sink', 'text', { inputs: ['n0'] }),
    script('s', [{ ...shot('q'), source: { nodeId: 'n0', quote: 'Source' } }])], facts: empty })
  expect(zone(plan, 'docs').rows.map(r => r.nodeIds.length)).toEqual([3500, 1])
  expect(plan.tooLarge?.limit).toBe(1000)
})
