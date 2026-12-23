import { appendNotice } from '@vis/workbench-core'
import { and, eq, spaceSchema as s, sql, type SpaceDb } from '@vis/storage'

// RFC 0058 1.3: the first time a session's Agent receives inspection results, transcript text or beats, the session says so
// once. Per session, because sessions run different agents with different model providers; never blocking.
export const EVIDENCE_NOTICE = 'agent_evidence_shared'
const MESSAGE = 'What the Agent reads from your media (frames, transcripts, shot labels, captions, timeline comments, beats and audio levels) is sent to its model provider. The analysis itself runs on this computer, though a transcript made earlier with OpenAI may be reused.'

/** Record the notice unless the session already has it; true when this call wrote it */
export function shareEvidenceNotice(db: SpaceDb, sessionId: string, turnId: string, now: number): boolean {
  return db.transaction(tx => {
    const shown = tx.select({ itemId: s.transcriptEntries.itemId }).from(s.transcriptEntries).where(and(
      eq(s.transcriptEntries.sessionId, sessionId), eq(s.transcriptEntries.kind, 'notice'),
      sql`json_extract(${s.transcriptEntries.payload}, '$.code') = ${EVIDENCE_NOTICE}`,
    )).limit(1).get()
    if (shown) return false
    appendNotice(tx, sessionId, turnId, EVIDENCE_NOTICE, MESSAGE, now)
    return true
  }, { behavior: 'immediate' })
}
