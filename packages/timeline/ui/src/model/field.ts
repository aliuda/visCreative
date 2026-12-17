/**
 * React key for one part of the clip inspector. Siblings keyed by the bare clip ID collide (the transform panel and the
 * clip fields), which leaves stale duplicates mounted that commit onto the wrong clip.
 */
export const inspectorKey = (clipId: string, part: 'transform' | 'fields' | 'beats') => `${clipId}:${part}`

/** Typed text in an inspector field together with the clip it was typed for. */
export type FieldDraft = { owner: string | undefined; text: string }

/**
 * The text a blurring field should commit, or null. A draft typed for one clip is never committed to another, even
 * when both show the same value (two clips at speed 1): the selection can change under a focused field.
 */
export function fieldCommit(draft: FieldDraft, field: { owner: string | undefined; value: string; disabled?: boolean | undefined }): string | null {
  if (field.disabled || draft.owner !== field.owner || draft.text === field.value) return null
  return draft.text
}
