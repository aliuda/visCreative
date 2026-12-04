import { join } from 'node:path'
import { agyDescriptor, createAgyRuntime, type AgyRuntimeOptions } from '@vis/agent-agy'
import { issueAgentToken } from './auth'
import type { AgentRuntimeFactory } from './space-host'

export function agyRuntime(opts: Pick<AgyRuntimeOptions, 'socketPath' | 'dataDir' | 'env' | 'visMcp' | 'cliBinDir' | 'fallbackDirs' | 'agyPath'>): AgentRuntimeFactory {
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
