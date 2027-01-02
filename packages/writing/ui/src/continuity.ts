/**
 * RFC 0059 Phase 2: author-triggered continuity check prompt.
 * Criteria come strictly from the author's own memory, settings, skills and earlier chapters — never built-in taste.
 */
export function buildContinuityCheckPrompt(chapter: { nodeId: string; slotId: string; title: string }): string {
  return [
    'Writing task: continuity_check',
    `nodeId: ${chapter.nodeId}`,
    `slotId: ${chapter.slotId}`,
    `Chapter: ${JSON.stringify(chapter.title)}`,
    'Read the writing guide, this chapter, the work memory (memory.query), and settings (entity.list).',
    'Check this chapter for continuity contradictions only against facts recorded in the author’s memory, settings, skills, and earlier chapters. Never score or judge prose quality, voice, or taste.',
    'For every contradiction you find, report verbatim quotes from both sides (the passage in this chapter and the conflicting memory, setting, or earlier chapter passage).',
    'Do not edit the chapter directly. Submit any suggested text fixes only through text.propose for the author to review.',
  ].join('\n')
}
