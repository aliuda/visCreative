import { createAcpRuntime, type AcpRuntimeOptions } from '@vis/workbench-core'
import { agyProfile } from './profile'

export { agyAuthRequired, agyDescriptor, agyKeychainBinary, agyKeychainUnavailable, agyMcpMode, agySandbox } from './descriptor'
export { resolveAgy, agyAvailability, type ResolveAgyOptions } from './resolve'

export type AgyRuntimeOptions = AcpRuntimeOptions & { dataDir: string; agyPath?: string }

export function createAgyRuntime(ctx: Parameters<typeof createAcpRuntime>[0], options: AgyRuntimeOptions): ReturnType<typeof createAcpRuntime> {
  return createAcpRuntime(ctx, options, agyProfile(options))
}
