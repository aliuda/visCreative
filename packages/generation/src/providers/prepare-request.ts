import type { ProviderRequest } from './types'

export function prepareRequest(req: ProviderRequest): ProviderRequest {
  const texts = req.inputs.flatMap(input => input.type === 'text' && input.text.trim() && input.text !== req.prompt ? [input.text] : [])
  return { ...req, prompt: [req.prompt, ...texts].filter(Boolean).join('\n\n'), inputs: req.inputs.filter(input => input.type === 'asset') }
}
