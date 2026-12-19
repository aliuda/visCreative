import { describe, expect, it } from 'vitest'
import type { CanvasOp, NodeView } from '@vis/protocol'
import { FRAME_HEADER, FRAME_PADDING, frameMembers } from '@vis/canvas-layout'
import { constrainedMoves, memberMoveOps, movedFrameBounds } from './frameBounds'
import { frameMoveBatch, frameMoveOps, indexedFrameMembers, layoutIndex } from './graph'
import { selectionBounds } from './selectionLayout'

type Move = { nodeId: string; x: number; y: number }

// The array-scanning implementations these replace, kept verbatim as the reference behavior.
const legacy = {
  constrainedMoves(nodes: NodeView[], moves: Move[], escape = false): Move[] {
    if (escape) return moves
    const moving = new Set(moves.map(move => move.nodeId))
    return moves.map(move => {
      const node = nodes.find(node => node.nodeId === move.nodeId)
      const frame = nodes.find(frame => frame.nodeId === node?.frameId)
      if (!node || !frame || moving.has(frame.nodeId)) return move
      return { ...move,
        x: Math.round(Math.max(frame.x + FRAME_PADDING, Math.min(move.x, frame.x + frame.w - node.w - FRAME_PADDING))),
        y: Math.round(Math.max(frame.y + FRAME_HEADER, Math.min(move.y, frame.y + frame.h - node.h - FRAME_PADDING))),
      }
    })
  },
  frameMoveOps(nodes: NodeView[], moves: Move[]): Extract<CanvasOp, { op: 'node.layout' | 'frame.move' }>[] {
    const frames = moves.filter(move => nodes.some(n => n.nodeId === move.nodeId && n.kind === 'frame'))
    const descendants = new Map(frames.map(frame => [frame.nodeId, frameMembers(frame.nodeId, nodes)]))
    const members = new Set<string>()
    const roots = new Set(frames.sort((a, b) => descendants.get(b.nodeId)!.length - descendants.get(a.nodeId)!.length).filter(frame => {
      if (members.has(frame.nodeId)) return false
      for (const member of descendants.get(frame.nodeId)!) members.add(member.nodeId)
      return true
    }).map(frame => frame.nodeId))
    return moves.filter(move => roots.has(move.nodeId) || !members.has(move.nodeId)).flatMap(move => {
      const node = nodes.find(n => n.nodeId === move.nodeId)
      if (!node) return []
      return [node.kind === 'frame'
        ? { op: 'frame.move' as const, nodeId: node.nodeId, dx: Math.round(move.x) - node.x, dy: Math.round(move.y) - node.y }
        : { op: 'node.layout' as const, nodeId: node.nodeId, x: Math.round(move.x), y: Math.round(move.y) }]
    })
  },
  frameMoveBatch(nodes: NodeView[], moves: Move[]) {
    const moved = new Map<string, NodeView>()
    for (const op of legacy.frameMoveOps(nodes, moves)) {
      const root = nodes.find(node => node.nodeId === op.nodeId)!
      const dx = op.op === 'frame.move' ? op.dx : op.x! - root.x
      const dy = op.op === 'frame.move' ? op.dy : op.y! - root.y
      for (const node of [root, ...(root.kind === 'frame' ? frameMembers(root.nodeId, nodes) : [])]) {
        if (!moved.has(node.nodeId)) moved.set(node.nodeId, { ...node, x: node.x + dx, y: node.y + dy })
      }
    }
    return [...moved.values()].map(({ nodeId, x, y, w, h }) => ({ nodeId, x, y, w, h }))
  },
  memberMoveOps(nodes: NodeView[], moves: Move[]): CanvasOp[] {
    const ops: CanvasOp[] = legacy.frameMoveOps(nodes, moves)
    for (const op of [...ops]) {
      if (op.op !== 'frame.move') continue
      const node = nodes.find(node => node.nodeId === op.nodeId)!
      ops.push({ op: 'node.layout', nodeId: op.nodeId, x: node.x + op.dx, y: node.y + op.dy })
    }
    return ops
  },
  movedFrameBounds(nodes: NodeView[], moves: Move[], escape = false) {
    return legacy.frameMoveBatch(nodes, legacy.constrainedMoves(nodes, moves, escape))
  },
  selectionBounds(nodes: { x: number; y: number; w: number; h: number }[]) {
    if (!nodes.length) return null
    const x = Math.min(...nodes.map(node => node.x))
    const y = Math.min(...nodes.map(node => node.y))
    return { x, y, w: Math.max(...nodes.map(node => node.x + node.w)) - x, h: Math.max(...nodes.map(node => node.y + node.h)) - y }
  },
}

/** Deterministic canvases with nested frames, members listed before and after their frames, and free cards. */
function canvas(seed: number, size: number) {
  let state = seed
  const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
  const int = (max: number) => Math.floor(random() * max)
  const nodes: NodeView[] = []
  const frames: NodeView[] = []
  for (let index = 0; index < size; index++) {
    const isFrame = index % 7 === 0
    const parent = frames.length && random() < 0.6 ? frames[int(frames.length)] : undefined
    const node: NodeView = {
      nodeId: `n${index}`, kind: isFrame ? 'frame' : 'text', x: int(4000) - 1000, y: int(3000) - 500,
      w: isFrame ? 400 + int(900) : 80 + int(320), h: isFrame ? 300 + int(700) : 80 + int(240), z: index, layoutRevision: 0, slots: [],
      ...(parent ? { frameId: parent.nodeId } : {}),
    }
    nodes.push(node)
    if (isFrame) frames.push(node)
  }
  // Shuffle so membership order differs from creation order.
  for (let index = nodes.length - 1; index > 0; index--) {
    const other = int(index + 1);
    [nodes[index], nodes[other]] = [nodes[other]!, nodes[index]!]
  }
  const moves = (count: number): Move[] => Array.from(new Set(Array.from({ length: count }, () => nodes[int(nodes.length)]!.nodeId)))
    .map(nodeId => ({ nodeId, x: int(5000) - 1500 + random(), y: int(4000) - 800 + random() }))
  return { nodes, moves }
}

/** Throws on any read of the node list, proving a drag frame only touches the index built at drag start. */
function poisoned(nodes: NodeView[]): NodeView[] {
  return new Proxy(nodes, { get(target, key) {
    if (key === 'length' || typeof key === 'symbol' || /^\d+$/.test(String(key)) || typeof (target as never)[key] === 'function') {
      throw new Error(`drag frame read the node list (${String(key)})`)
    }
    return Reflect.get(target, key)
  } })
}

describe('Indexed drag geometry', () => {
  it('matches the array-scanning implementation on random nested-frame canvases, with and without escape', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { nodes, moves } = canvas(seed, 40 + seed * 3)
      const index = layoutIndex(nodes)
      for (const count of [1, 3, 10, 25]) {
        const batch = moves(count)
        for (const escape of [false, true]) {
          expect(constrainedMoves(nodes, batch, escape, index)).toEqual(legacy.constrainedMoves(nodes, batch, escape))
          expect(movedFrameBounds(nodes, batch, escape, index)).toEqual(legacy.movedFrameBounds(nodes, batch, escape))
        }
        expect(frameMoveOps(nodes, batch, index)).toEqual(legacy.frameMoveOps(nodes, batch))
        expect(frameMoveBatch(nodes, batch, index)).toEqual(legacy.frameMoveBatch(nodes, batch))
        expect(memberMoveOps(nodes, batch, index)).toEqual(legacy.memberMoveOps(nodes, batch))
        // Without an index argument each helper builds its own and still agrees.
        expect(memberMoveOps(nodes, batch)).toEqual(legacy.memberMoveOps(nodes, batch))
      }
      for (const frame of nodes.filter(node => node.kind === 'frame')) {
        expect(indexedFrameMembers(index, frame.nodeId)).toEqual(frameMembers(frame.nodeId, nodes))
      }
    }
  })

  it('clamps once per frame: the single-pass preview equals the old clamp-then-clamp-again batch', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { nodes, moves } = canvas(seed * 31, 120)
      const index = layoutIndex(nodes)
      for (const escape of [false, true]) {
        const batch = moves(12)
        const clamped = constrainedMoves(nodes, batch, escape, index)
        // Idempotent: clamping clamped moves changes nothing, so the preview may skip the second pass.
        expect(constrainedMoves(nodes, clamped, escape, index)).toEqual(clamped)
        expect(frameMoveBatch(nodes, clamped, index)).toEqual(legacy.movedFrameBounds(nodes, legacy.constrainedMoves(nodes, batch, escape), escape))
      }
    }
  })

  it('reads only the drag-start index on each frame, never the node list', () => {
    const { nodes, moves } = canvas(7, 1000)
    const index = layoutIndex(nodes)
    const list = poisoned(nodes)
    const batch = moves(10)
    expect(() => frameMoveBatch(list, constrainedMoves(list, batch, false, index), index)).not.toThrow()
    expect(() => memberMoveOps(list, batch, index)).not.toThrow()
    // Counterexample: the old helpers walk the whole list for every moved card.
    expect(() => legacy.movedFrameBounds(list, batch)).toThrow(/read the node list/)
  })

  it('still clamps members inside their frame and lets escape cross it (dropping the clamp would differ)', () => {
    const frame: NodeView = { nodeId: 'frame', kind: 'frame', x: 0, y: 0, w: 400, h: 300, z: 0, layoutRevision: 0, slots: [] }
    const child: NodeView = { nodeId: 'child', kind: 'text', frameId: 'frame', x: 40, y: 70, w: 100, h: 80, z: 0, layoutRevision: 0, slots: [] }
    const nodes = [frame, child]
    const index = layoutIndex(nodes)
    const outside = [{ nodeId: 'child', x: 999, y: -300 }]
    const clamped = constrainedMoves(nodes, outside, false, index)
    expect(frameMoveBatch(nodes, clamped, index)).toEqual([{ nodeId: 'child', x: 276, y: 56, w: 100, h: 80 }])
    expect(frameMoveBatch(nodes, constrainedMoves(nodes, outside, true, index), index)).toEqual([{ nodeId: 'child', x: 999, y: -300, w: 100, h: 80 }])
    expect(frameMoveBatch(nodes, outside, index)).not.toEqual(frameMoveBatch(nodes, clamped, index))
  })

  it('computes selection bounds in one pass with the same result', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { nodes } = canvas(seed, seed)
      expect(selectionBounds(nodes)).toEqual(legacy.selectionBounds(nodes))
    }
    expect(selectionBounds([])).toBeNull()
  })
})
