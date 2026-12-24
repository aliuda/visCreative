import { execFile } from 'node:child_process'

export const SYSTEM_PROXY_FEATURE = 'respect_system_proxy'

export type SystemProxyProbe = (command: string, args: readonly string[], env: Record<string, string | undefined>) => Promise<boolean>

/**
 * Whether this Codex can resolve the system proxy itself. Codex refuses to start with a feature name it does not know, so it is
 * asked first. Rejects when Codex gives no answer, which must not be remembered as "unsupported".
 */
export const probeSystemProxy: SystemProxyProbe = (command, args, env) => new Promise((resolve, reject) => {
  execFile(command, [...args, 'features', 'list'], { env: env as NodeJS.ProcessEnv, timeout: 5000, windowsHide: true }, (error, stdout) => {
    if (error) reject(error)
    else resolve(new RegExp(`^${SYSTEM_PROXY_FEATURE}\\s`, 'm').test(stdout))
  }).stdin?.end()
})
