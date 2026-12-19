import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderConfigSchema } from '@vis/protocol'
import { describe, expect, it } from 'vitest'
import { builtinProviderTypes, createProviderTypeRegistry, modelDocsFor } from './registry'
import { paramsSchemaOf } from './types'

describe('model catalog notices and saved configurations', () => {
  it('keeps notices bilingual, unique per model and limited to models that exist in the catalog', () => {
    const noticed = builtinProviderTypes.flatMap(type => type.knownModels.filter(model => model.notice).map(model => `${type.type}/${model.id}:${model.notice!.kind}`))
    expect(noticed.sort()).toEqual([
      'gemini/gemini-2.5-flash-image:deprecated', 'gemini/gemini-omni-1.1-flash:deprecated', 'kling/kling-4.5-preview:region',
      'minimax/MiniMax-H3-MG:region', 'minimax/MiniMax-H3-Max-Turbo:region', 'minimax/MiniMax-H3-NC:region',
      'openai/gpt-image-2-2026-04-21:deprecated', 'openai/gpt-image-2:deprecated',
    ])
    for (const model of builtinProviderTypes.flatMap(type => type.knownModels)) {
      if (!model.notice) continue
      expect(model.notice.text.zh, model.id).toMatch(/\p{Script=Han}/u)
      expect(model.notice.text.en, model.id).not.toMatch(/\p{Script=Han}/u)
    }
  })

  it('loads a providers.json saved before the catalog update, deprecated defaults included, without rewriting it', () => {
    const saved = {
      providers: [
        { id: 'openai', type: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', imageModels: [{ id: 'gpt-image-2', label: 'GPT Image 2' }, { id: 'gpt-image-2-2026-04-21', label: 'snapshot' }], videoModels: [] },
        { id: 'gemini', type: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', imageModels: [{ id: 'gemini-2.5-flash-image', label: 'Nano Banana' }], videoModels: [{ id: 'gemini-omni-1.1-flash', label: 'Omni' }] },
        { id: 'minimax', type: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimax.cn', region: 'china', imageModels: [], videoModels: [{ id: 'MiniMax-H3-Max', label: 'H3 Max' }] },
        { id: 'ds', type: 'dashscope', label: 'DashScope', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', region: 'beijing', imageModels: [{ id: 'wan2.7-image-pro', label: 'Wan' }], videoModels: [] },
      ],
      defaults: { image: { provider: 'openai', model: 'gpt-image-2' }, video: { provider: 'gemini', model: 'gemini-omni-1.1-flash' } },
    }
    const before = structuredClone(saved)
    const config = ProviderConfigSchema.parse(saved)
    expect(saved).toEqual(before)
    expect(config.defaults).toEqual(saved.defaults)
    const types = createProviderTypeRegistry()
    for (const entry of config.providers) {
      const adapter = types.get(entry.type)!.create(entry, { getKey: async () => { throw new Error('Loading a configuration must never read a key') }, dataDir: join(tmpdir(), 'vis-saved-config'), media: {} as never })
      expect(new Set(adapter.models)).toEqual(new Set([...entry.imageModels, ...entry.videoModels].map(model => model.id)))
      for (const kind of ['image', 'video'] as const) {
        for (const model of entry[`${kind}Models`]) {
          // A saved model keeps a real schema: its defaults still parse, so old jobs and composers keep working.
          expect(paramsSchemaOf(adapter, kind, model.id).safeParse({}).success, `${entry.type} ${model.id}`).toBe(true)
          expect(() => adapter.validateInputs?.(kind, model.id, [], {}, 'generate'), `${entry.type} ${model.id}`).not.toThrow()
        }
      }
      expect(adapter.defaultModels).toMatchObject(Object.fromEntries((['image', 'video'] as const).flatMap(kind => entry[`${kind}Models`][0] ? [[kind, entry[`${kind}Models`][0]!.id]] : [])))
    }
  })
})

describe('model doc links (RFC 0045)', () => {
  it('gives every built-in known model at least one official page', () => {
    for (const type of builtinProviderTypes) {
      for (const model of type.knownModels) {
        expect(model.docs?.length, `${type.type} ${model.id}`).toBeGreaterThan(0)
        expect(new Set(model.docs!.map(doc => doc.url)).size, `${type.type} ${model.id} duplicate links`).toBe(model.docs!.length)
      }
    }
    // Descriptors parse through the protocol schema, which rejects non-HTTPS and malformed links.
    expect(() => createProviderTypeRegistry()).not.toThrow()
  })

  it('prefers a known model\'s pages and falls back to the type pages for its media kind', () => {
    const base = builtinProviderTypes[0]!
    const own = [{ kind: 'prompt_guide' as const, url: 'https://docs.example.com/a' }]
    const family = [{ kind: 'api_reference' as const, url: 'https://docs.example.com/family' }]
    const type = { ...base, knownModels: [{ id: 'a', kind: 'video' as const, label: 'A', docs: own }, { id: 'b', kind: 'video' as const, label: 'B' }], modelDocs: { video: family } }
    expect(modelDocsFor(type, 'video', 'a')).toEqual(own)
    expect(modelDocsFor(type, 'video', 'b')).toEqual(family)
    expect(modelDocsFor(type, 'video', 'ep-123')).toEqual(family)
    expect(modelDocsFor(type, 'image', 'a')).toBeUndefined()
    expect(modelDocsFor(undefined, 'video', 'a')).toBeUndefined()
  })
})
