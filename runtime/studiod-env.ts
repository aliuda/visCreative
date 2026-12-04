export class InvalidStudiodProxyError extends Error {
  constructor() {
    super('HTTP_PROXY and HTTPS_PROXY must be valid HTTP or HTTPS origins. To use a direct connection, remove --use-env-proxy from NODE_OPTIONS and set NODE_USE_ENV_PROXY=0.')
    this.name = 'InvalidStudiodProxyError'
  }
}

function proxyOption(options: string | undefined): boolean | undefined {
  // NODE_OPTIONS supports double quotes. A switch inside another option's quoted value is not a flag.
  const tokens = options?.match(/(?:[^ "]+|"(?:\\.|[^"\\])*")+/g) ?? []
  const flags = tokens.map(token => token.replace(/"((?:\\.|[^"\\])*)"/g, (_, quoted: string) => quoted.replace(/\\(.)/g, '$1'))
    .split('=', 1)[0]!.replaceAll('_', '-'))
  // Node 24 enables a boolean switch even when its name is followed by `=false`.
  const flag = flags.findLast(token => token === '--use-env-proxy' || token === '--no-use-env-proxy')
  return flag === undefined ? undefined : flag === '--use-env-proxy'
}

function validProxyOrigin(value: string): boolean {
  if (!/^https?:\/\//i.test(value.trim())) return false
  try {
    const url = new URL(value)
    if ((url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) return false
    decodeURIComponent(url.username)
    decodeURIComponent(url.password)
    return true
  } catch { return false }
}

/**
 * NODE_DEBUG sections known to print only module, timer and worker bookkeeping; studiod checks the same list
 * (`services/studiod/src/native-debug.ts`). Other sections print proxy logins and CONNECT requests (http, https, net, undici),
 * credential store output read through a pipe (stream) or child environments (child_process), so only these are passed on.
 */
export const SAFE_NODE_DEBUG: readonly string[] = ['esm', 'module', 'module_hooks', 'source_map', 'timer', 'worker']

/** Keeps only literal safe section names: a wildcard or a section Node adds later is dropped rather than guessed about. */
function safeNodeDebug(value: string): string {
  return value.split(',').filter(entry => SAFE_NODE_DEBUG.includes(entry.trim().toLowerCase())).join(',')
}

export function studiodChildEnv(env: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  const child = { ...env }
  const windows = platform === 'win32'
  const normalize = (key: string) => windows ? key.toUpperCase() : key
  const keys = Object.keys(child).sort()
  for (const key of keys) {
    if (['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY'].includes(normalize(key)) && !child[key]?.trim()) delete child[key]
    if (normalize(key) === 'NODE_TLS_REJECT_UNAUTHORIZED' && child[key] === '0') delete child[key]
    if (normalize(key) === 'NODE_DEBUG') {
      const debug = safeNodeDebug(child[key] ?? '')
      if (debug) child[key] = debug
      else delete child[key]
    }
  }
  // spawn sorts Windows aliases and forwards the first case-insensitive match. Undici prefers lowercase on POSIX.
  const read = (key: string) => windows ? child[keys.find(name => normalize(name) === key && Object.hasOwn(child, name)) ?? key] : child[key]
  const options = proxyOption(read('NODE_OPTIONS'))
  const flag = read('NODE_USE_ENV_PROXY')
  const enabled = options ?? (flag === '1')
  const automatic = options === undefined && flag === undefined
  if (!enabled && !automatic) return child
  const proxies = [
    (windows ? undefined : child.http_proxy) ?? read('HTTP_PROXY'),
    (windows ? undefined : child.https_proxy) ?? read('HTTPS_PROXY'),
  ].filter((value): value is string => Boolean(value))
  if (proxies.some(value => !validProxyOrigin(value))) {
    // Undici can reject an invalid origin before the daemon can sanitize the startup error.
    if (enabled) throw new InvalidStudiodProxyError()
    console.warn('Studiod will connect directly because HTTP_PROXY or HTTPS_PROXY is not a valid HTTP or HTTPS origin.')
  } else if (automatic && proxies.length) {
    child.NODE_USE_ENV_PROXY = '1'
  }
  return child
}
