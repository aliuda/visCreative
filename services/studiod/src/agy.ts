import { join } from 'node:path'
import { agyDescriptor, agySandbox, createAgyRuntime, resolveAgy, type AgyRuntimeOptions } from '@vis/agent-agy'
import { reserveAgentRoots } from '@vis/workbench-core'
import { issueAgentToken } from './auth'
import type { AgentRuntimeFactory } from './space-host'

export function agyRuntime(opts: Pick<AgyRuntimeOptions, 'socketPath' | 'dataDir' | 'env' | 'visMcp' | 'cliBinDir' | 'fallbackDirs' | 'agyPath'>): AgentRuntimeFactory {
  // RFC 0062: ordinary sessions let this program into the Keychain, so no Agent may replace it during a hand-over.
  reserveAgentRoots({ agent: agySandbox, dataDir: opts.dataDir, ...(opts.env ? { env: opts.env } : {}), trusted: () => {
    const path = resolveAgy(opts)
    return path ? [path] : []
  } })
  const factory: AgentRuntimeFactory = ({ spaceId, dir, db, workDir, report, requestApproval, forbiddenPaths }) => createAgyRuntime({ db, report, requestApproval }, {
    ...opts,
    ...(forbiddenPaths ? { forbiddenPaths } : {}),
    workDir,
    // A private workspace the macOS sandbox admits: agy discovery runs under Seatbelt like every other agy launch.
    probeDir: join(dir, 'probes', agyDescriptor.kind),
    issueToken: () => issueAgentToken(spaceId),
  })
  return Object.assign(factory, { descriptor: agyDescriptor })
}
