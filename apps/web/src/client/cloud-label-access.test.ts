import { describe, expect, it } from 'vitest'
import type { LibraryAsset } from '@vis/protocol'
import { assetEditSession } from '../../../../packages/library/ui/src/media/asset-session'
import { DESKTOP_HOST } from './cloud-capabilities'
import { cloudDraftScope } from './cloud-drafts'
import { cloudLabelAccess } from './cloud-label-access'

const EDITOR = { role: 'editor', write: true, exportReady: true, assetUpload: true }
const VIEWER = { role: 'viewer', write: false, exportReady: false, assetUpload: false }
function connection() {
  const listeners = new Set<() => void>()
  let view: any = { ready: true, space: { spaceId: 'p' }, userId: 'alice', cloudCapabilities: EDITOR }
  return {
    conn: { getView: () => view, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } } as any,
    set(patch: object) { view = { ...view, ...patch }; for (const listener of listeners) listener() },
  }
}
const asset = { assetId: 'a', kind: 'image', displayName: 'A', category: null, tags: [], revision: 1, userFields: [] } as unknown as LibraryAsset

describe('label rights over a cloud connection', () => {
  it('counts every loss, also one restored before anything rendered', () => {
    const { conn, set } = connection()
    const access = cloudLabelAccess(conn, DESKTOP_HOST)
    const stop = access.watch()
    const alice = cloudDraftScope('p', 'alice')
    expect([access.editable(alice), access.generation()]).toEqual([true, 0])
    set({ cloudCapabilities: VIEWER })
    set({ cloudCapabilities: EDITOR })
    expect([access.editable(alice), access.generation()]).toEqual([true, 1])
    // Another person takes over the connection: nothing of the first may be sent, also after they come back
    set({ userId: 'bob' })
    expect([access.editable(alice), access.editable(cloudDraftScope('p', 'bob')), access.generation()]).toEqual([false, true, 2])
    set({ userId: 'alice' })
    expect([access.editable(alice), access.generation()]).toEqual([true, 3])
    stop()
  })

  it('drops the drafts of a connection whose access ended, with no workspace left to do it', () => {
    const { conn, set } = connection()
    cloudLabelAccess(conn, DESKTOP_HOST).watch()
    const scope = cloudDraftScope('p', 'alice')
    assetEditSession(scope, 'preview', asset).edit({ name: 'private' })
    set({ ready: false, cloudEnded: 'disconnected', userId: undefined })
    expect(assetEditSession(scope, 'preview', asset).view().dirty).toBe(true)
    // A refused ticket ends access on a connection that had already dropped
    set({ cloudEnded: 'access_ended', space: undefined, cloudCapabilities: undefined })
    expect(assetEditSession(scope, 'preview', asset).view()).toMatchObject({ dirty: false, draft: { name: 'A' } })
  })
})
