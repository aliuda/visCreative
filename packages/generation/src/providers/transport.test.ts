import { describe, expect, it } from 'vitest'
import { providerHttpError, providerTransportError } from './transport'

const privateText = 'https://service.example.test/path?credential=fixture-secret Authorization: Bearer fixture-token'

describe('provider transport diagnostics', () => {
  it.each([
    ['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'], ['UND_ERR_CONNECT_TIMEOUT', 'connect_timeout'],
    ['UND_ERR_HEADERS_TIMEOUT', 'request_timeout'], ['UND_ERR_BODY_TIMEOUT', 'request_timeout'],
    ['ECONNREFUSED', 'connection_refused'], ['ECONNRESET', 'connection_lost'], ['UND_ERR_SOCKET', 'connection_lost'],
    ['EHOSTUNREACH', 'unreachable'], ['ENETUNREACH', 'unreachable'], ['ECONNABORTED', 'connection_lost'], ['ERR_TLS_HANDSHAKE_TIMEOUT', 'connect_timeout'],
    ['UND_ERR_PRX_TLS', 'proxy'], ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
    ['__proto__', 'unknown'], ['unrecognized_socket_code', 'unknown'],
  ])('maps %s to an allowlisted reason', (code, reason) => {
    const cause = new AggregateError([Object.assign(new Error(privateText), { code })], privateText)
    const error = providerTransportError('timeout', 'Submission could not be confirmed', new TypeError(privateText, { cause }))
    expect(error).toMatchObject({ kind: 'timeout', message: 'Submission could not be confirmed', reason: `generation.transport_${reason}` })
    expect(error).not.toHaveProperty('cause')
    expect(`${error.stack} ${JSON.stringify(error)}`).not.toContain(privateText)
  })

  it('recognizes the built-in timeout and CONNECT rejection without exposing the original cause', () => {
    expect(providerTransportError('timeout', 'Timed out', new DOMException(privateText, 'TimeoutError')).reason).toBe('generation.transport_request_timeout')
    const rejectTunnel = Object.assign(new Error('Proxy response (407) !== 200 when HTTP Tunneling'), { code: 'UND_ERR_ABORTED' })
    expect(providerTransportError('timeout', 'Proxy failed', new TypeError(privateText, { cause: rejectTunnel }))).toMatchObject({
      reason: 'generation.transport_proxy', params: { httpStatus: 407 },
    })
    expect(providerTransportError('timeout', 'Connection ended', Object.assign(rejectTunnel, { message: `${rejectTunnel.message} ${privateText}` }))).toMatchObject({
      reason: 'generation.transport_connection_lost', params: undefined,
    })
  })

  it('keeps only a valid numerical HTTP status', () => {
    expect(providerHttpError('timeout', 503)).toMatchObject({ message: 'Generation service returned HTTP 503', params: { httpStatus: 503 } })
    expect(providerHttpError('timeout', 9000)).toMatchObject({ reason: 'generation.transport_unknown', params: undefined })
  })
})
