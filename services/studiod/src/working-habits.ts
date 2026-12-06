// RFC 0057 Phase 3: Working Habits (L1) in app.db. Only the author's own action creates, saves, edits, enables or
// deletes a habit; an Agent can stage a draft when the author asks, and that draft has no effect until the author saves
// it. Enabled habits reach local turns only, through the project-memory block; nothing here is ever packaged or synced.
import { randomUUID } from 'node:crypto'
import { VisError } from '@vis/domain'
import {
  containsSecretLike, HABIT_LIMITS, HABIT_REASONS, habit as habitSpec, HabitContent, habitSectionTokens, MEMORY_REASONS,
  type HabitDeleted, type HabitDraft, type HabitLine, type MethodInput, type MethodResult, type WorkingHabitView,
} from '@vis/protocol'
import { and, appSchema as a, asc, desc, eq, fingerprint, gt, isNull, or, sql, type AppDb } from '@vis/storage'

type Tx = Parameters<Parameters<AppDb['transaction']>[0]>[0]
type HabitRow = typeof a.workingHabits.$inferSelect
type DraftRow = typeof a.workingHabitDrafts.$inferSelect
type CursorKey = [createdAt: number, id: string]
type Cursor = { h: CursorKey | 'end' | null; d: CursorKey | 'end' | null }

const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url')
const key = (value: unknown): value is CursorKey | 'end' => value === 'end' || (Array.isArray(value) && value.length === 2 && Number.isInteger(value[0]) && typeof value[1] === 'string')
function decodeCursor(cursor: string): Cursor {
  let value: unknown
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { value = null }
  const parsed = value as Partial<Cursor> | null
  if (!parsed || typeof parsed !== 'object' || !key(parsed.h) || !key(parsed.d)) throw VisError.of('invalid_params', HABIT_REASONS.cursorInvalid, {}, 'The habit list cursor is invalid; start again from the first page')
  return { h: parsed.h, d: parsed.d }
}
/** Rows strictly after a (createdAt, id) key in list order. */
type Keyed = typeof a.workingHabits | typeof a.workingHabitDrafts
const after = (createdAt: Keyed['createdAt'], id: Keyed['id'], [at, last]: CursorKey) => or(gt(createdAt, at), and(eq(createdAt, at), gt(id, last)))

const view = (row: HabitRow): WorkingHabitView => ({ habitId: row.id, category: row.category, text: row.text, enabled: row.enabled, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt })
const draftView = ({ id, status: _status, ...row }: DraftRow): HabitDraft => ({ draftId: id, ...row })

/** Habit text that looks like a key or token is refused, author or Agent alike; the match is never echoed. */
function assertNoSecret(text: string) {
  if (containsSecretLike(text)) throw VisError.of('invalid_params', MEMORY_REASONS.secretLike, {}, 'Habit text looks like a key or token; remove it and try again')
}

export type WorkingHabits = ReturnType<typeof createWorkingHabits>

export function createWorkingHabits(db: AppDb, now = Date.now) {
  function event(tx: Tx, type: string, payload: unknown) { tx.insert(a.workingHabitEvents).values({ type, payload, createdAt: now() }).run() }

  /** Idempotent by requestId in app.db, in one immediate transaction; a reused id with other content is refused. */
  function request<T>(method: string, params: { requestId: string; [key: string]: unknown }, fn: (tx: Tx) => T): T {
    return db.transaction(tx => {
      const fp = fingerprint(method, params)
      const previous = tx.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()
      if (previous) {
        if (previous.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', {}, 'Request ID has already been used for different content')
        return previous.result as T
      }
      const result = fn(tx)
      tx.insert(a.idempotencyKeys).values({ requestId: params.requestId, fingerprint: fp, result }).run()
      return result
    }, { behavior: 'immediate' })
  }

  function enabledRows(tx: Tx | AppDb): HabitRow[] {
    return tx.select().from(a.workingHabits).where(and(isNull(a.workingHabits.deletedAt), eq(a.workingHabits.enabled, true)))
      .orderBy(asc(a.workingHabits.createdAt), asc(a.workingHabits.id)).all()
  }
  const lines = (rows: readonly HabitRow[]): HabitLine[] => rows.map(row => ({ category: row.category, text: row.text }))

  /**
   * The 300-token sub-budget, measured on the rendered section. A change that makes it exceed the budget and grow is
   * refused; one that shrinks it or keeps it equal always passes, so an older over-budget set can still be trimmed.
   */
  function assertBudget(tx: Tx, before: number) {
    const after = habitSectionTokens(lines(enabledRows(tx)))
    if (after > HABIT_LIMITS.budget && after > before) {
      throw VisError.of('invalid_params', HABIT_REASONS.budgetFull, { tokens: after, limit: HABIT_LIMITS.budget }, 'Enabled working habits would exceed their budget; shorten or disable a habit first')
    }
  }

  function live(tx: Tx, habitId: string): HabitRow {
    const row = tx.select().from(a.workingHabits).where(and(eq(a.workingHabits.id, habitId), isNull(a.workingHabits.deletedAt))).get()
    if (!row) throw VisError.of('not_found', HABIT_REASONS.notFound, { habitId }, 'The working habit does not exist')
    return row
  }

  function assertRevision(current: number, expected: number, id: string) {
    if (current !== expected) throw VisError.of('revision_conflict', HABIT_REASONS.revisionConflict, { id, currentRevision: current }, 'The working habit changed; reread it and try again')
  }

  return {
    /** Highest event sequence; the gateway tells UI connections when it moves. */
    sequence(): number {
      return db.select().from(a.workingHabitEvents).orderBy(desc(a.workingHabitEvents.seq)).limit(1).get()?.seq ?? 0
    },

    /** Enabled habits for the local project-memory block, in a stable order. */
    enabled(): HabitLine[] {
      return lines(enabledRows(db))
    },

    /** Rendered tokens of the enabled habits, which share every local block's hard cap. */
    tokens(): number {
      return habitSectionTokens(lines(enabledRows(db)))
    },

    /**
     * Keyset pages of habits and open drafts, oldest first. Every saved habit stays reachable, so one that is enabled and
     * shapes turns can always be found to edit or disable. The cursor holds each list's last key, or 'end' once done.
     */
    list(params: MethodInput<'habit.list'>): MethodResult<'habit.list'> {
      const { cursor } = habitSpec.list.params.parse(params)
      const position = cursor === undefined ? { h: null, d: null } : decodeCursor(cursor)
      return db.transaction(tx => {
        const habits = position.h === 'end' ? [] : tx.select().from(a.workingHabits)
          .where(and(isNull(a.workingHabits.deletedAt), position.h ? after(a.workingHabits.createdAt, a.workingHabits.id, position.h) : undefined))
          .orderBy(asc(a.workingHabits.createdAt), asc(a.workingHabits.id)).limit(HABIT_LIMITS.list + 1).all()
        const drafts = position.d === 'end' ? [] : tx.select().from(a.workingHabitDrafts)
          .where(and(eq(a.workingHabitDrafts.status, 'draft'), position.d ? after(a.workingHabitDrafts.createdAt, a.workingHabitDrafts.id, position.d) : undefined))
          .orderBy(asc(a.workingHabitDrafts.createdAt), asc(a.workingHabitDrafts.id)).limit(HABIT_LIMITS.list + 1).all()
        const page = <T extends { createdAt: number; id: string }>(rows: T[]) => rows.slice(0, HABIT_LIMITS.list)
        const next = <T extends { createdAt: number; id: string }>(rows: T[]): CursorKey | 'end' => rows.length > HABIT_LIMITS.list ? [rows[HABIT_LIMITS.list - 1]!.createdAt, rows[HABIT_LIMITS.list - 1]!.id] : 'end'
        const more = { h: next(habits), d: next(drafts) }
        return {
          habits: page(habits).map(view),
          drafts: page(drafts).map(draftView),
          budget: { tokens: habitSectionTokens(lines(enabledRows(tx))), limit: HABIT_LIMITS.budget },
          ...(more.h !== 'end' || more.d !== 'end' ? { nextCursor: encodeCursor(more) } : {}),
        }
      })
    },

    create(raw: MethodInput<'habit.create'>): MethodResult<'habit.create'> {
      const params = habitSpec.create.params.parse(raw)
      return request('habit.create', params, tx => {
        assertNoSecret(params.text)
        const before = habitSectionTokens(lines(enabledRows(tx)))
        if (params.draftId !== undefined) {
          // Saving a draft is the author's action: the wording saved is what the author confirmed, edited or not
          const draft = tx.select().from(a.workingHabitDrafts).where(and(eq(a.workingHabitDrafts.id, params.draftId), eq(a.workingHabitDrafts.status, 'draft'))).get()
          if (!draft) throw VisError.of('not_found', HABIT_REASONS.draftNotFound, { draftId: params.draftId }, 'The habit draft does not exist or was already decided')
          assertRevision(draft.revision, params.expectedRevision!, draft.id)
          tx.update(a.workingHabitDrafts).set({ status: 'saved' }).where(eq(a.workingHabitDrafts.id, draft.id)).run()
          event(tx, 'draft.saved', { draftId: draft.id })
        }
        const at = now()
        const row: HabitRow = { id: `habit_${randomUUID()}`, category: params.category, text: params.text, enabled: params.enabled, revision: 1, createdAt: at, updatedAt: at, deletedAt: null }
        tx.insert(a.workingHabits).values(row).run()
        assertBudget(tx, before)
        event(tx, 'habit.created', { habitId: row.id })
        return view(row)
      })
    },

    update(raw: MethodInput<'habit.update'>): MethodResult<'habit.update'> {
      const params = habitSpec.update.params.parse(raw)
      return request('habit.update', params, tx => {
        const row = live(tx, params.habitId)
        assertRevision(row.revision, params.expectedRevision, row.id)
        const next = { category: params.category ?? row.category, text: params.text ?? row.text, enabled: params.enabled ?? row.enabled }
        HabitContent.parse({ category: next.category, text: next.text })
        assertNoSecret(next.text)
        const before = habitSectionTokens(lines(enabledRows(tx)))
        tx.update(a.workingHabits).set({ ...next, revision: row.revision + 1, updatedAt: now() }).where(eq(a.workingHabits.id, row.id)).run()
        assertBudget(tx, before)
        event(tx, 'habit.updated', { habitId: row.id })
        return view(live(tx, row.id))
      })
    },

    delete(raw: MethodInput<'habit.delete'>): MethodResult<'habit.delete'> {
      const params = habitSpec.delete.params.parse(raw)
      return request('habit.delete', params, tx => {
        const row = live(tx, params.habitId)
        assertRevision(row.revision, params.expectedRevision, row.id)
        // The text goes with the delete: nothing of a deleted habit stays readable
        tx.update(a.workingHabits).set({ deletedAt: now(), text: '', enabled: false, revision: row.revision + 1, updatedAt: now() }).where(eq(a.workingHabits.id, row.id)).run()
        // Cached create and update results carry the full view; they become a tombstone, and keep their fingerprints so
        // each requestId still refuses other content
        const tombstone: HabitDeleted = { habitId: row.id, deleted: true }
        tx.update(a.idempotencyKeys).set({ result: tombstone }).where(sql`json_extract(${a.idempotencyKeys.result}, '$.habitId') = ${row.id}`).run()
        event(tx, 'habit.deleted', { habitId: row.id })
        return { ok: true as const }
      })
    },

    discardDraft(raw: MethodInput<'habit.discardDraft'>): MethodResult<'habit.discardDraft'> {
      const params = habitSpec.discardDraft.params.parse(raw)
      return db.transaction(tx => {
        const row = tx.select().from(a.workingHabitDrafts).where(eq(a.workingHabitDrafts.id, params.draftId)).get()
        if (row?.status === 'draft') {
          assertRevision(row.revision, params.expectedRevision, row.id)
          tx.update(a.workingHabitDrafts).set({ status: 'discarded' }).where(eq(a.workingHabitDrafts.id, row.id)).run()
          event(tx, 'draft.discarded', { draftId: row.id })
        }
        return { ok: true as const }
      }, { behavior: 'immediate' })
    },

    draftState(raw: MethodInput<'habit.draftState'>): MethodResult<'habit.draftState'> {
      const params = habitSpec.draftState.params.parse(raw)
      const row = db.select().from(a.workingHabitDrafts).where(eq(a.workingHabitDrafts.id, params.draftId)).get()
      if (!row) throw VisError.of('not_found', HABIT_REASONS.draftNotFound, { draftId: params.draftId }, 'The habit draft does not exist')
      return { status: row.status, ...(row.status === 'draft' ? { draft: draftView(row) } : {}) }
    },

    /** An Agent's draft, staged where the author reviews it; it never creates or changes an effective habit. */
    propose(raw: MethodInput<'habit.proposeDraft'>, spaceId: string, sessionId: string): MethodResult<'habit.proposeDraft'> {
      const params = habitSpec.proposeDraft.params.parse(raw)
      assertNoSecret(params.text)
      return request('habit.proposeDraft', { ...params, spaceId, sessionId }, tx => {
        const draft: DraftRow = { id: `habitDraft_${randomUUID()}`, status: 'draft', revision: 1, category: params.category, text: params.text, spaceId, sessionId, createdAt: now() }
        tx.insert(a.workingHabitDrafts).values(draft).run()
        event(tx, 'draft.created', { draftId: draft.id, spaceId, sessionId })
        return { draft: draftView(draft), location: 'Settings > Working habits' as const }
      })
    },
  }
}
