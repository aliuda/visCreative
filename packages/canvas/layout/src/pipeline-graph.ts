import type { EntityKind, NodeView, OrganizeFacts } from '@vis/protocol'

export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
export const byId = (a: NodeView, b: NodeView) => compare(a.nodeId, b.nodeId)
export const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')?.content

export function bucket<K, T>(map: Map<K, T[]>, key: K, item: T) {
  const list = map.get(key) ?? []
  list.push(item)
  map.set(key, list)
}

type ClipUse = { timeline: string, priority: number, track: number, start: number }
export const compareUse = (a: ClipUse, b: ClipUse) => compare(a.timeline, b.timeline)
  || a.priority - b.priority || a.track - b.track || a.start - b.start
type Subject = { key: string, kind: EntityKind, rank: number }
export type Association = { subject: Subject, order: number, index: number }

// These are exact persisted category values written by script actions, independent of the UI locale.
const categories = new Map<string, EntityKind>([['\u4eba\u7269', 'character'], ['\u573a\u666f', 'scene'], ['\u9053\u5177', 'prop']])
export const shotCategory = '\u955c\u5934'

/** The snapshot includes fixed anchors. Incidences are sets, but votes and clip times belong to occurrences. */
export function pipelineGraph(nodes: NodeView[], facts: OrganizeFacts) {
  const byNode = new Map(nodes.map(node => [node.nodeId, node]))
  const typed = new Map<string, Set<string>>()
  const inputs = new Map<string, Set<string>>()
  const consumers = new Map<string, Set<string>>()
  const linked = new Set<string>()
  const hasBrokenRef = new Set<string>()
  const broken = new Set<string>()
  const versions = new Map<string, string[]>()
  const weak = new Set<string>()
  const scripts = new Map<string, string[]>()
  const sceneViews = new Map<string, Set<string>>()
  const scriptLinks = new Map<string, string[]>()
  const panelVotes = new Map<string, string[]>()
  const boardShots = new Map<string, string[]>()
  const clips = new Map<string, ClipUse[]>()
  const seeds = new Map<string, Map<string, Association>>()
  const pair = (a: string, b: string) => JSON.stringify([a, b])
  const add = (map: Map<string, Set<string>>, a: string, b: string) => {
    const set = map.get(a) ?? new Set<string>()
    set.add(b)
    map.set(a, set)
  }
  function missing(id: string, target: string) {
    hasBrokenRef.add(id)
    broken.add(pair(id, target))
  }
  function link(id: string, target: string, valid = true) {
    if (target === id || !byNode.has(target) || !valid) {
      missing(id, target)
      if (byNode.has(target)) hasBrokenRef.add(target)
      return false
    }
    linked.add(id)
    linked.add(target)
    add(typed, id, target)
    add(typed, target, id)
    return true
  }
  function seed(nodeId: string, subject: Subject, order: number, index = 0) {
    linked.add(nodeId)
    const owners = seeds.get(nodeId) ?? new Map<string, Association>()
    const previous = owners.get(subject.key)
    if (!previous || order < previous.order) owners.set(subject.key, { subject, order, index })
    seeds.set(nodeId, owners)
  }
  for (const node of nodes) {
    const content = main(node)
    if (content?.type === 'asset') bucket(versions, content.assetVersionId, node.nodeId)
    if (node.kind === 'script') scripts.set(node.nodeId, content?.type === 'script' ? content.doc.shots.map(shot => shot.id) : [])
    if (content?.type === 'scene') sceneViews.set(node.nodeId, new Set(content.doc.views.map(view => view.id)))
  }
  for (const entity of facts.entities) {
    const subject = { key: 'entity:' + entity.entityId, rank: entity.rank, kind: entity.kind }
    entity.coverNodeIds.forEach((id, i) => seed(id, subject, 0, i))
    entity.refNodeIds.forEach((id, i) => seed(id, subject, 1, i))
    for (const { nodeId, role } of entity.members) seed(nodeId, subject, { image: 2, video: 3, voice: 4, other: 5 }[role])
    for (const id of entity.sameAssetNodeIds) seed(id, subject, 5)
    if (entity.pendingSourceNodeId) seed(entity.pendingSourceNodeId, subject, 5)
    for (const { sceneNodeId } of entity.sceneViewStillMatches) {
      linked.add(sceneNodeId)
      if (entity.kind === 'scene' || entity.kind === 'prop') seed(sceneNodeId, subject, 5)
    }
  }
  let legacyRank = facts.entities.length
  const legacy = new Map<string, Subject[]>()
  for (const node of nodes) {
    const id = node.nodeId
    if (node.source || node.category != null || node.shot || node.exportOf) linked.add(id)
    for (const source of new Set([...(node.inputs ?? []), ...node.slots.flatMap(slot => slot.source?.inputNodeIds ?? [])])) {
      if (!link(id, source)) continue
      add(inputs, id, source)
      add(consumers, source, id)
      if (node.kind === 'script') bucket(scriptLinks, source, id)
    }
    if (node.shot) {
      const { scriptNodeId, shotId, role } = node.shot
      const matchesRole = role === 'video' ? node.kind === 'video' : node.kind === 'image' || role === 'previz' && node.kind === 'video'
      if (link(id, scriptNodeId, scripts.has(scriptNodeId) && matchesRole) && !scripts.get(scriptNodeId)!.includes(shotId)) {
        missing(id, pair(scriptNodeId, shotId))
      }
    }
    if (node.exportOf) {
      const target = node.exportOf.timelineNodeId
      link(id, target, byNode.get(target)?.kind === 'timeline' && (node.kind === 'video' || node.kind === 'audio'))
    }
    const content = main(node)
    if (content?.type === 'script') {
      for (const { source } of content.doc.shots) {
        if (source && link(id, source.nodeId, byNode.get(source.nodeId)?.kind === 'text')) bucket(scriptLinks, source.nodeId, id)
      }
      for (const asset of content.doc.assets) {
        const image = asset.imageNodeId
        if (!image || !link(id, image, byNode.get(image)?.kind === 'image')) continue
        // A projected pointer can outlive the version on the card. Only inline legacy assets establish ownership here.
        if (!content.doc.castIds) bucket(legacy, image, { key: 'script:' + pair(id, asset.id), kind: asset.kind, rank: legacyRank++ })
      }
    }
    if (content?.type === 'previz') for (const panel of content.doc.panels) {
      if (panel.shot) {
        const { scriptNodeId, shotId } = panel.shot
        if (link(id, scriptNodeId, scripts.has(scriptNodeId))) {
          bucket(panelVotes, id, scriptNodeId)
          if (!scripts.get(scriptNodeId)!.includes(shotId)) missing(id, pair(scriptNodeId, shotId))
          else bucket(boardShots, pair(scriptNodeId, shotId), id)
        }
      }
      if (panel.sceneRef) {
        const { sceneNodeId, viewId } = panel.sceneRef
        if (link(id, sceneNodeId, byNode.get(sceneNodeId)?.kind === 'scene') && !sceneViews.get(sceneNodeId)?.has(viewId)) {
          missing(id, pair(sceneNodeId, viewId))
        }
      }
      for (const version of [panel.underlay, panel.sketch, panel.image, panel.blockout]) if (version) weak.add(version)
    }
    if (content?.type === 'scene') for (const { still } of content.doc.views) if (still) weak.add(still)
    if (content?.type === 'timeline') for (const [track, { kind, clips: items }] of content.doc.tracks.entries()) {
      for (const { source, startMs } of items) {
        const media = byNode.get(source.nodeId)
        if (link(id, source.nodeId, !!media && ['image', 'video', 'audio'].includes(media.kind))) {
          bucket(clips, source.nodeId, { timeline: id, priority: { video: 0, overlay: 1, audio: 2 }[kind], track, start: startMs })
        }
      }
    }
  }
  for (const version of weak) for (const id of versions.get(version) ?? []) linked.add(id)
  for (const [id, subjects] of legacy) if (!seeds.has(id)) for (const subject of subjects) seed(id, subject, 0)
  for (const { nodeId, kind, category } of nodes) {
    const band = category && categories.get(category)
    if (kind === 'image' && band && !seeds.has(nodeId)) seed(nodeId, { key: 'category:' + nodeId, kind: band, rank: legacyRank++ }, 0)
  }

  const boardOwner = new Map<string, string>()
  for (const [board, votes] of panelVotes) {
    const counts = new Map<string, number>()
    for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1)
    boardOwner.set(board, [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || compare(a, b))[0]!)
  }
  function boardFor(node: NodeView) {
    const sources = inputs.get(node.nodeId) ?? []
    const outputs = consumers.get(node.nodeId) ?? []
    const shot = node.shot
    const boards = [...outputs, ...(node.kind === 'video' ? sources : [])].filter(id => byNode.get(id)?.kind === 'previz')
    if (shot?.role === 'previz') boards.push(...boardShots.get(pair(shot.scriptNodeId, shot.shotId)) ?? [])
    return boards.sort(compare)[0]
  }

  // Read-only seeds make A -> B -> C a single hop even if B sorts before C.
  function infer(id: string) {
    let only: Subject | undefined
    for (const source of inputs.get(id) ?? []) {
      if (byNode.get(source)?.shot) return
      for (const { subject } of seeds.get(source)?.values() ?? []) {
        if (only && only.key !== subject.key) return
        only = subject
      }
    }
    return only
  }
  return { byNode, inputs, consumers, typed, scripts, scriptLinks, clips, boardOwner, boardFor, seeds, infer,
    linked: (id: string) => linked.has(id) || hasBrokenRef.has(id), brokenRefs: broken.size }
}

export type PipelineGraph = ReturnType<typeof pipelineGraph>
