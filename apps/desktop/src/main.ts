// Electron main process (RFC 0046): starts or attaches to studiod, runs the web host in this process and shows it in one window.
//   VIS_DATA_DIR      Optional data directory; defaults to the per-user application data directory, or ~/.vis-dev from source
//   VIS_DESKTOP_NODE  Optional Node binary that runs studiod when the app runs from source
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell, type OpenDialogOptions } from 'electron'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { APP_VERSION, BUILD_CHANNEL, TELEMETRY_ENDPOINT } from '../../../runtime/build-info'
import { mergePath, readLoginShellPath } from '../../../runtime/login-shell-path'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../../web/src/host/server'
import { openStudiodLink, type StudiodLink } from '../../web/src/host/studiod-link'
import { startOnStablePort } from './host-port'
import { adoptSecondInstance, launcherDeclaration, secondInstanceData } from './launcher'
import { appLayout } from './layout'
import { describeStudiodStartError, desktopMessages } from './messages'
import { disableDictionaryDownloads, navigationTarget, permissionAllowed } from './navigation'
import { createStartupReport } from './startup-report'
import { ensureStudiod, startStudiodProcess, studiodLogPath, type StudiodProbe } from './studiod-process'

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
let studiodPath: string | undefined
let quitting = false
let recovering = false

const probe: StudiodProbe = async () => {
  try {
    const link = await openStudiodLink({ socketPath, tokenPath, client })
    link.close()
    return link.server
  } catch {
    return undefined
  }
}

async function attachStudiod() {
  const { server, state } = await ensureStudiod({ probe, start: () => startStudiodProcess(layout, { ...process.env, VIS_OS_VERSION: process.getSystemVersion() }, studiodPath) })
  // RFC 0004: an incompatible studiod only accepts runtime.shutdown. Handing over to the new version arrives with updates (step d1).
  if (server.protocolVersion !== PROTOCOL_VERSION) throw new IncompatibleStudiodError(server.studiodVersion)
  startup.attached(state === 'started' ? 'started' : 'reused')
  // studiod outlives the app, so after an update an older one can still be running.
  if (server.studiodVersion !== APP_VERSION) console.warn(`[desktop] App ${APP_VERSION} (${BUILD_CHANNEL}) is using studiod ${server.studiodVersion}`)
}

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
async function watchStudiod() {
  watch?.close()
  watch = undefined
  const recover = () => {
    if (quitting || recovering || !mainWindow) return
    recovering = true
    void attachStudiod().then(watchStudiod).catch(fail).finally(() => { recovering = false })
  }
  try {
    watch = await openStudiodLink({ socketPath, tokenPath, client, onClose: recover })
  } catch {
    recover()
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
  win.on('closed', () => {
    startup.dismiss()
    mainWindow = undefined
    watch?.close()
    watch = undefined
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

async function start() {
  disableDictionaryDownloads(session.defaultSession, process.platform)
  if (!existsSync(join(layout.staticDir, 'index.html'))) throw new Error(desktopMessages(app.getLocale()).uiMissing)
  // A macOS app opened from Finder has a minimal PATH; Agent CLIs are found through the login shell's (RFC 0046).
  const loginPath = await readLoginShellPath({ platform: process.platform, shell: process.env.SHELL })
  if (loginPath) studiodPath = mergePath(loginPath, process.env.PATH, delimiter)
  await attachStudiod()
  host = await startOnStablePort(join(app.getPath('userData'), 'host-port'), port => createWebHost({ socketPath, tokenPath, client, staticDir: layout.staticDir, ...(port ? { port } : {}) }))
  appOrigin = new URL(host.url).origin
  lockPermissions()
  createWindow()
}

if (!app.requestSingleInstanceLock(secondInstanceData(client))) {
  app.quit()
} else {
  app.on('second-instance', (_event, _argv, _directory, data) => {
    adoptSecondInstance(client, data, async () => { (await openStudiodLink({ socketPath, tokenPath, client })).close() })
    if (!mainWindow) return createWindow()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  // macOS keeps the app in the Dock without windows; elsewhere closing the window quits. studiod keeps running either way
  // and exits on its own once idle (RFC 0004).
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('activate', () => { if (!mainWindow) createWindow() })
  app.on('before-quit', () => {
    quitting = true
    watch?.close()
    void host?.close()
  })
  lockNavigation()
  registerFolderPicker()
  ipcMain.once('vis:page-connected', () => { void startup.ready() })
  void app.whenReady().then(start).catch(async error => {
    // The app cannot start anyway; the report gets a moment and never holds up the explanation
    await Promise.race([startup.failed(), new Promise(resolve => setTimeout(resolve, 300))])
    fail(error)
  })
}
