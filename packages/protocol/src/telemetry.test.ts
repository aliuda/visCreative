import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { describeCapability, listCapabilities } from './capabilities'
import { METHODS } from './methods'
import { methodScope } from './method-scopes'
import { normalizeHelloMetadata, runtime } from './runtime'
import { ClientDeclaration, HostedTelemetryRow, HostedTelemetrySender, TELEMETRY_LIMITS, TelemetryRow, TelemetrySender, TelemetryVersion } from './telemetry'

const fixtures = JSON.parse(readFileSync(new URL('./telemetry-fixtures.json', import.meta.url), 'utf8')) as { valid: Record<string, unknown>[]; invalid: Record<string, unknown> }

const hosted = JSON.parse(readFileSync(new URL('./telemetry-hosted-fixtures.json', import.meta.url), 'utf8')) as { sender: Record<string, unknown>; rows: { name: string; sender: string; row: Record<string, unknown>; accepted: boolean }[] }

it.each(fixtures.valid.map(row => [row.event_name as string, row]))('accepts a %s row within 1 KB', (_name, row) => {
  expect(TelemetryRow.parse(row)).toEqual(row)
  expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(TELEMETRY_LIMITS.rowBytes)
})

it.each(Object.entries(fixtures.invalid))('refuses a row with %s', (_name, row) => { expect(TelemetryRow.safeParse(row).success).toBe(false) })

it('covers exactly the six events of Phase 1a and has no free text field', () => {
  expect([...new Set(fixtures.valid.map(row => row.event_name))].sort()).toEqual(['day_active', 'export_finished', 'generation_finished', 'project_operation_finished', 'setup_snapshot', 'startup_finished'])
  // Every string a row can hold must be a list, a constant or a fixed pattern
  const loose = JSON.stringify(TelemetryRow.options.flatMap(option => Object.entries(option.toJSONSchema({ io: 'input' }).properties as Record<string, Record<string, unknown>>)
    .filter(([, schema]) => schema.type === 'string' && !('enum' in schema) && !('const' in schema) && !('pattern' in schema)).map(([name]) => name)))
  expect(loose).toBe('[]')
  for (const option of TelemetryRow.options) expect(option.toJSONSchema({ io: 'input' }).additionalProperties).toBe(false)
})

it('belongs to the UI: Agents can neither consent, record nor read', () => {
  for (const method of ['telemetry.record', 'telemetry.status', 'preferences.set'] as const) {
    expect(METHODS[method].callers).toEqual(['ui'])
    expect(describeCapability(method, 'agent')).toBeUndefined()
    expect(listCapabilities('agent').map(capability => capability.method)).not.toContain(method)
    expect(methodScope(method)).toEqual({ kind: 'global' })
  }
})

it('makes consent optional beside the required locale and leaves its generation to the daemon', () => {
  const set = METHODS['preferences.set'].params
  expect(set.parse({ locale: 'en' })).toEqual({ locale: 'en' })
  expect(set.safeParse({ locale: null, telemetry: { choice: false, noticeVersion: 1 } }).success).toBe(true)
  for (const bad of [{ telemetry: { choice: true, noticeVersion: 1 } }, { locale: null, telemetry: { choice: null, noticeVersion: 1 } }, { locale: null, telemetry: { choice: true } }, { locale: null, telemetry: { choice: true, noticeVersion: 1, generation: 4 } }]) expect(set.safeParse(bad).success).toBe(false)
})

it('reads a declaration it does not know as silence instead of failing the handshake', () => {
  const hello = { protocolVersion: 1, credential: { kind: 'ui' as const, token: 'token' } }
  const client = { surface: 'desktop_win' as const, appVersion: '1.0.0', telemetry: 'allowed' as const }
  expect(runtime.hello.params.parse({ ...hello, client }).client).toEqual(client)
  for (const bad of [{ ...client, surface: 'web_hosted' }, { ...client, appVersion: 'latest' }, { ...client, telemetry: 'maybe' }, {}, 'desktop']) {
    expect(ClientDeclaration.safeParse(bad).success).toBe(false)
    expect(runtime.hello.params.parse({ ...hello, client: bad }).client).toBeUndefined()
  }
  const answer = { protocolVersion: 1, studiodVersion: '1.0.0', runtimeEpoch: 'epoch' }
  expect(normalizeHelloMetadata({ ...answer, telemetry: true })).toEqual({ ...answer, telemetry: true })
  expect(normalizeHelloMetadata({ ...answer, telemetry: 'yes' } as never)).toEqual(answer)
})

it('takes only versions of the release grammar the server enforces (C020)', () => {
  const good = ['0.1.0', '0.1.0-preview-win.1', '1.2.3', '9999.9999.9999', '0.1.0-preview.3', '1.0.0-alpha.1', '1.0.0-beta.12', '1.0.0-rc.9999']
  const bad = ['', '1.2', '1.2.3.4', 'v1.2.3', '10000.0.0', '1.2.3-', '1.2.3-preview', '1.2.3-preview.', '1.2.3-preview.10000', '1.2.3-preview.1.2', '1.2.3-Preview.1', '0.1.0-preview-win', '0.1.0-preview-mac.1', '0.1.0-win.1', '1.0.0-dev.1', '1.0.0-anna.1', '1.0.0+build.5', '1.0.0-rc.1+build', ' 1.2.3', '1.2.3\n', '１.2.3']
  for (const version of good) expect([version, TelemetryVersion.safeParse(version).success]).toEqual([version, true])
  for (const version of bad) expect([version, TelemetryVersion.safeParse(version).success]).toEqual([version, false])
  const row = fixtures.valid.find(entry => entry.event_name === 'day_active')!
  for (const field of ['app_version', 'studiod_version', 'acquired_version']) expect(TelemetryRow.safeParse({ ...row, [field]: '0.1.0-nightly.1' }).success).toBe(false)
  const sender = { app_version: '0.1.0-preview.3', build_channel: 'preview', client_surface: 'desktop_win' }
  expect(TelemetrySender.safeParse(sender).success).toBe(true)
  for (const change of [{ app_version: '0.1.0-nightly.1' }, { client_surface: 'web_local' }]) expect(TelemetrySender.safeParse({ ...sender, ...change }).success).toBe(false)
})

it.each(hosted.rows.map(entry => [entry.name, entry] as const))('agrees with the server on the hosted case "%s" (Phase 1b)', (_name, { sender, row, accepted }) => {
  // A row can also be refused for the batch it came in; this client sends every batch as the hosted canvas
  expect(sender === 'hosted' && HostedTelemetryRow.safeParse(row).success).toBe(accepted)
  if (accepted) expect(HostedTelemetryRow.parse(row)).toEqual(row)
})

it('gives the hosted canvas four events without a daemon, a system or a free text field', () => {
  const accepted = hosted.rows.filter(entry => entry.accepted).map(entry => entry.row)
  expect([...new Set(accepted.map(row => row.event_name))].sort()).toEqual(['connect_finished', 'day_active', 'export_finished', 'startup_finished'])
  expect(HostedTelemetrySender.parse(hosted.sender)).toEqual(hosted.sender)
  for (const change of [{ build_channel: 'dev' }, { client_surface: 'desktop_mac' }, { app_version: 'latest' }, { user: 'me' }]) expect(HostedTelemetrySender.safeParse({ ...hosted.sender, ...change }).success).toBe(false)
  for (const row of accepted) for (const extra of [{ studiod_version: '0.3.0' }, { os_platform: 'macos' }, { os_version_major: 15 }, { project: 'My film' }]) expect(HostedTelemetryRow.safeParse({ ...row, ...extra }).success).toBe(false)
  for (const option of HostedTelemetryRow.options) {
    const schema = option.toJSONSchema({ io: 'input' }) as { additionalProperties?: unknown; properties: Record<string, Record<string, unknown>> }
    expect(schema.additionalProperties).toBe(false)
    expect(Object.entries(schema.properties).filter(([, field]) => field.type === 'string' && !('enum' in field) && !('const' in field) && !('pattern' in field))).toEqual([])
  }
})
