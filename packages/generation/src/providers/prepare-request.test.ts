import { expect, it } from 'vitest'
import { prepareRequest } from './prepare-request'
import type { ProviderRequest } from './types'

it('appends text in order only once across runner and provider preparation', () => {
  const asset = { type: 'asset', kind: 'image', mime: 'image/png', path: 'input.png' } as const
  const request: ProviderRequest = {
    kind: 'image', operation: 'generate', model: 'test', prompt: 'Morning', params: {},
    inputs: [
      { type: 'text', text: 'Morning' }, { type: 'text', text: '  ' }, { type: 'text', text: 'Soft light' },
      asset, { type: 'text', text: '  Mist  ' },
    ],
  }
  const prepared = prepareRequest(request)
  expect(prepared).toEqual({ ...request, prompt: 'Morning\n\nSoft light\n\n  Mist  ', inputs: [asset] })
  expect(prepareRequest(prepared)).toEqual(prepared)
})
