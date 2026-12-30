import { contextBridge, ipcRenderer } from 'electron'

/** Passes on what main says, without Electron's event, and returns the way to stop. */
function subscribe(channel: string, callback: (value: unknown) => void) {
  const listener = (_event: unknown, value: unknown) => callback(value)
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

// All the page gets from the shell (RFC 0046): a native folder dialog, a way to say it has connected (RFC 0063), and updates.
// Everything else goes through the web host.
contextBridge.exposeInMainWorld('visDesktop', {
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke('vis:pick-directory', defaultPath),
  connected: () => ipcRenderer.send('vis:page-connected'),
  // RFC 0065: the page sees the state and names an action. It never supplies an address, a path or a version.
  updates: {
    getState: () => ipcRenderer.invoke('vis:update-state'),
    act: (action: unknown) => ipcRenderer.invoke('vis:update-act', action),
    onState: (callback: (state: unknown) => void) => subscribe('vis:update-changed', callback),
    // The page saves, stops taking input and answers; resume lets it take input again
    onPrepare: (handler: () => Promise<unknown>) => subscribe('vis:update-prepare', attempt => {
      void handler().catch(() => 'unsaved').then(answer => ipcRenderer.send('vis:update-prepared', attempt, answer))
    }),
    onResume: (callback: () => void) => subscribe('vis:update-resume', () => callback()),
  },
})
