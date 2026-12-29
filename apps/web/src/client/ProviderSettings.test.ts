import type { ProviderCatalog } from '@vis/canvas-ui'
import type { ProviderConfig } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProviderCatalogClient } from './provider-catalog'
import { ProviderSettings } from './ProviderSettings'
import { RpcError } from './rpc'

const catalog: ProviderCatalog = { videoReferences: 'hosting_required', providerTypes: [{
  type: 'volcengine-ark', label: { zh: '火山方舟', en: 'Volcengine Ark' }, needsKey: true,
  kinds: ['image', 'video', 'audio'], regions: [], allowCustomBaseUrl: true, knownModels: [],
  help: { consoleUrl: 'https://example.invalid', key: { zh: '', en: '' } }, verified: true,
}],
  providers: [
    { id: 'mock', type: 'mock', label: 'Mock', needsKey: false, available: true, hasKey: false, models: [
      { id: 'mock-music-1', label: 'Mock 音乐', kind: 'audio', paramsSchema: {} },
      { id: 'mock-sfx-1', label: 'Mock 音效', kind: 'audio', paramsSchema: {} },
    ] },
    { id: 'ark', type: 'volcengine-ark', label: '方舟', needsKey: true, available: true, hasKey: false, models: [
      { id: 'ep-audio', label: '音频接入点', kind: 'audio', paramsSchema: {} },
    ] },
  ],
  defaults: { audio: { provider: 'mock', model: 'mock-sfx-1' } },
  limits: { maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 },
}
const render = (value = catalog, initialSection?: 'guardrails') => renderToStaticMarkup(createElement(ProviderSettings, {
  catalog: value, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {}, ...(initialSection ? { initialSection } : { initialProviderId: value.providers[0]?.id }),
}))

describe('Audio service settings and agent generation limits', () => {
  it('renders only project run limits and retains independent generation limits', () => {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale() {}, children: createElement(ProviderSettings, {
      catalog, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() },
      onClose() {}, onUpdated() {}, initialSection: 'guardrails', projects: [{ spaceId: 'one', name: 'First' }, { spaceId: 'two', name: 'Second' }],
      slots: { used: 8, queue: [], bySpace: [{ spaceId: 'one', used: 1, limit: 2 }, { spaceId: 'two', used: 7, limit: null }] },
    }) }))
    expect(html).not.toContain('Global limit')
    expect(html).toContain('First limit')
    expect(html).toContain('Second limit')
    expect(html).toMatch(/id="[^"]*-slot-one"[^>]*value="2"/)
    expect(html).toMatch(/id="[^"]*-slot-two"[^>]*value=""/)
    expect(html).toMatch(/id="[^"]*-maxConcurrent"[^>]*value="3"/)
  })

  it('renders unavailable services read-only with a reason while keeping removal enabled', () => {
    const unavailable: ProviderCatalog = { ...catalog, providers: [{
      id: 'removed', type: 'community', label: 'Removed service', baseUrl: 'https://example.invalid',
      available: false, unavailableReason: 'provider.type_unavailable', needsKey: false, hasKey: false,
      models: [{ id: 'legacy', label: 'Legacy', kind: 'image', paramsSchema: {} }],
    }], defaults: { image: { provider: 'removed', model: 'legacy' } }, unavailableDefaults: ['image'] }
    const html = render(unavailable)
    expect(html).toContain('此服务不可用，仅可删除')
    expect(html).toContain('生成服务类型 community 未注册')
    expect(html).toContain('<fieldset class="provider-settings-fields" disabled="">')
    expect(html).toMatch(/<button type="button" class="provider-settings-danger">/)
    expect(html).toContain('默认生成服务不可用')
    expect(html).toContain('Legacy')
    expect(html).not.toMatch(/<button[^>]*>自定义模型 ID<\/button>/)
    expect(html).not.toContain('<legend>视频模型</legend>')
    expect(html).not.toContain('<legend>音频模型</legend>')
  })
  it('English settings show the general entry, service forms, and guardrails while preserving user model names', () => {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale() {}, children: createElement(ProviderSettings, {
      catalog, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {}, initialSection: 'guardrails',
    }) }))
    for (const text of ['General', 'Close settings', 'Defaults and limits', 'Agent daily audio limit', 'Default audio model']) expect(html).toContain(text)
    expect(html).toContain('Mock music')
    expect(html).toContain('Mock sound effects')
    expect(html).not.toContain('Mock 音乐')
    expect(html).toContain('音频接入点')
    expect(html).not.toContain('默认音频模型')
    expect(html).not.toContain('Agent 每日音频上限')
  })

  it('lists built-in music and sound effects; default audio can use built-in or configured models', () => {
    const html = render()
    expect(html).toContain('Mock 音乐 <code>mock-music-1</code>')
    expect(html).toContain('Mock 音效 <code>mock-sfx-1</code>')
    expect(html).toContain('默认音频模型')
    expect(html).toContain('selected="">Mock 音效</option>')
    expect(html).toContain('音频接入点（未配置密钥）</option>')
    expect(html).toContain('使用内置默认模型（Mock）')
  })

  it('lists services with their state in words, and repeats the type only when the author chose another name', () => {
    const type = catalog.providerTypes[0]!
    const service = (id: string, label: string, extra: object = {}) => ({ id, type: type.type, label, needsKey: true, available: true, hasKey: true, models: [{ id: `${id}-image`, label: 'M', kind: 'image' as const, paramsSchema: {} }], ...extra })
    const value: ProviderCatalog = { ...catalog, providers: [catalog.providers[0]!, service('same', ' 火山方舟 '), service('named', '工作室账号'), service('keyless', '备用', { hasKey: false }), service('gone', '旧服务', { type: 'community', available: false })] }
    const html = renderToStaticMarkup(createElement(ProviderSettings, { catalog: value, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {} }))
    const row = (id: string) => html.match(new RegExp(`<button[^>]*data-service="${id}"[^>]*>.*?</button>`))![0].replace(/<svg.*?<\/svg>/g, '')
    expect(row('same')).toContain('<small>图片</small>')
    expect(row('same').match(/火山方舟/g)).toHaveLength(1)
    expect(row('named')).toContain('<small>火山方舟</small>')
    expect(row('same')).toContain('is-configured">已配置')
    expect(row('keyless')).toContain('is-keyMissing">缺少密钥')
    expect(row('gone')).toContain('is-unavailable">不可用')
    // Built-in services need no key, so there is no state to report; a list with nothing to save has no footer
    expect(row('mock')).not.toContain('settings-service-status')
    expect(html).not.toContain('type="submit"')
    expect(html).toContain('>设置</h1>')
  })

  it('displays matching display names and model IDs only once; configuration saving uses the shared primary button', () => {
    const html = render({ ...catalog, providers: [{ ...catalog.providers[0]!, models: [{ id: 'mock-image-1', label: 'mock-image-1', kind: 'image', paramsSchema: {} }] }] })
    expect(html).toContain('<li>mock-image-1</li>')
    expect(html).not.toContain('<code>mock-image-1</code>')
    expect(html).toContain('type="submit" class="is-primary"')
  })

  it('existing audio models remain editable and support adding and removing', () => {
    const html = render({ ...catalog, providers: [...catalog.providers].reverse() })
    expect(html).toContain('<legend>音频模型</legend>')
    expect(html).toContain('value="ep-audio"')
    expect(html).toContain('value="音频接入点"')
    expect(html).toContain('自定义模型 ID')
    expect(html).toContain('aria-label="删除音频模型 音频接入点"')
  })

  it('three daily limits explicitly apply only to agents; maximum concurrency still applies to all paid generation', () => {
    const html = render(catalog, 'guardrails')
    for (const kind of ['图片', '视频', '音频']) expect(html).toContain(`Agent 每日${kind}上限`)
    expect(html).toContain('只限制 Agent 提交的付费生成；你在界面上的生成不受限制。0 表示不限')
    expect(html).toContain('最大并发任务数对所有付费生成生效。')
    expect(html).toMatch(/id="[^"]+-dailyAudio"[^>]+value="20"/)
  })
})


describe('Quick-pick model notices', () => {
  const retiring = { kind: 'deprecated' as const, text: { zh: 'OpenAI 将于 2027-02-10 停用此模型。', en: 'OpenAI retires this model on 2027-02-10.' } }
  const international = { kind: 'region' as const, text: { zh: '仅国际地区提供。', en: 'International region only.' } }
  const type = (kind: 'image' | 'video', knownModels: ProviderCatalog['providerTypes'][number]['knownModels']) => ({
    type: kind === 'image' ? 'openai' : 'minimax', label: { zh: '服务', en: 'Service' }, needsKey: true, kinds: [kind], regions: [], allowCustomBaseUrl: true, knownModels,
    help: { consoleUrl: 'https://example.invalid', key: { zh: '', en: '' } }, verified: false,
  })
  // A configuration saved before the catalog update: a retiring model, kept as the image default.
  const saved: ProviderCatalog = { ...catalog, defaults: { image: { provider: 'openai', model: 'gpt-image-2' } }, providerTypes: [type('image', [
    { id: 'gpt-image-2.6-sunburst', kind: 'image', label: 'gpt-image-2.6-sunburst' },
    { id: 'gpt-image-2', kind: 'image', label: 'gpt-image-2', notice: retiring },
    { id: 'gpt-image-2-2026-04-21', kind: 'image', label: 'gpt-image-2-2026-04-21', notice: retiring },
  ])], providers: [{ id: 'openai', type: 'openai', label: 'OpenAI', baseUrl: 'https://example.invalid/v1', needsKey: true, available: true, hasKey: true, models: [
    { id: 'gpt-image-2', label: 'My GPT Image 2', kind: 'image', paramsSchema: {} },
  ] }, catalog.providers[0]!] }
  const regional: ProviderCatalog = { ...catalog, defaults: {}, providerTypes: [type('video', [
    { id: 'MiniMax-H3', kind: 'video', label: 'MiniMax-H3' },
    { id: 'MiniMax-H3-NC', kind: 'video', label: 'MiniMax-H3-NC', notice: international },
  ])], providers: [{ id: 'minimax', type: 'minimax', label: 'MiniMax', baseUrl: 'https://example.invalid', needsKey: true, available: true, hasKey: false, models: [] }] }
  const english = (value: ProviderCatalog) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale() {}, children: createElement(ProviderSettings, {
    catalog: value, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {}, initialProviderId: value.providers[0]?.id,
  }) }))
  const chip = (html: string, label: string) => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>.*?</button>`))?.[0]
  // The accessible name stays "Add model …" for selectors; the notice reaches screen readers as the description.
  const described = (button: string | undefined, notice: string) => {
    const id = button?.match(/aria-describedby="([^"]+)"/)?.[1]
    expect(id).toBeTruthy()
    expect(button).toContain(`<span id="${id}" hidden="">${notice}</span>`)
  }

  it('badges a retiring quick-pick and keeps a saved retiring model editable with its notice, in Chinese', () => {
    const html = render(saved)
    const retiring = chip(html, '添加模型 gpt-image-2-2026-04-21')
    expect(retiring?.replace(/ aria-describedby="[^"]+"/, '').replace(/<span id="[^"]+" hidden="">[^<]*<\/span>/, '')).toBe('<button type="button" aria-label="添加模型 gpt-image-2-2026-04-21" title="OpenAI 将于 2027-02-10 停用此模型。">+ gpt-image-2-2026-04-21 <span class="provider-settings-model-notice is-deprecated">已弃用</span></button>')
    described(retiring, 'OpenAI 将于 2027-02-10 停用此模型。')
    expect(chip(html, '添加模型 gpt-image-2.6-sunburst')).toBe('<button type="button" aria-label="添加模型 gpt-image-2.6-sunburst">+ gpt-image-2.6-sunburst</button>')
    // Already configured, so no chip; the saved row keeps its own name and ID, editable, with the notice under it.
    expect(chip(html, '添加模型 gpt-image-2')).toBeUndefined()
    expect(html).toMatch(/<input id="[^"]+-image-0-id" class="provider-settings-model-id"[^>]*value="gpt-image-2"/)
    expect(html).toContain('value="My GPT Image 2"')
    expect(html).not.toMatch(/<input[^>]*value="gpt-image-2"[^>]*disabled/)
    expect(html).toContain('<p class="provider-settings-hint provider-settings-model-notice-text"><span class="provider-settings-model-notice is-deprecated">已弃用</span> OpenAI 将于 2027-02-10 停用此模型。</p>')
    expect(html).toContain('aria-label="删除图片模型 My GPT Image 2"')
  })

  it('shows the same notices in English', () => {
    const html = english(saved)
    expect(chip(html, 'Add model gpt-image-2-2026-04-21')).toContain('title="OpenAI retires this model on 2027-02-10."')
    expect(chip(html, 'Add model gpt-image-2-2026-04-21')).toContain('<span class="provider-settings-model-notice is-deprecated">Deprecated</span>')
    described(chip(html, 'Add model gpt-image-2-2026-04-21'), 'OpenAI retires this model on 2027-02-10.')
    expect(html).toContain('<span class="provider-settings-model-notice is-deprecated">Deprecated</span> OpenAI retires this model on 2027-02-10.</p>')
    expect(html).not.toContain('已弃用')
    expect(html).not.toContain('停用此模型')
  })

  it('marks region-limited quick-picks in both languages and leaves plain models unmarked', () => {
    const zh = render(regional)
    expect(chip(zh, '添加模型 MiniMax-H3-NC')).toContain('title="仅国际地区提供。">+ MiniMax-H3-NC <span class="provider-settings-model-notice is-region">地区限制</span>')
    described(chip(zh, '添加模型 MiniMax-H3-NC'), '仅国际地区提供。')
    expect(chip(zh, '添加模型 MiniMax-H3')).toBe('<button type="button" aria-label="添加模型 MiniMax-H3">+ MiniMax-H3</button>')
    const en = english(regional)
    expect(chip(en, 'Add model MiniMax-H3-NC')).toContain('title="International region only."')
    expect(chip(en, 'Add model MiniMax-H3-NC')).toContain('<span class="provider-settings-model-notice is-region">Region limited</span>')
    expect(zh).not.toContain('provider-settings-model-notice-text')
  })

  it('opens with the catalog of a daemon from before notices: plain quick-picks and saved rows in both languages', () => {
    const legacy: ProviderCatalog = { ...saved, providerTypes: saved.providerTypes.map(type => ({ ...type, knownModels: type.knownModels.map(({ notice: _notice, ...model }) => model) })) }
    for (const [html, add] of [[render(legacy), '添加模型'], [english(legacy), 'Add model']] as const) {
      expect(chip(html, `${add} gpt-image-2-2026-04-21`)).toBe(`<button type="button" aria-label="${add} gpt-image-2-2026-04-21">+ gpt-image-2-2026-04-21</button>`)
      expect(html).toContain('value="My GPT Image 2"')
      expect(html).not.toContain('provider-settings-model-notice')
    }
  })

  it('offers author-confirmed replacement buttons on deprecated saved rows and deprecated defaults in both locales', () => {
    const guidedRetiring = { ...retiring, retiresOn: '2027-02-10', replacements: ['gpt-image-2.6-sunburst'] }
    const guided: ProviderCatalog = {
      ...saved,
      providerTypes: [type('image', [
        { id: 'gpt-image-2.6-sunburst', kind: 'image', label: 'gpt-image-2.6-sunburst' },
        { id: 'gpt-image-2', kind: 'image', label: 'gpt-image-2', notice: guidedRetiring },
      ])],
    }
    const zh = render(guided)
    expect(zh).toContain('切换到 gpt-image-2.6-sunburst')
    expect(zh).toContain('当前默认模型将于 2027-02-10 停用，建议提前切换替代模型。')
    expect(zh).toContain('改用 gpt-image-2.6-sunburst')

    const en = english(guided)
    expect(en).toContain('Switch to gpt-image-2.6-sunburst')
    expect(en).toContain('This default model retires on 2027-02-10. Consider switching to a replacement.')
    expect(en).toContain('Use gpt-image-2.6-sunburst')
    expect(en).not.toContain('停用')
  })
})

describe('Catalog reads and saves against a daemon from before notices', () => {
  // What rpc.ts surfaces when a d16548bc daemon (same protocol version 1) meets a param key it does not know.
  const refusal = (detail = '(parameters): Unrecognized key: "includeNotices"') => new RpcError('invalid_params', detail, { code: 'invalid_params', detail, reason: 'runtime.invalid_params' })
  const config = (dailyImage: number): ProviderConfig => ({ providers: [], defaults: {}, limits: { ...catalog.limits, dailyImage } })
  const legacyDaemon = () => vi.fn(async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if ('includeNotices' in params) throw refusal()
    if (method === 'providers.list') return catalog
    if (method === 'providers.update') return { ...catalog, limits: (params.config as ProviderConfig).limits }
    throw new Error(`unexpected method ${method}`)
  })
  const sent = (call: ReturnType<typeof vi.fn>) => call.mock.calls.map(([method, params]) => [method, Object.keys(params as object).sort().join(',')])

  it('saves first, then refreshes and saves again with the legacy calls, asking for notices once per socket', async () => {
    const call = legacyDaemon()
    const client = createProviderCatalogClient({ call })
    expect((await client.update(config(7))).limits.dailyImage).toBe(7)
    expect(await client.list()).toBe(catalog)
    expect((await client.update(config(8))).limits.dailyImage).toBe(8)
    expect(sent(call)).toEqual([
      ['providers.update', 'config,includeNoticeGuidance,includeNotices'], ['providers.update', 'config'],
      ['providers.list', ''], ['providers.update', 'config'],
    ])
    // A reconnect may reach a restarted, newer daemon, so the client asks again.
    client.reset()
    await client.list()
    expect(sent(call).slice(4)).toEqual([['providers.list', 'includeNoticeGuidance,includeNotices'], ['providers.list', '']])

    // A daemon that supports includeNotices but predates includeNoticeGuidance falls back to basic notices only.
    const basicNoticeDaemon = vi.fn(async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      if ('includeNoticeGuidance' in params) throw refusal('(parameters): Unrecognized key: "includeNoticeGuidance"')
      return method === 'providers.update' ? { ...catalog, limits: (params.config as ProviderConfig).limits } : catalog
    })
    const basicClient = createProviderCatalogClient({ call: basicNoticeDaemon })
    await basicClient.list()
    await basicClient.update(config(9))
    expect(sent(basicNoticeDaemon)).toEqual([
      ['providers.list', 'includeNoticeGuidance,includeNotices'],
      ['providers.list', 'includeNotices'],
      ['providers.update', 'config,includeNotices'],
    ])
  })

  it('passes other invalid params on, and keeps only the outcome of a request sent on the current socket', async () => {
    const invalid = refusal('config.providers.0.label: Too small: expected string to have >=1 characters')
    const current = vi.fn(async (_method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      if ((params.config as ProviderConfig | undefined)?.limits?.dailyImage === 0) throw invalid
      return catalog
    })
    const client = createProviderCatalogClient({ call: current })
    await expect(client.update(config(0))).rejects.toBe(invalid)
    expect(sent(current)).toEqual([['providers.update', 'config,includeNoticeGuidance,includeNotices']])
    await client.list()
    expect(sent(current).at(-1)).toEqual(['providers.list', 'includeNoticeGuidance,includeNotices'])

    // An older daemon reports the unknown key next to a real config error: the retry returns the config error itself.
    const both = refusal(`${invalid.message}; (parameters): Unrecognized key: "includeNotices"`)
    const older = vi.fn(async (_method: string, params: Record<string, unknown> = {}): Promise<unknown> => { throw 'includeNotices' in params ? both : invalid })
    await expect(createProviderCatalogClient({ call: older }).update(config(0))).rejects.toBe(invalid)
    expect(sent(older)).toEqual([['providers.update', 'config,includeNoticeGuidance,includeNotices'], ['providers.update', 'config']])

    // A refusal that arrives after the socket was replaced says nothing about the new daemon, so the client asks it afresh.
    let refuse!: () => void
    const late = vi.fn((_method: string, params: Record<string, unknown> = {}): Promise<unknown> => 'includeNotices' in params && late.mock.calls.length === 1
      ? new Promise((_, reject) => { refuse = () => reject(refusal()) })
      : Promise.resolve(catalog))
    const reconnecting = createProviderCatalogClient({ call: late })
    const before = reconnecting.list()
    reconnecting.reset()
    refuse()
    expect(await before).toBe(catalog)
    await reconnecting.list()
    expect(sent(late)).toEqual([
      ['providers.list', 'includeNoticeGuidance,includeNotices'],
      ['providers.list', 'includeNoticeGuidance,includeNotices'],
      ['providers.list', 'includeNoticeGuidance,includeNotices'],
    ])
  })
})

describe('Media hosting settings', () => {
  it('renders independent hosting controls, write-only secrets, disclosure and lifecycle guidance in English', () => {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale() {}, children: createElement(ProviderSettings, {
      catalog: { ...catalog, agentIsolation: 'none' }, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {}, initialSection: 'hosting',
    }) }))
    for (const text of ['Media hosting', 'Hosting region', 'Bucket', 'Access key ID', 'Object prefix', 'Secret access key', 'Save hosting secret', 'Test media hosting', 'Save media hosting', 'A referenced clip leaves this machine', 'Anyone holding the signed link', 'after 3 days', 'Agents on Windows run without an isolation sandbox']) expect(html).toContain(text)
    expect(html).toMatch(/type="password" autoComplete="off" spellCheck="false"/)
    expect(html).not.toContain('type="submit" class="is-primary"')
  })

  it('provides the same media hosting disclosure and separate save action in Chinese', () => {
    const html = renderToStaticMarkup(createElement(ProviderSettings, {
      catalog, localePreference: null, async onLocaleChange() {}, rpc: { call: vi.fn() }, providerCatalog: { list: vi.fn(), update: vi.fn() }, onClose() {}, onUpdated() {}, initialSection: 'hosting',
    }))
    for (const text of ['媒体托管', '保存媒体托管', '测试媒体托管', '引用的视频会离开本机', '在 3 天后删除对象前缀下的文件']) expect(html).toContain(text)
  })
})
