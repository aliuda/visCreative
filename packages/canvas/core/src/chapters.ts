import { VisError } from '@vis/domain'
import { writingCardSize, writingUnits, writingWordCount, type ChapterMeta, type ChapterStatus, type WorkDocView } from '@vis/protocol'
import { and, appendEvent, asc, eq, isNull, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { createNodeWithSlot } from './write'
import { readNodes } from './views'
import type { SpaceRole } from './roles'

type ChapterRow = typeof s.chapters.$inferSelect

export function chapterMeta(row: ChapterRow): ChapterMeta {
  return {
    position: row.position, status: row.status, targetWords: row.targetWords, revision: row.revision,
    published: row.publishedRevision === null ? null : { revision: row.publishedRevision, title: row.publishedTitle ?? '', at: row.publishedAt ?? 0 },
  }
}

const chapterRow = (tx: SpaceTx, nodeId: string) => tx.select().from(s.chapters).where(eq(s.chapters.nodeId, nodeId)).get()

const emit = (tx: SpaceTx, nodeId: string, operationId: string, now: number) => {
  const row = chapterRow(tx, nodeId)
  appendEvent(tx, { type: 'chapter.updated', entityType: 'node', entityId: nodeId, payload: { nodeId, chapter: row ? chapterMeta(row) : null }, operationId }, now)
}

const notFound = (nodeId: string): never => {
  throw VisError.of('not_found', 'writing.chapter_not_found', { nodeId }, 'The chapter does not exist or has been deleted')
}

const assertWork = (role: SpaceRole) => {
  if (role.spaceKind !== 'work') throw VisError.of('forbidden', 'writing.space_kind_refused', { kind: role.spaceKind }, 'Chapters exist only in works')
}

/** Chapter node IDs in reading order. */
export function chapterOrder(tx: SpaceTx): string[] {
  return tx.select({ nodeId: s.chapters.nodeId }).from(s.chapters).orderBy(asc(s.chapters.position), asc(s.chapters.nodeId)).all().map(row => row.nodeId)
}

/**
 * Rewrite positions to 0..n-1 in the given order and announce only the rows that moved. A move is not a metadata edit,
 * so it leaves the chapter revision alone and needs no expected revision.
 */
function writeOrder(tx: SpaceTx, order: string[], operationId: string, now: number, announce: Set<string>) {
  const rows = new Map(tx.select().from(s.chapters).all().map(row => [row.nodeId, row]))
  order.forEach((nodeId, position) => {
    if (rows.get(nodeId)?.position === position) return
    tx.update(s.chapters).set({ position, updatedAt: now }).where(eq(s.chapters.nodeId, nodeId)).run()
    announce.add(nodeId)
  })
  for (const nodeId of announce) emit(tx, nodeId, operationId, now)
}

/** Place nodeId before beforeNodeId, or last; a beforeNodeId that is no longer a chapter also means last. */
function placed(order: string[], nodeId: string, beforeNodeId: string | null): string[] {
  const rest = order.filter(id => id !== nodeId)
  const at = beforeNodeId === null ? -1 : rest.indexOf(beforeNodeId)
  return at === -1 ? [...rest, nodeId] : [...rest.slice(0, at), nodeId, ...rest.slice(at)]
}

function liveTextNode(tx: SpaceTx, nodeId: string) {
  const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, nodeId), isNull(s.nodes.deletedAt))).get()
  return node?.kind === 'text' ? node : notFound(nodeId)
}

const nodeUpdated = (tx: SpaceTx, nodeId: string, operationId: string, now: number) =>
  appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: nodeId, payload: readNodes(tx, [nodeId])[0], operationId }, now)

/** A new chapter: a markdown manuscript node with its full title, and its row. The caller has inserted the operation. */
export function createChapter(tx: SpaceTx, role: SpaceRole, input: { title: string; body?: string; beforeNodeId: string | null }, operationId: string, now: number, opts: { reorder?: boolean } = {}) {
  assertWork(role)
  const body = input.body ?? ''
  // A work has no canvas, but nodes keep their geometry columns; the card size is what the node would get in a project
  const created = createNodeWithSlot(tx, role, { kind: 'text', x: 0, y: 0, ...writingCardSize(body, true), title: input.title, purpose: 'artifact', format: 'markdown', content: { text: body } }, operationId, now)
  tx.insert(s.chapters).values({ nodeId: created.nodeId, position: Number.MAX_SAFE_INTEGER, updatedAt: now }).run()
  if (opts.reorder !== false) writeOrder(tx, placed(chapterOrder(tx), created.nodeId, input.beforeNodeId), operationId, now, new Set([created.nodeId]))
  return created
}

/** Bulk creation (createWork) places chapters in order and announces each once. */
export function finishChapterOrder(tx: SpaceTx, nodeIds: string[], operationId: string, now: number) {
  writeOrder(tx, nodeIds, operationId, now, new Set(nodeIds))
}

/** Make chapter: from this commit, the role guard refuses Agent writes to the node (G3). */
export function promoteChapter(tx: SpaceTx, role: SpaceRole, input: { nodeId: string; beforeNodeId: string | null }, operationId: string, now: number) {
  assertWork(role)
  const node = liveTextNode(tx, input.nodeId)
  if (chapterRow(tx, node.id)) throw VisError.of('invalid_params', 'writing.already_chapter', { nodeId: node.id }, 'This document is already a chapter')
  tx.update(s.nodes).set({ purpose: 'artifact', layoutRevision: node.layoutRevision + 1 }).where(eq(s.nodes.id, node.id)).run()
  nodeUpdated(tx, node.id, operationId, now)
  tx.insert(s.chapters).values({ nodeId: node.id, position: Number.MAX_SAFE_INTEGER, updatedAt: now }).run()
  writeOrder(tx, placed(chapterOrder(tx), node.id, input.beforeNodeId), operationId, now, new Set([node.id]))
}

export function updateChapter(tx: SpaceTx, role: SpaceRole, input: { nodeId: string; expectedRevision: number; title?: string | undefined; status?: ChapterStatus | undefined; targetWords?: number | null | undefined }, operationId: string, now: number) {
  assertWork(role)
  const row = chapterRow(tx, input.nodeId) ?? notFound(input.nodeId)
  const node = liveTextNode(tx, input.nodeId)
  conflictUnless(row, input.expectedRevision)
  if (input.title !== undefined && input.title !== node.title) {
    // nodes.title is the one title source; chapter titles go past the 60-unit canvas card limit
    tx.update(s.nodes).set({ title: input.title, layoutRevision: node.layoutRevision + 1 }).where(eq(s.nodes.id, node.id)).run()
    nodeUpdated(tx, node.id, operationId, now)
  }
  tx.update(s.chapters).set({ ...(input.status !== undefined ? { status: input.status } : {}), ...(input.targetWords !== undefined ? { targetWords: input.targetWords } : {}),
    revision: row.revision + 1, updatedAt: now }).where(eq(s.chapters.nodeId, row.nodeId)).run()
  emit(tx, row.nodeId, operationId, now)
}

export function moveChapter(tx: SpaceTx, role: SpaceRole, input: { nodeId: string; beforeNodeId: string | null }, operationId: string, now: number) {
  assertWork(role)
  if (!chapterRow(tx, input.nodeId)) notFound(input.nodeId)
  writeOrder(tx, placed(chapterOrder(tx), input.nodeId, input.beforeNodeId === input.nodeId ? null : input.beforeNodeId), operationId, now, new Set())
}

/** D1: mark one existing revision as published, with the title it had; null clears the marker. */
export function publishChapter(tx: SpaceTx, role: SpaceRole, input: { nodeId: string; expectedRevision: number; marker: { revision: number; title: string } | null }, operationId: string, now: number) {
  assertWork(role)
  const row = chapterRow(tx, input.nodeId) ?? notFound(input.nodeId)
  liveTextNode(tx, input.nodeId)
  conflictUnless(row, input.expectedRevision)
  if (input.marker) {
    const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, input.nodeId), eq(s.slots.slotKey, 'main'))).get()!
    if (input.marker.revision > slot.currentRevision) {
      throw VisError.of('invalid_params', 'writing.publish_revision_invalid', { revision: input.marker.revision, current: slot.currentRevision }, 'The published revision must be an existing revision of this chapter')
    }
  }
  tx.update(s.chapters).set({
    publishedRevision: input.marker?.revision ?? null, publishedTitle: input.marker?.title ?? null, publishedAt: input.marker ? now : null,
    revision: row.revision + 1, updatedAt: now,
  }).where(eq(s.chapters.nodeId, row.nodeId)).run()
  emit(tx, row.nodeId, operationId, now)
}

/** The one way a chapter is deleted (G4): the node goes to the tombstone and the order closes up. */
export function deleteChapter(tx: SpaceTx, role: SpaceRole, input: { nodeId: string }, operationId: string, now: number) {
  assertWork(role)
  if (!chapterRow(tx, input.nodeId)) notFound(input.nodeId)
  liveTextNode(tx, input.nodeId)
  tx.update(s.nodes).set({ deletedAt: now }).where(eq(s.nodes.id, input.nodeId)).run()
  tx.update(s.slots).set({ deletedAt: now }).where(and(eq(s.slots.nodeId, input.nodeId), isNull(s.slots.deletedAt))).run()
  appendEvent(tx, { type: 'node.deleted', entityType: 'node', entityId: input.nodeId, payload: { nodeId: input.nodeId }, operationId }, now)
  removeChapterRow(tx, input.nodeId, operationId, now)
}

/** Take a node out of the chapter order, if it is in it; any path that deletes a chapter node goes through here. */
export function removeChapterRow(tx: SpaceTx, nodeId: string, operationId: string, now: number) {
  if (!chapterRow(tx, nodeId)) return
  tx.delete(s.chapters).where(eq(s.chapters.nodeId, nodeId)).run()
  // The removed node is in the announce set and its row is gone, so writeOrder emits chapter.updated with chapter null
  // exactly once for every removal path; projects pinning it hear writing.workChanged with revision null from that
  writeOrder(tx, chapterOrder(tx), operationId, now, new Set([nodeId]))
}

function conflictUnless(row: ChapterRow, expectedRevision: number) {
  if (row.revision !== expectedRevision) {
    throw VisError.of('revision_conflict', 'writing.chapter_revision_conflict', { nodeId: row.nodeId, currentRevision: row.revision }, 'The chapter changed; read it again and retry')
  }
}

export function readChapter(tx: SpaceTx, nodeId: string): ChapterMeta | null {
  const row = chapterRow(tx, nodeId)
  return row ? chapterMeta(row) : null
}

/**
 * The body-free index of a work (RFC 0059 §1.5): every live text node with its current revision and counts. Bodies are
 * read here only to count, and never leave studiod. Node IDs are time-ordered, so the list is in creation order.
 */
export function readWorkDocs(tx: SpaceTx): WorkDocView[] {
  const chapters = new Map(tx.select().from(s.chapters).all().map(row => [row.nodeId, chapterMeta(row)]))
  return tx.select({
    nodeId: s.nodes.id, title: s.nodes.title, purpose: s.nodes.purpose, format: s.nodes.format, slotId: s.slots.id, revision: s.slots.currentRevision,
    body: s.slotRevisions.textBody, actor: s.operations.actorKind, sessionId: s.operations.actorSessionId, userId: s.slotRevisions.actorUserId,
  }).from(s.nodes)
    .innerJoin(s.slots, and(eq(s.slots.nodeId, s.nodes.id), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt)))
    .leftJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
    .leftJoin(s.operations, eq(s.operations.id, s.slotRevisions.operationId))
    .where(and(isNull(s.nodes.deletedAt), eq(s.nodes.kind, 'text')))
    .orderBy(asc(s.nodes.id))
    .all()
    .map(row => {
      const body = row.body ?? ''
      return {
        nodeId: row.nodeId, title: row.title, purpose: row.purpose, format: row.format, slotId: row.slotId, revision: row.revision,
        words: writingWordCount(body), units: writingUnits(body),
        ...(row.actor ? { writer: { actor: row.actor, ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...(row.userId ? { userId: row.userId } : {}) } } : {}),
        chapter: chapters.get(row.nodeId) ?? null,
      }
    })
}
