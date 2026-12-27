import { clearTagDraftScope } from '@vis/library-ui'
import { deriveCloudCapabilities, type CloudHostFlags } from './cloud-capabilities'
import { cloudDraftScope } from './cloud-drafts'
import type { SpaceConnection } from './space'

type AccessConnection = Pick<SpaceConnection, 'getView' | 'subscribe'>

/**
 * Who may edit labels over one connection, followed from the connection itself. A role can be lost and restored, or the
 * connection pass to another person, faster than the screen renders and while no editor is open, so requests in flight
 * compare `generation` instead of asking whether editing is allowed again by now.
 */
export function cloudLabelAccess(conn: AccessConnection, flags: CloudHostFlags) {
  const scopes = new Set<string>()
  let generation = 0
  let editor: string | null = null
  const check = () => {
    const view = conn.getView()
    const scope = view.ready && !view.cloudEnded && view.space ? cloudDraftScope(view.space.spaceId, view.userId) : null
    if (scope) scopes.add(scope)
    const now = scope && deriveCloudCapabilities(view.cloudCapabilities, flags).edit ? scope : null
    if (now !== editor && editor !== null) generation++
    editor = now
    // Here, because the workspace may already be gone by the time it could react
    if (view.cloudEnded === 'access_ended') { for (const each of scopes) clearTagDraftScope(each); scopes.clear() }
  }
  check()
  return {
    /** Keeps following the connection; returns the unsubscribe function */
    watch() { check(); return conn.subscribe(check) },
    /** Whether the person this scope belongs to may edit right now */
    editable(scope: string) { check(); return editor === scope },
    generation() { check(); return generation },
  }
}
