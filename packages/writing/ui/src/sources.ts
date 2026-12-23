import { StateEffect, StateField, type EditorState } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import { textEditAnchor } from '@vis/protocol'

export type PassageShot = {
  scriptNodeId: string; shotId: string; quote: string; label: string
  // Set in a Work, where shots come from other projects
  projectSpaceId?: string; sourceRevision?: number
}
export type ShotAnchor =
  | { key: string; status: 'unique'; from: number; to: number }
  // near: where the passage was earlier in this editing session; null when never seen
  | { key: string; status: 'ambiguous' | 'missing'; near: number | null }

// Copied projects can repeat node ids, so the project is part of the key
export const shotKey = (shot: PassageShot): string => JSON.stringify([shot.projectSpaceId ?? null, shot.scriptNodeId, shot.shotId])

/** Pure. One anchor per shot, in shots order. `previous` is already mapped to the current document. */
export function nextAnchors(body: string, shots: readonly PassageShot[], previous: readonly ShotAnchor[]): ShotAnchor[] {
  const before = new Map(previous.map(anchor => [anchor.key, anchor]))
  // Shots often share a passage; each distinct quote is searched once
  const found = new Map<string, { first: number; repeated: boolean }>()
  return shots.map((shot): ShotAnchor => {
    const key = shotKey(shot)
    let match = found.get(shot.quote)
    if (!match) {
      const first = shot.quote ? body.indexOf(shot.quote) : -1
      match = { first, repeated: first !== -1 && body.indexOf(shot.quote, first + 1) !== -1 }
      found.set(shot.quote, match)
    }
    if (match.first !== -1 && !match.repeated) return { key, status: 'unique', from: match.first, to: match.first + shot.quote.length }
    const last = before.get(key)
    return { key, status: match.repeated ? 'ambiguous' : 'missing', near: !last ? null : last.status === 'unique' ? last.from : last.near }
  })
}

/** Pure. Maps from / to / near through an edit; a unique range that becomes empty turns into missing with near set. */
export function mapAnchors(anchors: readonly ShotAnchor[], mapPos: (position: number, assoc: -1 | 1) => number): ShotAnchor[] {
  return anchors.map((anchor): ShotAnchor => {
    if (anchor.status !== 'unique') return anchor.near === null ? anchor : { ...anchor, near: mapPos(anchor.near, 1) }
    const from = mapPos(anchor.from, 1), to = mapPos(anchor.to, -1)
    // Replaced as a whole, the ends cross: `to` is then where the replacement starts
    return from < to ? { ...anchor, from, to } : { key: anchor.key, status: 'missing', near: to }
  })
}

type AnchorState = { anchors: readonly ShotAnchor[]; decorations: DecorationSet }
const passage = Decoration.mark({ class: 'vis-writing-shot-passage' })
const anchorState = (anchors: readonly ShotAnchor[]): AnchorState => ({
  anchors, decorations: Decoration.set(anchors.flatMap(anchor => anchor.status === 'unique' ? [passage.range(anchor.from, anchor.to)] : []), true),
})

export const setAnchors = StateEffect.define<readonly ShotAnchor[]>()
/** The only holder of shot positions. It maps through every edit and never searches the text; a pass does that later. */
export const shotAnchors = StateField.define<AnchorState>({
  create: () => anchorState([]),
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setAnchors)) return anchorState(effect.value)
    return transaction.docChanged && value.anchors.length ? anchorState(mapAnchors(value.anchors, (position, assoc) => transaction.changes.mapPos(position, assoc))) : value
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})
export const anchorsIn = (state: EditorState): readonly ShotAnchor[] => state.field(shotAnchors, false)?.anchors ?? []

/** Hosts rebuild their list on every canvas or index update; an equal one must not cost another pass. */
export function sameShots(a: readonly PassageShot[], b: readonly PassageShot[]): boolean {
  return a === b || (a.length === b.length && a.every((shot, index) => {
    const other = b[index]!
    return shot.quote === other.quote && shot.label === other.label && shot.sourceRevision === other.sourceRevision && shotKey(shot) === shotKey(other)
  }))
}

/** Only the part that differs, so positions outside it keep their place when the whole text is replaced. */
export function replaceChange(before: string, after: string): { from: number; to: number; insert: string } {
  const shorter = Math.min(before.length, after.length)
  let from = 0
  while (from < shorter && before.charCodeAt(from) === after.charCodeAt(from)) from++
  let tail = 0
  while (tail < shorter - from && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail++
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) }
}

export function quoteDecorations(body: string, quote: string | undefined) {
  const range = quote ? textEditAnchor(body, { find: quote }) : null
  return range ? Decoration.set([Decoration.mark({ class: 'vis-writing-source-highlight' }).range(range.from, range.to)]) : Decoration.none
}
