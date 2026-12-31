import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { VisError } from '@vis/domain'
import {
  LocalPluginId, PLUGIN_SURFACES, PluginId, PluginState, parsePluginManifest,
  type MethodParams, type MethodResult, type PluginCatalog, type PluginGrant, type PluginManifest,
  type PluginPreview, type PluginProblem, type PluginSource, type PluginSurface,
} from '@vis/protocol'
import { appSchema as a, eq, fingerprint, type AppDb } from '@vis/storage'
import { PluginFolder, refuse, safeFiles } from './plugin-files'

const MAX_LOCAL = 64
const DESKTOP_METADATA = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const PREVIEW_MS = 10 * 60_000
type Entry = PluginCatalog['plugins'][number]
type Scan = { catalog: PluginCatalog; folders: Map<string, PluginFolder> }
type Pending = NonNullable<PluginState['pending']>
type Ticket = Pick<Pending, 'requestId' | 'fingerprint'>
type Change = MethodParams<'plugins.setActive'>['change']
type Roots = { local: PluginFolder; staging: PluginFolder; recovery: PluginFolder }
type Preview = { at: number; bytes: Buffer; review: PluginPreview; installed: PluginFolder | null }
type Options = { dataDir: string; appDb: AppDb; bundledRoot?: string; onChange: (revision: number) => void }

function conflict(): never {
  throw VisError.of('revision_conflict', 'plugins.changed', {}, 'Plugins have changed. Reload and review your selection.')
}

function parse(folder: PluginFolder, source: PluginSource, id: string) {
  const file = folder.manifest()
  const { manifest, problems } = parsePluginManifest(file.bytes, source, id)
  if (!manifest) refuse(problems[0]!)
  return { ...file, manifest }
}

function grant({ manifest, source, digest }: Pick<Entry, 'manifest' | 'source' | 'digest'>): PluginGrant {
  return {
    source, digest,
    capabilities: [...manifest.capabilities].sort(),
    contributions: [
      ...(manifest.contributes.themes ?? []).map(theme => `theme:${theme.id}`),
      ...(manifest.contributes.views ?? []).map(view => `view:${view.id}`),
    ].sort(),
  }
}

function accepts(previous: PluginGrant | undefined, current: PluginGrant) {
  return !!previous && previous.source === current.source &&
    (current.source === 'bundled' || previous.digest === current.digest) &&
    isDeepStrictEqual(previous.capabilities, current.capabilities) &&
    isDeepStrictEqual(previous.contributions, current.contributions)
}

function declares(manifest: PluginManifest, view: string, surface: PluginSurface) {
  return !!manifest.contributes.views?.find(item => item.id === view)?.surfaces[surface]
}

function allowed(manifest: PluginManifest, key: string, value: boolean | string) {
  const setting = manifest.settings?.find(item => item.key === key)
  if (!setting) return false
  return setting.type === 'boolean' ? typeof value === 'boolean' : setting.options.some(option => option.value === value)
}

function copyConfig(config: PluginState['config'], manifest: PluginManifest, saved = config) {
  const { id } = manifest
  const valid = Object.entries(saved[id] ?? {}).filter(([key, value]) => allowed(manifest, key, value))
  if (valid.length) config[id] = Object.fromEntries(valid)
  else delete config[id]
}

// Keep a temporarily missing version's placement on disk. Only effective placements reach consumers.
function filterPlacement(placement: PluginState['placement'], active: (id: string) => PluginManifest | undefined, only?: string) {
  const { theme, surfaces } = placement
  if (theme && (!only || only === theme.plugin) && !active(theme.plugin)?.contributes.themes?.some(t => t.id === theme.theme)) placement.theme = null
  for (const surface of Object.keys(surfaces) as PluginSurface[]) {
    surfaces[surface] = surfaces[surface].filter(({ plugin, view }) => {
      if (only && only !== plugin) return true
      const manifest = active(plugin)
      return manifest && declares(manifest, view, surface)
    })
  }
}

function revoke(state: PluginState, id: string) {
  delete state.grants[id]
  delete state.config[id]
  filterPlacement(state.placement, () => undefined, id)
}

function reservedIds(state: PluginState) {
  return new Set(Object.keys(state.grants).filter(id => state.grants[id]?.source === 'local').sort())
}

function approve(state: PluginState, entry: Pick<Entry, 'manifest' | 'source' | 'digest'>) {
  const { id } = entry.manifest
  state.grants[id] = grant(entry)
  if (reservedIds(state).size > MAX_LOCAL) refuse({ code: 'overflow' })
  copyConfig(state.config, entry.manifest)
  filterPlacement(state.placement, () => entry.manifest, id)
}

function emptyState(): PluginState {
  return {
    schema: 1, revision: 0, grants: {}, config: {}, pending: null,
    placement: { theme: null, surfaces: { 'chat.statusChip': [], 'canvas.hudChip': [], 'sidebar.panel': [] } },
  }
}

function localRoots(dataDir: string) {
  const data = new PluginFolder(dataDir)
  return {
    local: data.child('plugins', true)!,
    staging: data.child('plugins-staging', true)!,
    recovery: data.child('plugins-recovery', true)!,
  }
}

export type PluginLoader = ReturnType<typeof createPluginLoader>

/** The daemon holds the data directory lock. Reads and swaps are bounded and synchronous, so no RPC can interleave. */
export function createPluginLoader({ appDb, dataDir, onChange, bundledRoot = fileURLToPath(new URL('./plugins', import.meta.url)) }: Options) {
  const previews = new Map<string, Preview>()
  const review = new Set<string>()
  let bundled: PluginFolder | undefined
  let roots: Roots | undefined
  try { bundled = new PluginFolder(bundledRoot) } catch { /* Report an unavailable root alongside working plugins. */ }
  try { roots = localRoots(dataDir) } catch { /* Never recreate a changed root within this process. */ }

  function local() {
    try {
      if (!roots) refuse({ code: 'unsafe_root' })
      for (const root of Object.values(roots)) root.check()
      return roots
    } catch {
      roots = undefined
      return refuse({ code: 'unsafe_root' })
    }
  }

  function scan(state: PluginState): Scan {
    const plugins: Entry[] = []
    const folders = new Map<string, PluginFolder>()
    const problems: PluginCatalog['problems'] = []
    const add = (code: PluginProblem['code'], id?: string) => {
      problems.push({ ...(id ? { id } : {}), problems: [{ code }] })
    }
    const active = new Map<string, PluginManifest>()
    function load(root: PluginFolder, id: string, source: PluginSource) {
      if (!(source === 'local' ? LocalPluginId : PluginId).safeParse(id).success) {
        add('invalid_id', PluginId.safeParse(id).success ? id : undefined)
        return
      }
      try {
        const folder = root.child(id)
        if (!folder) return add('missing', id)
        const { bytes, digest } = folder.manifest()
        const parsed = parsePluginManifest(bytes, source, id)
        if (source === 'local') folders.set(id, folder)
        if (!parsed.manifest) {
          problems.push({ id, ...(source === 'local' && { digest }), problems: parsed.problems.slice(0, 8) })
          return
        }
        const manifest = parsed.manifest
        const previous = state.grants[id]
        const granted = accepts(previous, grant({ manifest, source, digest }))
        if (granted) active.set(id, manifest)
        else if (previous) add('changed', id)
        plugins.push({ manifest, source, digest, granted })
      } catch (error) {
        add(error instanceof VisError && error.details?.reason === 'plugins.too_large' ? 'too_large' : 'unsafe_file', id)
      }
    }
    for (const id of review) add('recovery', id)
    try {
      if (!bundled) refuse({ code: 'unsafe_root' })
      for (const id of bundled.names(MAX_LOCAL, DESKTOP_METADATA).slice(0, MAX_LOCAL)) load(bundled, id, 'bundled')
      bundled.check()
    } catch {
      bundled = undefined
      active.clear()
      plugins.length = 0
      add('unsafe_root')
    }
    const included = plugins.length
    try {
      const root = local().local
      const reserved = reservedIds(state)
      for (const id of reserved) load(root, id, 'local')
      const names = root.names(256, DESKTOP_METADATA)
      const candidates = names.filter(name => !reserved.has(name))
      const room = Math.max(0, MAX_LOCAL - reserved.size)
      if (names.length > 256 || candidates.length > room) problems.unshift({ problems: [{ code: 'overflow' }] })
      if (names.length <= 256) {
        for (const id of candidates.slice(0, room)) load(root, id, 'local')
      }
      local()
    } catch {
      for (const entry of plugins.splice(included)) active.delete(entry.manifest.id)
      folders.clear()
      for (const problem of problems) delete problem.digest
      problems.unshift({ problems: [{ code: 'unsafe_root' }] })
    }
    const config: PluginState['config'] = {}
    for (const { manifest } of plugins) copyConfig(config, manifest, state.config)
    const placement = structuredClone(state.placement)
    filterPlacement(placement, id => active.get(id))
    return { folders, catalog: { revision: state.revision, grants: state.grants, config, placement, plugins, problems: problems.slice(0, MAX_LOCAL) } }
  }

  function readState(db: Pick<AppDb, 'select'> = appDb) {
    const row = db.select().from(a.settings).where(eq(a.settings.key, 'plugins')).get()
    if (!row) return emptyState()
    const parsed = PluginState.safeParse(row.value)
    if (!parsed.success) refuse({ code: 'recovery' })
    return parsed.data
  }

  // A swap has two commits. Only the second publishes the revision and makes the request replayable.
  function persist(state: PluginState, previous: PluginState, ticket?: Ticket) {
    appDb.transaction(tx => {
      if (!isDeepStrictEqual(readState(tx), previous)) conflict()
      const value = PluginState.parse(state)
      tx.insert(a.settings).values({ key: 'plugins', value })
        .onConflictDoUpdate({ target: a.settings.key, set: { value } }).run()
      if (ticket) tx.insert(a.idempotencyKeys).values({ ...ticket, result: { revision: state.revision } }).run()
    }, { behavior: 'immediate' })
  }

  function recover(before: PluginState, pending: Pending) {
    const { id, oldDigest, newDigest, requestId, fingerprint } = pending
    const paths = local()
    const state = structuredClone(before)
    state.pending = null
    let outcome: 'finished' | 'restored' | 'unknown' = 'unknown'
    try {
      const folder = paths.local.child(id)
      if (folder) {
        const { bytes, digest } = folder.manifest()
        if (digest === newDigest) {
          const { manifest } = parsePluginManifest(bytes, 'local', id)
          if (!manifest) refuse({ code: 'recovery' })
          if (oldDigest) approve(state, { manifest, digest, source: 'local' })
          outcome = 'finished'
        } else if (digest === oldDigest) outcome = 'restored'
      } else if (!oldDigest) {
        outcome = 'restored'
      } else {
        const backup = paths.recovery.child(`${id}-${pending.recovery}`)
        if (backup && backup.manifest().digest === oldDigest) {
          if (newDigest) {
            backup.move(paths.local, id)
            outcome = 'restored'
          } else {
            revoke(state, id)
            outcome = 'finished'
          }
        }
      }
    } catch { /* A different or unreadable destination is never replaced during recovery. */ }
    local()
    if (outcome === 'unknown') {
      revoke(state, id)
      review.add(id)
    }
    if (outcome === 'finished') review.delete(id)
    if (outcome !== 'restored') state.revision++
    persist(state, before, outcome === 'finished' ? { requestId, fingerprint } : undefined)
    try { paths.recovery.cleanup(id) } catch { /* Retention is best effort after commit. */ }
    return { state, finished: outcome === 'finished' }
  }

  function initialCatalog(): Scan {
    try {
      let state = readState()
      if (state.pending) state = recover(state, state.pending).state
      try { local().staging.cleanup() } catch { /* Discovery reports changed roots. */ }
      return scan(state)
    } catch {
      // A future or damaged settings row must not break daemon startup or be silently overwritten.
      const { revision, grants, config, placement } = emptyState()
      return { folders: new Map(), catalog: { revision, grants, config, placement, plugins: [], problems: [{ problems: [{ code: 'recovery' }] }] } }
    }
  }
  let { catalog, folders } = initialCatalog()

  function unchanged(next: Scan) {
    // The same bytes in a different folder must not authorize moving that folder to recovery.
    return isDeepStrictEqual(next.catalog, catalog) && next.folders.size === folders.size &&
      [...folders].every(([id, folder]) => folder.matches(next.folders.get(id)))
  }

  function refreshAfterFailure() {
    const previous = readState()
    const next = scan(previous)
    if (unchanged(next)) return
    next.catalog.revision++
    persist({ ...previous, revision: next.catalog.revision }, previous)
    publish(next)
  }

  function verifyInstalled(root: PluginFolder, id: string, digest: string | null, previewed?: PluginFolder | null) {
    try {
      const folder = root.child(id)
      previewed?.check()
      if ((folder?.manifest().digest ?? null) !== digest) conflict()
      return folder
    } catch (error) {
      // A refused write may be our first evidence that a currently placed plugin changed on disk.
      refreshAfterFailure()
      throw error
    }
  }

  function swap(state: PluginState, ticket: Ticket, id: string, oldDigest: string | null, next?: Preview) {
    if (!LocalPluginId.safeParse(id).success) refuse({ code: 'invalid_id' })
    const paths = local()
    const installed = verifyInstalled(paths.local, id, oldDigest, next ? next.installed : folders.get(id))
    if (next && !state.grants[id]) {
      // A confirmed replacement reserves a grant. A first install must fit ordinary discovery.
      const reserved = reservedIds(state)
      const room = MAX_LOCAL - reserved.size
      if (room <= 0) refuse({ code: 'overflow' })
      if (!installed) {
        const names = paths.local.names(256, DESKTOP_METADATA)
        const candidates = [...names.filter(name => !reserved.has(name)), id].sort()
        if (names.length >= 256 || candidates.indexOf(id) >= room) refuse({ code: 'overflow' })
      }
    }
    const recovery = randomUUID()
    const staged = next && paths.staging.stage(recovery, next.bytes)
    const pending: Pending = { ...ticket, id, oldDigest, newDigest: next?.review.digest ?? null, recovery }
    const prepared = { ...state, pending }
    persist(prepared, state)
    try {
      if (installed) {
        if (installed.manifest().digest !== oldDigest) conflict()
        installed.move(paths.recovery, `${id}-${recovery}`)
      }
      if (staged) {
        if (staged.manifest().digest !== pending.newDigest) conflict()
        staged.move(paths.local, id)
      }
    } catch { /* The same recovery table handles failed renames and interrupted installs. */ }
    const result = recover(prepared, pending)
    try { paths.staging.cleanup() } catch { /* A later start will retry cleanup. */ }
    publish(scan(result.state))
    if (!result.finished) refuse({ code: 'recovery' })
    return { revision: result.state.revision }
  }

  function publish(next: Scan) {
    const changed = catalog.revision !== next.catalog.revision
    catalog = next.catalog
    folders = next.folders
    if (changed) onChange(catalog.revision)
  }

  function guarded<T>(run: () => T) {
    return safeFiles(() => {
      const before = roots
      const included = bundled
      try { return run() } catch (error) {
        // A failed import can be the first operation to discover that a root moved.
        try { local() } catch { /* local() invalidates all three anchors. */ }
        try { bundled?.check() } catch { bundled = undefined }
        if ((before && !roots) || (included && !bundled)) refreshAfterFailure()
        throw error
      }
    })
  }

  function checkedEntry(plugin: string, digest: string) {
    const entry = catalog.plugins.find(item => item.manifest.id === plugin && item.digest === digest)
    if (!entry) conflict()
    const root = entry.source === 'local' ? local().local : bundled
    if (!root) conflict()
    verifyInstalled(root, plugin, digest, entry.source === 'local' ? folders.get(plugin) : undefined)
    return entry
  }

  function setActive(state: PluginState, change: Change) {
    const { placement } = state
    const target = change.kind === 'theme' ? change.target : change
    if (!target) {
      placement.theme = null
      return
    }
    const { plugin, digest } = target
    const entry = checkedEntry(plugin, digest)
    if (change.kind === 'disable') {
      filterPlacement(placement, () => undefined, plugin)
      return
    }
    const { manifest } = entry
    if (change.kind === 'theme' && change.target) {
      const { theme } = change.target
      if (!manifest.contributes.themes?.some(item => item.id === theme)) refuse({ code: 'invalid_manifest' })
      placement.theme = { plugin, theme }
    } else if (change.kind === 'view') {
      const { surface, view, active } = change
      if (!declares(manifest, view, surface)) refuse({ code: 'invalid_manifest' })
      const remaining = placement.surfaces[surface].filter(item => item.plugin !== plugin || item.view !== view)
      if (!active) {
        placement.surfaces[surface] = remaining
        return
      }
      if (surface === 'sidebar.panel' && remaining.length >= PLUGIN_SURFACES[surface].capacity) {
        const visible = catalog.placement.surfaces[surface]
        const inactive = remaining.findIndex(item => !visible.some(v => v.plugin === item.plugin && v.view === item.view))
        if (inactive < 0) refuse({ code: 'overflow' })
        remaining.splice(inactive, 1)
      }
      placement.surfaces[surface] = surface === 'sidebar.panel' ? [...remaining, { plugin, view }] : [{ plugin, view }]
    }
    approve(state, entry)
    review.delete(plugin)
  }

  function request(
    method: 'rescan' | 'setActive' | 'setConfig' | 'commitImport' | 'remove', params: MethodParams<'plugins.rescan'>,
    apply: (state: PluginState, ticket: Ticket) => { revision: number } | void,
  ) {
    return guarded(() => {
      const ticket = { requestId: params.requestId, fingerprint: fingerprint(`plugins.${method}`, params) }
      const cached = appDb.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, ticket.requestId)).get()
      if (cached) {
        if (cached.fingerprint !== ticket.fingerprint) {
          throw VisError.of('idempotency_conflict', 'request.id_conflict', {}, 'Request ID already used for another operation')
        }
        return cached.result as { revision: number }
      }
      const previous = readState()
      if (previous.pending) refuse({ code: 'recovery' })
      if (previous.revision !== params.expectedRevision || catalog.revision !== previous.revision) conflict()
      const state = structuredClone(previous)
      const swapped = apply(state, ticket)
      if (swapped) return swapped
      const next = scan(state)
      if (method !== 'rescan' || !unchanged(next)) next.catalog.revision = ++state.revision
      persist(state, previous, ticket)
      publish(next)
      return { revision: next.catalog.revision }
    })
  }

  return {
    list: (): PluginCatalog => structuredClone(catalog),
    // scan has already removed placements without a matching grant and declaration.
    isSpeedMonitorActive: () => Object.values(catalog.placement.surfaces).some(entries =>
      entries.some(({ plugin }) => catalog.grants[plugin]?.capabilities.includes('metrics.outputSpeed'))),
    rescan: (params: MethodParams<'plugins.rescan'>) => request('rescan', params, () => {}),
    setActive: (params: MethodParams<'plugins.setActive'>) => request('setActive', params, state => setActive(state, params.change)),
    setConfig: (params: MethodParams<'plugins.setConfig'>) => request('setConfig', params, state => {
      const { plugin, digest, key, value } = params
      const { manifest } = checkedEntry(plugin, digest)
      if (!allowed(manifest, key, value)) refuse({ code: 'invalid_manifest', path: 'settings' })
      copyConfig(state.config, manifest)
      state.config[plugin] = { ...state.config[plugin], [key]: value }
    }),
    remove: (params: MethodParams<'plugins.remove'>) => request('remove', params, (state, ticket) => {
      const { id, digest } = params
      if (!folders.has(id) || (!catalog.plugins.some(item => item.source === 'local' && item.manifest.id === id && item.digest === digest) &&
        !catalog.problems.some(problem => problem.id === id && problem.digest === digest))) conflict()
      return swap(state, ticket, id, digest)
    }),
    previewImport({ path }: MethodParams<'plugins.previewImport'>): PluginPreview {
      return guarded(() => {
        if (!isAbsolute(path)) refuse({ code: 'unsafe_file' })
        const folder = new PluginFolder(path)
        const { manifest, digest, bytes } = parse(folder, 'local', basename(folder.path))
        const installed = local().local.child(manifest.id)
        const previous = installed && parse(installed, 'local', manifest.id)
        const handle = randomUUID()
        const review: PluginPreview = {
          handle, manifest, digest, installedDigest: previous?.digest ?? null, installedVersion: previous?.manifest.version ?? null,
          added: manifest.capabilities.filter(c => !previous?.manifest.capabilities.includes(c)),
          removed: previous?.manifest.capabilities.filter(c => !manifest.capabilities.includes(c)) ?? [],
        }
        if (previews.size >= 4) previews.delete(previews.keys().next().value!)
        previews.set(handle, { at: Date.now(), bytes, review, installed })
        return structuredClone(review)
      })
    },
    commitImport(params: MethodParams<'plugins.commitImport'>): MethodResult<'plugins.commitImport'> {
      return request('commitImport', params, (state, ticket) => {
        const next = previews.get(params.handle)
        if (!next || Date.now() - next.at >= PREVIEW_MS) refuse({ code: 'missing' })
        if (next.review.installedDigest !== params.installedDigest) conflict()
        const result = swap(state, ticket, next.review.manifest.id, params.installedDigest, next)
        previews.delete(params.handle)
        return result
      })
    },
  }
}
