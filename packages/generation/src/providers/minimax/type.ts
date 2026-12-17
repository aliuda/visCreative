import type { ModelDocLink, ModelNotice } from '@vis/protocol'
import type { ProviderType } from '../registry'
import { createMiniMaxProvider, MINIMAX_ENDPOINTS, MINIMAX_REGIONS } from './index'
import { MINIMAX_INTERNATIONAL_ONLY, MINIMAX_MODELS } from './models'

// RFC 0045: official pages, fetched and checked 2026-11-11. Links only; Agents read the current page.
// The H3 page is an example gallery rather than a writing manual; it is still the vendor's own prompting material.
const musicDocs: ModelDocLink[] = [{ kind: 'api_reference', url: 'https://platform.minimax.io/docs/api-reference/music-generation.md' }]
const minimaxDocs = (kind: string): ModelDocLink[] => kind === 'audio' ? musicDocs : kind === 'video'
  ? [{ kind: 'prompt_guide', url: 'https://platform.minimax.io/docs/guides/video-prompt' }, { kind: 'api_reference', url: 'https://platform.minimax.io/docs/api-reference/video-generation-v2-create.md' }]
  : [{ kind: 'api_reference', url: 'https://platform.minimax.io/docs/api-reference/image-generation-t2i.md' }]
// A hint, not a gate: the adapter still sends these IDs to whichever region or custom URL the author picked.
const internationalOnly: ModelNotice = {
  kind: 'region',
  text: { zh: '仅国际地区（api.minimax.io）提供；中国地区的文档未列出此模型。', en: 'International region (api.minimax.io) only; the China region documentation does not list this model.' },
}

export const minimaxProviderType: ProviderType = {
  type: 'minimax',
  label: { zh: 'MiniMax 海螺', en: 'MiniMax Hailuo' },
  needsKey: true,
  kinds: ['video', 'image', 'audio'],
  modelDocs: { audio: musicDocs },
  regions: MINIMAX_REGIONS,
  allowCustomBaseUrl: true,
  endpoints: MINIMAX_ENDPOINTS,
  knownModels: MINIMAX_MODELS.map(({ id, label, kind }) => ({ id, label, kind, docs: minimaxDocs(kind), ...(MINIMAX_INTERNATIONAL_ONLY.includes(id) ? { notice: internationalOnly } : {}) })),
  help: {
    consoleUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
    key: { zh: '在所选地区的 MiniMax 开放平台创建按量付费 API Key。', en: 'Create a pay-as-you-go API key on the MiniMax platform for the selected region.' },
    model: {
      zh: '视频使用 MiniMax-H3 系列的 v2 API；图片使用 image-01。MiniMax-H3-Max-Turbo、MiniMax-H3-MG 和 MiniMax-H3-NC 只在国际地区提供。音乐推荐 music-3.0，尚未经过真实接口验证。自 2026 年 8 月 20 日起，音乐 API 仅面向已有付费用户。',
      en: 'Use MiniMax-H3 family models through video v2, or image-01 for images. MiniMax-H3-Max-Turbo, MiniMax-H3-MG and MiniMax-H3-NC are offered in the international region only. MiniMax recommends music-3.0 for music. Music has no live verification here and requires existing paid API access as of August 20, 2026.',
    },
  },
  availability: {
    zh: '选择与账户一致的中国或国际地区。取消仅停止本地等待，服务商可能继续生成并计费。使用自定义地址会将 API 密钥发送到该地址的主机。',
    en: 'Choose the China or international region matching your account. Cancellation stops local waiting; generation and billing may continue. A custom URL sends your API key to that host.',
  },
  verified: true,
  create: (config, deps) => createMiniMaxProvider({ ...config, ...deps }),
}
