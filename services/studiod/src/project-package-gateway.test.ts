import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newId } from '@vis/domain'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { eq, spaceSchema as s } from '@vis/storage'
import { issueAgentToken } from './auth'
import type { AgentRuntimeFactory } from './space-host'
import { suffixedProjectName } from './space-host'
import { startStudiod, type Studiod } from './studiod'

let dir: string
let studiod: Studiod
let spaceId: string
let tokens: { sessionId: string; token: string }[]

const runtime: AgentRuntimeFactory = ({ spaceId, db }) => ({
  async ensureReady() {},
  async dispatchTurn(input) {
    const { token, tokenHash } = issueAgentToken(spaceId)
    const instanceId = newId('agentInstance')
    db.insert(s.agentInstances).values({ id: instanceId, sessionId: input.sessionId, status: 'ready', tokenHash, startedAt: Date.now() }).run()
    db.update(s.turns).set({ instanceId }).where(eq(s.turns.id, input.turnId)).run()
    tokens.push({ sessionId: input.sessionId, token })
  },
  async terminateTurn() {}, async interruptTurn() {},
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-package-gateway-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  tokens = []
  studiod = await startStudiod({ dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: runtime }, providers: [createMockProvider()],
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } })
  spaceId = studiod.spaces.create('Package source').spaceId
})
afterEach(async () => {
  await studiod.stop('user_quit')
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function client(credential: { kind: 'ui' | 'agent'; token: string }) {
  const socket = connect(studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (message: { result?: unknown; error?: { message: string; data?: { code: string } } }) => void>()
  let buffer = '', id = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if ('id' in message) pending.get(message.id)?.(message)
    }
  })
  const call = async (method: string, params: unknown = {}) => {
    const message = await new Promise<{ result?: any; error?: { message: string; data?: { code: string } } }>(resolve => {
      const next = ++id
      pending.set(next, resolve)
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`)
    })
    if (message.error) throw Object.assign(new Error(message.error.message), { rpc: message.error, code: message.error.data?.code })
    return message.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential })
  return { call, close: () => socket.destroy() }
}

const ui = () => client({ kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') })

it('exports and imports a project for the author and refuses Agents with forbidden (RFC 0054)', async () => {
  const c = await ui()
  let agent: Awaited<ReturnType<typeof client>> | undefined
  try {
    await c.call('events.subscribe', { spaceId })
    await c.call('canvas.apply', { requestId: 'seed', ops: [{ op: 'node.create', tempId: 't', kind: 'text', x: 0, y: 0, w: 100, h: 80, content: { text: 'Opening line' } }] })
    const preview = await c.call('space.exportPreview', { spaceId })
    expect(preview).toMatchObject({ projectName: 'Package source', moves: { nodes: 1, frames: 0 }, warnings: [], series: false })
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    expect(exported.path).toBe(join(out, 'Package source.visproject'))
    expect(exported.manifest).toMatchObject({ formatVersion: 1, productVersion: '0.0.0-test', options: { includeHistory: true }, counts: { nodes: 1 } })

    const imported = await c.call('space.importPackage', { requestId: 'import-1', path: exported.path })
    // The copy is told apart from its source in the switcher, and its name matches its folder.
    expect(imported).toMatchObject({ name: 'Package source (2)', rootPath: join(dir, 'projects', 'Package source (2)') })
    expect(await c.call('space.importPackage', { requestId: 'import-1', path: exported.path })).toEqual(imported)
    const { spaces } = await c.call('space.list')
    expect(spaces.map((space: { spaceId: string }) => space.spaceId).sort()).toEqual([spaceId, imported.spaceId].sort())
    await c.call('events.subscribe', { spaceId: imported.spaceId })
    const { nodes } = await c.call('canvas.get')
    expect(nodes.map((node: any) => node.slots[0].content)).toEqual([{ type: 'text', body: 'Opening line' }])

    // A refused import names a stable reason and registers nothing.
    const bad = mkdtempSync(join(dir, 'bad-'))
    writeFileSync(join(bad, 'manifest.json'), '{"formatVersion":1}')
    await expect(c.call('space.importPackage', { requestId: 'import-2', path: bad })).rejects.toMatchObject({ code: 'invalid_params', rpc: { data: { reason: 'space.package_invalid' } } })
    expect((await c.call('space.list')).spaces).toHaveLength(2)
    expect(readdirSync(join(dir, 'spaces')).filter(name => name.startsWith('.'))).toEqual([])

    await c.call('events.subscribe', { spaceId })
    const { sessionId } = await c.call('session.create', { requestId: 'package-session' })
    await c.call('session.sendMessage', { requestId: 'package-turn', sessionId, text: 'Export this project', refs: [] })
    await expect.poll(() => tokens.length).toBe(1)
    agent = await client({ kind: 'agent', token: tokens[0]!.token })
    for (const [method, params] of [
      ['space.exportPreview', { spaceId }],
      ['space.exportPackage', { spaceId, targetDir: out }],
      ['space.importPackage', { requestId: 'agent-import', path: exported.path }],
    ] as const) {
      await expect(agent.call(method, params), method).rejects.toMatchObject({ code: 'forbidden', rpc: { data: { reason: 'runtime.caller_forbidden', params: { method, caller: 'agent' } } } })
    }
    expect(readdirSync(out)).toEqual(['Package source.visproject'])
    expect((await c.call('space.list')).spaces).toHaveLength(2)
  } finally { agent?.close(); c.close() }
})

it('keeps imported project folders inside the projects directory whatever the package is called (RFC 0054)', async () => {
  const c = await ui()
  try {
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    const projects = join(dir, 'projects')
    // The name inside the manifest is untrusted, like any other part of the package.
    const manifestFile = join(exported.path, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, projectName: 'C:escape' }))
    const fromManifest = await c.call('space.importPackage', { requestId: 'name-manifest', path: exported.path })
    expect(fromManifest).toMatchObject({ name: 'C:escape', rootPath: join(projects, 'C-escape') })
    const cases = [['D:pwn', 'D-pwn'], ['foo:ads', 'foo-ads'], ['CON', '_CON'], ['NUL.txt', '_NUL.txt'], ['..', 'project'], ['Trailing. .', 'Trailing']] as const
    for (const [name, folder] of cases) {
      const imported = await c.call('space.importPackage', { requestId: `name-${folder}`, path: exported.path, name })
      expect(imported, name).toMatchObject({ name, rootPath: join(projects, folder) })
    }
    expect(readdirSync(projects).sort()).toEqual(['C-escape', 'Package source', ...cases.map(([, folder]) => folder)].sort())
  } finally { c.close() }
})

it('imports once for concurrent retries of one request and gives concurrent imports their own folders (RFC 0054)', async () => {
  const c = await ui()
  try {
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    const projects = join(dir, 'projects')
    const [first, second] = await Promise.all([1, 2].map(() => c.call('space.importPackage', { requestId: 'same-request', path: exported.path, name: 'Twin' })))
    expect(second).toEqual(first)
    expect((await c.call('space.list')).spaces.filter((space: { name: string }) => space.name === 'Twin')).toHaveLength(1)
    expect(readdirSync(projects).filter(name => name.startsWith('Twin'))).toEqual(['Twin'])
    expect(readdirSync(join(dir, 'spaces')).filter(name => name.startsWith('.'))).toEqual([])

    const pair = await Promise.all(['pair-a', 'pair-b'].map(requestId => c.call('space.importPackage', { requestId, path: exported.path, name: 'Pair' })))
    expect(new Set(pair.map(space => space.rootPath)).size).toBe(2)
    expect(pair.map(space => space.rootPath).sort()).toEqual([join(projects, 'Pair'), join(projects, 'Pair (2)')])
    // Concurrent imports also get distinct display names, each matching its own folder.
    for (const space of pair) expect(join(projects, space.name)).toBe(space.rootPath)
    expect((await c.call('space.list')).spaces.map((space: { name: string }) => space.name).filter((name: string) => name.startsWith('Pair')).sort()).toEqual(['Pair', 'Pair (2)'])
    for (const space of pair) {
      for (const folder of ['assets', 'skills', 'workspaces']) expect(existsSync(join(space.rootPath, folder)), `${space.rootPath} ${folder}`).toBe(true)
      await c.call('events.subscribe', { spaceId: space.spaceId })
      expect((await c.call('canvas.get')).nodes).toEqual([])
    }
  } finally { c.close() }
})

it('suffixes the display name of every imported copy, even when the source project lives outside the projects directory (RFC 0054)', async () => {
  const c = await ui()
  try {
    const projects = join(dir, 'projects')
    const custom = studiod.spaces.create({ requestId: 'elsewhere-source', name: 'Elsewhere', rootPath: join(dir, 'custom', 'Elsewhere') })
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId: custom.spaceId, targetDir: out })
    // The projects directory has no "Elsewhere" folder, but the switcher already shows a project with that name.
    const first = await c.call('space.importPackage', { requestId: 'elsewhere-1', path: exported.path })
    expect(first).toMatchObject({ name: 'Elsewhere (2)', rootPath: join(projects, 'Elsewhere (2)') })
    const second = await c.call('space.importPackage', { requestId: 'elsewhere-2', path: exported.path })
    expect(second).toMatchObject({ name: 'Elsewhere (3)', rootPath: join(projects, 'Elsewhere (3)') })
    // Names compare without regard to case, like the folders they share a suffix with.
    const shouting = await c.call('space.importPackage', { requestId: 'elsewhere-3', path: exported.path, name: 'ELSEWHERE' })
    expect(shouting).toMatchObject({ name: 'ELSEWHERE (4)', rootPath: join(projects, 'ELSEWHERE (4)') })
    const names = (await c.call('space.list')).spaces.map((space: { name: string }) => space.name)
    expect(new Set(names).size).toBe(names.length)
    expect(readdirSync(projects).filter(name => name.toLowerCase().startsWith('elsewhere')).sort()).toEqual(['ELSEWHERE (4)', 'Elsewhere (2)', 'Elsewhere (3)'])

    // Concurrent imports of the same name race for the name as well as the folder; every one gets its own of both.
    const racers = await Promise.all(['race-a', 'race-b', 'race-c'].map(requestId => c.call('space.importPackage', { requestId, path: exported.path, name: 'Racer' })))
    expect(racers.map(space => space.name).sort()).toEqual(['Racer', 'Racer (2)', 'Racer (3)'])
    for (const space of racers) expect(space.rootPath).toBe(join(projects, space.name))
    expect(readdirSync(projects).filter(name => name.startsWith('Racer')).sort()).toEqual(['Racer', 'Racer (2)', 'Racer (3)'])
    expect(readdirSync(join(dir, 'spaces')).filter(name => name.startsWith('.'))).toEqual([])
  } finally { c.close() }
})

it('reserves the names of trashed projects and moves past unregistered folders, keeping name and folder in step (RFC 0054)', async () => {
  const c = await ui()
  try {
    const projects = join(dir, 'projects')
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    // A project in the trash can be restored, so its name stays taken even once its folder is gone.
    const trashed = studiod.spaces.create({ requestId: 'trashed-source', name: 'Trashed' })
    const plan = await c.call('space.deletePlan', { spaceId: trashed.spaceId })
    expect(plan).toBeTruthy()
    await c.call('space.delete', { requestId: 'trash-it', spaceId: trashed.spaceId })
    expect((await c.call('space.listDeleted')).spaces.map((space: { name: string }) => space.name)).toContain('Trashed')
    // With its folder gone too, only the reserved name can push the import to the next suffix.
    rmSync(trashed.rootPath, { recursive: true, force: true })
    expect(existsSync(join(projects, 'Trashed'))).toBe(false)
    const afterTrash = await c.call('space.importPackage', { requestId: 'after-trash', path: exported.path, name: 'Trashed' })
    expect(afterTrash).toMatchObject({ name: 'Trashed (2)', rootPath: join(projects, 'Trashed (2)') })

    // Folders nobody registered still block their suffix, and the display name skips along with the folder.
    mkdirSync(join(projects, 'Loose'))
    mkdirSync(join(projects, 'Loose (2)'))
    const loose = await c.call('space.importPackage', { requestId: 'loose', path: exported.path, name: 'Loose' })
    expect(loose).toMatchObject({ name: 'Loose (3)', rootPath: join(projects, 'Loose (3)') })
    expect((await c.call('space.list')).spaces.map((space: { name: string }) => space.name).filter((name: string) => name.startsWith('Loose'))).toEqual(['Loose (3)'])
  } finally { c.close() }
})

it('keeps suffixed names within the 200-character limit so a copy of a copy still imports (RFC 0054)', async () => {
  const c = await ui()
  try {
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    // An emoji is two UTF-16 code units; the cut for " (2)" falls between them and must not leave half of it behind.
    const emoji = `${'a'.repeat(195)}\u{1F600}ccc`
    for (const [label, name] of [['plain', 'x'.repeat(200)], ['emoji', emoji]] as const) {
      expect(name, label).toHaveLength(200)
      const first = await c.call('space.importPackage', { requestId: `long-${label}-1`, path: exported.path, name })
      expect(first.name, label).toBe(name)
      const second = await c.call('space.importPackage', { requestId: `long-${label}-2`, path: exported.path, name })
      expect(second.name.length, label).toBeLessThanOrEqual(200)
      expect(second.name.endsWith(' (2)'), label).toBe(true)
      expect(second.name.isWellFormed(), label).toBe(true)
      expect(second.name, label).toBe(suffixedProjectName(name, 2))
      // The copy exports under its suffixed name and that package imports again.
      const copyOut = mkdtempSync(join(dir, 'copy-out-'))
      const copyPackage = await c.call('space.exportPackage', { spaceId: second.spaceId, targetDir: copyOut })
      expect(JSON.parse(readFileSync(join(copyPackage.path, 'manifest.json'), 'utf8')).projectName, label).toBe(second.name)
      const third = await c.call('space.importPackage', { requestId: `long-${label}-3`, path: copyPackage.path })
      expect(third.name.length, label).toBeLessThanOrEqual(200)
      expect(third.name.isWellFormed(), label).toBe(true)
      expect(new Set([first.name, second.name, third.name]).size, label).toBe(3)
    }
    expect(suffixedProjectName(emoji, 2)).toBe(`${'a'.repeat(195)} (2)`)
    expect(suffixedProjectName(`${'b'.repeat(190)}     end`, 12)).toBe(`${'b'.repeat(190)} (12)`)
    expect(suffixedProjectName('Short', 3)).toBe('Short (3)')
  } finally { c.close() }
})

it('answers a retry that finished first without claiming another project folder (RFC 0054)', async () => {
  const c = await ui()
  try {
    const projects = join(dir, 'projects')
    const out = mkdtempSync(join(dir, 'out-'))
    const exported = await c.call('space.exportPackage', { spaceId, targetDir: out })
    const results = await Promise.all([1, 2, 3].map(() => c.call('space.importPackage', { requestId: 'retry-burst', path: exported.path, name: 'Burst' })))
    expect(new Set(results.map(result => JSON.stringify(result))).size).toBe(1)
    expect(readdirSync(projects).filter(name => name.startsWith('Burst'))).toEqual(['Burst'])
    expect(readdirSync(join(dir, 'spaces')).filter(name => name.startsWith('.'))).toEqual([])
    // Only registered projects own a data folder: the retries that lost left none behind.
    expect(readdirSync(join(dir, 'spaces')).sort()).toEqual(studiod.spaces.list().map(space => space.spaceId).sort())
  } finally { c.close() }
})
