import { expect, it } from 'vitest'
import { CLOUD_METHOD_NAMES, METHODS, HostCapabilities, NOTIFICATIONS, CloudErrorEnvelope, CloudSignIn, CloudKey, describeCapability, ErrorData, listCapabilities, CloudCanvasTicket, parseCloudApiBase, parseCloudCanvasWebSocketUrl, parseVerificationUri, runtime, listingReviewUrl, TeamInboxItem } from './index'

it('parses legacy and effective capabilities for the initial handshake and live downgrades', () => {
  const result = { protocolVersion: 1, studiodVersion: '1', runtimeEpoch: 'epoch' }
  const capabilities = { role: 'editor', write: true, exportReady: true, assetUpload: true }
  const host = { productCommit: 'a'.repeat(40), mediaKey: 'media' }
  expect(runtime.hello.result.parse(result)).toEqual(result)
  const wire = { ...result, host, capabilities: { ...capabilities, collaboration: true } }
  const hello = runtime.hello.result.parse({ ...wire, host: { ...host, future: 1 } })
  expect(hello).toEqual(wire)
  // The pre-capabilities Desktop parser reads this required flag and ignores additive fields.
  expect(HostCapabilities.parse(hello.capabilities)).toEqual({ collaboration: true })
  for (const invalid of [capabilities, { ...capabilities, collaboration: false }, { collaboration: true, role: 'editor' }]) {
    expect(runtime.hello.result.safeParse({ ...result, capabilities: invalid }).success).toBe(false)
  }
  for (const collaboration of [false, true]) {
    const legacy = { ...result, capabilities: { collaboration } }
    expect(runtime.hello.result.parse(legacy)).toEqual(legacy)
  }
  expect(runtime.hello.result.safeParse({ ...result, host: { productCommit: 'short' } }).success).toBe(false)
  const downgrade = { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } }
  expect(NOTIFICATIONS['runtime.hostChanged'].parse(downgrade)).toEqual(downgrade)
  for (const invalid of [{ ...capabilities, role: 'other' }, { collaboration: true, role: 'viewer' }, { ...capabilities, write: 1 }]) {
    expect(NOTIFICATIONS['runtime.hostChanged'].safeParse({ capabilities: invalid }).success).toBe(false)
  }
})

it('accepts handshakes with and without runtime metadata, and ignores values it does not know (RFC 0063)', () => {
  const legacy = { protocolVersion: 1, studiodVersion: '0.0.0', runtimeEpoch: 'epoch' }
  expect(runtime.hello.result.parse(legacy).buildChannel).toBeUndefined()
  const current = { ...legacy, buildChannel: 'preview', osPlatform: 'darwin', osVersionMajor: 15 }
  expect(runtime.hello.result.parse(current)).toEqual(current)
  // A newer daemon may add a channel or platform; the handshake still has to succeed.
  expect(runtime.hello.result.parse({ ...legacy, buildChannel: 'nightly', osPlatform: 'haiku', osVersionMajor: '15' })).toEqual(legacy)
})

it('bounds cloud error details while accepting future reasons and preserving local diagnostics', () => {
  const error = { code: 'quota_exceeded', message: 'Quota reached', reason: 'cloud.future_reason', params: { retry: false, used: 4, check: 'size' } }
  expect(CloudErrorEnvelope.parse({ error: { ...error, future: 'field' } })).toEqual({ error })
  expect(ErrorData.parse(error)).toMatchObject({ reason: error.reason, params: error.params })
  expect(ErrorData.parse({ ...error, reason: 'cloud._next' }).reason).toBe('cloud._next')
  expect(CloudErrorEnvelope.parse({ error: { code: 'busy', message: 'Busy' } })).toEqual({ error: { code: 'busy', message: 'Busy' } })
  for (const fields of [{ reason: 'cloud.' }, { reason: 'cloud.bad1' }, { reason: 'cloud.' + 'a'.repeat(41) },
    { params: { check: 'x'.repeat(201) } }, { params: { n: Infinity } }, { params: { nested: {} } },
    { params: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, i])) }]) {
    expect(CloudErrorEnvelope.safeParse({ error: { ...error, ...fields } }).success).toBe(false)
    expect(ErrorData.safeParse({ ...error, ...fields }).success).toBe(false)
  }
  expect(ErrorData.safeParse({ code: 'unavailable', reason: 'media.process_failed', params: { detail: 'x'.repeat(201) } }).success).toBe(true)
})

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
  expect(NOTIFICATIONS['runtime.hostChanged'].parse({ runtimeEpoch: 'epoch-1' })).toEqual({ runtimeEpoch: 'epoch-1' })
  expect(NOTIFICATIONS['runtime.hostChanged'].safeParse({ runtimeEpoch: '' }).success).toBe(false)
  expect(NOTIFICATIONS['runtime.hostChanged'].safeParse({ seq: 1 }).success).toBe(false)
})

it('keeps the cloud project list compatible with project-only replies and requests', () => {
  const { params, result } = METHODS['cloud.listProjects']
  const legacy = { projects: [{ id: 'project', name: 'Film', teamId: 'team', teamName: 'Studio', role: 'editor' }] }
  expect(params.parse({})).toEqual({})
  expect(params.parse({ includeTeams: true })).toEqual({ includeTeams: true })
  expect(params.safeParse({ includeTeams: 'yes' }).success).toBe(false)
  expect(result.parse(legacy)).toEqual(legacy)
})

it('accepts project-free cloud memberships with unknown or undisclosed storage usage', () => {
  const { result } = METHODS['cloud.listProjects']
  const owner = { id: 'personal', name: 'Personal', role: 'owner', writable: true, storage: { usedBytes: null, reservedBytes: null, limitBytes: null } }
  const viewer = { id: 'studio', name: 'Studio', role: 'viewer', writable: false }
  const reply = { projects: [], teams: [owner, viewer] }
  expect(result.parse(reply)).toEqual(reply)
  expect(result.safeParse({ ...reply, teams: [{ ...viewer, role: 'other' }] }).success).toBe(false)
  expect(result.safeParse({ ...reply, teams: [{ ...owner, storage: { usedBytes: -1, limitBytes: 20 } }] }).success).toBe(false)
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

it('builds listing-review pages only from the API origin and the fixed path for each kind', () => {
  expect(listingReviewUrl('listing.review_submitted', 'https://cloud.example.com/api')).toBe('https://cloud.example.com/admin/review')
  expect(listingReviewUrl('listing.review_decided', 'http://127.0.0.1:9')).toBe('http://127.0.0.1:9/account/published')
  for (const base of [undefined, '', 'javascript:alert(1)', 'http://cloud.example.com', 'https://user:pw@cloud.example.com', 'https://cloud.example.com?t=1', 'https://cloud.example.com#t']) {
    expect(listingReviewUrl('listing.review_submitted', base)).toBeUndefined()
  }
  expect(listingReviewUrl('review.requested', 'https://cloud.example.com')).toBeUndefined()
  expect(listingReviewUrl('__proto__', 'https://cloud.example.com')).toBeUndefined()
})

it('accepts listing-review notices only with their own fixed page and no project', () => {
  const base = { id: 'n', createdAt: 1, read: false, done: false }
  const listingReview = { listingId: 'l', contentHash: 'h', listingKind: 'skill', name: { zh: '分镜', en: '' }, versionLabel: '1.0', reviewState: 'rejected', reason: 'Needs a license' }
  const decided = { ...base, kind: 'listing.review_decided', url: 'https://cloud.example.com/account/published', listingReview }
  expect(TeamInboxItem.parse(decided)).toEqual(decided)
  expect(TeamInboxItem.parse({ ...base, kind: 'listing.review_submitted', url: 'https://cloud.example.com/admin/review' })).toHaveProperty('kind', 'listing.review_submitted')
  for (const url of [
    undefined, 'https://cloud.example.com/admin/review', 'https://cloud.example.com/account/published/', 'https://cloud.example.com/account/published?token=x',
    'https://cloud.example.com/account/published#x', 'https://u:p@cloud.example.com/account/published', 'http://cloud.example.com/account/published',
    'https://cloud.example.com/x/account/published', 'javascript:alert(1)//account/published',
  ]) expect(TeamInboxItem.safeParse({ ...decided, url }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...decided, projectId: 'p' }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...decided, listingReview: { ...listingReview, reviewState: 'maybe' } }).success).toBe(false)
  // Submissions are pending without a reason; decisions are final and only a rejection explains itself.
  const submitted = { ...base, kind: 'listing.review_submitted', url: 'https://cloud.example.com/admin/review' }
  const { reason: _reason, ...noReason } = listingReview
  expect(TeamInboxItem.safeParse({ ...submitted, listingReview: { ...noReason, reviewState: 'pending' } }).success).toBe(true)
  expect(TeamInboxItem.safeParse({ ...decided, listingReview: { ...noReason, reviewState: 'approved' } }).success).toBe(true)
  for (const [item, review] of [
    [submitted, listingReview], [submitted, { ...noReason, reviewState: 'approved' }], [submitted, { ...listingReview, reviewState: 'pending' }],
    [decided, { ...noReason, reviewState: 'pending' }], [decided, { ...listingReview, reviewState: 'approved' }],
  ] as const) expect(TeamInboxItem.safeParse({ ...item, listingReview: review }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...decided, listingReview: { ...listingReview, extra: 1 } }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...decided, listingReview: { ...listingReview, reason: 'x'.repeat(2001) } }).success).toBe(false)
  // Older kinds never carry a site page or listing details.
  expect(TeamInboxItem.safeParse({ ...base, kind: 'review.requested', url: decided.url }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...base, kind: 'review.requested', listingReview }).success).toBe(false)
  expect(TeamInboxItem.safeParse({ ...base, kind: 'listing.review_future', url: decided.url }).success).toBe(false)
})
