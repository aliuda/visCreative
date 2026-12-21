import type { NodeView, WorkDocView } from '@vis/protocol'
import type { MentionNode, RefPreview } from '@vis/workbench-ui'

type Chapter = WorkDocView & { chapter: NonNullable<WorkDocView['chapter']> }

/** Chapters in reading order; ties (never expected, positions are dense) fall back to the time-ordered node ID. */
export function workChapters(docs: ReadonlyMap<string, WorkDocView>): Chapter[] {
  return [...docs.values()].filter((doc): doc is Chapter => doc.chapter !== null)
    .sort((a, b) => a.chapter.position - b.chapter.position || (a.nodeId < b.nodeId ? -1 : 1))
}

/** Working documents in creation order. */
export function workDocuments(docs: ReadonlyMap<string, WorkDocView>): WorkDocView[] {
  return [...docs.values()].filter(doc => doc.chapter === null)
}

export type RefIndex = { mentions: MentionNode[]; resolve(nodeId: string): RefPreview; has(nodeId: string): boolean }

/**
 * A work's @ references come from the docs index, not canvas nodes (RFC 0059 §1.5): chapters in order, then working
 * documents. A preview shows the body only when it is already cached; nothing is read for a mention list.
 */
export function docsRefIndex(docs: ReadonlyMap<string, WorkDocView>, bodies: ReadonlyMap<string, NodeView>, m: { emptyText: string; chapter: string; document: string }, words: (count: number) => string): RefIndex {
  const label = (doc: WorkDocView) => doc.title?.trim() || m.emptyText
  const mention = (doc: WorkDocView): MentionNode => ({ nodeId: doc.nodeId, label: label(doc), detail: `${doc.chapter ? m.chapter : m.document} · ${words(doc.words)}`, selected: false, title: doc.title ?? undefined })
  return {
    mentions: [...workChapters(docs), ...workDocuments(docs)].map(mention),
    has: nodeId => docs.has(nodeId),
    resolve(nodeId) {
      const doc = docs.get(nodeId)
      if (!doc) return { kind: 'missing', label: m.emptyText }
      const content = bodies.get(nodeId)?.slots.find(slot => slot.slotKey === 'main')?.content
      return { kind: 'text', text: content?.type === 'text' ? content.body : words(doc.words), label: label(doc) }
    },
  }
}
