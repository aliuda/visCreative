import type { ExpectedProvider } from '@vis/protocol'

type Rpc = { call<T = any>(method: string, params?: any): Promise<T> }

/**
 * Sends a credential change together with the service this page shows, so the daemon refuses it once the ID means another one.
 * A daemon from before this check refuses the unknown field, without always saying which one it was. Params are validated before
 * anything runs, so asking again without it is safe there, and a daemon that knows the field refuses the second request as well.
 */
export async function callForService<T>(rpc: Rpc, method: string, params: Record<string, unknown>, expected: ExpectedProvider | undefined): Promise<T> {
  if (!expected) return rpc.call<T>(method, params)
  try { return await rpc.call<T>(method, { ...params, expected }) } catch (error) {
    if ((error as { data?: { reason?: unknown } } | null)?.data?.reason === 'runtime.invalid_params') return rpc.call<T>(method, params)
    throw error
  }
}
