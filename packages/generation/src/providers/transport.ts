import { ProviderError } from './types'

const transportCodes = {
  ENOTFOUND: 'dns', EAI_AGAIN: 'dns',
  UND_ERR_CONNECT_TIMEOUT: 'connect_timeout', ERR_TLS_HANDSHAKE_TIMEOUT: 'connect_timeout',
  ETIMEDOUT: 'request_timeout', UND_ERR_HEADERS_TIMEOUT: 'request_timeout', UND_ERR_BODY_TIMEOUT: 'request_timeout',
  ECONNREFUSED: 'connection_refused', EHOSTUNREACH: 'unreachable', ENETUNREACH: 'unreachable',
  ECONNRESET: 'connection_lost', ECONNABORTED: 'connection_lost', EPIPE: 'connection_lost', UND_ERR_SOCKET: 'connection_lost', UND_ERR_ABORTED: 'connection_lost',
  UND_ERR_PRX_TLS: 'proxy', VIS_PROXY_UNAVAILABLE: 'proxy',
  CERT_HAS_EXPIRED: 'tls', CERT_NOT_YET_VALID: 'tls', DEPTH_ZERO_SELF_SIGNED_CERT: 'tls',
  SELF_SIGNED_CERT_IN_CHAIN: 'tls', UNABLE_TO_GET_ISSUER_CERT: 'tls', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls', CERT_UNTRUSTED: 'tls', CERT_REVOKED: 'tls', ERR_TLS_CERT_ALTNAME_INVALID: 'tls', ERR_SSL_WRONG_VERSION_NUMBER: 'tls',
} as const

export const transportReasons = new Set([
  ...Object.values(transportCodes).map(code => `generation.transport_${code}`),
  'generation.transport_unknown', 'generation.provider_http_error',
])

export function providerHttpStatus(status: unknown): number | undefined {
  return typeof status === 'number' && Number.isInteger(status) && status >= 300 && status <= 599 ? status : undefined
}

export function providerHttpError(kind: ProviderError['kind'], status: number, reason = 'generation.provider_http_error'): ProviderError {
  const httpStatus = providerHttpStatus(status)
  return new ProviderError(kind, httpStatus ? `Generation service returned HTTP ${httpStatus}` : 'Generation service returned an unexpected response',
    httpStatus ? reason : 'generation.transport_unknown', httpStatus ? { httpStatus } : undefined)
}

/** Only known Node/undici fields are interpreted. Exception text, stacks, hosts and headers never leave this boundary. */
export function providerTransportError(kind: ProviderError['kind'], message: string, error: unknown): ProviderError {
  const pending = [error]
  for (let depth = 0; pending.length && depth < 16; depth++) {
    const current = pending.shift()
    if (!(current instanceof Error)) continue
    if (current instanceof DOMException && current.name === 'TimeoutError') return new ProviderError(kind, message, 'generation.transport_request_timeout')
    const code = (current as NodeJS.ErrnoException).code
    if (code === 'UND_ERR_ABORTED') {
      // Undici reports a rejected CONNECT in the cause of fetch's TypeError, without a separate status field.
      const match = /^Proxy response \(([345]\d\d)\) !== 200 when HTTP Tunneling$/.exec(current.message)
      if (match) return new ProviderError(kind, message, 'generation.transport_proxy', { httpStatus: Number(match[1]) })
    }
    if (typeof code === 'string' && Object.hasOwn(transportCodes, code)) {
      return new ProviderError(kind, message, `generation.transport_${transportCodes[code as keyof typeof transportCodes]}`)
    }
    if (current.cause !== undefined) pending.push(current.cause)
    if (current instanceof AggregateError) pending.push(...current.errors.slice(0, 8))
  }
  return new ProviderError(kind, message, 'generation.transport_unknown')
}

/** A connection check requests model metadata only. Credentials stay in request headers and redirects are refused. */
export async function testModelEndpoint(fetcher: typeof fetch, url: string, headers: Record<string, string>): Promise<void> {
  let response: Response
  try { response = await fetcher(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) }) }
  catch (error) { throw providerTransportError('rejected', 'Cannot reach the generation service', error) }
  await response.body?.cancel().catch(() => {})
  if (!response.ok) throw providerHttpError('rejected', response.status,
    [401, 403].includes(response.status) ? 'generation.provider_auth_failed' : 'generation.provider_http_error')
}
