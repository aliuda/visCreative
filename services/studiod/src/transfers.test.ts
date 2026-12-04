import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buildSandboxPolicy } from '@vis/workbench-core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildPackage } from '@vis/hosting'
import type { CloudOpStatus } from '@vis/protocol'
import { createMockProvider } from '@vis/generation'
import { startStudiod, transferStagingDir, type Studiod } from './studiod'
import { listenCloudUploads } from './cloud-upload-server'
import { digestFile } from './transfer-client'
import { Transfers } from './transfers'

const projectId = 'e'.repeat(64)
const opId = 'f'.repeat(64)
const dataKey = 'd'.repeat(43)
const token = 'b'.repeat(64)
const grant = { dataKey, partSize: 8388608, dataBase: '/v1/canvas/data/ops/' + opId, expiresAt: '2030-01-01T00:00:00Z' }
const op = (kind: CloudOpStatus['kind'], state: CloudOpStatus['state'], result?: CloudOpStatus['result']): CloudOpStatus =>
  ({ opId, projectId, kind, state, createdAt: '', expiresAt: '', ...(result ? { result } : {}) })
let dir: string, daemon: Studiod, spaceId: string
let engine: Transfers
const engineWith = (http: typeof fetch) => new Transfers(join(dir, 'records'), daemon.spaces, {
  transferContext: async () => ({ token, owner: 'author', base: 'https://example.test', signal: new AbortController().signal, fetch: http }),
}, 'test')
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-transfer-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  daemon = await startStudiod({ dataDir: dir, studiodVersion: 'test', runtimes: {},
    providers: [createMockProvider()], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } })
  spaceId = daemon.spaces.create('Sample').spaceId
})
afterEach(async () => {
  await engine?.close()
  await daemon.stop('user_quit')
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

it('guards trash with the R8 fingerprint, live team, source state and confirmation', async () => {
  let live = true
  let state: CloudOpStatus['state'] = 'running'
  const http: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
    if (path.endsWith('/transfers')) return Response.json({ op: op('transfer', 'running'), projectId, files: { total: 2, toSend: 2, skipped: 0, bytesToSend: 512 } })
    if (path.endsWith('/projects/' + projectId)) return Response.json({ id: projectId, teamId: live ? 'team' : 'other', deletedAt: null })
    return Response.json(op('transfer', state, { projectId }))
  }
  engine = engineWith(http)
  const params = { spaceId, includeHistory: true, teamId: 'team', name: 'Film' }
  const { id } = await engine.startTransfer(params)
  const trash = (confirm = true) => engine.call('cloud.transferTrashSource', { id, confirm } as never)
  await expect(trash()).rejects.toThrow()
  state = 'succeeded'
  await expect(trash(false)).rejects.toThrow()
  live = false
  await expect(trash()).rejects.toThrow()
  live = true
  const recordFile = join(dir, 'records', id, 'record.json')
  const saved = readFileSync(recordFile, 'utf8')
  writeFileSync(recordFile, JSON.stringify({ ...JSON.parse(saved), requestId: 'changed' }))
  await expect(trash()).rejects.toThrow()
  writeFileSync(recordFile, saved)
  const before = daemon.spaces.spaceStateToken(spaceId)
  await engine.preview(params)
  expect(daemon.spaces.spaceStateToken(spaceId)).toBe(before)
  daemon.spaces.get(spaceId)!.canvas.apply({ kind: 'user' }, { requestId: 'edit', ops: [{ op: 'node.create', tempId: 'test', kind: 'text', content: { text: 'changed' } }] })
  await expect(trash()).rejects.toThrow()
  const next = await engine.startTransfer(params)
  await expect(engine.call('cloud.transferTrashSource', { id: next.id, confirm: true })).resolves.toEqual({ ok: true })
  expect((await daemon.spaces.listDeleted({})).spaces[0]!.spaceId).toBe(spaceId)
})

it('reuses the local import fingerprint across a crash after import and another after R3', async () => {
  const { path } = await buildPackage({ dbPath: daemon.spaces.get(spaceId)!.db.$client.name, outDir: join(dir, 'package'), includeHistory: true, actorPolicy: 'clear', copyBlobs: false })
  const manifest = await digestFile(join(path, 'manifest.json')), db = await digestFile(join(path, 'project.db'))
  const ready = op('download', 'ready', { manifest, db, totalSize: db.size, blobCount: 0 })
  let completions = 0, admissions = 0, dbReads = 0, id = '', changedGeneration = false
  const recordFile = () => join(dir, 'records', id, 'record.json')
  const remote: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname
    if (route.endsWith('/downloads')) {
      admissions++
      expect(JSON.parse(String(init!.body))).not.toHaveProperty('clientActionId')
      return Response.json({ op: op('download', 'queued') })
    }
    if (route.endsWith('/ops/' + opId)) return Response.json(op('download', 'succeeded'))
    if (route.endsWith('/resume')) return Response.json({ op: changedGeneration ? { ...ready, result: { ...ready.result, db: { ...db, sha256: 'a'.repeat(64) } } } : ready, grant })
    if (route.endsWith('/complete')) {
      const saved = JSON.parse(readFileSync(recordFile(), 'utf8'))
      expect(saved.spaceId).toBeTruthy()
      expect(saved.local).toEqual({ bytesTotal: manifest.size + db.size, bytesDone: manifest.size + db.size })
      if (!completions++) throw new Error('Lost completion reply')
      return Response.json(op('download', 'succeeded'))
    }
    expect(new Headers(init?.headers).get('X-Vis-Data-Key')).toBe(dataKey)
    const isDb = route.endsWith('/db')
    if (isDb) dbReads++
    return new Response(readFileSync(join(path, isDb ? 'project.db' : 'manifest.json')), { headers: { ETag: '"' + (isDb ? db : manifest).sha256 + '"' } })
  }
  engine = engineWith(remote)
  const selection = { projectId, includeHistory: true, clientActionId: 'download-selection' }
  id = (await engine.startDownload(selection)).id
  const importIt = () => engine.call('cloud.downloadImport', { id })
  const real = daemon.spaces.importPackage.bind(daemon.spaces)
  const spy = vi.spyOn(daemon.spaces, 'importPackage').mockRejectedValueOnce(new Error('Before local import')).mockImplementationOnce(async (params, hash) => {
    expect(JSON.parse(readFileSync(recordFile(), 'utf8')).importRequestId).toBe(params.requestId)
    await real(params, hash)
    throw new Error('Crash after import')
  })
  await expect(importIt()).rejects.toThrow('Before local import')
  const staged = join(dir, 'records', id, 'package')
  writeFileSync(join(staged, 'project.db'), 'damaged')
  changedGeneration = true
  await expect(importIt()).rejects.toThrow('changed')
  changedGeneration = false
  await expect(importIt()).rejects.toThrow('Crash after import')
  expect(dbReads).toBe(2)
  rmSync(staged, { recursive: true })
  const count = daemon.spaces.list().length
  await engine.close()
  engine = engineWith(remote)
  const result = await importIt()
  expect(JSON.parse(readFileSync(recordFile(), 'utf8')).acknowledged).toBeUndefined()
  expect(await importIt()).toEqual(result)
  expect(await importIt()).toEqual(result)
  expect(spy).toHaveBeenCalledTimes(2)
  expect(daemon.spaces.list()).toHaveLength(count)
  expect(completions).toBe(2)
  const final = { bytesTotal: manifest.size + db.size, bytesDone: manifest.size + db.size }
  expect((await engine.call('cloud.transferStatus', { id })).local).toEqual(final)
  await engine.close()
  engine = engineWith(remote)
  expect((await engine.call('cloud.transferStatus', { id })).local).toEqual(final)
  expect(await engine.startDownload(selection)).toMatchObject({ id, op: { state: 'succeeded' } })
  expect(admissions).toBe(1)
  expect(readFileSync(recordFile(), 'utf8')).not.toContain(dataKey)
})

it.each(['missing', 'zero', 'boot cleanup', 'original cloud generation'])('recovers committed legacy download progress before acknowledgement or cleanup (%s)', async mode => {
  const id = randomUUID(), importRequestId = randomUUID()
  const path = join(dir, 'records', id, 'package')
  const recordFile = join(dir, 'records', id, 'record.json')
  const host = daemon.spaces.get(spaceId)!
  host.assets.registerVersion(host.db, { staged: await host.assets.stageBytes(Buffer.from('downloaded asset')), kind: 'image', mime: 'image/png', origin: 'import' })
  mkdirSync(join(dir, 'records', id), { recursive: true })
  const { manifest } = await buildPackage({ dbPath: host.db.$client.name, outDir: path, includeHistory: true, copyBlobs: true })
  expect(manifest.blobs).toHaveLength(1)
  const manifestPath = join(path, 'manifest.json')
  const manifestBytes = readFileSync(manifestPath)
  const manifestFile = { size: manifestBytes.length, sha256: createHash('sha256').update(manifestBytes).digest('hex') }
  const db = await digestFile(join(path, 'project.db'))
  const fingerprint = createHash('sha256').update(JSON.stringify([manifestFile.sha256, db.sha256])).digest('hex')
  const imported = await daemon.spaces.importPackage({ requestId: importRequestId, path }, fingerprint)
  const record = { id, kind: 'download', opId, requestId: randomUUID(), owner: 'author', params: { projectId, includeHistory: true },
    importRequestId, packageHash: fingerprint, spaceId: imported.spaceId, ...(mode === 'zero' ? { local: { bytesDone: 0, bytesTotal: 0 } } : {}) }
  writeFileSync(recordFile, JSON.stringify(record))
  const total = manifestBytes.length + manifest.totalSize
  const expected = { bytesDone: total, bytesTotal: total }
  const saved = () => JSON.parse(readFileSync(recordFile, 'utf8'))
  const atAcknowledgement: unknown[] = []
  const complete = op('download', 'succeeded')
  const ready = op('download', 'ready', { manifest: manifestFile, db, blobCount: manifest.blobs.length, totalSize: manifest.totalSize })
  let statusReads = 0
  engine = engineWith(async input => {
    const route = new URL(String(input)).pathname
    if (route.endsWith('/complete')) atAcknowledgement.push(saved().local)
    else if (route.endsWith('/ops/' + opId)) { statusReads++; return Response.json(mode === 'original cloud generation' ? ready : complete) }
    else throw new Error('Unexpected download request')
    return Response.json(complete)
  })
  if (mode === 'boot cleanup') {
    engine.startMaintenance()
    await vi.waitFor(() => expect(existsSync(path)).toBe(false))
    expect(atAcknowledgement).toEqual([])
  } else {
    if (mode === 'original cloud generation') writeFileSync(manifestPath, JSON.stringify({ ...manifest, projectName: 'Different generation' }))
    expect(await engine.call('cloud.downloadImport', { id })).toEqual({ spaceId: imported.spaceId })
    expect(statusReads).toBe(mode === 'original cloud generation' ? 1 : 0)
    expect(atAcknowledgement).toEqual([expected])
    expect(existsSync(path)).toBe(false)
  }
  expect(saved().local).toEqual(expected)
  await engine.close()
  engine = engineWith(async () => Response.json(complete))
  expect((await engine.call('cloud.transferStatus', { id })).local).toEqual(expected)
})

it('keeps a registered legacy download pending after a transient generation lookup failure', async () => {
  const id = randomUUID()
  const folder = join(dir, 'records', id), recordFile = join(folder, 'record.json')
  const result = { manifest: { sha256: 'a'.repeat(64), size: 144 }, db: { sha256: 'c'.repeat(64), size: 463000 }, blobCount: 0, totalSize: 463000 }
  const packageHash = createHash('sha256').update(JSON.stringify([result.manifest.sha256, result.db.sha256])).digest('hex')
  mkdirSync(folder, { recursive: true })
  writeFileSync(recordFile, JSON.stringify({ id, kind: 'download', opId, owner: 'author', requestId: randomUUID(),
    params: { projectId, includeHistory: true }, spaceId, importRequestId: randomUUID(), packageHash }))
  const saved = () => JSON.parse(readFileSync(recordFile, 'utf8'))
  const atAcknowledgement: unknown[] = []
  let lookups = 0
  const remote: typeof fetch = async input => {
    const route = new URL(String(input)).pathname
    if (route.endsWith('/complete')) {
      atAcknowledgement.push(saved().local)
      return Response.json(op('download', 'succeeded'))
    }
    expect(route.endsWith('/ops/' + opId)).toBe(true)
    if (++lookups === 1) return new Response(null, { status: 503 })
    return Response.json(op('download', 'ready', result))
  }
  engine = engineWith(remote)
  expect(await engine.call('cloud.downloadImport', { id })).toEqual({ spaceId })
  expect(atAcknowledgement).toEqual([])
  expect(saved().acknowledged).toBeUndefined()
  await engine.close()
  engine = engineWith(remote)
  expect(await engine.call('cloud.downloadImport', { id })).toEqual({ spaceId })
  expect(lookups).toBe(2)
  expect(atAcknowledgement).toEqual([{ bytesDone: 463144, bytesTotal: 463144 }])
  expect(saved().acknowledged).toBe(true)
})

it('authenticates the local socket, streams the upload, and supports shared cancellation', async () => {
  let state: CloudOpStatus['state'] = 'open'
  const calls: string[] = []
  const remote: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path.endsWith('/uploads') || path.endsWith('/resume')) return Response.json({ op: op('upload', state), grant })
    if (path.endsWith('/files')) return Response.json({ files: [{ fileNo: 0, size: 4, role: 'asset', partCount: 1, missingParts: [0] }], next: null })
    if (path.endsWith('/parts/0')) {
      let text = ''
      for await (const chunk of init!.body as unknown as AsyncIterable<Buffer>) text += chunk.toString()
      expect(text).toBe('data')
      return Response.json({ fileNo: 0, partNo: 0, size: 4, fileComplete: true })
    }
    if (path.endsWith('/complete')) state = 'queued'
    if (path.endsWith('/cancel')) state = 'cancelled'
    return Response.json(op('upload', state))
  }
  engine = engineWith(remote)
  const { uploadId, localUrl } = await engine.startUpload({ projectId, name: 'file.png', mime: 'image/png', size: 4, kind: 'image' })
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\vis-' + randomUUID() : join(dir, 'fixture')
  const credential = randomUUID()
  const server = await listenCloudUploads(socket, credential, engine)
  const post = (auth: string, data: string, chunked = false) => new Promise<number>((resolve, reject) => {
    const req = request({ socketPath: socket + '.uploads', path: localUrl, method: 'POST', headers: {
      authorization: 'Bearer ' + auth, ...(chunked ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': Buffer.byteLength(data) }),
    } }, res => { res.resume(); resolve(res.statusCode!) })
    req.on('error', reject)
    req.end(data)
  })
  try {
    expect(await post('wrong', 'data')).toBe(403)
    expect(await post(credential, 'extra')).toBe(400)
    expect(await post(credential, 'extra', true)).toBe(400)
    expect(await post(credential, 'data')).toBe(204)
    await vi.waitFor(() => expect(calls.some(path => path.endsWith('/complete'))).toBe(true))
    expect(await post(credential, 'extra', true)).toBe(409)
    expect(await engine.call('cloud.uploadStatus', { uploadId })).toMatchObject({ op: { state: 'queued' }, local: { bytesDone: 4, bytesTotal: 4 } })
    expect(await engine.call('cloud.transferCancel', { id: uploadId })).toMatchObject({ op: { state: 'cancelled' } })
    const persisted = readFileSync(join(dir, 'records', uploadId, 'record.json'), 'utf8')
    expect(persisted).not.toContain(dataKey)
    expect(persisted).not.toContain(token)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('puts the entire spool under the sandbox read denial for another project', () => {
  const other = join(dir, 'different-project')
  const policy = buildSandboxPolicy(other, dir, join(dir, 'home'), join(dir, 'agent-runtime'))
  // The renderer uses native paths on macOS and preserves mapped and substituted drives on Windows.
  const root = (process.platform === 'darwin' ? realpathSync.native : realpathSync)(join(dir, 'run'))
  expect(policy.split('\n').find(line => line.startsWith('(deny file-read*'))).toContain('(subpath ' + JSON.stringify(root) + ')')
  expect(transferStagingDir(dir)).toBe(join(dir, 'run', 'transfers'))
  if (process.platform === 'darwin') {
    const protectedDir = transferStagingDir(dir)
    mkdirSync(protectedDir, { recursive: true })
    const marker = join(protectedDir, 'probe')
    writeFileSync(marker, 'private staging')
    expect(() => execFileSync('/usr/bin/sandbox-exec', ['-p', policy, '/bin/cat', marker], { stdio: 'pipe' })).toThrow()
  }
})

it('recovers pending and active starts after losing the remote or local reply', async () => {
  const requests = new Map<string, string[]>()
  let current: 'upload' | 'transfer' | 'download' = 'transfer'
  const remote: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname
    const state = op(current, 'queued')
    if (!init?.body) return Response.json(state)
    const ids = requests.get(current) ?? []
    ids.push(JSON.parse(String(init.body)).requestId)
    requests.set(current, ids)
    if (ids.length === 1) throw new Error('Reply lost after reservation')
    return Response.json({ op: state, projectId, files: { total: 2, skipped: 0, toSend: 2, bytesToSend: 100 } })
  }
  engine = engineWith(remote)
  const starts = {
    transfer: async () => (await engine.startTransfer({ spaceId, teamId: 'team', name: 'Film', includeHistory: true })).id,
    upload: async () => (await engine.startUpload({ clientActionId: 'file-selection', projectId, size: 4, name: 'file.png', kind: 'image', mime: 'image/png' })).uploadId,
    download: async () => (await engine.startDownload({ projectId, includeHistory: false })).id,
  }
  for (current of ['transfer', 'upload', 'download'] as const) {
    const start = starts[current]
    const lost = await start().catch(e => e.details.transferId as string)
    await engine.close()
    engine = engineWith(remote)
    expect(await Promise.all([start(), start()])).toEqual([lost, lost])
    await engine.close()
    engine = engineWith(remote)
    expect(await start()).toBe(lost)
    expect(requests.get(current)).toHaveLength(2)
    expect(new Set(requests.get(current)).size).toBe(1)
  }
})

it.each(['upload', 'transfer'] as const)('recovers asynchronous %s reopens with one durable attempt budget', async kind => {
  const status = () => ({ ...op(kind, 'open'), files: { total: 3, toSend: 2, received: 1, bytesToSend: 104, bytesReceived: 100 },
    ...(completions ? { error: { code: 'invalid_params', reason: kind === 'transfer' && completions === 1 ? 'cloud.parts_missing' : 'cloud.hash_mismatch', params: { fileNo: 0 } } } : {}) })
  let completions = 0
  const remote: typeof fetch = async input => {
    const route = new URL(String(input)).pathname
    if (route.endsWith('/uploads') || route.endsWith('/transfers') || route.endsWith('/resume')) return Response.json({ op: status(), grant, projectId, files: { total: 3, toSend: 2, skipped: 1, bytesToSend: 104 } })
    if (route.endsWith('/files')) return Response.json({ files: [], next: null })
    if (route.endsWith('/complete')) { completions++; return Response.json(op(kind, 'queued')) }
    return Response.json(status())
  }
  engine = engineWith(remote)
  const id = kind === 'transfer' ? (await engine.startTransfer({ spaceId, teamId: 'team', name: 'Film', includeHistory: true })).id :
    (await engine.startUpload({ projectId, size: 4, name: 'file.png', kind: 'image', mime: 'image/png' })).uploadId
  if (kind === 'upload') await engine.receive(id, Readable.from([Buffer.from('data')]), 4)
  const poll = () => kind === 'upload' ? engine.call('cloud.uploadStatus', { uploadId: id }) : engine.call('cloud.transferStatus', { id })
  for (let i = 1; i <= 3; i++) {
    await vi.waitFor(() => expect(completions).toBe(i))
    await engine.close()
    engine = engineWith(remote)
    expect((await poll()).local).toEqual({ bytesDone: 100, bytesTotal: 104 })
  }
  await vi.waitFor(async () => { await expect(poll()).rejects.toMatchObject({ details: { reason: 'cloud.hash_mismatch' } }) })
  await engine.close()
  engine = engineWith(remote)
  await expect(poll()).rejects.toMatchObject({ details: { reason: 'cloud.hash_mismatch' } })
  expect(completions).toBe(3)
})

it('releases a definitively refused start and sweeps abandoned terminal staging without a UI poll', async () => {
  let refused = true, starts = 0, probes = 0
  const remote: typeof fetch = async input => {
    if (new URL(String(input)).pathname.endsWith('/transfers')) {
      starts++
      if (refused) return Response.json({ error: { code: 'quota_exceeded', reason: 'cloud.storage_quota', message: 'Quota reached' } }, { status: 409 })
      return Response.json({ op: op('transfer', 'queued'), projectId, files: { total: 2, toSend: 2, skipped: 0, bytesToSend: 100 } })
    }
    probes++
    return Response.json(op('transfer', 'expired'))
  }
  engine = engineWith(remote)
  const params = { spaceId, teamId: 'team', includeHistory: true, name: 'Film' }
  const id = await engine.startTransfer(params).then(() => '', e => e.details.transferId as string)
  expect(id).toBeTruthy()
  expect(existsSync(join(dir, 'records', id, 'package'))).toBe(false)
  expect(await engine.call('cloud.transferCancel', { id })).toEqual({ id, locallyCancelled: true })
  expect(starts).toBe(1)
  refused = false
  const active = await engine.startTransfer(params)
  const staged = join(dir, 'records', active.id, 'package')
  expect(existsSync(staged)).toBe(true)
  await engine.close()
  engine = engineWith(remote)
  engine.startMaintenance()
  await vi.waitFor(() => expect(existsSync(staged)).toBe(false))
  expect(probes).toBe(1)
})

it('reclaims a pending reservation after its local abandonment deadline', async () => {
  const remote = vi.fn<typeof fetch>().mockRejectedValue(new Error('Ambiguous reply'))
  engine = engineWith(remote)
  const id = await engine.startTransfer({ spaceId, includeHistory: true, teamId: 'team', name: 'Film' }).then(() => '', e => e.details.transferId as string)
  const folder = join(dir, 'records', id)
  expect(existsSync(join(folder, 'package'))).toBe(true)
  utimesSync(join(folder, 'record.json'), new Date(1), new Date(1))
  await engine.close()
  engine = engineWith(remote)
  engine.startMaintenance()
  await vi.waitFor(() => expect(existsSync(join(folder, 'package'))).toBe(false))
  expect(remote).toHaveBeenCalledTimes(1)
})

it('seeds in-flight transfer progress with prior receipts and the remote non-skipped byte total', async () => {
  let manifestSize = 0, dbSize = 0, completing = false
  let unblock!: () => void
  const completion = new Promise<void>(resolve => { unblock = resolve })
  const status = () => ({ ...op('transfer', 'open'), files: { total: 3, toSend: 2, received: 1, bytesToSend: manifestSize + dbSize, bytesReceived: dbSize } })
  const remote: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/transfers')) {
      const request = JSON.parse(String(init?.body))
      manifestSize = Buffer.from(request.manifest, 'base64').length
      dbSize = request.db.size
      return Response.json({ op: status(), grant, projectId, files: { total: 3, toSend: 2, skipped: 1, bytesToSend: manifestSize + dbSize } })
    }
    if (path.endsWith('/files')) return Response.json({ next: null, files: [{ role: 'manifest', fileNo: 0, size: manifestSize, partCount: 1, missingParts: [0] }] })
    if (path.endsWith('/parts/0')) {
      for await (const _bytes of init?.body as unknown as AsyncIterable<Buffer>) { /* Consume the staged part. */ }
      return Response.json({ size: manifestSize, fileNo: 0, partNo: 0, fileComplete: true })
    }
    if (path.endsWith('/complete')) {
      completing = true
      await completion
      return Response.json(op('transfer', 'queued'))
    }
    return Response.json(status())
  }
  const host = daemon.spaces.get(spaceId)!
  host.assets.registerVersion(host.db, { staged: await host.assets.stageBytes(Buffer.alloc(8192)), kind: 'image', mime: 'image/png', origin: 'import' })
  engine = engineWith(remote)
  const { id } = await engine.startTransfer({ spaceId, includeHistory: true, teamId: 'team', name: 'Film' })
  try {
    await vi.waitFor(() => expect(completing).toBe(true))
    expect((await engine.call('cloud.transferStatus', { id })).local).toEqual({ bytesDone: manifestSize + dbSize, bytesTotal: manifestSize + dbSize })
  } finally { unblock() }
})

it.each([undefined, 'transfer-click'])('replays a settled transfer after boot cleanup with action %s', async clientActionId => {
  const starts: string[] = []
  let completions = 0
  const remote: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/transfers')) {
      starts.push(JSON.parse(String(init!.body)).requestId)
      return Response.json({ op: op('transfer', 'open'), grant, projectId, files: { total: 2, skipped: 0, toSend: 2, bytesToSend: 500 } })
    }
    if (path.endsWith('/files')) return Response.json({ files: [], next: null })
    if (path.endsWith('/complete')) { completions++; return Response.json(op('transfer', 'queued')) }
    return Response.json(op('transfer', 'succeeded', { projectId }))
  }
  engine = engineWith(remote)
  const intent = { spaceId, teamId: 'team', name: 'Film', includeHistory: false, clientActionId }
  const { id } = await engine.startTransfer(intent)
  await vi.waitFor(() => expect(completions).toBe(1))
  await engine.close()
  engine = engineWith(remote)
  engine.startMaintenance()
  const folder = join(dir, 'records', id)
  await vi.waitFor(() => expect(existsSync(join(folder, 'package'))).toBe(false))
  if (clientActionId) {
    expect((await engine.startTransfer({ ...intent, clientActionId: undefined })).id).toBe(id)
    daemon.spaces.get(spaceId)!.canvas.apply({ kind: 'user' }, { requestId: 'edit', ops: [{ op: 'node.create', tempId: 'text', kind: 'text' }] })
    await expect(engine.startTransfer({ ...intent, name: 'Different intent' })).rejects.toMatchObject({ code: 'idempotency_conflict' })
  }
  expect(await engine.startTransfer(intent)).toMatchObject({ id, op: { state: 'succeeded' } })
  const stored = JSON.parse(readFileSync(join(folder, 'record.json'), 'utf8'))
  expect(stored.clientActionId).toBe(clientActionId)
  expect(starts).toEqual([stored.requestId])
})

it('allocates independent uploads for identical file metadata and replays only the selected action', async () => {
  const reservations: string[] = []
  const remote: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname
    if (route.endsWith('/uploads')) {
      const body = JSON.parse(String(init!.body))
      expect(body.clientActionId).toBeUndefined()
      reservations.push(body.requestId)
      return Response.json({ op: { ...op('upload', 'open'), opId: reservations.length.toString(16).padStart(64, '0') } })
    }
    return Response.json({ ...op('upload', 'succeeded'), opId: route.split('/').at(-1) })
  }
  engine = engineWith(remote)
  const metadata = { projectId, size: 4, name: 'file.png', kind: 'image' as const, mime: 'image/png' }
  const [first, second] = await Promise.all([engine.startUpload(metadata), engine.startUpload(metadata)])
  const selected = { ...metadata, clientActionId: 'selection' }
  const third = await engine.startUpload(selected)
  expect(new Set([first.uploadId, second.uploadId, third.uploadId]).size).toBe(3)
  await engine.call('cloud.uploadStatus', { uploadId: third.uploadId })
  await engine.close()
  engine = engineWith(remote)
  expect(await engine.startUpload(selected)).toEqual(third)
  expect(new Set(reservations).size).toBe(3)
  expect(reservations).toHaveLength(3)
})

it.each(['R5 network failure', 'R3 restarting', 'R3 network failure'])('resumes the same repair attempt after %s across restarts', async failure => {
  let completions = 0, interruptions = 0, busyReplies = 0, queued = false
  const state = () => completions === 3 ? op('upload', 'succeeded') : queued ? op('upload', 'queued') : { ...op('upload', 'open'),
    ...(completions ? { error: { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } } : {}) }
  const remote: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/uploads') || path.endsWith('/resume')) return Response.json({ op: state(), grant })
    if (path.endsWith('/files')) {
      if (failure === 'R5 network failure' && completions === 1 && interruptions < 2) { interruptions++; throw new Error('Interrupted file listing') }
      return Response.json({ files: [], next: null })
    }
    if (path.endsWith('/complete')) {
      if (completions === 1 && interruptions < 2) {
        if (failure === 'R3 restarting') {
          if (++busyReplies % 3 === 0) interruptions++
          return Response.json({ error: { code: 'busy', reason: 'cloud.restarting', message: 'Project is restarting' } },
            { status: 503, headers: { 'Retry-After': '0' } })
        }
        if (failure === 'R3 network failure') { interruptions++; throw new Error('Interrupted completion') }
      }
      completions++
      if (completions === 2 && failure === 'R3 network failure') { queued = true; throw new Error('Lost queue acknowledgement') }
      return Response.json(op('upload', 'queued'))
    }
    return Response.json(state())
  }
  engine = engineWith(remote)
  const { uploadId: id } = await engine.startUpload({ projectId, size: 4, name: 'file.png', kind: 'image', mime: 'image/png' })
  await engine.receive(id, Readable.from([Buffer.from('data')]), 4)
  await vi.waitFor(() => expect(completions).toBe(1))
  const saved = () => JSON.parse(readFileSync(join(dir, 'records', id, 'record.json'), 'utf8')).recovery
  for (let i = 1; i <= 2; i++) {
    await engine.call('cloud.transferResume', { id })
    await vi.waitFor(() => expect(interruptions).toBe(i))
    await engine.close()
    expect(saved()).toMatchObject({ phase: 'sending', attempts: 2 })
    engine = engineWith(remote)
  }
  await engine.call('cloud.transferResume', { id })
  await vi.waitFor(() => expect(completions).toBe(2))
  await vi.waitFor(() => expect(engine.busy).toBe(false))
  if (queued) {
    expect(saved().phase).toBe('sending')
    expect((await engine.call('cloud.uploadStatus', { uploadId: id })).op.state).toBe('queued')
    queued = false
  }
  expect(saved()).toMatchObject({ phase: 'waiting', attempts: 2 })
  if (failure === 'R3 restarting') expect(busyReplies).toBe(6)
  await engine.call('cloud.transferResume', { id })
  await vi.waitFor(() => expect(completions).toBe(3))
  expect((await engine.call('cloud.uploadStatus', { uploadId: id })).op.state).toBe('succeeded')
  expect(saved().attempts).toBe(3)
})

it('counts a queued admission observed during a lost completion reply across a hash reopen and restart', async () => {
  let accepted = 0, queued = false
  let dropReply!: () => void
  const held = new Promise<void>(resolve => { dropReply = resolve })
  const state = () => queued ? op('upload', 'queued') : { ...op('upload', 'open'),
    ...(accepted ? { error: { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } } : {}) }
  const remote: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/uploads') || path.endsWith('/resume')) return Response.json({ op: state(), grant })
    if (path.endsWith('/files')) return Response.json({ files: [], next: null })
    if (path.endsWith('/complete')) {
      if (++accepted === 1) {
        queued = true
        await held
        queued = false
        throw new Error('Lost accepted completion reply')
      }
      return Response.json(op('upload', 'queued'))
    }
    return Response.json(state())
  }
  engine = engineWith(remote)
  const { uploadId: id } = await engine.startUpload({ projectId, size: 4, name: 'file.png', kind: 'image', mime: 'image/png' })
  await engine.receive(id, Readable.from([Buffer.from('data')]), 4)
  try {
    await vi.waitFor(() => expect(queued).toBe(true))
    expect((await engine.call('cloud.uploadStatus', { uploadId: id })).op.state).toBe('queued')
    const saved = JSON.parse(readFileSync(join(dir, 'records', id, 'record.json'), 'utf8'))
    expect(saved.recovery).toMatchObject({ attempts: 1, phase: 'waiting' })
  } finally { dropReply() }
  await engine.close()
  engine = engineWith(remote)
  for (const count of [2, 3]) {
    await engine.call('cloud.transferResume', { id })
    await vi.waitFor(() => { expect(accepted).toBe(count); expect(engine.busy).toBe(false) })
  }
  await vi.waitFor(async () => {
    await expect(engine.call('cloud.uploadStatus', { uploadId: id })).rejects.toMatchObject({ details: { reason: 'cloud.hash_mismatch' } })
  })
  expect(accepted).toBe(3)
})

it('migrates remaining legacy entries when the protected spool already has operations', async () => {
  await daemon.stop('user_quit')
  const legacy = join(dir, 'transfers'), protectedDir = transferStagingDir(dir)
  const entry = (root: string, id: string, requestId: string) => {
    mkdirSync(join(root, id), { recursive: true })
    const record = { id, kind: 'download', requestId, owner: 'author', params: { projectId, includeHistory: true } }
    writeFileSync(join(root, id, 'record.json'), JSON.stringify(record))
    return record
  }
  const first = randomUUID(), second = randomUUID()
  const active = entry(protectedDir, first, 'active')
  const pending = entry(legacy, second, 'pending')
  const rollback = entry(legacy, first, 'rollback')
  daemon = await startStudiod({ dataDir: dir, studiodVersion: 'test', runtimes: {}, providers: [createMockProvider()],
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } })
  expect(existsSync(legacy)).toBe(false)
  expect(JSON.parse(readFileSync(join(protectedDir, first, 'record.json'), 'utf8'))).toEqual(active)
  expect(JSON.parse(readFileSync(join(protectedDir, second, 'record.json'), 'utf8'))).toEqual(pending)
  const backup = readdirSync(protectedDir).find(name => name.startsWith('.legacy-conflict-'))!
  expect(JSON.parse(readFileSync(join(protectedDir, backup, first, 'record.json'), 'utf8'))).toEqual(rollback)
})
