import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agyDescriptor } from '@vis/agent-agy'
import { codebuddyDescriptor } from '@vis/agent-codebuddy'
import { minimaxDescriptor } from '@vis/agent-minimax'
import { openSpaceDb } from '@vis/storage'
import * as transport from '../../../packages/workbench/core/src/kill-tree'
import { agyRuntime } from './agy'
import { codebuddyRuntime } from './codebuddy'
import { minimaxRuntime } from './minimax'

// An unconfined probe could write anywhere the user can, the Keychain runtime directory of agy included, so on macOS every
// ACP model probe must start under Seatbelt. The spawn is intercepted, so no Agent runs.
it.runIf(process.platform === 'darwin')('starts every ACP model probe under Seatbelt in the studiod layout', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-acp-probes-')))
  const dataDir = join(root, 'data')
  const spaceId = 'space-probes'
  const dir = join(dataDir, 'spaces', spaceId)
  mkdirSync(dir, { recursive: true })
  const opts = { dataDir, env: { HOME: join(root, 'home'), PATH: '/usr/bin:/bin' }, visMcp: { command: process.execPath, args: [] }, socketPath: join(root, 'vis.sock') }
  const db = openSpaceDb(':memory:')
  const spawned: string[][] = []
  const spy = vi.spyOn(transport, 'spawnAgentProcess').mockImplementation((command, args) => {
    spawned.push([command, ...args])
    throw new Error('probe stopped before spawn')
  })
  try {
    for (const [kind, factory] of [
      [agyDescriptor.kind, agyRuntime({ ...opts, agyPath: process.execPath })],
      [codebuddyDescriptor.kind, codebuddyRuntime({ ...opts, codebuddyPath: process.execPath })],
      [minimaxDescriptor.kind, minimaxRuntime({ ...opts, mcodePath: process.execPath })],
    ] as const) {
      const runtime = factory({ spaceId, dir, db, workDir: id => join(dir, 'sessions', id), report: () => {}, stream: () => {}, requestApproval: async () => 'deny' })
      await expect(runtime.agentOptions!(kind, {})).rejects.toThrow('probe stopped before spawn')
      const [command, ...args] = spawned.at(-1)!
      expect([kind, command]).toEqual([kind, '/usr/bin/sandbox-exec'])
      expect(args.slice(0, 1)).toEqual(['-p'])
      expect(args[2]).toBe(process.execPath)
      await runtime.dispose?.()
    }
    expect(spawned).toHaveLength(3)
  } finally {
    spy.mockRestore()
    db.$client.close()
    rmSync(root, { recursive: true, force: true })
  }
})
