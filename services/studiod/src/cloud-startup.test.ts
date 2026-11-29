import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startStudiod } from './studiod'
import { createMemorySecretStore } from './secret-store'

it('binds local IPC while the restored cloud profile is still loading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-cloud-startup-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  const secrets = createMemorySecretStore()
  const base = 'https://example.com'
  await secrets.set(createHash('sha256').update(base).digest('hex'), 'a'.repeat(64))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let profileLoaded = false
  const request = vi.fn(async () => {
    await gate
    profileLoaded = true
    return Response.json({}, { status: 503 })
  })
  const starting = startStudiod({
    dataDir: dir, studiodVersion: 'test', runtimes: {}, providers: [], defaults: {},
    cloudApiBase: base, cloudSecretStore: secrets, cloudFetch: request,
    secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(),
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const daemon = await Promise.race([starting, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Local startup waited for cloud hydration')), 2000) })])
    expect(request).toHaveBeenCalled()
    expect(profileLoaded).toBe(false)
    expect(daemon.socketPath).toBeTruthy()
    expect(daemon.spaces.create('Local project').spaceId).toBeTruthy()
  } finally {
    clearTimeout(timer)
    release()
    const daemon = await starting
    await daemon.stop('user_quit')
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})
