import { expect, it } from 'vitest'
import { transferCopy } from './transfer-messages'

it('never doubles the full stop after a wrapped detail that ends with its own', () => {
  expect(transferCopy('en').importFailed('Start it again.')).toBe('Couldn’t import: Start it again. Trying again never imports twice.')
  expect(transferCopy('zh-CN').importFailed('请重新开始。')).toBe('无法导入：请重新开始。重试不会重复导入。')
})

it('uses the right article for every asset kind', () => {
  const en = transferCopy('en')
  for (const kind of [en.kind_image, en.kind_audio, en.kind_video]) expect(en.oversizedFile(kind, '60 MB', '50 MB')).toMatch(/^One /)
})
