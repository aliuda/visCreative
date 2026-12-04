import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProxyConfigSchema, type ProxyConfig, type ProxyScope } from '@vis/protocol'

export const emptyProxyConfig = (): ProxyConfig => ({ global: null, providers: {} })

/** Credential store account for a scope; the provider prefix keeps provider IDs from colliding with the fixed names. */
export function proxyAccount(scope: ProxyScope): string {
  return scope.kind === 'provider' ? `provider:${scope.providerId}` : scope.kind
}

export function loadProxyConfig(dataDir: string): ProxyConfig {
  let contents: string
  try { contents = readFileSync(join(dataDir, 'proxy.json'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyProxyConfig()
    throw error
  }
  // A damaged file stops startup rather than silently routing traffic around the author's proxy or forced direct rule.
  return ProxyConfigSchema.parse(JSON.parse(contents))
}

export function saveProxyConfig(dataDir: string, config: ProxyConfig): void {
  const parsed = ProxyConfigSchema.parse(config)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const temporary = join(dataDir, `proxy.json.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, join(dataDir, 'proxy.json'))
  } finally {
    rmSync(temporary, { force: true })
  }
}
