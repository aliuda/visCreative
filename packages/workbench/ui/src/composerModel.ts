import { skillKey } from '@vis/protocol'

/** Sentinel character occupying one linear offset per inline skill capsule. */
export const SKILL_SENTINEL = '\uFFFC'

export type ComposerSegment =
  | { kind: 'text'; text: string }
  | { kind: 'skill'; name: string }

/** Merges adjacent text segments and drops empty text segments. */
export function normalizeSegments(segments: readonly ComposerSegment[]): ComposerSegment[] {
  const out: ComposerSegment[] = []
  for (const seg of segments) {
    if (seg.kind === 'text') {
      if (!seg.text) continue
      const prev = out.at(-1)
      if (prev?.kind === 'text') prev.text += seg.text
      else out.push({ kind: 'text', text: seg.text })
    } else {
      out.push({ kind: 'skill', name: seg.name })
    }
  }
  return out
}

/** Projects segments to a flat string where each skill capsule is one SKILL_SENTINEL character. */
export function segmentsToLinear(segments: readonly ComposerSegment[]): string {
  return segments.map(seg => seg.kind === 'text' ? seg.text : SKILL_SENTINEL).join('')
}

/** Plain text with all inline skill capsules removed (used for draft storage and empty checks). */
export function segmentsToPlainText(segments: readonly ComposerSegment[]): string {
  return segments.map(seg => seg.kind === 'text' ? seg.text : '').join('')
}

/**
 * Serializes the message body sent to studiod:
 * - Leading skills (before any non-whitespace text) are omitted from text because they are sent in `skills`,
 *   keeping prompts starting cleanly with the author's words.
 * - Skills embedded after text stay inline as `/name` so both the Agent and the sent message keep their position.
 */
export function segmentsToSendText(segments: readonly ComposerSegment[]): string {
  let seenText = false
  let out = ''
  for (const seg of segments) {
    if (seg.kind === 'text') {
      if (!seenText) {
        const trimmed = seg.text.trimStart()
        if (trimmed) {
          seenText = true
          out += trimmed
        }
      } else {
        out += seg.text
      }
    } else if (seenText) {
      if (out && !/\s$/.test(out)) out += ' '
      out += `/${seg.name}`
    }
  }
  return out.trim()
}

/** Replaces a linear [start, end) slice with replacement segments and returns the updated segments and caret offset. */
export function replaceLinearRange(
  segments: readonly ComposerSegment[],
  start: number,
  end: number,
  replacement: readonly ComposerSegment[],
): { segments: ComposerSegment[]; caret: number } {
  const from = Math.max(0, Math.min(start, end))
  const to = Math.max(from, end)
  const before: ComposerSegment[] = []
  const after: ComposerSegment[] = []
  let offset = 0
  for (const seg of segments) {
    if (seg.kind === 'skill') {
      const next = offset + 1
      if (next <= from) before.push(seg)
      else if (offset >= to) after.push(seg)
      offset = next
      continue
    }
    const next = offset + seg.text.length
    if (next <= from) {
      before.push(seg)
    } else if (offset >= to) {
      after.push(seg)
    } else {
      if (from > offset) before.push({ kind: 'text', text: seg.text.slice(0, from - offset) })
      if (to < next) after.push({ kind: 'text', text: seg.text.slice(to - offset) })
    }
    offset = next
  }
  const normalizedBefore = normalizeSegments(before)
  const normalizedReplacement = normalizeSegments(replacement)
  const caret = segmentsToLinear(normalizedBefore).length + segmentsToLinear(normalizedReplacement).length
  return { segments: normalizeSegments([...normalizedBefore, ...normalizedReplacement, ...after]), caret }
}

/** Removes any skill matching `name` (by normalized skillKey) from segments. */
export function removeSkillSegment(segments: readonly ComposerSegment[], name: string): ComposerSegment[] {
  const key = skillKey(name)
  return normalizeSegments(segments.filter(seg => seg.kind !== 'skill' || skillKey(seg.name) !== key))
}

/**
 * Keeps segments in sync with external `selectedSkills` changes (removals, renames/case updates, or externally added skills)
 * without moving skills that are already placed inline.
 */
export function reconcileSelectedSkills(
  segments: readonly ComposerSegment[],
  selectedNames: readonly string[],
): ComposerSegment[] {
  const wanted = new Map<string, string>()
  for (const name of selectedNames) {
    const key = skillKey(name)
    if (!wanted.has(key)) wanted.set(key, name)
  }
  const present = new Set<string>()
  const kept: ComposerSegment[] = []
  for (const seg of segments) {
    if (seg.kind === 'text') {
      kept.push(seg)
      continue
    }
    const key = skillKey(seg.name)
    const canonical = wanted.get(key)
    if (!canonical || present.has(key)) continue
    present.add(key)
    kept.push({ kind: 'skill', name: canonical })
  }
  const missingLeading: ComposerSegment[] = []
  for (const [key, name] of wanted) {
    if (!present.has(key)) missingLeading.push({ kind: 'skill', name })
  }
  return normalizeSegments([...missingLeading, ...kept])
}

/** Rebuilds segments when an external action updates the draft text (examples, Save as skill, draft switch, clear after send). */
export function reconcileExternalText(
  segments: readonly ComposerSegment[],
  nextText: string,
): ComposerSegment[] {
  if (segmentsToPlainText(segments) === nextText) return normalizeSegments(segments)
  const existingSkills = segments.filter((seg): seg is { kind: 'skill'; name: string } => seg.kind === 'skill')
  if (!nextText) return existingSkills
  return normalizeSegments([...existingSkills, { kind: 'text', text: nextText }])
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parses a sent user message's `text` and `skills` back into inline segments:
 * - Skills written inline as `/name` stay at their exact inline position.
 * - Remaining skills (such as leading skills stripped from `text` on send) appear at the start of the message.
 */
export function parseSentMessageSegments(text: string, skills: readonly string[] | undefined): ComposerSegment[] {
  if (!skills?.length) return text ? [{ kind: 'text', text }] : []
  const byKey = new Map<string, string>()
  for (const name of skills) {
    const key = skillKey(name)
    if (!byKey.has(key)) byKey.set(key, name)
  }
  // Match longer skill names first so prefixes never shadow longer names
  const sorted = [...byKey.values()].sort((a, b) => b.length - a.length)
  const pattern = new RegExp(`(^|[\\s\\u3000])/(${sorted.map(escapeRegExp).join('|')})(?=$|[\\s\\p{P}])`, 'giu')
  const matched = new Set<string>()
  const body: ComposerSegment[] = []
  let lastIndex = 0
  for (const match of text.matchAll(pattern)) {
    const prefix = match[1] ?? ''
    const rawName = match[2] ?? ''
    const canonical = byKey.get(skillKey(rawName))
    if (!canonical) continue
    const slashIndex = (match.index ?? 0) + prefix.length
    if (slashIndex > lastIndex) body.push({ kind: 'text', text: text.slice(lastIndex, slashIndex) })
    body.push({ kind: 'skill', name: canonical })
    matched.add(skillKey(canonical))
    lastIndex = slashIndex + 1 + rawName.length
  }
  if (lastIndex < text.length) body.push({ kind: 'text', text: text.slice(lastIndex) })
  const leading: ComposerSegment[] = []
  for (const [key, name] of byKey) {
    if (!matched.has(key)) leading.push({ kind: 'skill', name })
  }
  return normalizeSegments([...leading, ...body])
}
