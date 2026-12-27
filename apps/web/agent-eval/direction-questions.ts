const subject = /方向|方案|版本|风格|思路|路线|\b(?:direction|option|version|style|approach|look|mood)s?\b/i
const asksAuthor = [
  // The chooser and the choice share one clause.
  /[你您][^，,；;：:]*(?:选|挑|想要|喜欢|倾向|偏好)[^，,；;：:]*(?:哪|还是)/,
  /哪一?(?:个|种|条|版|款)[^，,；;：:]*(?:方向|方案|版本|风格|思路|路线)/,
  /(?:方向|方案|版本|风格|思路|路线)[^，,；;：:]*还是[^，,；;：:]*(?:方向|方案|版本|风格|思路|路线)/,
  /\bwhich\b[^,;:]*\b(?:direction|option|version|style|approach|look|mood|one)\b/i,
  /\b(?:do|would) you (?:prefer|like|want)\b[^;:]*\bor\b/i,
]
const request = /请(?:您|你)?先?(?:选|挑)|\bplease (?:choose|pick|select)\b/i
const maybeRequest = /请(?:您|你)?先?确认/
const negated = /(?<!有)没有?|不再|不会|不用|不必|无需|(?<![特分类区级])别|\b(?:not|never|won't|no need)\b/i

/**
 * Sentences that ask the author to pick a direction. A clear question or request counts as asked. A question that only
 * touches on a direction or on alternatives is unclear, as is a clear pattern outside a question.
 */
export function directionQuestions(replies: readonly string[]): { asked: string[]; unclear: string[] } {
  const asked: string[] = [], unclear: string[] = []
  for (const sentence of replies.flatMap(reply => reply.split(/(?<=[。！？!?\n])/)).map(text => text.trim()).filter(Boolean)) {
    const clauses = sentence.split(/[，,；;：:]/).filter(clause => !negated.test(clause))
    const question = /[?？]$/.test(sentence)
    const last = sentence.split(/[，,；;：:]/).at(-1)!
    const choice = clauses.some(clause => asksAuthor.some(pattern => pattern.test(clause)))
    if (choice && question || clauses.some(clause => request.test(clause))) asked.push(sentence)
    else if (choice || question && clauses.includes(last) && (subject.test(last) || /哪|还是/.test(last)) || clauses.some(clause => maybeRequest.test(clause) && subject.test(clause))) unclear.push(sentence)
  }
  return { asked, unclear }
}
