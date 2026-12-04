import { describe, expect, it } from 'vitest'
import { DESKTOP_HOST, deriveCloudCapabilities, WEBSITE_HOST } from './cloud-capabilities'
import { parseHostChanged, type EffectiveCapabilities } from './collaboration'

// W4 §6.6: the UI's capability matrix from runtime.hello capabilities and the host's own flags.
const effective = (role: EffectiveCapabilities['role'], flags: Partial<Omit<EffectiveCapabilities, 'role'>> = {}): EffectiveCapabilities =>
  ({ role, write: true, exportReady: true, assetUpload: true, ...flags })

describe('deriveCloudCapabilities', () => {
  it.each(['owner', 'admin', 'editor'] as const)('gives a writing %s every row its host allows', role => {
    expect(deriveCloudCapabilities(effective(role), WEBSITE_HOST)).toEqual({
      view: true, mediaDownload: true, comment: true, edit: true, assetUpload: true, timelineExport: true, packageTransfer: false,
    })
    expect(deriveCloudCapabilities(effective(role), DESKTOP_HOST).packageTransfer).toBe(true)
  })

  it('lets a reviewer read and comment but never write', () => {
    for (const host of [WEBSITE_HOST, DESKTOP_HOST]) {
      expect(deriveCloudCapabilities(effective('reviewer'), host)).toEqual({
        view: true, mediaDownload: true, comment: true, edit: false, assetUpload: false, timelineExport: false, packageTransfer: false,
      })
    }
  })

  it('lets a viewer only read, preview and download', () => {
    expect(deriveCloudCapabilities(effective('viewer'), DESKTOP_HOST)).toEqual({
      view: true, mediaDownload: true, comment: false, edit: false, assetUpload: false, timelineExport: false, packageTransfer: false,
    })
  })

  it('turns every writing row off for a read-only device scope, comments included only by role', () => {
    expect(deriveCloudCapabilities(effective('owner', { write: false }), DESKTOP_HOST)).toEqual({
      view: true, mediaDownload: true, comment: true, edit: false, assetUpload: false, timelineExport: false, packageTransfer: false,
    })
  })

  it('needs exportReady for export and both host and team flags for uploads', () => {
    expect(deriveCloudCapabilities(effective('editor', { exportReady: false }), WEBSITE_HOST).timelineExport).toBe(false)
    expect(deriveCloudCapabilities(effective('editor', { assetUpload: false }), WEBSITE_HOST).assetUpload).toBe(false)
    expect(deriveCloudCapabilities(effective('editor'), { assetUpload: false, packageTransfer: false }).assetUpload).toBe(false)
  })

  it('keeps an older host as it was: the host refuses edits itself and nothing new is offered', () => {
    expect(deriveCloudCapabilities(undefined, DESKTOP_HOST)).toEqual({
      view: true, mediaDownload: false, comment: true, edit: true, assetUpload: false, timelineExport: false, packageTransfer: false,
    })
  })

  it('follows a live downgrade from runtime.hostChanged', () => {
    const before = deriveCloudCapabilities(effective('editor'), WEBSITE_HOST)
    const changed = parseHostChanged({ capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    expect(changed).toEqual({ effective: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    const after = deriveCloudCapabilities(changed!.effective, WEBSITE_HOST)
    expect(before.edit && before.assetUpload).toBe(true)
    expect(after).toMatchObject({ edit: false, comment: false, assetUpload: false, timelineExport: false, mediaDownload: true })
  })

  it('refuses a partial effective set in runtime.hostChanged', () => {
    expect(parseHostChanged({ capabilities: { collaboration: true, role: 'editor' } })).toBeNull()
    expect(parseHostChanged({ capabilities: { collaboration: true } })).toEqual({ collaboration: true })
  })
})
