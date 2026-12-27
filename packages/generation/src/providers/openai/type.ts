import type { ModelDocLink, ModelNotice } from '@vis/protocol'
import type { ProviderType } from '../registry'
import { createOpenAIProvider } from './index'
import { OPENAI_ENDPOINTS, OPENAI_MODELS } from './params'

// RFC 0045: official pages, fetched and checked 2026-11-11. Links only; Agents read the current page.
const generateApi: ModelDocLink = { kind: 'api_reference', url: 'https://developers.openai.com/api/reference/resources/images/methods/generate' }
const guideAnchor = (id: string) => id.startsWith('gpt-image-2.6') ? 'gpt-image-2.6-guide' : id.startsWith('gpt-image-2.5') ? 'gpt-image-2.5-guide' : 'gpt-image-2-guide'
const openaiDocs = (id: string): ModelDocLink[] => [
  { kind: 'prompt_guide', url: `https://developers.openai.com/api/docs/guides/image-prompting#${guideAnchor(id)}` },
  generateApi,
]
// OpenAI deprecations page, checked 2026-12-01: announced 2026-11-10, shutdown 2027-02-10, replaced by GPT Image 2.6.
const gptImage2Retirement: ModelNotice = {
  kind: 'deprecated',
  retiresOn: '2027-02-10',
  replacements: ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'],
  text: { zh: 'OpenAI 将于 2027-02-10 停用此模型，建议改用 gpt-image-2.6-sunburst 或 gpt-image-2.6-flare。', en: 'OpenAI retires this model on 2027-02-10. Switch to gpt-image-2.6-sunburst or gpt-image-2.6-flare.' },
}
const notices: Partial<Record<(typeof OPENAI_MODELS)[number], ModelNotice>> = { 'gpt-image-2': gptImage2Retirement, 'gpt-image-2-2026-04-21': gptImage2Retirement }

export const openaiProviderType: ProviderType = {
  type: 'openai',
  label: { zh: 'OpenAI 图片', en: 'OpenAI Images' },
  needsKey: true,
  kinds: ['image'],
  regions: [{ id: 'global', label: { zh: '全球', en: 'Global' }, baseUrl: 'https://api.openai.com/v1' }],
  allowCustomBaseUrl: true,
  endpoints: OPENAI_ENDPOINTS,
  knownModels: OPENAI_MODELS.map(id => ({ id, kind: 'image', label: id, docs: openaiDocs(id), ...(notices[id] ? { notice: notices[id] } : {}) })),
  help: {
    consoleUrl: 'https://platform.openai.com/api-keys',
    key: { zh: '在 OpenAI 控制台创建 API 密钥，部分模型需要组织验证。', en: 'Create an API key in the OpenAI console. Some models require organization verification.' },
    model: { zh: '使用 GPT Image 2.6 或 2.5 的 Sunburst、Flare 模型 ID，或 GPT Image 2（2027-02-10 停用），也可填写兼容网关的模型 ID。', en: 'Use a GPT Image 2.6 or 2.5 Sunburst or Flare model ID, or GPT Image 2 (retiring 2027-02-10), or a model ID from your compatible gateway.' },
  },
  availability: {
    zh: 'OpenAI 不向中国大陆、香港或澳门提供服务。使用自定义地址会将 API 密钥发送到该地址的主机。',
    en: 'OpenAI does not serve mainland China, Hong Kong or Macau. A custom URL sends your API key to that host.',
  },
  verified: false,
  create: (config, deps) => createOpenAIProvider({ ...config, ...deps }),
}
