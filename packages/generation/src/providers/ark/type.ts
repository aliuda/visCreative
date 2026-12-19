import type { ModelDocLink } from '@vis/protocol'
import type { ProviderType } from '../registry'
import { ARK_ENDPOINTS, createArkProvider } from './index'

// RFC 0045: official pages, fetched and checked 2026-11-11. Links only; Agents read the current page.
const videoApi: ModelDocLink = { kind: 'api_reference', url: 'https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh' }
const seedance20: ModelDocLink[] = [{ kind: 'prompt_guide', url: 'https://docs.volcengine.com/docs/ark/seedance-2-0-prompt-guide?lang=zh' }, videoApi]
const seedance25: ModelDocLink[] = [{ kind: 'prompt_guide', url: 'https://docs.volcengine.com/docs/ark/seedance-2-5-prompt-guide?lang=zh' }, videoApi]
// Checked 2026-12-19: the joint 2.5/2.6 tutorial covers 2.6 parameters and activation. Activation is not a region limit,
// and known models have no help text, so it is documented in the READMEs and RFC 0028 rather than as a notice.
const seedance26: ModelDocLink[] = [{ kind: 'prompt_guide', url: 'https://docs.volcengine.com/docs/ark/seedance-2-5-and-2-6?lang=zh' }, videoApi]
// Rechecked 2026-12-01: the guide's scope now names Seedream 5.0 pro and flash, so the quick-picks and the endpoint fallback share it.
const seedream: ModelDocLink[] = [{ kind: 'prompt_guide', url: 'https://docs.volcengine.com/docs/ark/seedream-4-0-5-0-prompt-guide?lang=zh' }, { kind: 'api_reference', url: 'https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh' }]
// Dated IDs as the console lists them; arkParamsSchema drops the date suffix, so each resolves to its undated entry in ARK_MODEL_PARAMS.
export const ARK_IMAGE_QUICK_PICKS = ['doubao-seedream-5-0-pro-260628', 'doubao-seedream-5-0-flash-260915'] as const
export const ARK_VIDEO_QUICK_PICKS = ['doubao-seedance-2-0-260128', 'doubao-seedance-2-0-fast-260128', 'doubao-seedance-2-0-mini-260615', 'doubao-seedance-2-5-260628', 'doubao-seedance-2-6-261215'] as const

export const arkProviderType: ProviderType = {
  type: 'volcengine-ark',
  label: { zh: '火山方舟', en: 'Volcengine Ark' },
  needsKey: true,
  kinds: ['image', 'video', 'audio'],
  regions: [{ id: 'beijing', label: { zh: '北京', en: 'Beijing' }, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }],
  allowCustomBaseUrl: true,
  endpoints: ARK_ENDPOINTS,
  knownModels: [
    ...ARK_IMAGE_QUICK_PICKS.map(id => ({ id, label: id, kind: 'image' as const, docs: seedream })),
    ...ARK_VIDEO_QUICK_PICKS.map(id => ({ id, label: id, kind: 'video' as const, docs: id.startsWith('doubao-seedance-2-6') ? seedance26 : id.startsWith('doubao-seedance-2-5') ? seedance25 : seedance20 })),
  ],
  // Endpoint IDs hide the model, so the fallback carries only family-wide pages.
  modelDocs: { video: [videoApi], image: seedream },
  help: {
    consoleUrl: 'https://console.volcengine.com/ark',
    key: { zh: '在火山方舟控制台创建 API Key。', en: 'Create an API key in the Volcengine Ark console.' },
    model: { zh: '在火山方舟控制台 › 在线推理 中复制模型 ID 或接入点 ID', en: 'Copy a model ID or endpoint ID from the Volcengine Ark console › Online inference' },
  },
  verified: true,
  create: (config, deps) => createArkProvider({ ...config, ...deps }),
}
