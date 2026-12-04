import { describe, expect, it, vi } from 'vitest'
import { createLiveGate } from './cloud-editor-hosts'

// W4 §6.4: an editor's save made while its cloud project reconnects waits for the new connection.

describe('createLiveGate', () => {
  it('lets saves through at once while the connection is live', async () => {
    const gate = createLiveGate()
    gate.set(true)
    await expect(gate.wait()).resolves.toBeUndefined()
  })

  it('holds a save made while reconnecting until the new connection is live', async () => {
    const gate = createLiveGate()
    gate.set(true)
    gate.set(false)
    let passed = false
    const waiting = gate.wait().then(() => { passed = true })
    await Promise.resolve()
    expect(passed).toBe(false)
    gate.set(false)
    await Promise.resolve()
    expect(passed).toBe(false)
    gate.set(true)
    await waiting
    expect(passed).toBe(true)
  })

  it('refuses waiting saves when the editors close for good, and later ones until it is live again', async () => {
    const gate = createLiveGate()
    const first = gate.wait()
    gate.refuse(() => new Error('read only'))
    await expect(first).rejects.toThrow('read only')
    const second = gate.wait()
    gate.set(true)
    await expect(second).resolves.toBeUndefined()
  })

  it('gives up on a reconnect that takes too long, so the editor shows its save error', async () => {
    vi.useFakeTimers()
    try {
      const gate = createLiveGate()
      const waiting = gate.wait({ ms: 20_000, error: () => new Error('not reconnected') })
      const failed = expect(waiting).rejects.toThrow('not reconnected')
      await vi.advanceTimersByTimeAsync(20_000)
      await failed
      // A later live connection settles nothing twice.
      gate.set(true)
    } finally { vi.useRealTimers() }
  })
})
