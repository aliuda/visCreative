import { describe, expect, it } from 'vitest'
import { AssetIdFormat, AssetVersionIdFormat, NodeIdFormat } from '@vis/protocol'
import { newId, ulid } from './ids'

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

  it('no duplicates within the same millisecond', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => ulid(42)))
    expect(ids.size).toBe(10_000)
  })
})
