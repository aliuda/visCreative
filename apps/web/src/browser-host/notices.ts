import { pushNotice, type Notice } from '../client/actions'

/**
 * The child's notices. They carry project content (a revision conflict keeps the author's whole draft to copy), so
 * they belong to the project's access: clear() drops them all when it ends, and nothing is added afterwards.
 */
export function createProjectNotices(options: { ended(): boolean; setTimeout?(callback: () => void, ms: number): unknown }) {
  const schedule = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms))
  const listeners = new Set<() => void>()
  let list: readonly Notice[] = []
  let nextId = 0
  const emit = () => { for (const listener of listeners) listener() }
  const dismiss = (id: number) => {
    if (!list.some(notice => notice.id === id)) return
    list = list.filter(notice => notice.id !== id)
    emit()
  }
  return {
    getSnapshot: () => list,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify(notice: Omit<Notice, 'id'>) {
      if (options.ended()) return
      const id = ++nextId
      list = pushNotice(list, { ...notice, id })
      // A draft to copy stays until the author closes it; everything else fades.
      if (!notice.copy) schedule(() => dismiss(id), notice.durationMs ?? 6000)
      emit()
    },
    dismiss,
    clear() {
      if (!list.length) return
      list = []
      emit()
    },
  }
}

export type ProjectNotices = ReturnType<typeof createProjectNotices>
