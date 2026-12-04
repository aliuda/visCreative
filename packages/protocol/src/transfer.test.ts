import { expect, it } from 'vitest'
import { CloudErrorEnvelope, CloudOpStatus, METHODS, describeCapability, downloadImportReplayFixture, isTransferMethod, manifestSizeBlockFixture,
  transferChecklistFixture, transferDialogFixtures, transferReasonFixtures, type TransferMethodName } from './index'

it('exposes exactly the Desktop transfer commands to the UI caller', () => {
  const names: TransferMethodName[] = ['cloud.uploadStart', 'cloud.uploadStatus', 'cloud.transferPreview', 'cloud.transferStart', 'cloud.downloadStart',
    'cloud.transferStatus', 'cloud.transferResume', 'cloud.transferCancel', 'cloud.downloadImport', 'cloud.transferTrashSource']
  expect(Object.keys(METHODS).filter(isTransferMethod).sort()).toEqual(names.sort())
  for (const name of names) {
    expect(METHODS[name].callers).toEqual(['ui'])
    expect(describeCapability(name, 'agent')).toBeUndefined()
  }
  const { id } = transferDialogFixtures.progress
  expect(METHODS['cloud.transferTrashSource'].params.safeParse({ id }).success).toBe(false)
  expect(METHODS['cloud.transferTrashSource'].params.safeParse({ id, confirm: false }).success).toBe(false)
})

it('parses the public dialog fixtures and keeps grants and device credentials outside the status result', () => {
  for (const item of [transferChecklistFixture, manifestSizeBlockFixture]) expect(METHODS['cloud.transferPreview'].result.parse(item)).toEqual(item)
  for (const item of Object.values(transferDialogFixtures)) {
    expect(METHODS['cloud.transferStatus'].result.parse({ ...item, grant: {}, token: 'extra' })).toEqual(item)
  }
  expect(METHODS['cloud.downloadImport'].result.parse(downloadImportReplayFixture)).toEqual(downloadImportReplayFixture)
  for (const error of transferReasonFixtures) expect(CloudErrorEnvelope.parse({ error: { ...error, message: 'Transfer failed' } }).error.reason).toBe(error.reason)
})

it('requires a nullable preRestoreFile field in a succeeded restore result', () => {
  const op = { opId: 'a'.repeat(64), kind: 'restore', state: 'succeeded', createdAt: '', expiresAt: '' }
  for (const preRestoreFile of [null, 'backups/pre-restore.db']) {
    const status = { ...op, result: { preRestoreFile } }
    expect(CloudOpStatus.parse(status)).toEqual(status)
  }
  for (const result of [{ preRestoreFile: 123 }, {}]) {
    expect(CloudOpStatus.safeParse({ ...op, result }).success).toBe(false)
  }
})

it('uses scalar limits for project names and MIME and a UTF-16 limit for upload filenames', () => {
  const start = METHODS['cloud.transferStart'].params
  const intent = { spaceId: 'space', teamId: 'team', includeHistory: false }
  const scalar = String.fromCodePoint(0x1f3ac)
  expect(start.parse({ ...intent, name: ' ' + scalar.repeat(80) + ' ' }).name).toBe(scalar.repeat(80))
  for (const name of [scalar.repeat(81), 'a\nb', 'a\u0085b', 'a\0b', 'a\ud800b']) expect(start.safeParse({ ...intent, name }).success).toBe(false)
  const upload = METHODS['cloud.uploadStart'].params
  const file = { projectId: 'a'.repeat(64), size: 1, name: 'image.png', kind: 'image' }
  expect(upload.safeParse({ ...file, mime: scalar.repeat(127) }).success).toBe(true)
  expect(upload.safeParse({ ...file, mime: scalar.repeat(128) }).success).toBe(false)
  expect(upload.safeParse({ ...file, name: scalar.repeat(128) + '.png', mime: 'image/png' }).success).toBe(false)
})

it('accepts an optional bounded action ID only on the three Desktop starts', () => {
  const projectId = 'a'.repeat(64)
  const starts = [
    [METHODS['cloud.uploadStart'].params, { projectId, name: 'a.png', size: 4, kind: 'image', mime: 'image/png' }],
    [METHODS['cloud.transferStart'].params, { spaceId: 'space', teamId: 'team', name: 'Film', includeHistory: false }],
    [METHODS['cloud.downloadStart'].params, { projectId, includeHistory: true }],
  ] as const
  for (const [schema, params] of starts) {
    expect(schema.parse(params)).toEqual(params)
    expect(schema.parse({ ...params, clientActionId: 'retry' })).toHaveProperty('clientActionId', 'retry')
    expect(schema.safeParse({ ...params, clientActionId: '' }).success).toBe(false)
    expect(schema.safeParse({ ...params, clientActionId: 'a'.repeat(129) }).success).toBe(false)
  }
  expect(METHODS['cloud.transferPreview'].params.safeParse({ spaceId: 'space', includeHistory: false, clientActionId: 'retry' }).success).toBe(false)
})
