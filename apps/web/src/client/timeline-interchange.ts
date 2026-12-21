import type { MediaTaskView, MethodResult } from '@vis/protocol'
import type { TimelineInterchangeHost } from '@vis/timeline-ui'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { pickDirectory } from './desktop-bridge'
import { actionMessages } from './messages'
import { RpcError } from './rpc'
import type { SpaceConnection } from './space'

const rid = () => `web-${crypto.randomUUID()}`

/** The editable export tasks of one timeline node, newest first */
export function interchangeTasks(conn: SpaceConnection, nodeId: string): MediaTaskView[] {
  return [...conn.getView().state.mediaTasks.values()].filter(task => task.nodeId === nodeId && task.operation === 'timeline.exportInterchange').sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * RFC 0058 1.4: editable timeline export into a folder on this machine. Only a local studiod offers it; progress
 * arrives through mediaTask events in the connection's state, and the follow loop below only waits for the end.
 */
export function timelineInterchangeHost(conn: SpaceConnection, nodeId: string, locale: Locale, assertProject: () => void): TimelineInterchangeHost {
  return {
    tasks: interchangeTasks(conn, nodeId),
    async pickFolder(defaultPath) {
      assertProject()
      // Where the system dialog cannot open, the dialog asks the author to paste the folder instead
      const result = await pickDirectory(conn.rpc, defaultPath)
      if (result.unsupported) return { unsupported: true }
      return result.cancelled ? undefined : result.path
    },
    async export(expectedRevision, request, onStarted) {
      assertProject()
      const slot = conn.getView().state.nodes.get(nodeId)?.slots.find(slot => slot.slotKey === 'main')
      if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
      let task = await conn.rpc.call<MediaTaskView>('timeline.exportInterchange', { requestId: rid(), nodeId, slotId: slot.slotId, expectedRevision, ...request, locale })
      conn.recordMediaTask(task)
      onStarted(task.taskId)
      while (task.status === 'queued' || task.status === 'running') {
        task = await conn.rpc.call<MediaTaskView>('media.get', { taskId: task.taskId, waitMs: 30_000 })
        conn.recordMediaTask(task)
      }
      // The task's error code is its failure reason; carrying it as data.reason lets describeError translate it
      if (task.status === 'failed') throw new RpcError(task.error?.code ?? 'media.process_failed', task.error?.message ?? '', { reason: task.error?.code ?? 'media.process_failed' })
      return task
    },
    async cancel(taskId) {
      assertProject()
      await conn.rpc.call('media.cancel', { taskId })
    },
    copyText: text => navigator.clipboard.writeText(text),
    // By task ID only: studiod opens the folder the succeeded task recorded, never a path from here
    async reveal(taskId) {
      assertProject()
      return (await conn.rpc.call<MethodResult<'fs.reveal'>>('fs.reveal', { mediaTaskId: taskId })).revealed
    },
  }
}
