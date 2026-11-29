import type { SlotView } from '@vis/protocol'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { actionMessages } from './messages'
import type { SpaceView } from './space'
import { personOf } from './collaboration'

/**
 * Who wrote a slot revision, for conflict notices and attribution (RFC 0053). Agent writes name their session;
 * a host user resolves through the host's people map, and an id missing from it is a former member.
 * Local projects have no people map and no userId, so they keep showing only session titles.
 */
export function writerName(view: SpaceView, writer: SlotView['writer'], locale: Locale): string | undefined {
  if (!writer) return undefined
  if (writer.actor === 'agent') return writer.sessionId ? view.state.sessions.get(writer.sessionId)?.title : undefined
  if (writer.actor === 'user' && writer.userId) return personOf(view.people, writer.userId)?.name ?? messagesFor(actionMessages, locale).formerMember
  return undefined
}

export function mainWriterName(view: SpaceView, nodeId: string, locale: Locale): string | undefined {
  return writerName(view, view.state.nodes.get(nodeId)?.slots.find(slot => slot.slotKey === 'main')?.writer, locale)
}
