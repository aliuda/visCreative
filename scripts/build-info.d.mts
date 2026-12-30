type Env = Record<string, string | undefined>
export function resolveBuildInfo(env?: Env, sourceVersion?: string): { version: string; channel: 'dev' | 'preview' | 'release' }
export function resolveTelemetryEndpoint(env?: Env): string
export function packagingEnv(env: Env, version: string | undefined): Env
export function buildDefines(env?: Env): Record<string, string>
export function hostedBuildDefines(env?: Env): Record<string, string>
