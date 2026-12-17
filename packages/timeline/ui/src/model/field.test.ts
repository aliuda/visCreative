import { describe, expect, it } from 'vitest'
import { fieldCommit, inspectorKey } from './field'

describe('inspector field drafts', () => {
  it('commits a changed draft to the clip it was typed for', () => {
    expect(fieldCommit({ owner: 'A', text: '2' }, { owner: 'A', value: '1' })).toBe('2')
  })
  it('never commits a draft typed for clip A onto clip B, even with the same value', () => {
    expect(fieldCommit({ owner: 'A', text: '2' }, { owner: 'B', value: '1' })).toBeNull()
  })
  it('skips unchanged and disabled fields', () => {
    expect(fieldCommit({ owner: 'A', text: '1' }, { owner: 'A', value: '1' })).toBeNull()
    expect(fieldCommit({ owner: 'A', text: '2' }, { owner: 'A', value: '1', disabled: true })).toBeNull()
  })
})

describe('inspector keys', () => {
  it('differ between the transform panel and the clip fields of one clip, and between clips', () => {
    const keys = ['A', 'B'].flatMap(id => [inspectorKey(id, 'transform'), inspectorKey(id, 'fields')])
    expect(new Set(keys).size).toBe(keys.length)
  })
})
