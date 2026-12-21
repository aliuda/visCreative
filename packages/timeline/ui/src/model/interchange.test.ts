import { describe, expect, it } from 'vitest'
import type { MediaTaskView } from '@vis/protocol'
import { activeInterchange, FOLDER_KEY, interchangeEnded, interchangeFormats, interchangeOutcome, recallFolder, rememberFolder, UNVERIFIED_KEY } from './interchange'

const store = (values: Record<string, string> = {}) => ({
  values,
  getItem: (key: string) => values[key] ?? null,
  setItem: (key: string, value: string) => { values[key] = value },
})
const task = (status: MediaTaskView['status'], overrides: Partial<MediaTaskView> = {}): MediaTaskView =>
  ({ taskId: `t_${status}`, status, operation: 'timeline.exportInterchange', nodeId: 'n', slotId: 's', createdAt: 1, ...overrides })

describe('editable export dialog model (RFC 0058 1.4)', () => {
  it('offers only signed-off formats; FCPXML needs the local verification override', () => {
    expect(interchangeFormats(store())).toEqual([{ format: 'otio', verified: true }])
    expect(interchangeFormats(store({ [UNVERIFIED_KEY]: '1' }))).toEqual([{ format: 'otio', verified: true }, { format: 'fcpxml', verified: false }])
    expect(interchangeFormats(undefined)).toEqual([{ format: 'otio', verified: true }])
    const blocked = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(interchangeFormats(blocked)).toEqual([{ format: 'otio', verified: true }])
  })

  it('remembers the last folder and survives blocked storage', () => {
    const s = store()
    expect(recallFolder(s)).toBe('')
    rememberFolder('/exports', s)
    expect(s.values[FOLDER_KEY]).toBe('/exports')
    expect(recallFolder(s)).toBe('/exports')
    const blocked = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(recallFolder(blocked)).toBe('')
    expect(() => rememberFolder('/exports', blocked)).not.toThrow()
  })

  it('follows the newest running export and maps a finished one to its outcome', () => {
    expect(activeInterchange([task('succeeded'), task('running'), task('queued')])?.status).toBe('running')
    expect(activeInterchange([task('failed')])).toBeUndefined()
    expect(interchangeOutcome(undefined)).toBeUndefined()
    expect(interchangeOutcome(task('running'))).toBeUndefined()
    expect(interchangeOutcome(task('succeeded'))).toMatchObject({ kind: 'done', task: { status: 'succeeded' } })
    expect(interchangeOutcome(task('failed', { error: { code: 'media.cancelled', message: 'Cancelled' } }))).toEqual({ kind: 'cancelled' })
    // The failure reason travels as data.reason, which describeError translates
    expect(interchangeOutcome(task('failed', { error: { code: 'interchange.finalize_failed', message: 'Cannot finish the bundle folder' } })))
      .toEqual({ kind: 'failed', error: { message: 'Cannot finish the bundle folder', data: { reason: 'interchange.finalize_failed' } } })
  })

  it('tells the author about an export that ended while seen running, not one already finished or cancelled', () => {
    const seen = (status: MediaTaskView['status'], taskId = `t_${status}`) => ({ taskId, status })
    expect(interchangeEnded(seen('running', 't_succeeded'), task('succeeded'))).toBe(true)
    expect(interchangeEnded(seen('queued', 't_failed'), task('failed', { error: { code: 'interchange.finalize_failed', message: 'x' } }))).toBe(true)
    expect(interchangeEnded(seen('running', 't_failed'), task('failed', { error: { code: 'media.cancelled', message: 'Cancelled' } }))).toBe(false)
    // First seen already finished (the editor opened afterwards), or a different, newer task
    expect(interchangeEnded(undefined, task('succeeded'))).toBe(false)
    expect(interchangeEnded(seen('running', 't_other'), task('succeeded'))).toBe(false)
    expect(interchangeEnded(seen('succeeded'), task('succeeded'))).toBe(false)
    expect(interchangeEnded(seen('queued', 't_running'), task('running'))).toBe(false)
  })
})
