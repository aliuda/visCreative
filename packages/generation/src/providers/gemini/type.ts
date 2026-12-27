import type { ModelDocLink, ModelNotice } from '@vis/protocol'
import type { ProviderType } from '../registry'
import { createGeminiProvider } from './index'
import { GEMINI_BASE_URL, GEMINI_ENDPOINTS, GEMINI_MODELS } from './models'

// RFC 0045: official pages, fetched and checked 2026-11-11. Links only; Agents read the current page.
// ai.google.dev pages redirect here; the full text is served without JavaScript.
const geminiDocs = (kind: string): ModelDocLink[] => kind === 'video'
  ? [{ kind: 'prompt_guide', url: 'https://aistudio.google.com/docs/omni#prompt-guide' }]
  : [{ kind: 'prompt_guide', url: 'https://aistudio.google.com/docs/image-generation#prompt-guide' }, { kind: 'api_reference', url: 'https://aistudio.google.com/api-reference/generate-content' }]
// Gemini deprecations page, checked 2026-12-01. Google names only 3.1 Flash Lite Image as the 2.5 replacement; it takes one
// reference and has no resolution control, so the hint also names the model that keeps three references.
const notices: Partial<Record<(typeof GEMINI_MODELS)[number]['id'], ModelNotice>> = {
  'gemini-omni-1.1-flash': {
    kind: 'deprecated',
    retiresOn: '2026-12-03',
    replacements: ['gemini-omni-1.2-flash'],
    text: { zh: 'Google 自 2026-12-03 起停用此模型，请求会自动转到 gemini-omni-1.2-flash，并按 1.2 计费。', en: 'Google shuts this model down on 2026-12-03; requests then route to gemini-omni-1.2-flash and bill at 1.2 rates.' },
  },
  'gemini-2.5-flash-image': {
    kind: 'deprecated',
    retiresOn: '2027-03-15',
    replacements: ['gemini-3.1-flash-lite-image', 'gemini-nano-banana-2.1'],
    text: {
      zh: 'Google 将于 2027-03-15 停用此模型，官方替代为 gemini-3.1-flash-lite-image（在 visCreative 中仅支持 1 张参考图）；需要 3 张参考图可改用 gemini-nano-banana-2.1。',
      en: 'Google retires this model on 2027-03-15. Its named replacement is gemini-3.1-flash-lite-image, which takes one reference image in visCreative; gemini-nano-banana-2.1 keeps three references.',
    },
  },
}

export const geminiProviderType: ProviderType = {
  type: 'gemini',
  label: { zh: 'Google Gemini', en: 'Google Gemini' },
  needsKey: true,
  kinds: ['image', 'video'],
  regions: [{ id: 'global', label: { zh: '全球', en: 'Global' }, baseUrl: GEMINI_BASE_URL }],
  allowCustomBaseUrl: true,
  endpoints: GEMINI_ENDPOINTS,
  knownModels: GEMINI_MODELS.map(({ id, label, kind }) => ({ id, label, kind, docs: geminiDocs(kind), ...(notices[id] ? { notice: notices[id] } : {}) })),
  help: {
    consoleUrl: 'https://aistudio.google.com/api-keys',
    key: { zh: '在 Google AI Studio 创建 Gemini API 密钥。', en: 'Create a Gemini API key in Google AI Studio.' },
    model: { zh: '图片使用 Nano Banana 模型；视频使用 gemini-omni-1.2-flash（gemini-omni-1.1-flash 自 2026-12-03 起转到 1.2）。', en: 'Use Nano Banana models for images and gemini-omni-1.2-flash for video (gemini-omni-1.1-flash routes to 1.2 from 2026-12-03).' },
  },
  availability: {
    zh: '本服务不向中国大陆、香港或澳门提供服务，且尚未经真实 API 验证。使用自定义地址会将 API 密钥发送到该地址的主机。',
    en: 'This service is not offered in mainland China, Hong Kong or Macau and has not been verified against the real API. A custom URL sends your API key to that host.',
  },
  verified: false,
  create: (config, deps) => createGeminiProvider({ ...config, ...deps }),
}
