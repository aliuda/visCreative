import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LocaleProvider } from '@vis/ui-kit'
import { ModelRetirementNotice, type useGenerationChoice } from './ModelPicker'
import { findKnownModelNotice, findModelRetirement, retirementStatus } from './model-retirement'
import type { ProviderCatalog } from './params'

const catalog: ProviderCatalog = {
  videoReferences: 'ready',
  defaults: { image: { provider: 'openai', model: 'gpt-image-2' }, video: { provider: 'gemini', model: 'gemini-omni-1.1-flash' } },
  limits: { maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 },
  providerTypes: [
    {
      type: 'openai',
      label: { zh: 'OpenAI 图片', en: 'OpenAI Images' },
      needsKey: true,
      kinds: ['image'],
      regions: [],
      allowCustomBaseUrl: true,
      help: { consoleUrl: 'https://example.invalid', key: { zh: 'Key', en: 'Key' } },
      verified: false,
      knownModels: [
        {
          id: 'gpt-image-2',
          kind: 'image',
          label: 'gpt-image-2',
          notice: {
            kind: 'deprecated',
            retiresOn: '2027-02-10',
            replacements: ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'],
            text: { zh: 'OpenAI 将于 2027-02-10 停用此模型。', en: 'OpenAI retires this model on 2027-02-10.' },
          },
        },
        { id: 'gpt-image-2.6-sunburst', kind: 'image', label: 'gpt-image-2.6-sunburst' },
        { id: 'gpt-image-2.6-flare', kind: 'image', label: 'gpt-image-2.6-flare' },
      ],
    },
    {
      type: 'gemini',
      label: { zh: 'Google Gemini', en: 'Google Gemini' },
      needsKey: true,
      kinds: ['video'],
      regions: [],
      allowCustomBaseUrl: true,
      help: { consoleUrl: 'https://example.invalid', key: { zh: 'Key', en: 'Key' } },
      verified: false,
      knownModels: [
        {
          id: 'gemini-omni-1.1-flash',
          kind: 'video',
          label: 'gemini-omni-1.1-flash',
          notice: {
            kind: 'deprecated',
            retiresOn: '2026-12-03',
            replacements: ['gemini-omni-1.2-flash'],
            text: { zh: 'Google 自 2026-12-03 起停用此模型。', en: 'Google shuts this model down on 2026-12-03.' },
          },
        },
        { id: 'gemini-omni-1.2-flash', kind: 'video', label: 'gemini-omni-1.2-flash' },
      ],
    },
  ],
  providers: [
    {
      id: 'openai',
      type: 'openai',
      label: 'OpenAI',
      needsKey: true,
      available: true,
      hasKey: true,
      models: [
        { id: 'gpt-image-2', label: 'My GPT Image 2', kind: 'image', paramsSchema: {} },
        { id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst', kind: 'image', paramsSchema: {} },
      ],
    },
    {
      id: 'gemini',
      type: 'gemini',
      label: 'Gemini',
      needsKey: true,
      available: true,
      hasKey: true,
      models: [
        { id: 'gemini-omni-1.1-flash', label: 'gemini-omni-1.1-flash', kind: 'video', paramsSchema: {} },
      ],
    },
  ],
}

describe('Retiring and retired model guidance', () => {
  it('classifies retired vs retiring dates and distinguishes configured replacements from unconfigured ones', () => {
    expect(retirementStatus({ kind: 'deprecated', retiresOn: '2026-12-03', text: { zh: 'a', en: 'a' } }, '2026-12-26')).toBe('retired')
    expect(retirementStatus({ kind: 'deprecated', retiresOn: '2027-02-10', text: { zh: 'a', en: 'a' } }, '2026-12-26')).toBe('retiring')

    const retiring = findModelRetirement(catalog, 'openai', 'image', 'gpt-image-2', { today: '2026-12-26' })
    expect(retiring).toMatchObject({
      status: 'retiring',
      retiresOn: '2027-02-10',
      replacements: [
        { id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst', configured: true },
        { id: 'gpt-image-2.6-flare', label: 'gpt-image-2.6-flare', configured: false },
      ],
    })

    const retired = findModelRetirement(catalog, 'gemini', 'video', 'gemini-omni-1.1-flash', { today: '2026-12-26' })
    expect(retired).toMatchObject({
      status: 'retired',
      retiresOn: '2026-12-03',
      replacements: [{ id: 'gemini-omni-1.2-flash', label: 'gemini-omni-1.2-flash', configured: false }],
    })
  })

  it('joins duplicate model ids on provider type and media kind even with an unavailable default', () => {
    const copy = structuredClone(catalog)
    copy.unavailableDefaults = ['image']
    const model = copy.providerTypes[0]!.knownModels[0]!
    copy.providerTypes[0]!.knownModels.unshift({ id: model.id, label: 'Other kind', kind: 'video' })
    copy.providerTypes[1]!.knownModels.unshift({ id: model.id, label: 'Other provider', kind: 'image' })
    expect(findKnownModelNotice(copy, 'openai', 'image', model.id)).toEqual(model.notice)
    expect(findKnownModelNotice(copy, 'gemini', 'image', model.id)).toBeUndefined()
    expect(findKnownModelNotice(copy, 'openai', 'video', model.id)).toBeUndefined()
  })

  it('renders switch actions for configured replacements and Manage services fallback in both locales', () => {
    const retiring = findModelRetirement(catalog, 'openai', 'image', 'gpt-image-2', { today: '2026-12-26' })!
    const retired = findModelRetirement(catalog, 'gemini', 'video', 'gemini-omni-1.1-flash', { today: '2026-12-26' })!
    const fakeSettings = (providerId: string, modelId: string, info: typeof retiring): ReturnType<typeof useGenerationChoice> => {
      const provider = catalog.providers.find(p => p.id === providerId)!
      const model = provider.models.find(m => m.id === modelId)!
      return {
        catalog, spaceId: 'space', onManage() {}, configured: true,
        choice: { provider: providerId, model: modelId, params: {} }, provider, model,
        async select() {}, fallback: false, saving: false, removed: false, dismissRemoved() {},
        retirement: info, showRetirement: true, dismissRetirement() {}, blocked: false,
      }
    }

    const enRetiring = renderToStaticMarkup(createElement(LocaleProvider, {
      locale: 'en', setLocale() {}, children: createElement(ModelRetirementNotice, { settings: fakeSettings('openai', 'gpt-image-2', retiring) }),
    }))
    expect(enRetiring).toContain('My GPT Image 2 retires on 2027-02-10.')
    expect(enRetiring).toContain('Switch to GPT Image 2.6 Sunburst')
    expect(enRetiring).toContain('Got it')
    expect(enRetiring).not.toMatch(/[\u3400-\u9fff]/)

    const zhRetired = renderToStaticMarkup(createElement(LocaleProvider, {
      locale: 'zh-CN', setLocale() {}, children: createElement(ModelRetirementNotice, { settings: fakeSettings('gemini', 'gemini-omni-1.1-flash', retired) }),
    }))
    expect(zhRetired).toContain('gemini-omni-1.1-flash 已于 2026-12-03 停用')
    expect(zhRetired).toContain('管理服务')
    expect(zhRetired).toContain('知道了')
  })
})
