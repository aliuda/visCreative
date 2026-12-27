// RFC 0057 glue: library-core selects memory rows and workbench-core renders them; studiod is the only layer that
// sees both. Runs inside the session's snapshot transaction.
import type { CanvasDeliveryPort } from '@vis/domain'
import { packTurnMemory, recordMemoryDelivery, recordSliceInclusions, refreshMemoryHealth } from '@vis/library-core'
import { habitSectionTokens, memoryHabitsOmitted, memoryPrefixLineTokens, type HabitLine } from '@vis/protocol'
import type { SpaceTx } from '@vis/storage'
import { renderMemoryPrefix, renderMemorySlice, type MemoryTurnContext } from '@vis/workbench-core'

/**
 * habits are the author's enabled Working habits (app.db), passed in by the local daemon only: they join the block here
 * and nowhere else, so no package, transfer, team projection or cloud reader ever sees them.
 */
export function packMemoryForTurn(tx: SpaceTx, input: { sessionId: string; refs: readonly { nodeId: string; slotId: string }[]; assetVersionIds: readonly string[]; habits?: readonly HabitLine[] }, at: number): MemoryTurnContext | undefined {
  const habits = input.habits ?? []
  const habitTokens = habitSectionTokens(habits)
  const packed = packTurnMemory(tx, {
    sessionId: input.sessionId,
    nodeIds: [...new Set(input.refs.map(ref => ref.nodeId))],
    slotIds: [...new Set(input.refs.map(ref => ref.slotId))],
    assetVersionIds: input.assetVersionIds,
    habits: habitTokens,
  }, at)
  // The sweep already moved unlocked pins to on demand to make room. If do-not and locked entries still leave the habits
  // no room under the hard cap, the habits give way with a notice: project lines are never cut, and nothing is silent.
  const lines = packed.prefix.reduce((sum, entry) => sum + memoryPrefixLineTokens(entry), 0)
  const habitsOmitted = habits.length > 0 && memoryHabitsOmitted(lines, habitTokens)
  const withHabits = { ...packed, habits, habitsOmitted }
  const prefix = renderMemoryPrefix(withHabits)
  const slice = renderMemorySlice(packed.slice)
  // Slice inclusions count as references at pack time; the delivered block is recorded only once the Agent accepts the turn
  recordSliceInclusions(tx, slice.includedIds, prefix.tokens, at)
  // The whole current block, for an adapter that has to open a new native conversation this turn
  const full = packed.prefix.length || packed.awaitingConfirmation || habits.length ? renderMemoryPrefix({ ...withHabits, delivered: null }).text : undefined
  if (!prefix.text && !slice.text && !full) return undefined
  return {
    ...(prefix.text ? { block: prefix.text } : {}),
    ...(slice.text ? { slice: slice.text } : {}),
    ...(full ? { full } : {}),
    ...(prefix.text ? { onDelivered: (t: SpaceTx, deliveredAt: number) => recordMemoryDelivery(t, input.sessionId, { digest: prefix.digest, entryIds: prefix.entryIds }, deliveredAt) } : {}),
  }
}

/**
 * Generation delivery and placeholder release write the canvas without the canvas service's onChanged callback, so
 * memory health is refreshed here, in the same transaction. Release reports the removed nodes, and with them their slots.
 */
export function memoryAwareDelivery(canvas: CanvasDeliveryPort<SpaceTx>, now: () => number): CanvasDeliveryPort<SpaceTx> {
  return {
    deliverOutput(tx, input) {
      const outcome = canvas.deliverOutput(tx, input)
      refreshMemoryHealth(tx, now())
      return outcome
    },
    ...(canvas.reservePlaceholder ? { reservePlaceholder: (tx: SpaceTx, input: { bindingId: string }) => canvas.reservePlaceholder!(tx, input) } : {}),
    ...(canvas.batchStepWanted ? { batchStepWanted: (tx: SpaceTx, input: { jobId: string }) => canvas.batchStepWanted!(tx, input) } : {}),
    ...(canvas.releasePlaceholders ? {
      releasePlaceholders(tx: SpaceTx, input: { jobId: string; byAgent?: boolean }) {
        canvas.releasePlaceholders!(tx, input)
        refreshMemoryHealth(tx, now())
      },
    } : {}),
  }
}
