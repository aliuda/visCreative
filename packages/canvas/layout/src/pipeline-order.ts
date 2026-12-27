import type { NodeView } from '@vis/protocol'
import { bucket, byId, compare, type PipelineGraph } from './pipeline-graph'
import { readingOrder } from './reading-order'

type Component = { nodes: NodeView[], next: Set<Component>, prev: Set<Component>, depth: number, index: number }

/** Iterative Tarjan. Components finish sink-first, so their outgoing depths are already known. */
function condense(nodes: NodeView[], graph: PipelineGraph) {
  const included = new Set(nodes.map(n => n.nodeId))
  const number = new Map<string, number>()
  const low = new Map<string, number>()
  const active: string[] = []
  const owners = new Map<string, Component>()
  const components: Component[] = []
  const stack: { id: string, edges: Iterator<string> }[] = []
  function enter(id: string) {
    low.set(id, number.size)
    number.set(id, number.size)
    active.push(id)
    stack.push({ id, edges: (graph.consumers.get(id) ?? [])[Symbol.iterator]() })
  }
  for (const node of nodes) {
    if (number.has(node.nodeId)) continue
    enter(node.nodeId)
    while (stack.length) {
      const { id, edges } = stack.at(-1)!
      const edge = edges.next()
      if (!edge.done) {
        const to = edge.value
        if (!included.has(to)) continue
        if (!number.has(to)) enter(to)
        else if (!owners.has(to)) low.set(id, Math.min(low.get(id)!, number.get(to)!))
        continue
      }
      stack.pop()
      const parent = stack.at(-1)
      if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(id)!))
      if (low.get(id) !== number.get(id)) continue
      const component: Component = { nodes: [], next: new Set(), prev: new Set(), depth: 0, index: 0 }
      for (;;) {
        const member = active.pop()!
        owners.set(member, component)
        component.nodes.push(graph.byNode.get(member)!)
        if (member === id) break
      }
      components.push(component)
    }
  }
  for (const c of components) for (const node of c.nodes) {
    for (const id of graph.consumers.get(node.nodeId) ?? []) {
      const target = owners.get(id)
      if (!target || target === c) continue
      c.next.add(target)
      target.prev.add(c)
      c.depth = Math.max(c.depth, target.depth + 1)
    }
  }
  return components
}

function median(values: number[]) {
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return (values[mid]! + values[values.length - 1 - mid]!) / 2
}

export function documentLayers(nodes: NodeView[], graph: PipelineGraph) {
  const layers = new Map<number, Component[]>()
  const ranks = new Map([...graph.scripts.keys()].map((id, rank) => [id, rank]))
  for (const c of condense(nodes, graph)) {
    c.nodes = readingOrder(c.nodes)
    bucket(layers, c.depth, c)
  }
  const ordered: NodeView[][] = []
  for (let depth = 0; depth < layers.size; depth++) {
    const layer = layers.get(depth)!
    const order = new Map(readingOrder(layer.map(c => c.nodes[0]!)).map((n, i) => [n, i]))
    for (const c of layer) {
      // Skipped layers still contribute their already-final successor indices.
      c.index = c.next.size ? median([...c.next].map(next => next.index))
        : Math.min(Infinity, ...c.nodes.flatMap(n => (graph.scriptLinks.get(n.nodeId) ?? []).map(id => ranks.get(id)!)))
    }
    layer.sort((a, b) => a.index - b.index || order.get(a.nodes[0]!)! - order.get(b.nodes[0]!)!)
    layer.forEach((c, i) => { c.index = i })
    ordered.push(layer.flatMap(c => c.nodes))
  }
  return ordered.reverse()
}

/** Induce only on residual videos. A shared image input cannot merge two unrelated video chains. */
export function videoChains(nodes: NodeView[], graph: PipelineGraph) {
  const components = condense(nodes, graph)
  const seen = new Set<Component>()
  const chains: { root: NodeView, columns: NodeView[][] }[] = []
  const singles: NodeView[] = []
  for (const c of components) {
    c.nodes.sort(byId)
    if (!c.next.size && !c.prev.size && c.nodes.length === 1) singles.push(c.nodes[0]!)
  }
  for (const start of components) {
    if (seen.has(start) || start.prev.size || !start.next.size && start.nodes.length === 1) continue
    const group = new Set([start])
    const columns = new Map<number, Component[]>()
    for (const c of group) {
      seen.add(c)
      bucket(columns, c.depth, c)
      for (const next of c.next) group.add(next)
      for (const prev of c.prev) group.add(prev)
    }
    const ordered = [...columns].sort(([a], [b]) => b - a).map(([, column]) =>
      column.sort((a, b) => compare(a.nodes[0]!.nodeId, b.nodes[0]!.nodeId)).flatMap(c => c.nodes))
    chains.push({ root: ordered[0]![0]!, columns: ordered })
  }
  const order = new Map(readingOrder(chains.map(chain => chain.root)).map((n, i) => [n, i]))
  return { chains: chains.sort((a, b) => order.get(a.root)! - order.get(b.root)!), singles: readingOrder(singles) }
}
