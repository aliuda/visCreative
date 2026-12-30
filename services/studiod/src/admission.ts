import { VisError } from '@vis/domain'
import type { ActivityCounts } from '@vis/protocol'

/** The one refusal of a daemon that has agreed to stop for an update (RFC 0065). */
export const upgrading = () => VisError.of('unavailable', 'runtime.upgrading', {}, 'The app is updating; try again after it restarts')

/**
 * RFC 0065: what the daemon has agreed to do and not finished. Counting and freezing happen on one thread without an await
 * between them, so work either began before the freeze and refuses it, or finds the daemon frozen.
 */
export function createAdmissionGate() {
  let operations = 0
  let frozen = false
  return {
    /** Counts the operation until it settles. Refused once frozen. */
    async run<T>(operation: () => T | Promise<T>): Promise<T> {
      if (frozen) throw upgrading()
      operations++
      try { return await operation() } finally { operations-- }
    },
    /** For internal starts: asked in the same synchronous block or transaction that begins the work. */
    isFrozen: () => frozen,
    /** For starts that somebody waits on: throws once frozen, which also rolls the surrounding transaction back. */
    assertOpen() { if (frozen) throw upgrading() },
    operations: () => operations,
    /** Freezes when every count is zero. It cannot be undone: the process exits next. */
    freezeIfIdle(count: () => ActivityCounts): { frozen: true } | { frozen: false; busy: ActivityCounts } {
      if (frozen) throw upgrading()
      const busy = count()
      if (Object.values(busy).some(value => value > 0)) return { frozen: false, busy }
      frozen = true
      return { frozen: true }
    },
  }
}
export type AdmissionGate = ReturnType<typeof createAdmissionGate>
