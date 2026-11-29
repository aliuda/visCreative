import type { SceneDoc } from '@vis/protocol'

export type SceneConflictGroup = { onlyMine: string[]; onlyTheirs: string[]; changed: string[] }
export type SceneConflictSummary = { objects: SceneConflictGroup; views: SceneConflictGroup }

function compare<T extends { id: string; name: string }>(mine: readonly T[], theirs: readonly T[]): SceneConflictGroup {
  const other = new Map(theirs.map(item => [item.id, item]))
  const own = new Set(mine.map(item => item.id))
  return {
    onlyMine: mine.filter(item => !other.has(item.id)).map(item => item.name),
    onlyTheirs: theirs.filter(item => !own.has(item.id)).map(item => item.name),
    changed: mine.filter(item => other.has(item.id) && JSON.stringify(item) !== JSON.stringify(other.get(item.id))).map(item => item.name),
  }
}

/** RFC 0053: what differs between the author's kept draft and the version that won, by object and view name. */
export function sceneConflictSummary(mine: SceneDoc, theirs: SceneDoc): SceneConflictSummary {
  return { objects: compare(mine.objects, theirs.objects), views: compare(mine.views, theirs.views) }
}
