import { contextBridge, ipcRenderer } from 'electron'

// All the page gets from the shell (RFC 0046): a native folder dialog, and a way to say it has connected (RFC 0063).
// Everything else goes through the web host.
contextBridge.exposeInMainWorld('visDesktop', {
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke('vis:pick-directory', defaultPath),
  connected: () => ipcRenderer.send('vis:page-connected'),
})
