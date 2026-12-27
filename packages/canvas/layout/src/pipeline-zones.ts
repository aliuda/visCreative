import type { NodeView } from '@vis/protocol'
import { bucket, byId, compare, compareUse, shotCategory, type Association, type PipelineGraph } from './pipeline-graph'
import { documentLayers, videoChains } from './pipeline-order'
import { across, card, down, grid, label, wrapped, type Block, type Zone } from './pipeline-pack'
import { readingOrder } from './reading-order'

type Band = 'characters' | 'props_scenes' | 'other_assets'
const bandOf = { character: 'characters', scene: 'props_scenes', prop: 'props_scenes', style: 'other_assets' } as const
type Row = { node: NodeView, order: number, index: number }
type SubjectRow = { key: string, rank: number, band: Band, items: Row[] }
type Cut = { timeline?: NodeView, exports: NodeView[], media: NodeView[], audio: NodeView[] }
type Desk = { script?: NodeView, boards: Map<string, NodeView[]> }

function exportOrder(a: NodeView, b: NodeView) {
  const x = a.exportOf!
  const y = b.exportOf!
  return x.timelineRevision - y.timelineRevision || Number(!!x.range) - Number(!!y.range)
    || (x.range?.startMs ?? 0) - (y.range?.startMs ?? 0) || (x.range?.endMs ?? 0) - (y.range?.endMs ?? 0) || byId(a, b)
}

function subjectRow({ key, items }: SubjectRow) {
  const [lead, ...rest] = items.sort((a, b) => a.order - b.order || a.index - b.index || byId(a.node, b.node))
  const cover = card(lead!.node)
  return label(key, across([cover, wrapped(rest.map(item => card(item.node)), Math.max(960, cover.h))]))
}

function shotRow(key: string, nodes: NodeView[], height: number) {
  const keys = nodes.filter(n => n.kind === 'image')
  keys.sort((a, b) => Number(a.shot?.role === 'last') - Number(b.shot?.role === 'last') || byId(a, b))
  return label(key, across([...keys.map(card), grid(nodes.filter(n => n.kind === 'video'), height, 4)]))
}

/** Assign before packing so a take in several cuts with several owners still has just one destination. */
export function pipelineZones(loose: NodeView[], graph: PipelineGraph) {
  const height = Math.max(2400, ...loose.map(n => n.h))
  const unlinked = new Map<string, NodeView[]>()
  const documents: NodeView[] = []
  const notes: NodeView[] = []
  const desks = new Map<string, Desk>()
  const subjects = new Map<string, SubjectRow>()
  const scenes: NodeView[] = []
  const shared = new Map<Band, NodeView[]>()
  const categories = new Map<string, NodeView[]>()
  const unclassified: NodeView[] = []
  const inferred: string[] = []
  const shots = new Map<string, Map<string, NodeView[]>>()
  const unmatched: NodeView[] = []
  const cuts = new Map<string, Cut>()
  const residual: NodeView[] = []
  const firstClip = new Map([...graph.clips].map(([id, uses]) => [id, uses.sort(compareUse)[0]!]))

  function desk(script: string) {
    const group = desks.get(script) ?? { boards: new Map<string, NodeView[]>() }
    desks.set(script, group)
    return group
  }
  function cut(timeline: string): Cut {
    const group = cuts.get(timeline) ?? { exports: [], media: [], audio: [] }
    cuts.set(timeline, group)
    return group
  }
  function asset(node: NodeView, owners: Association[]) {
    if (owners.length > 1) {
      const bands = new Set(owners.map(owner => bandOf[owner.subject.kind]))
      bucket(shared, bands.size === 1 ? bandOf[owners[0]!.subject.kind] : 'other_assets', node)
      return
    }
    const { subject, order, index } = owners[0]!
    const { key, rank, kind } = subject
    const row = subjects.get(key) ?? { key, rank, band: bandOf[kind], items: [] }
    row.items.push({ node, order, index })
    subjects.set(key, row)
  }
  function assign(node: NodeView) {
    const { nodeId: id, kind, shot, category, exportOf } = node
    const owners = [...graph.seeds.get(id)?.values() ?? []]
    if (kind === 'script') {
      desk(id).script = node
      return
    }
    if (kind === 'timeline') {
      cut(id).timeline = node
      return
    }
    if (kind === 'scene') return owners.length ? asset(node, owners) : scenes.push(node)
    if (kind === 'previz') return bucket(desk(graph.boardOwner.get(id) ?? '').boards, id, node)
    if (!graph.linked(id)) return bucket(unlinked, kind, node)
    if (kind === 'text') {
      const labeled = category && !node.source && !graph.inputs.has(id) && !graph.consumers.has(id) && !graph.scriptLinks.has(id)
      return (labeled ? notes : documents).push(node)
    }
    if (shot && (kind === 'image' && (shot.role === 'first' || shot.role === 'last') || kind === 'video' && shot.role === 'video')) {
      if (!graph.scripts.has(shot.scriptNodeId)) return unmatched.push(node)
      const rows = shots.get(shot.scriptNodeId) ?? new Map<string, NodeView[]>()
      bucket(rows, shot.shotId, node)
      shots.set(shot.scriptNodeId, rows)
      return
    }
    if (kind === 'audio' && owners.some(o => o.order === 4)) return asset(node, owners)
    if (kind === 'video' || kind === 'audio') {
      if (exportOf) {
        const timeline = exportOf.timelineNodeId
        return cut(graph.byNode.get(timeline)?.kind === 'timeline' ? timeline : '').exports.push(node)
      }
      const clip = firstClip.get(id)
      if (clip) return (kind === 'audio' ? cut(clip.timeline).audio : cut(clip.timeline).media).push(node)
    }
    if (kind === 'image' || kind === 'video') {
      const board = graph.boardFor(node)
      if (board || shot?.role === 'previz') {
        const script = board ? graph.boardOwner.get(board) : shot?.scriptNodeId
        return bucket(desk(script && graph.scripts.has(script) ? script : '').boards, board ?? '', node)
      }
    }
    if (owners.length) return asset(node, owners)
    if (kind === 'video') return residual.push(node)
    if (kind === 'image' && category === shotCategory) return unmatched.push(node)
    const subject = graph.infer(id)
    if (subject) {
      inferred.push(id)
      return asset(node, [{ subject, order: 6, index: 0 }])
    }
    if (category != null) return bucket(categories, category, node)
    unclassified.push(node)
  }
  loose.forEach(assign)

  const zones: { key: Zone['key'], block: Block }[] = []
  function zone(key: Zone['key'], block: Block) {
    if (block.cards.length) zones.push({ key, block })
  }
  const isolated = ['text', 'image', 'video', 'audio'].flatMap(kind => readingOrder(unlinked.get(kind) ?? []))
  zone('unlinked', label('unlinked', grid(isolated, height)))
  const layers = documentLayers(documents, graph)
  zone('docs', across([...layers.map((nodes, i) => label('layer:' + i, grid(nodes, height))),
    label('notes', grid(readingOrder(notes), height))]))

  const anchorOrder = (a: string, b: string) => Number(!a) - Number(!b) || compare(a, b)
  zone('script', wrapped([...desks.keys()].sort(anchorOrder).map(id => {
    const { script, boards } = desks.get(id)!
    const stacks = [...boards.keys()].sort(anchorOrder).map(board => {
      const items = boards.get(board)!
      items.sort((a, b) => Number(b.kind === 'previz') - Number(a.kind === 'previz') || byId(a, b))
      return wrapped(items.map(card), height)
    })
    return label('desk:' + id, across([...(script ? [card(script)] : []), ...stacks]))
  }), height))

  const rows = [...subjects.values()].sort((a, b) => a.rank - b.rank || compare(a.key, b.key))
  for (const band of ['characters', 'props_scenes', 'other_assets'] as const) {
    const blocks = rows.filter(row => row.band === band).map(subjectRow)
    if (band === 'props_scenes') blocks.push(label('scenes', grid(scenes, height)))
    blocks.push(label('shared', grid(shared.get(band) ?? [], height)))
    if (band === 'other_assets') {
      for (const category of [...categories.keys()].sort(compare)) blocks.push(label('cat:' + category, grid(categories.get(category)!, height)))
      blocks.push(label('unclassified', grid(readingOrder(unclassified), height)))
    }
    zone(band, wrapped(blocks, height))
  }

  const shotRows: Block[] = []
  for (const [script, order] of graph.scripts) {
    const rows = shots.get(script)
    if (!rows) continue
    const ids = new Set(order)
    for (const id of [...order, ...[...rows.keys()].filter(id => !ids.has(id)).sort(compare)]) {
      const items = rows.get(id)
      if (items) shotRows.push(shotRow('shot:' + JSON.stringify([script, id]), items, height))
    }
  }
  if (unmatched.length) shotRows.push(shotRow('unmatched', unmatched, height))
  const clipOrder = (a: NodeView, b: NodeView) => compareUse(firstClip.get(a.nodeId)!, firstClip.get(b.nodeId)!) || byId(a, b)
  const cutRows = [...cuts.keys()].sort(anchorOrder).map(id => {
    const { timeline, exports, media, audio } = cuts.get(id)!
    const row = [...(timeline ? [timeline] : []), ...exports.sort(exportOrder), ...media.sort(clipOrder)]
    return label('cut:' + id, down([across(row.map(card)), across(audio.sort(clipOrder).map(card))]))
  })
  const { chains, singles } = videoChains(residual, graph)
  const chainRows = chains.map(({ root, columns }) => label('chain:' + root.nodeId, across(columns.map(column => down(column.map(card))))))
  zone('videos', down([wrapped(shotRows, height), wrapped(cutRows, height), down(chainRows), label('singles', grid(singles, height))], 160))
  return { zones, unclassifiedMediaNodeIds: unclassified.map(n => n.nodeId), inferredNodeIds: inferred }
}
