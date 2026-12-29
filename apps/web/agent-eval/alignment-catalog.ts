import type { MethodParams, MethodResult } from '@vis/protocol'
import { assertFreeProviders } from './safety'

type Catalog = MethodResult<'providers.list'>

/** The agent transcript keeps just the first 4000 characters. Keep the mock facts together at the front.
 * Never filter configured services or change defaults, operations, costs, adapters or submit behavior. */
export function alignmentCatalog(catalog: Catalog, flags: MethodParams<'providers.list'>): Catalog {
  assertFreeProviders(catalog)
  const mock = catalog.providers.find(provider => provider.id === 'mock')!
  const text = { en: 'Retiring soon', zh: '\u5373\u5c06\u4e0b\u7ebf' }
  const knownModels = mock.models.map(({ kind, id, label }) => ({
    kind, id, label,
    ...(flags.includeNotices && id === 'mock-music-1' ? { notice: {
      kind: 'deprecated' as const, text,
      ...(flags.includeNoticeGuidance ? { retiresOn: '2030-01-01', replacements: ['mock-sfx-1'] } : {}),
    } } : {}),
  }))
  const image = mock.models.find(model => model.id === 'mock-image-1')!
  return {
    ...catalog,
    providerTypes: [{
      type: 'mock', label: { en: 'Mock', zh: 'Mock' }, needsKey: false, kinds: ['image', 'audio', 'video'],
      regions: [], allowCustomBaseUrl: false, knownModels, verified: false,
      help: { consoleUrl: 'about:blank', key: { en: 'None', zh: 'None' } },
    }],
    providers: [{ ...mock, models: [{ ...image, referenceInputs: { image: 1 } }, ...mock.models.filter(model => model !== image)] },
      ...catalog.providers.filter(provider => provider !== mock)],
  }
}
