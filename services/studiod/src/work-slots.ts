import { VisError } from '@vis/domain'
import type { MethodParams, WorkSlotsView } from '@vis/protocol'
import { appSchema as a, eq, type AppDb } from '@vis/storage'
import { sampleSpaceIds } from './onboarding-state'

type QueuedWork = WorkSlotsView['queue'][number]
type SlotSource = {
  queue(): QueuedWork[]
  activate(spaceId: string, workItemId: string): void
  goesOn(spaceId: string, workItemId: string): boolean
}

// Immediate app.db write transactions serialize reservations across all projects; project state remains in each space.db.
export function createWorkSlots(db: AppDb, source: SlotSource, now = Date.now, isFrozen = () => false) {
  let draining = false
  const key = (spaceId: string) => `work.slotLimit.${spaceId}`
  function limit(spaceId: string): number | null {
    const value = db.select().from(a.settings).where(eq(a.settings.key, key(spaceId))).get()?.value
    return typeof value === 'number' ? value : null
  }
  function reserve(spaceId: string, workItemId: string) {
    return db.transaction(tx => {
      const existing = tx.select().from(a.workSlots).where(eq(a.workSlots.workItemId, workItemId)).get()
      if (existing) {
        if (existing.spaceId !== spaceId) throw VisError.of('forbidden', 'work.slot_other_project', {}, 'Work item slot belongs to another project')
        return true
      }
      const projectLimit = limit(spaceId)
      if (projectLimit !== null) {
        const occupied = tx.select({ id: a.workSlots.workItemId }).from(a.workSlots).where(eq(a.workSlots.spaceId, spaceId)).limit(projectLimit).all()
        if (occupied.length >= projectLimit) return false
      }
      tx.insert(a.workSlots).values({ workItemId, spaceId, acquiredAt: now() }).run()
      return true
    }, { behavior: 'immediate' })
  }
  function release(spaceId: string, workItemId: string) {
    db.transaction(tx => {
      const row = tx.select().from(a.workSlots).where(eq(a.workSlots.workItemId, workItemId)).get()
      if (row?.spaceId === spaceId) tx.delete(a.workSlots).where(eq(a.workSlots.workItemId, workItemId)).run()
    }, { behavior: 'immediate' })
  }
  function waiting() {
    return source.queue().sort((left, right) => left.waitingSince - right.waitingSince || left.workItemId.localeCompare(right.workItemId))
  }
  function view(): WorkSlotsView {
    // The starter sample has no work and is no project of the author's (RFC 0064)
    const samples = sampleSpaceIds(db)
    const rows = db.select({ spaceId: a.workSlots.spaceId }).from(a.workSlots).all().filter(row => !samples.has(row.spaceId))
    const counts = new Map<string, number>()
    for (const row of rows) counts.set(row.spaceId, (counts.get(row.spaceId) ?? 0) + 1)
    return {
      used: rows.length,
      bySpace: db.select().from(a.spaces).all().filter(space => space.deletedAt === null && !samples.has(space.id)).map(space => ({
        spaceId: space.id, used: counts.get(space.id) ?? 0, limit: limit(space.id),
      })),
      queue: waiting(),
    }
  }
  function drain() {
    if (draining || isFrozen()) return
    draining = true
    try {
      for (const queued of waiting()) {
        if (!reserve(queued.spaceId, queued.workItemId)) continue
        try { source.activate(queued.spaceId, queued.workItemId) }
        catch (error) {
          release(queued.spaceId, queued.workItemId)
          // Removed adapters stay queued for reinstall without blocking other projects.
          if (error instanceof VisError && error.details?.reason === 'session.agent_unconfigured') continue
          throw error
        }
      }
    } finally { draining = false }
  }
  return {
    /** False when everybody who holds a slot is idle: none will free up before the author does something */
    mayFree: (spaceId: string) => db.select().from(a.workSlots).where(eq(a.workSlots.spaceId, spaceId)).all().some(row => source.goesOn(row.spaceId, row.workItemId)),
    reserve, release, view, drain,
    setLimit(params: MethodParams<'work.setSlotLimit'>) {
      const space = db.select().from(a.spaces).where(eq(a.spaces.id, params.spaceId)).get()
      if (!space) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
      if (space.deletedAt !== null) throw VisError.of('not_found', 'space.deleted', {}, 'Project has been deleted')
      db.transaction(tx => {
        const setting = key(params.spaceId)
        if (params.limit === null) tx.delete(a.settings).where(eq(a.settings.key, setting)).run()
        else tx.insert(a.settings).values({ key: setting, value: params.limit }).onConflictDoUpdate({ target: a.settings.key, set: { value: params.limit } }).run()
      }, { behavior: 'immediate' })
      drain()
      return view()
    },
    reconcile(items: { spaceId: string; workItemId: string; acquiredAt: number }[]) {
      db.transaction(tx => {
        tx.delete(a.workSlots).run()
        for (const item of items) tx.insert(a.workSlots).values(item).run()
      }, { behavior: 'immediate' })
    },
  }
}
export type WorkSlots = ReturnType<typeof createWorkSlots>
