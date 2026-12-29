import type { CanvasActions } from '@vis/canvas-ui'
import { describe, expect, it, vi } from 'vitest'
import { canvasActions } from './actions'
import { defaultImport } from './canvas-callbacks'
import { cloudCanvasActions, createCloudImport, exportFailure, readOnlyActions } from './CloudCanvas'
import { deriveCloudCapabilities, WEBSITE_HOST } from './cloud-capabilities'
import { hostedPrevizMedia } from './previz-editor'
import { RpcError } from './rpc'

// W4 §6.4/§6.6: what a cloud canvas offers follows the capability matrix; the host enforces it independently.

function callbacks() {
  return {
    onDropFiles: vi.fn(), onUploadReference: vi.fn(async () => {}), onDownload: vi.fn(),
    onPreview: vi.fn(async () => ({ kind: 'peaks', durationMs: 1, binsPerSecond: 50, peaks: [] })),
    onMediaProcess: vi.fn(async () => ({ taskId: 't' })), onLayout: vi.fn(async () => {}), onApply: vi.fn(async () => {}), onDelete: vi.fn(),
    onSelectionChange: vi.fn(), onLoadHistory: vi.fn(async () => {}),
  } as unknown as CanvasActions & Record<string, ReturnType<typeof vi.fn>>
}
const options = () => ({ uploads: true, unsupported: vi.fn(), unsupportedError: () => new Error('unsupported'), readOnly: vi.fn(() => new Error('read only')) })
const caps = (role: 'owner' | 'reviewer' | 'viewer', exportReady = false) => deriveCloudCapabilities({ role, write: true, exportReady, assetUpload: true }, WEBSITE_HOST)

describe('cloudCanvasActions', () => {
  it('gives an editor uploads, downloads, previews and peaks through the host', async () => {
    const base = callbacks()
    const opts = options()
    const actions = cloudCanvasActions(base, caps('owner'), opts)
    actions.onDropFiles([], { x: 0, y: 0 })
    actions.onDownload([])
    await actions.onPreview!('version', 'peaks')
    expect(base.onDropFiles).toHaveBeenCalled()
    expect(base.onDownload).toHaveBeenCalled()
    expect(base.onPreview).toHaveBeenCalledWith('version', 'peaks')
    expect(opts.unsupported).not.toHaveBeenCalled()
  })

  it('offers no uploads without an UploadClient', () => {
    const base = callbacks()
    const opts = { ...options(), uploads: false }
    const actions = cloudCanvasActions(base, caps('owner'), opts)
    actions.onDropFiles([], { x: 0, y: 0 })
    expect(base.onDropFiles).not.toHaveBeenCalled()
    expect(opts.unsupported).toHaveBeenCalled()
    // The toolbar Upload, the canvas menu entry and the reference picker are not offered at all.
    expect(actions.mediaUpload).toBe(false)
    expect(actions.onUploadReference).toBeUndefined()
    expect(cloudCanvasActions(base, caps('owner'), options()).mediaUpload).toBe(true)
  })

  it('stops offering uploads when the host withdraws assetUpload live', () => {
    const live = deriveCloudCapabilities({ role: 'editor', write: true, exportReady: true, assetUpload: false }, WEBSITE_HOST)
    const actions = cloudCanvasActions(callbacks(), live, options())
    expect(actions.mediaUpload).toBe(false)
    expect(actions.onUploadReference).toBeUndefined()
    expect(actions.onScriptAssetImage).toBeUndefined()
  })

  it('offers no downloads on an older host without R11 attachments', () => {
    const base = callbacks()
    const opts = options()
    cloudCanvasActions(base, deriveCloudCapabilities(undefined, WEBSITE_HOST), opts).onDownload([])
    expect(base.onDownload).not.toHaveBeenCalled()
    expect(opts.unsupported).toHaveBeenCalled()
  })

  it('processes only timeline exports, and only once the host is export ready', async () => {
    const base = callbacks()
    const request = (operation: string) => ({ operation, nodeId: 'n', slotId: 's', expectedRevision: 1 }) as never
    // Without timelineExport there is nothing to call, so the timeline card offers no Export; a viewer gets no
    // refusing stand-in that would show as an enabled button either.
    expect(cloudCanvasActions(base, caps('owner', false), options())).not.toHaveProperty('onMediaProcess')
    expect(cloudCanvasActions(base, caps('viewer', true), options())).not.toHaveProperty('onMediaProcess')
    const ready = cloudCanvasActions(base, caps('owner', true), options())
    await ready.onMediaProcess!(request('timeline.export'))
    await expect(ready.onMediaProcess!(request('video.trim'))).rejects.toThrow('unsupported')
    expect(base.onMediaProcess).toHaveBeenCalledTimes(1)
  })

  it('reports changed storage after a finished export only', async () => {
    const base = callbacks()
    const exported = vi.fn()
    const request = (operation: string) => ({ operation, nodeId: 'n', slotId: 's', expectedRevision: 1 }) as never
    const actions = cloudCanvasActions(base, caps('owner', true), { ...options(), exported })
    await actions.onMediaProcess!(request('video.trim')).catch(() => {})
    ;(base.onMediaProcess as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('export failed'))
    await expect(actions.onMediaProcess!(request('timeline.export'))).rejects.toThrow('export failed')
    expect(exported).not.toHaveBeenCalled()
    ;(base.onMediaProcess as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ taskId: 't', status: 'succeeded' })
    await actions.onMediaProcess!(request('timeline.export'))
    expect(exported).toHaveBeenCalledTimes(1)
  })

  it('tells once how an export ended, and nothing about a request the host refused (RFC 0063)', async () => {
    const base = callbacks()
    const process = base.onMediaProcess as ReturnType<typeof vi.fn>
    const ended = vi.fn()
    const watchExport = vi.fn(() => ended)
    const request = (operation: string) => ({ operation, nodeId: 'n', slotId: 's', expectedRevision: 1 }) as never
    const actions = cloudCanvasActions(base, caps('owner', true), { ...options(), watchExport })
    await actions.onMediaProcess!(request('video.trim')).catch(() => {})
    expect(watchExport).not.toHaveBeenCalled()
    const onStarted = vi.fn()
    process.mockImplementationOnce(async (_request, started) => { started({ taskId: 't' }); return { taskId: 't', status: 'succeeded' } })
    await actions.onMediaProcess!(request('timeline.export'), onStarted)
    expect(onStarted).toHaveBeenCalledExactlyOnceWith({ taskId: 't' })
    expect(ended.mock.calls).toEqual([[{ outcome: 'succeeded', durationMs: expect.any(Number) }]])
    process.mockRejectedValueOnce(new RpcError('revision_conflict', 'Changed'))
    await expect(actions.onMediaProcess!(request('timeline.export'))).rejects.toThrow('Changed')
    expect(ended).toHaveBeenCalledTimes(1)
    process.mockImplementationOnce(async (_request, started) => { started({ taskId: 't' }); throw new RpcError('media.timeout', 'My film took too long') })
    await expect(actions.onMediaProcess!(request('timeline.export'))).rejects.toThrow('too long')
    expect(ended).toHaveBeenLastCalledWith({ outcome: 'failed', errorCode: 'media.timeout', durationMs: expect.any(Number) })
  })

  it('reads the end of an export from its code, never from its message', () => {
    const error = (code: string, data?: unknown) => new RpcError(code, 'My film', data)
    expect(exportFailure(error('media.cancelled'), true)).toEqual({ outcome: 'cancelled' })
    expect(exportFailure(error('media.interrupted'), true)).toEqual({ outcome: 'interrupted' })
    expect(exportFailure(error('invalid_params', { reason: 'timeline.font_missing' }), true)).toEqual({ outcome: 'failed', errorCode: 'invalid_params', errorReason: 'timeline.font_missing' })
    expect(exportFailure(new Error('My film'), true)).toEqual({ outcome: 'failed' })
    expect(exportFailure(error('forbidden'), false)).toBeUndefined()
    // The socket went away: the host may still finish the export
    for (const started of [true, false]) expect(exportFailure(error('unavailable'), started)).toEqual({ outcome: 'unknown', errorCode: 'unavailable' })
  })

  it.each(['reviewer', 'viewer'] as const)('lets a %s read, preview and download but refuses every write', async role => {
    const base = callbacks()
    const opts = options()
    const actions = cloudCanvasActions(base, caps(role), opts)
    actions.onDownload([])
    actions.onSelectionChange!(['n'])
    await actions.onLoadHistory!('slot')
    expect(base.onDownload).toHaveBeenCalled()
    expect(base.onSelectionChange).toHaveBeenCalled()
    await expect(actions.onLayout('n', { x: 0, y: 0, w: 1, h: 1 })).rejects.toThrow('read only')
    await expect(actions.onApply!([])).rejects.toThrow('read only')
    actions.onDropFiles([], { x: 0, y: 0 })
    actions.onDelete(['n'])
    expect(base.onLayout).not.toHaveBeenCalled()
    expect(base.onDelete).not.toHaveBeenCalled()
    expect(opts.readOnly).toHaveBeenCalledTimes(4)
  })
  it('leaves out what a hosted project never offers, so an editor sees no broken buttons', () => {
    const base = callbacks()
    const local = ({
      onMediaAnalyze: vi.fn(), onMediaCancel: vi.fn(), onMediaDismiss: vi.fn(), onMediaDownload: vi.fn(), onPrevizExtract: vi.fn(), onPrevizDraft: vi.fn(), onRegenerate: vi.fn(),
      onRegenerateNode: vi.fn(), onRecheck: vi.fn(), onCancelGeneration: vi.fn(), onSubmitOperation: vi.fn(), onRenderCode: vi.fn(), onCreateScriptSession: vi.fn(), onScriptAgent: vi.fn(),
    })
    const actions = cloudCanvasActions({ ...base, ...local } as CanvasActions, caps('owner', true), options()) as Record<string, unknown>
    for (const key of Object.keys(local)) expect(actions[key], key).toBeUndefined()
    // Trim, split and the like are not offered either; only the timeline export reaches the host.
    expect(actions.localMediaOperations).toBe(false)
    expect(typeof actions.onMediaProcess).toBe('function')
  })
  it('offers no stage layout, frame release or setting suggestions on a hosted project, but keeps the explicit layouts', () => {
    const local = { onPipelinePreview: vi.fn(), onPipelineOrganize: vi.fn(), watchPipeline: vi.fn(), onReleaseFrame: vi.fn(), onSuggestSettings: vi.fn(), onOpenLibrary: vi.fn() }
    const actions = cloudCanvasActions({ ...callbacks(), ...local, onOrganize: vi.fn(async () => {}) } as CanvasActions, caps('owner'), options()) as Record<string, unknown>
    for (const key of Object.keys(local)) expect(actions[key], key).toBeUndefined()
    expect(typeof actions.onOrganize).toBe('function')
  })
  it.each(['reviewer', 'viewer'] as const)('gives a %s no organize entry instead of one the host refuses', role => {
    const actions = cloudCanvasActions({ ...callbacks(), onOrganize: vi.fn(async () => {}), onResolveOrganize: vi.fn() } as unknown as CanvasActions, caps(role), options()) as Record<string, unknown>
    expect(actions).not.toHaveProperty('onOrganize')
    expect(actions).not.toHaveProperty('onResolveOrganize')
  })
})

describe('hosted script, previz and download actions', () => {
  const batch = () => ({ onPlanScriptBatch: vi.fn(), onStartScriptBatch: vi.fn(), onCancelScriptBatch: vi.fn(), onResumeScriptBatch: vi.fn() })

  it('offers no script batch generation and refuses previz generation while panels still set frames', async () => {
    const base = { ...callbacks(), ...batch(), onPrevizPanel: vi.fn(async () => {}) }
    const opts = options()
    const actions = cloudCanvasActions(base as unknown as CanvasActions, caps('owner', true), opts)
    for (const key of Object.keys(batch())) expect((actions as Record<string, unknown>)[key], key).toBeUndefined()
    expect(actions.previzGeneration).toBe(false)
    const request = (action: 'set_frame' | 'generate') => ({ nodeId: 'p', panelId: 'panel', action, destination: '', prompt: '', requestId: 'r' })
    await expect(actions.onPrevizPanel!(request('generate'))).rejects.toThrow('unsupported')
    await actions.onPrevizPanel!(request('set_frame'))
    expect(base.onPrevizPanel).toHaveBeenCalledExactlyOnceWith(request('set_frame'))
    expect(opts.unsupported).toHaveBeenCalledTimes(1)
  })

  it('never posts a script reference image to the local route when the host takes no uploads', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      const conn = { token: '', getView: () => ({ space: { spaceId: 'project' }, ready: true, state: { nodes: new Map() } }), mediaUrl: () => '', rpc: { call: vi.fn() } }
      const composed = canvasActions(conn as never, vi.fn(), 'en', () => {}, vi.fn())
      expect(composed.onScriptAssetImage).toBeDefined()
      const off = deriveCloudCapabilities({ role: 'owner', write: true, exportReady: false, assetUpload: false }, WEBSITE_HOST)
      // The card disables its picker without the action, so nothing can carry the file anywhere.
      expect(cloudCanvasActions(composed, off, options()).onScriptAssetImage).toBeUndefined()
      expect(cloudCanvasActions(composed, caps('owner'), { ...options(), uploads: false }).onScriptAssetImage).toBeUndefined()
      expect(cloudCanvasActions(composed, caps('owner'), options()).onScriptAssetImage).toBeDefined()
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('gives the preview link the R11 attachment URL, for readers too, and none without R11 attachments', () => {
    const conn = {
      token: '', getView: () => ({ space: { spaceId: 'project' }, ready: true }),
      mediaUrl: (id: string, download?: boolean) => `https://cloud.example.com/media/${id}?k=key${download ? '&download=1' : ''}`,
    }
    const composed = canvasActions(conn as never, vi.fn())
    expect(composed.downloadUrl!('version_1')).toBe('https://cloud.example.com/media/version_1?k=key&download=1')
    expect(cloudCanvasActions(composed, caps('viewer'), options()).downloadUrl!('version_1')).toBe('https://cloud.example.com/media/version_1?k=key&download=1')
    expect(cloudCanvasActions(composed, deriveCloudCapabilities(undefined, WEBSITE_HOST), options()).downloadUrl).toBeUndefined()
  })
})

describe('cloud file import', () => {
  const file = (name: string) => new File([new Uint8Array([1])], name)
  const errors = () => ({ stopped: () => new Error('stopped'), unavailable: () => new Error('unavailable'), onTransportMissing: vi.fn() })

  it('stops a reference batch when upload permission goes mid-file, and never takes the local route', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      const upload = vi.fn((_file: File, options?: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('Upload cancelled', 'AbortError')))
      }))
      const rpc = { call: vi.fn(async () => ({ kind: 'image' })) }
      const cloud = createCloudImport(rpc as never, errors())
      cloud.update({ allowed: true, client: { upload } as never })
      const conn = { token: '', getView: () => ({ space: { spaceId: 'project' }, ready: true }), mediaUrl: () => '', rpc }
      const batch = canvasActions(conn as never, vi.fn(), 'en', () => {}, cloud.importFile).onUploadReference!('n', [file('a.png'), file('b.png')])
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
      // runtime.hostChanged took assetUpload away while the first file was in flight.
      cloud.update({ allowed: false, client: { upload } as never })
      await expect(batch).rejects.toThrow('stopped')
      await expect(cloud.importFile(file('c.png'), 'project')).rejects.toThrow('stopped')
      expect(upload).toHaveBeenCalledTimes(1)
      expect(upload.mock.calls[0]![1]!.signal!.aborted).toBe(true)
      expect(rpc.call).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('aborts uploads in flight when the workspace goes, and drops a version that lands afterwards', async () => {
    let finish!: (value: { assetVersionId: string }) => void
    const upload = vi.fn(() => new Promise<{ assetVersionId: string }>(resolve => { finish = resolve }))
    const rpc = { call: vi.fn(async () => ({ kind: 'image' })) }
    const cloud = createCloudImport(rpc as never, errors())
    cloud.update({ allowed: true, client: { upload } as never })
    const pending = cloud.importFile(file('a.png'), 'project')
    cloud.stop()
    finish({ assetVersionId: 'version_1' })
    await expect(pending).rejects.toThrow('stopped')
    expect(rpc.call).not.toHaveBeenCalled()
  })

  it('refuses files on a cloud connection that bound no transport, instead of posting them to the local host', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      await expect(defaultImport({ token: '', mediaUrl: () => '' } as never, () => 'en')(file('a.png'), 'project')).rejects.toThrow('Files can no longer be uploaded to this project')
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
})

describe('canvasActions download on a cloud connection', () => {
  it('downloads assets as R11 attachments with the connection key, never through the local host', () => {
    const links: { href: string; download: string; click: ReturnType<typeof vi.fn>; remove(): void }[] = []
    vi.stubGlobal('document', {
      createElement: () => { const link = { href: '', download: '', click: vi.fn(), remove() {} }; links.push(link); return link },
      body: { append() {} },
    })
    try {
      const conn = {
        token: '', getView: () => ({ space: { spaceId: 'project' }, ready: true }),
        mediaUrl: (id: string, download?: boolean) => `https://cloud.example.com/v1/canvas/projects/project/assets/${id}/media?k=key${download ? '&download=1' : ''}`,
      }
      const node = { nodeId: 'n', kind: 'image', slots: [{ slotKey: 'main', content: { type: 'asset', assetVersionId: 'version_1' } }] }
      canvasActions(conn as never, vi.fn()).onDownload([node as never])
      expect(links).toHaveLength(1)
      expect(links[0]!.href).toBe('https://cloud.example.com/v1/canvas/projects/project/assets/version_1/media?k=key&download=1')
      expect(links[0]!.click).toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
})

describe('readOnlyActions', () => {
  it('treats an action it does not know as a write', async () => {
    const later = vi.fn()
    const actions = readOnlyActions({ onSomethingNew: later, dropDataTypes: ['x'] } as unknown as CanvasActions, () => new Error('read only'))
    await expect((actions as unknown as { onSomethingNew(): Promise<void> }).onSomethingNew()).rejects.toThrow('read only')
    expect(later).not.toHaveBeenCalled()
    expect(actions.dropDataTypes).toEqual(['x'])
  })
})

describe('hostedPrevizMedia', () => {
  const conn = { getView: () => ({ ready: true, space: { spaceId: 'p' } }), mediaUrl: (id: string) => `/m/${id}` } as never
  it('gives the previz editor no upload without an import, so it offers neither import nor drawing', () => {
    const media = hostedPrevizMedia(conn, undefined, () => new Error('changed'))
    expect(media.upload).toBeUndefined()
    expect(media.assetUrl('av')).toBe('/m/av')
  })
  it('uploads pictures through the import while one is given', async () => {
    const importFile = vi.fn(async () => ({ kind: 'image', assetVersionId: 'av_new' }))
    const media = hostedPrevizMedia(conn, importFile, () => new Error('changed'))
    await expect(media.upload!(new Blob(['x'], { type: 'image/png' }), 'a.png')).resolves.toBe('av_new')
    expect(importFile).toHaveBeenCalledTimes(1)
  })
})
