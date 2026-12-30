// Electron main process (RFC 0046): starts or attaches to studiod, runs the web host in this process and shows it in one window.
//   VIS_DATA_DIR      Optional data directory; defaults to the per-user application data directory, or ~/.vis-dev from source
//   VIS_DESKTOP_NODE  Optional Node binary that runs studiod when the app runs from source
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, powerMonitor, session, shell, type OpenDialogOptions } from 'electron'
import { PROTOCOL_VERSION, UpdateAction, UpdateReadiness } from '@vis/protocol'
import { APP_VERSION, BUILD_CHANNEL, TELEMETRY_ENDPOINT, UPDATE_FEED } from '../../../runtime/build-info'
import { mergePath, readLoginShellPath } from '../../../runtime/login-shell-path'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../../web/src/host/server'
import { openStudiodLink, type StudiodLink } from '../../web/src/host/studiod-link'
import { startOnStablePort } from './host-port'
import { launcherDeclaration, secondInstanceData } from './launcher'
import { appLayout } from './layout'
import { describeStudiodStartError, desktopMessages } from './messages'
import { disableDictionaryDownloads, navigationTarget, permissionAllowed } from './navigation'
import { createStartupReport } from './startup-report'
import { ensureStudiod, startStudiodProcess, studiodLogPath, type StudiodProbe, StudiodSuspendedError } from './studiod-process'
import { createUpdateController, type UpdateController } from './update/controller'
import { createDaemonOwner } from './update/daemon-owner'
import { electronTransport } from './update/electron-transport'
import { ManifestBridgeUpdateEngine } from './update/engine'
import { releasePage } from './update/feed'
import { selectUpdates } from './update/selection'
import { createShellEvents } from './update/shell-events'
import { createInstallSteps } from './update/steps'
import { nsisGuid } from './update/windows-handoff'

const here = fileURLToPath(new URL('.', import.meta.url))
const layout = appLayout({
  packaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  home: homedir(),
  execPath: process.execPath,
  resourcesPath: process.resourcesPath,
  repoRoot: fileURLToPath(new URL('../../../', import.meta.url)),
})

app.setName('visCreative')
// The web UI has only a dark theme; without this Windows draws a light title bar above it when the OS uses light mode.
nativeTheme.themeSource = 'dark'
// Chromium's profile lives beside studiod's data instead of sharing its directory; the single-instance lock follows it,
// so there is one app per data directory.
app.setPath('userData', join(layout.dataDir, 'shell'))
// The web host finds built-in fonts through this variable; studiod gets the same value from the layout.
if (layout.studiodEnv.VIS_FONTS_DIR) process.env.VIS_FONTS_DIR = layout.studiodEnv.VIS_FONTS_DIR

const socketPath = studiodEndpoint(layout.dataDir)
const tokenPath = join(layout.dataDir, 'run', 'studiod.token')
// RFC 0063: every connection of this app says what it is and whether it opted out. studiod may serve other launchers too, and
// one that declares nothing turns telemetry off for all of them.
const client = launcherDeclaration({ platform: process.platform, appVersion: APP_VERSION, buildChannel: BUILD_CHANNEL, endpoint: TELEMETRY_ENDPOINT, env: process.env })
const startup = createStartupReport({ async record(event) {
  const link = await openStudiodLink({ socketPath, tokenPath, client })
  // An older daemon, or a build that cannot collect, is not asked
  try { if (link.server.telemetry) await link.call('telemetry.record', event) } finally { link.close() }
} })
let host: WebHost | undefined
let appOrigin = ''
let mainWindow: BrowserWindow | undefined
let watch: StudiodLink | undefined
let watching = new AbortController()
let studiodPath: string | undefined
let quitting = false
let recovering = false
let progressWindow: BrowserWindow | undefined
let updates: UpdateController | undefined
let serviceVersion: string | undefined

/** How long a daemon may take to greet. One that hangs accepts the connection and never answers. */
const GREETING_MS = 5000

const probe: StudiodProbe = async () => {
  try {
    const link = await openStudiodLink({ socketPath, tokenPath, client, signal: AbortSignal.timeout(GREETING_MS) })
    link.close()
    return link.server
  } catch {
    return undefined
  }
}

const daemon = createDaemonOwner(async mayStart => {
  const { server, state } = await ensureStudiod({ probe, mayStart, start: () => startStudiodProcess(layout, { ...process.env, VIS_OS_VERSION: process.getSystemVersion() }, studiodPath) })
  // RFC 0004: an incompatible studiod only accepts runtime.shutdown. Handing over to the new version arrives with updates (step d1).
  if (server.protocolVersion !== PROTOCOL_VERSION) throw new IncompatibleStudiodError(server.studiodVersion)
  startup.attached(state === 'started' ? 'started' : 'reused')
  serviceVersion = server.studiodVersion
  updates?.refresh()
  // studiod outlives the app, so after an update an older one can still be running.
  if (server.studiodVersion !== APP_VERSION) console.warn(`[desktop] App ${APP_VERSION} (${BUILD_CHANNEL}) is using studiod ${server.studiodVersion}`)
})

class IncompatibleStudiodError extends Error {
  constructor(readonly version: string) { super('An incompatible studiod is running') }
}

function describeStartError(error: unknown): string {
  const m = desktopMessages(app.getLocale())
  const log = studiodLogPath(layout.dataDir)
  if (error instanceof IncompatibleStudiodError) return m.incompatibleRunning(error.version)
  return describeStudiodStartError(error, m, log) ?? (error instanceof Error ? error.message : String(error))
}

function fail(error: unknown) {
  quitting = true
  dialog.showErrorBox(desktopMessages(app.getLocale()).startFailedTitle, describeStartError(error))
  app.quit()
}

// While a window is open, hold one connection of our own: when studiod goes away (crash, idle exit raced with a launch),
// start it again so the page's own reconnect finds it. Without a window nothing holds studiod, and it may idle out.
function stopWatching() {
  // Also one that still waits for its greeting: it would otherwise turn up later, as another client in the way of an update
  watching.abort()
  watch?.close()
  watch = undefined
}

async function watchStudiod() {
  stopWatching()
  const { signal } = watching = new AbortController()
  const recover = () => {
    if (quitting || recovering || !mainWindow || daemon.suspended) return
    recovering = true
    // An update that began meanwhile brings the daemon back itself
    void daemon.attach().then(watchStudiod).catch(error => { if (!(error instanceof StudiodSuspendedError)) fail(error) }).finally(() => { recovering = false })
  }
  try {
    watch = await openStudiodLink({ socketPath, tokenPath, client, signal, onClose: () => { if (!signal.aborted) recover() } })
  } catch {
    if (!signal.aborted) recover()
  }
}

function createWindow() {
  if (!host) return
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'visCreative',
    // Matches --vis-bg in ui-kit's theme.css so a resize or slow first paint never flashes white
    backgroundColor: '#141414',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false, preload: join(here, 'preload.cjs') },
  })
  mainWindow = win
  // The web page titles itself generically for browser tabs; the app window, taskbar and Alt+Tab keep the product name
  win.on('page-title-updated', event => event.preventDefault())
  win.once('ready-to-show', () => win.show())
  win.webContents.once('did-finish-load', () => startup.reached('hello'))
  // A page that objects has called off the quit, so the daemon is watched again
  win.webContents.on('will-prevent-unload', () => { quitting = false })
  win.on('closed', () => {
    startup.dismiss()
    mainWindow = undefined
    stopWatching()
  })
  void watchStudiod()
  startup.reached('ui_load')
  void win.loadURL(host.url).catch(() => startup.failed())
}

function lockNavigation() {
  // Applies to the main window and to any window the page opens: nothing leaves the host's origin inside the app.
  app.on('web-contents-created', (_event, contents) => {
    const guard = (event: { preventDefault(): void }, url: string) => {
      const target = navigationTarget(url, appOrigin)
      if (target === 'app') return
      event.preventDefault()
      if (target === 'external') void shell.openExternal(url)
    }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    contents.on('will-attach-webview', event => event.preventDefault())
    contents.setWindowOpenHandler(({ url }) => {
      const target = navigationTarget(url, appOrigin)
      if (target === 'external') void shell.openExternal(url)
      // Same-origin links (an asset version opened in a new tab on the web) get a plain window with no preload.
      if (target === 'app') return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } } }
      return { action: 'deny' }
    })
  })
}

// Sessions exist only once the app is ready.
function lockPermissions() {
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permissionAllowed(permission, details.requestingUrl, appOrigin)))
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(permission, requestingOrigin, appOrigin))
}

function registerFolderPicker() {
  ipcMain.handle('vis:pick-directory', async (event, defaultPath: unknown) => {
    if (navigationTarget(event.senderFrame?.url ?? '', appOrigin) !== 'app') throw new Error('forbidden')
    const options: OpenDialogOptions = {
      title: desktopMessages(app.getLocale()).pickFolder,
      properties: ['openDirectory', 'createDirectory'],
      ...(typeof defaultPath === 'string' && defaultPath ? { defaultPath } : {}),
    }
    const owner = BrowserWindow.fromWebContents(event.sender)
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
    const path = result.canceled ? undefined : result.filePaths[0]
    return path ? { path, cancelled: false } : { cancelled: true }
  })
}

const events = createShellEvents({
  client, platform: process.platform,
  // Never starts a daemon: without one, the next one's first connection says it
  declare: async () => { (await openStudiodLink({ socketPath, tokenPath, client, signal: AbortSignal.timeout(GREETING_MS) })).close() },
  hasMain: () => mainWindow !== undefined,
  showMain() {
    if (!mainWindow) return createWindow()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  },
  showProgress: () => progressWindow?.focus(),
  quit: () => app.quit(),
})

// RFC 0065: shown while the app closes for an update. It has no script, no connection and nothing that could hold up the exit.
async function showProgress() {
  const m = desktopMessages(app.getLocale())
  const win = new BrowserWindow({ width: 420, height: 160, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, title: 'visCreative', backgroundColor: '#1c1c1c', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, javascript: false } })
  progressWindow = win
  win.on('closed', () => { if (progressWindow === win) progressWindow = undefined })
  const body = `<!doctype html><meta charset="utf-8"><style>body{margin:0;height:100vh;display:grid;place-content:center;gap:6px;text-align:center;background:#1c1c1c;color:#e6e6e6;font:13px -apple-system,"Segoe UI",sans-serif}h1{margin:0;font-size:15px;font-weight:600}p{margin:0;color:#b4b4b4}</style><h1>${m.updateClosing}</h1><p>${m.updateClosingHint}</p>`
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(body)}`)
}

/**
 * Asks one window to close. False when its page objects, or when nobody waits any more. A page that hangs can still close later,
 * and then the update has been called off: the author gets a new main window instead of an app without one.
 */
function closeWindow(win: BrowserWindow, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const wasMain = win === mainWindow
    const contents = win.webContents
    const end = (closed: boolean) => {
      win.removeListener('closed', gone)
      contents.removeListener('will-prevent-unload', objected)
      signal.removeEventListener('abort', late)
      resolve(closed)
    }
    const gone = () => end(true)
    const objected = () => end(false)
    const late = () => {
      end(false)
      if (wasMain) win.once('closed', () => { if (!events.closing && !quitting && !mainWindow) createWindow() })
    }
    win.once('closed', gone)
    contents.once('will-prevent-unload', objected)
    signal.addEventListener('abort', late, { once: true })
    win.close()
  })
}

/** Asks the page to save and lock itself. The answer counts only from that page and for that question. */
function askPage(): Promise<UpdateReadiness> {
  const page = mainWindow?.webContents
  if (!page) return Promise.resolve('ready')
  const attempt = randomUUID()
  return new Promise(resolve => {
    const done = (answer: UpdateReadiness) => { ipcMain.removeListener('vis:update-prepared', listener); resolve(answer) }
    const listener = (event: Electron.IpcMainEvent, id: unknown, answer: unknown) => {
      if (event.sender === page && id === attempt && fromApp(event)) done(UpdateReadiness.catch('unsaved').parse(answer))
    }
    ipcMain.on('vis:update-prepared', listener)
    setTimeout(() => done('unsaved'), 10_000)
    page.send('vis:update-prepare', attempt)
  })
}

const fromApp = (event: { senderFrame: Electron.WebFrameMain | null }) => navigationTarget(event.senderFrame?.url ?? '', appOrigin) === 'app'

function registerUpdates() {
  ipcMain.handle('vis:update-state', event => {
    if (!fromApp(event)) throw new Error('forbidden')
    return updates?.state() ?? null
  })
  ipcMain.handle('vis:update-act', (event, value: unknown) => {
    if (!fromApp(event)) throw new Error('forbidden')
    const action = UpdateAction.parse(value)
    // The state that follows is the answer; an install would otherwise hold the call until the app is gone
    void updates?.act(action)
  })
}

function createUpdates(): UpdateController | undefined {
  const selected = selectUpdates({ platform: process.platform, arch: process.arch, packaged: app.isPackaged, version: app.getVersion(), dataDir: process.env.VIS_DATA_DIR })
  if (!selected) return undefined
  const { platform, handoff } = selected
  const root = join(app.getPath('userData'), 'updates')
  const transport = electronTransport()
  return createUpdateController({
    engine: new ManifestBridgeUpdateEngine({ root, platform, transport, handoff, exe: process.execPath, pid: process.pid, guid: nsisGuid('org.viscreative.desktop') }),
    transport, platform, feedUrl: UPDATE_FEED, currentVersion: APP_VERSION, serviceVersion: () => serviceVersion, stateFile: join(root, 'state.json'),
    log: line => console.warn(`[desktop] ${line}`),
    openReleasePage: version => void shell.openExternal(releasePage(version)),
    onState: state => { if (mainWindow) mainWindow.webContents.send('vis:update-changed', state) },
    steps: createInstallSteps({
      openLink: signal => openStudiodLink({ socketPath, tokenPath, client, signal }),
      host: () => host, daemon, events, stopWatching, quit: () => app.quit(),
      alive(pid) { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } },
      windows: {
        ask: askPage, showProgress,
        async closeOthers(signal) {
          for (const win of BrowserWindow.getAllWindows()) if (win !== progressWindow && (signal.aborted || !await closeWindow(win, signal))) return false
          return true
        },
        async restore() {
          quitting = false
          try {
            if (mainWindow) {
              mainWindow.webContents.send('vis:update-resume')
              void watchStudiod()
            } else createWindow()
            mainWindow?.focus()
          } finally { progressWindow?.destroy() }
        },
      },
    }),
  })
}

async function start() {
  disableDictionaryDownloads(session.defaultSession, process.platform)
  if (!existsSync(join(layout.staticDir, 'index.html'))) throw new Error(desktopMessages(app.getLocale()).uiMissing)
  // A macOS app opened from Finder has a minimal PATH; Agent CLIs are found through the login shell's (RFC 0046).
  const loginPath = await readLoginShellPath({ platform: process.platform, shell: process.env.SHELL })
  if (loginPath) studiodPath = mergePath(loginPath, process.env.PATH, delimiter)
  await daemon.attach()
  host = await startOnStablePort(join(app.getPath('userData'), 'host-port'), port => createWebHost({ socketPath, tokenPath, client, staticDir: layout.staticDir, ...(port ? { port } : {}) }))
  appOrigin = new URL(host.url).origin
  lockPermissions()
  updates = createUpdates()
  powerMonitor.on('resume', () => updates?.resumed())
  createWindow()
}

if (!app.requestSingleInstanceLock(secondInstanceData(client))) {
  app.quit()
} else {
  app.on('second-instance', (_event, _argv, _directory, data) => events.secondInstance(data))
  // studiod keeps running when the windows are gone and exits on its own once idle (RFC 0004).
  app.on('window-all-closed', () => events.allWindowsClosed())
  app.on('activate', () => events.activate())
  app.on('before-quit', () => { quitting = true })
  // Only once every window has agreed: a page that objects still needs its host
  app.on('will-quit', () => {
    updates?.stop()
    stopWatching()
    void host?.close()
  })
  lockNavigation()
  registerFolderPicker()
  registerUpdates()
  ipcMain.once('vis:page-connected', () => { void startup.ready(); void updates?.start() })
  void app.whenReady().then(start).catch(async error => {
    // The app cannot start anyway; the report gets a moment and never holds up the explanation
    await Promise.race([startup.failed(), new Promise(resolve => setTimeout(resolve, 300))])
    fail(error)
  })
}
