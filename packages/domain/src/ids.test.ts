import { randomFillSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { AssetIdFormat, AssetVersionIdFormat, NodeIdFormat } from '@vis/protocol'
import { newId, ulid } from './ids'

// Real randomness unless a test scripts it
vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>()
  return { ...crypto, randomFillSync: vi.fn(crypto.randomFillSync) }
})

describe('ids', () => {
  it('generates prefixed 26-character ULIDs', () => {
    expect(newId('node')).toMatch(/^node_[0-9A-HJKMNP-TV-Z]{26}$/)
  })

  it('matches the typed ID formats an export descriptor carries (C019 C3b §6)', () => {
    for (const now of [0, Date.now(), 2 ** 48 - 1]) {
      expect(NodeIdFormat.parse(newId('node', now))).toBeTruthy()
      expect(AssetIdFormat.parse(newId('asset', now))).toBeTruthy()
      expect(AssetVersionIdFormat.parse(newId('assetVersion', now))).toBeTruthy()
    }
    expect(NodeIdFormat.safeParse(newId('slot')).success).toBe(false)
    expect(AssetIdFormat.safeParse(newId('assetVersion')).success).toBe(false)
  })

  it('sorts by time', () => {
    expect(ulid(1_000) < ulid(2_000)).toBe(true)
    expect(ulid(1_800_000_000_000).slice(0, 10)).toBe(ulid(1_800_000_000_000).slice(0, 10))
  })

  it('increases within one millisecond for each kind, even when other IDs come between', () => {
    const ids = Array.from({ length: 1_000 }, () => {
      newId('operation', 7)
      return newId('node', 42)
    })
    expect([...ids].sort()).toEqual(ids)
  })

  it('keeps the tail random within one millisecond, for callers that use only the end of an ID', () => {
    const fill = (byte: number) => vi.mocked(randomFillSync).mockImplementationOnce(buffer => (buffer as Uint8Array).fill(byte))
    fill(31)
    const first = ulid(43)
    fill(1)
    const second = ulid(43)
    // The head counts up with a carry instead of taking the lower random value; the tail is exactly the new random bytes
    expect([first, second].map(id => id.slice(10))).toEqual(['FZZZZZ' + 'Z'.repeat(10), 'G00000' + '1'.repeat(10)])
  })

  it('no duplicates within the same millisecond', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => ulid(42)))
    expect(ids.size).toBe(10_000)
  })
})
