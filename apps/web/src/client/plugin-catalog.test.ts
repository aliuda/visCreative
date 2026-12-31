import { describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@vis/protocol'
import { activePluginTheme, pluginCatalog } from './plugin-catalog'

const theme = { name: { en: 'Harbor' }, id: 'blue', base: 'dark' as const, colors: { accent: '#88ccff' } }
function catalog(revision: number): PluginCatalog {
  return {
    revision, problems: [], grants: {}, config: {},
    plugins: [{
      granted: true, source: 'local', digest: 'sha256:' + 'a'.repeat(64),
      manifest: {
        apiVersion: 'vis.plugin/1', id: 'local.harbor', version: '1.0.0', name: theme.name,
        capabilities: ['theme'], contributes: { themes: [theme] },
      },
    }],
    placement: {
      theme: { plugin: 'local.harbor', theme: 'blue' },
      surfaces: { 'chat.statusChip': [], 'canvas.hudChip': [], 'sidebar.panel': [] },
    },
  }
}

describe('local plugin catalog', () => {
  it('makes no request for a hosted connection or without explicit availability', () => {
    const rpc = { call: vi.fn(), close() {} }
    expect(pluginCatalog({ rpc }, false)).toBeUndefined()
    expect(pluginCatalog({ rpc, mediaUrl: () => '' }, true)).toBeUndefined()
    expect(rpc.call).not.toHaveBeenCalled()
  })

  it('rereads on a broadcast, drops stale replies and forgets pending reads on disconnect', async () => {
    const pending = () => {
      let resolve!: (value: PluginCatalog) => void
      const promise = new Promise<PluginCatalog>(done => { resolve = done })
      return { resolve, promise }
    }
    const first = pending()
    const last = pending()
    const call = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(catalog(3)).mockReturnValueOnce(last.promise)
    let notify!: (method: string) => void
    const unsubscribe = vi.fn()
    const client = pluginCatalog({ rpc: { call, close() {} }, onNotification(listener) { notify = listener; return unsubscribe } }, true)!
    const listener = vi.fn()
    const stop = client.subscribe(listener)
    notify('events.skillsChanged')
    expect(call).toHaveBeenCalledTimes(1)
    notify('events.pluginsChanged')
    await expect.poll(() => client.getSnapshot().catalog?.revision).toBe(3)
    first.resolve(catalog(1))
    await first.promise
    expect(activePluginTheme(client.getSnapshot().catalog)).toEqual(theme)
    notify('events.pluginsChanged')
    stop()
    last.resolve(catalog(4))
    await last.promise
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(listener).toHaveBeenCalledOnce()
    expect(call).toHaveBeenCalledTimes(3)
    expect(call).toHaveBeenCalledWith('plugins.list', {})
  })

  it('drops an untrusted theme and recovers on a later valid read', async () => {
    const ungranted = catalog(2)
    ungranted.plugins[0]!.granted = false
    expect(activePluginTheme(ungranted)).toBeUndefined()
    const call = vi.fn().mockResolvedValueOnce(catalog(2)).mockResolvedValueOnce({ revision: 3 }).mockResolvedValueOnce(catalog(4))
    const client = pluginCatalog({ rpc: { call, close() {} } }, true)!
    const stop = client.subscribe(() => {})
    await expect.poll(() => activePluginTheme(client.getSnapshot().catalog)).toEqual(theme)
    await client.refresh()
    expect(client.getSnapshot()).toEqual({ failed: true })
    await client.refresh()
    expect(client.getSnapshot().catalog?.revision).toBe(4)
    stop()
  })
})
