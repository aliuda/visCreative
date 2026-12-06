import { asc, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { KIND_ORDER, readAnchors } from './entries'

const HEADINGS: Record<(typeof KIND_ORDER)[number], string> = {
  do_not: 'Do not', decision_log: 'Decisions', visual_directive: 'Visual directives',
  continuity_fact: 'Continuity', world_rule: 'World rules', production_note: 'Production notes',
}

// The export speaks the Memory tab's words, never the stored enums
function tier(entry: { kind: string; status: string }): string {
  if (entry.status === 'superseded' || entry.status === 'archived') return entry.status
  return entry.status === 'pinned' || (entry.kind === 'do_not' && entry.status === 'active') ? 'always loaded' : 'on demand'
}
const ROLE = { subject: '', reference: 'reference', rejected: 'rejected option' } as const
const STALE = { gone: 'deleted', changed: 'changed', ambiguous: 'text changed' } as const

// Markdown control characters in entry text are escaped so an entry cannot restructure the file.
const inline = (text: string) => text.replace(/[\\`*_[\]#<>|]/g, char => `\\${char}`).replace(/\r?\n/g, ' ')
const block = (text: string) => text.split(/\r?\n/).map(line => inline(line)).join('  \n')

/**
 * A read-only MEMORY.md grouped by kind. It carries no session ids, local paths or telemetry, and it is never read
 * back: SQLite stays the only source of truth.
 */
export function renderMemoryMarkdown(tx: SpaceTx): string {
  const entries = tx.select().from(s.memoryEntries).orderBy(asc(s.memoryEntries.createdAt), asc(s.memoryEntries.id)).all()
  const out = ['# Project memory', '']
  for (const kind of KIND_ORDER) {
    const group = entries.filter(entry => entry.kind === kind)
    if (!group.length) continue
    out.push(`## ${HEADINGS[kind]}`, '')
    for (const entry of group) {
      const flags = [tier(entry), ...(entry.locked ? ['locked'] : []), ...(entry.staleReason ? ['needs attention'] : [])]
      out.push(`### ${inline(entry.title)}`, '', `\`${entry.id}\` · ${flags.join(' · ')}`, '', block(entry.statement), '')
      if (entry.rationale) out.push(`Why: ${block(entry.rationale)}`, '')
      if (entry.authorQuote) out.push(...entry.authorQuote.split(/\r?\n/).map(line => `> ${inline(line)}`), '')
      if (entry.rejectedOptions.length) out.push('Rejected:', ...entry.rejectedOptions.map(option => `- ${inline(option.label)}: ${inline(option.reason)}`), '')
      const anchors = readAnchors(tx, entry.id)
      if (anchors.length) out.push(`Linked to: ${anchors.map(anchor => {
        const notes = [ROLE[anchor.role], anchor.staleReason ? STALE[anchor.staleReason] : ''].filter(Boolean)
        return `${inline(anchor.frozen.label)}${notes.length ? ` (${notes.join(', ')})` : ''}`
      }).join('; ')}`, '')
    }
  }
  if (!entries.length) out.push('No entries yet.', '')
  return out.join('\n')
}
