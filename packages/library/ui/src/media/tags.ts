export function parseTags(value: string): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  for (const part of value.split(/[,，]/)) {
    const tag = part.trim()
    if (!tag) continue
    const normalized = tag.toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    tags.push(tag)
  }
  return tags
}

export const formatTags = (tags: readonly string[]) => tags.join(', ')
