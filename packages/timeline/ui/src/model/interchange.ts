import type { InterchangeFormat, MediaTaskView } from '@vis/protocol'

// RFC 0058 1.4: what the editable export dialog decides without React

/**
 * Formats whose round trip in the target software is signed off. FCPXML ships in 1.4B after its Final Cut Pro
 * sign-off; until then only a local verification override shows it.
 */
export const INTERCHANGE_SIGNED_OFF: Record<InterchangeFormat, boolean> = { otio: true, fcpxml: false }
export const UNVERIFIED_KEY = 'vis.interchange.unverified'
export const FOLDER_KEY = 'vis.interchange.folder'

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>
const storage = (): Storage | undefined => { try { return globalThis.localStorage } catch { return undefined } }

/** The formats offered, signed-off ones first; one entry means the dialog shows no format choice */
export function interchangeFormats(store: Storage | undefined = storage()): { format: InterchangeFormat; verified: boolean }[] {
  let unverified = false
  try { unverified = store?.getItem(UNVERIFIED_KEY) === '1' } catch { /* storage may be blocked */ }
  return (Object.keys(INTERCHANGE_SIGNED_OFF) as InterchangeFormat[])
    .filter(format => INTERCHANGE_SIGNED_OFF[format] || unverified)
    .map(format => ({ format, verified: INTERCHANGE_SIGNED_OFF[format] }))
}

/** The folder of the last export, offered again so a series of exports goes to one place */
export function recallFolder(store: Storage | undefined = storage()): string {
  try { return store?.getItem(FOLDER_KEY) ?? '' } catch { return '' }
}
export function rememberFolder(folder: string, store: Storage | undefined = storage()): void {
  try { store?.setItem(FOLDER_KEY, folder) } catch { /* the choice just is not remembered */ }
}

/** The export a reopened dialog follows: the newest one still queued or running */
export function activeInterchange(tasks: readonly MediaTaskView[]): MediaTaskView | undefined {
  return tasks.find(task => task.status === 'queued' || task.status === 'running')
}

export type InterchangeRun =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'done'; task: MediaTaskView }
  | { kind: 'failed'; error: unknown }
  | { kind: 'cancelled' }

type Seen = { taskId: string; status: MediaTaskView['status'] } | undefined

/**
 * Whether an export the editor saw running has just ended in a way worth telling the author: succeeded or failed, not
 * cancelled (that was the author's own choice). An export already finished when first seen stays quiet.
 */
export function interchangeEnded(previous: Seen, task: MediaTaskView | undefined): boolean {
  if (!task || previous?.taskId !== task.taskId || previous.status === task.status) return false
  if (previous.status !== 'queued' && previous.status !== 'running') return false
  return task.status === 'succeeded' || (task.status === 'failed' && task.error?.code !== 'media.cancelled')
}

/** A finished task's outcome for the dialog; undefined while it runs */
export function interchangeOutcome(task: MediaTaskView | undefined): InterchangeRun | undefined {
  if (!task || task.status === 'queued' || task.status === 'running') return undefined
  if (task.status === 'succeeded') return { kind: 'done', task }
  if (task.error?.code === 'media.cancelled') return { kind: 'cancelled' }
  // The task's error code is the failure reason, which describeError translates
  return { kind: 'failed', error: { message: task.error?.message ?? '', data: { reason: task.error?.code } } }
}
