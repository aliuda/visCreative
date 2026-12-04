import type { ProviderCatalog } from '@vis/canvas-ui'
import type { ProviderConfig } from '@vis/protocol'

/** Provider catalog reads and saves on one connection, with known-model notices whenever the daemon has them. */
export type ProviderCatalogClient = {
  list(): Promise<ProviderCatalog>
  update(config: ProviderConfig): Promise<ProviderCatalog>
  /** Forgets what the daemon said about notices; the next socket may reach a restarted, newer daemon. */
  reset(): void
}

// A daemon from before notices speaks the same protocol version but validates params strictly, so it refuses the flag
// as an unknown key. Only that refusal means "no notices"; any other invalid_params is a real error and is passed on.
function refusesNotices(error: unknown) {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'invalid_params') return false
  const detail = (error as { data?: { detail?: unknown } }).data?.detail
  return /\bincludeNotices\b/.test(typeof detail === 'string' ? detail : String((error as { message?: unknown }).message ?? ''))
}

export function createProviderCatalogClient(rpc: { call(method: string, params?: unknown): Promise<unknown> }): ProviderCatalogClient {
  let notices: boolean | undefined
  let epoch = 0
  async function call(method: 'providers.list' | 'providers.update', params: Record<string, unknown>): Promise<ProviderCatalog> {
    if (notices === false) return await rpc.call(method, params) as ProviderCatalog
    const asked = epoch
    try {
      const catalog = await rpc.call(method, { ...params, includeNotices: true }) as ProviderCatalog
      if (asked === epoch) notices = true
      return catalog
    } catch (error) {
      if (!refusesNotices(error)) throw error
      // A refusal from before a reconnect says nothing about the daemon behind the new socket, so ask that one afresh.
      if (asked !== epoch) return call(method, params)
      notices = false
      // Params are validated before the handler runs, so the refused request wrote nothing and can be sent again without the flag.
      return await rpc.call(method, params) as ProviderCatalog
    }
  }
  return {
    list: () => call('providers.list', {}),
    update: config => call('providers.update', { config }),
    reset() {
      notices = undefined
      epoch++
    },
  }
}
