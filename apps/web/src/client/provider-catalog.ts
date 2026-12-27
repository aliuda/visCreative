import type { ProviderCatalog } from '@vis/canvas-ui'
import type { ProviderConfig } from '@vis/protocol'

/** Provider catalog reads and saves on one connection, with known-model notices whenever the daemon has them. */
export type ProviderCatalogClient = {
  list(): Promise<ProviderCatalog>
  update(config: ProviderConfig): Promise<ProviderCatalog>
  /** Forgets what the daemon said about notices; the next socket may reach a restarted, newer daemon. */
  reset(): void
}

// An older daemon speaks the same protocol version but validates params strictly, so it refuses unknown opt-in flags as
// invalid_params. Check which flag(s) were rejected: a 2026-12-01 daemon accepts includeNotices and refuses only
// includeNoticeGuidance, while a pre-notices daemon refuses includeNotices (with or without includeNoticeGuidance).
function refusedFlags(error: unknown): { notices: boolean; guidance: boolean } {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'invalid_params') return { notices: false, guidance: false }
  const detail = (error as { data?: { detail?: unknown } }).data?.detail
  const text = typeof detail === 'string' ? detail : String((error as { message?: unknown }).message ?? '')
  return { notices: /\bincludeNotices\b/.test(text), guidance: /\bincludeNoticeGuidance\b/.test(text) }
}

type NoticeLevel = 'guidance' | 'notices' | 'none'

export function createProviderCatalogClient(rpc: { call(method: string, params?: unknown): Promise<unknown> }): ProviderCatalogClient {
  let level: NoticeLevel = 'guidance'
  let epoch = 0
  async function call(method: 'providers.list' | 'providers.update', params: Record<string, unknown>): Promise<ProviderCatalog> {
    if (level === 'none') return await rpc.call(method, params) as ProviderCatalog
    const asked = epoch
    const requested: NoticeLevel = level
    const flags = requested === 'guidance'
      ? { includeNotices: true, includeNoticeGuidance: true }
      : { includeNotices: true }
    try {
      return await rpc.call(method, { ...params, ...flags }) as ProviderCatalog
    } catch (error) {
      const refused = refusedFlags(error)
      if (!refused.notices && !refused.guidance) throw error
      // A refusal from before a reconnect says nothing about the daemon behind the new socket, so ask that one afresh.
      if (asked !== epoch) return call(method, params)
      // Params are validated before the handler runs, so the refused request wrote nothing and can be retried cleanly.
      if (requested === 'guidance' && refused.guidance && !refused.notices) {
        level = 'notices'
        return call(method, params)
      }
      level = 'none'
      return await rpc.call(method, params) as ProviderCatalog
    }
  }
  return {
    list: () => call('providers.list', {}),
    update: config => call('providers.update', { config }),
    reset() {
      level = 'guidance'
      epoch++
    },
  }
}
