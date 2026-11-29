import { expect, it } from 'vitest'
import { CLOUD_METHOD_NAMES, METHODS, NOTIFICATIONS, CloudSignIn, CloudKey, describeCapability, listCapabilities, CloudCanvasTicket, parseCloudApiBase, parseCloudCanvasWebSocketUrl, parseVerificationUri } from './index'

it.each([undefined, ''])('leaves cloud unconfigured for %s', input => {
  expect(parseCloudApiBase(input)).toEqual({})
})
it.each([
  'https://example.com', 'https://example.com:8443/api', 'https://example.com/api/',
  'http://127.0.0.1', 'http://localhost:8080/api', 'http://[::1]:8080',
])('allows a secure host or exact loopback base: %s', base => {
  expect(parseCloudApiBase(base)).toEqual({ base: base.replace(/\/$/, '') })
})
it.each([
  'http://example.com', 'http://127.1', 'http://2130706433', 'http://127.0.0.2', 'http://localhost.example.com',
  'https://user:password@example.com', 'https://@example.com', 'https://example.com?', 'https://example.com#',
  'https://example.com?q=1', ' https://example.com', 'https://example.com\n', 'https://example.com\\path',
  'https://example.com/%0a', 'ftp://example.com', '//example.com', 'https://', 'garbage',
])('rejects malformed and unsafe bases without reflecting the input: %s', input => {
  const result = parseCloudApiBase(input)
  expect(result).toEqual({ warning: 'cloud.invalid_base' })
  expect(JSON.stringify(result)).not.toContain(input)
})
it('keeps every cloud and team inbox method UI-only without expanding agent capabilities', () => {
  const ui = listCapabilities('ui').map(item => item.method)
  const agent = listCapabilities('agent').map(item => item.method)
  for (const method of CLOUD_METHOD_NAMES) {
    expect(METHODS[method].callers).toEqual(['ui'])
    expect(ui).toContain(method)
    expect(agent).not.toContain(method)
    expect(describeCapability(method, 'agent')).toBeUndefined()
  }
  for (const method of ['cloud.status', 'cloud.signInStart', 'cloud.signInPoll'] as const) {
    expect(METHODS[method].params.safeParse({ token: 'unexpected' }).success).toBe(false)
  }
  expect(NOTIFICATIONS['teamInbox.changed'].parse({})).toEqual({})
  expect(NOTIFICATIONS['cloud.changed'].safeParse({ token: 'unexpected' }).success).toBe(false)
  expect(NOTIFICATIONS['teamInbox.changed'].safeParse({ seq: 1 }).success).toBe(false)
  expect(NOTIFICATIONS['runtime.hostChanged'].parse({ capabilities: { collaboration: true }, people: { author: { name: 'Author' } }, userId: 'author' })).toHaveProperty('userId', 'author')
  expect(NOTIFICATIONS['runtime.hostChanged'].safeParse({ seq: 1 }).success).toBe(false)
})

it.each([
  ['https://WEB.example.com:443/verify?code=ABCD#confirm', 'https://api.example.com', 'https://web.example.com/verify?code=ABCD#confirm'],
  ['http://localhost:8080/verify?code=ABCD', undefined, 'http://localhost:8080/verify?code=ABCD'],
  ['http://127.0.0.1/verify', 'http://localhost:8080', 'http://127.0.0.1/verify'],
  ['http://[::1]/verify', undefined, 'http://[::1]/verify'],
])('canonicalizes a safe full verification URI: %s', (uri, base, expected) => {
  expect(parseVerificationUri(uri!, base)).toBe(expected)
  expect(CloudSignIn.parse({ userCode: 'ABCD', verificationUri: uri, expiresAt: 1, intervalMs: 1 }).verificationUri).toBe(expected)
})

it.each([
  'javascript:alert(1)', 'file:///verify', 'http://example.com/verify', 'http://127.1/verify',
  'http://2130706433/verify', 'http://localhost.example.com/verify', '//example.com/verify',
  'https://user@example.com/verify', 'https://@example.com/verify',
  ' https://example.com/verify', 'https://example.com/verify?code=a b',
  'https://example.com/verify?code=a\\b', 'https://example.com/verify#\nconfirm',
  'https://example.com/verify?code=%00', 'https://example.com/verify#%1F', 'https://example.com/verify?code=%7f',
])('rejects unsafe verification destinations in the parser and sign-in schema: %s', uri => {
  expect(parseVerificationUri(uri)).toBeUndefined()
  expect(CloudSignIn.safeParse({ userCode: 'ABCD', verificationUri: uri, expiresAt: 1, intervalMs: 1 }).success).toBe(false)
})

it('rejects a verification URI whose canonical form grows past 2048 characters', () => {
  const short = `https://example.com/${'é'.repeat(1000)}`
  expect(short.length).toBeLessThanOrEqual(2048)
  expect(new URL(short).href.length).toBeGreaterThan(2048)
  expect(parseVerificationUri(short)).toBeUndefined()
  expect(parseVerificationUri(`https://example.com/${'é'.repeat(100)}`)).toBe(new URL(`https://example.com/${'é'.repeat(100)}`).href)
})

it.each(['http://localhost/verify', 'http://127.0.0.1/verify', 'http://[::1]/verify'])('prevents HTTPS verification downgrade: %s', uri => {
  expect(parseVerificationUri(uri, 'https://api.example.com')).toBeUndefined()
})

it.each(['.', '..', 'a/b', 'a\\b', 'a\nb', '\x7f'])('rejects unsafe cloud path identifiers: %s', id => {
  expect(CloudKey.safeParse(id).success).toBe(false)
  expect(METHODS['teamInbox.markRead'].params.safeParse({ id }).success).toBe(false)
  expect(METHODS['cloud.canvasTicket'].params.safeParse({ projectId: id }).success).toBe(false)
})

it.each([
  ['wss://cloud.example.com/v1/canvas/ws', 'wss://cloud.example.com/v1/canvas/ws'],
  ['wss://cloud.example.com:8443/base/v1/canvas/ws', 'wss://cloud.example.com:8443/base/v1/canvas/ws'],
  ['ws://localhost:9/v1/canvas/ws', 'ws://localhost:9/v1/canvas/ws'],
  ['ws://127.0.0.1:9/v1/canvas/ws', 'ws://127.0.0.1:9/v1/canvas/ws'],
  ['ws://[::1]:9/v1/canvas/ws', 'ws://[::1]:9/v1/canvas/ws'],
])('accepts the canvas socket %s', (input, expected) => {
  expect(parseCloudCanvasWebSocketUrl(input)).toBe(expected)
})
it.each([
  '', 'not a url', 'https://cloud.example.com/v1/canvas/ws', 'ws://cloud.example.com/v1/canvas/ws',
  'ws://127.1/v1/canvas/ws', 'ws://2130706433/v1/canvas/ws', 'ws://localhost.example.com/v1/canvas/ws',
  'wss://@cloud.example.com/v1/canvas/ws', 'wss://user:pw@cloud.example.com/v1/canvas/ws',
  'wss://cloud.example.com/v1/canvas/ws?t=x', 'wss://cloud.example.com/v1/canvas/ws#t',
  'wss://cloud.example.com /v1/canvas/ws', 'wss://cloud.example.com\v1/canvas/ws', 'wss://cloud.example.com/v1/canvas/ws\n',
  'wss://cloud.example.com/v1/canvas/ws%0a', 'wss://cloud.example.com/%7f/v1/canvas/ws',
  'wss://cloud.example.com/other', 'wss://cloud.example.com/v1/canvas/ws/', 'wss://cloud.example.com/' + 'a'.repeat(4100) + '/v1/canvas/ws',
])('rejects the canvas socket %j', input => {
  expect(parseCloudCanvasWebSocketUrl(input)).toBeUndefined()
})
it('rejects a canvas ticket whose socket fails the endpoint rules', () => {
  const ticket = { ticket: 't', expiresAt: 1 }
  expect(CloudCanvasTicket.parse({ ...ticket, webSocketUrl: 'wss://cloud.example.com/v1/canvas/ws' }).webSocketUrl).toBe('wss://cloud.example.com/v1/canvas/ws')
  expect(CloudCanvasTicket.safeParse({ ...ticket, webSocketUrl: 'ws://cloud.example.com/v1/canvas/ws' }).success).toBe(false)
  expect(CloudCanvasTicket.safeParse({ ...ticket, webSocketUrl: 'wss://cloud.example.com/v1/canvas/ws?ticket=x' }).success).toBe(false)
})
