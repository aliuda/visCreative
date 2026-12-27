import { clearTagDraftScopes } from '@vis/library-ui'

const PREFIX = 'cloud:'
// Counts sign-ins on this page. A host from before user ids still gets a scope no later account can open.
let session = 1

/**
 * Where a cloud project keeps unsaved asset labels: per signed-in person and project, so opening the same project under
 * another account finds nothing. It stays the same while the host object is recreated for a new role.
 */
export const cloudDraftScope = (projectId: string, userId: string | undefined) => `${PREFIX}${JSON.stringify([session, userId ?? null, projectId])}`

/** Signing out drops the drafts of every cloud project, also of those that are not open */
export function endCloudDrafts() {
  session++
  clearTagDraftScopes(PREFIX)
}
