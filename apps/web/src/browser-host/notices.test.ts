import { describe, expect, it, vi } from 'vitest'
import { createProjectNotices } from './notices'

// W4 §6.4: notices carry project content, so the child drops them when access ends and takes none afterwards.

describe('createProjectNotices', () => {
  it('drops a copyable conflict draft when access ends and refuses late notices', () => {
    let ended = false
    const notices = createProjectNotices({ ended: () => ended, setTimeout: () => 0 })
    const listener = vi.fn()
    notices.subscribe(listener)
    notices.notify({ kind: 'error', text: 'Someone else changed this text', copy: 'The author’s whole draft' })
    expect(notices.getSnapshot()).toEqual([expect.objectContaining({ copy: 'The author’s whole draft' })])
    ended = true
    notices.clear()
    expect(notices.getSnapshot()).toEqual([])
    // An action that settles after the end (an upload, a save) says nothing.
    notices.notify({ kind: 'error', text: 'Import failed', copy: 'more project text' })
    expect(notices.getSnapshot()).toEqual([])
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('lets plain notices fade and keeps drafts until dismissed', () => {
    const timers: (() => void)[] = []
    const notices = createProjectNotices({ ended: () => false, setTimeout: callback => timers.push(callback) })
    notices.notify({ kind: 'info', text: 'Saved' })
    notices.notify({ kind: 'error', text: 'Conflict', copy: 'draft' })
    expect(timers).toHaveLength(1)
    timers[0]!()
    expect(notices.getSnapshot().map(notice => notice.text)).toEqual(['Conflict'])
    notices.dismiss(notices.getSnapshot()[0]!.id)
    expect(notices.getSnapshot()).toEqual([])
  })

  it('keeps a notice only as long as it asks', () => {
    const delays: number[] = []
    const notices = createProjectNotices({ ended: () => false, setTimeout: (_callback, ms) => delays.push(ms) })
    notices.notify({ kind: 'info', text: 'Saved' })
    notices.notify({ kind: 'info', text: 'Undone', key: 'history', durationMs: 2400 })
    expect(delays).toEqual([6000, 2400])
  })
})
