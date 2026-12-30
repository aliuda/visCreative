import type { MethodResult, UpdateAction, UpdateReadiness, UpdateState } from '@vis/protocol'
import type { RpcClient } from './rpc'

/** RFC 0065: what the desktop app says about updates. The page names an action and never supplies an address or a version. */
export type DesktopUpdates = {
  /** null in builds and profiles that install no updates */
  getState(): Promise<UpdateState | null>
  act(action: UpdateAction): Promise<void>
  onState(callback: (state: UpdateState) => void): () => void
  onPrepare(handler: () => Promise<UpdateReadiness>): () => void
  onResume(callback: () => void): () => void
}

type PickResult = MethodResult<'fs.pickDirectory'>

declare global {
  interface Window {
    /** Present only inside the desktop app (RFC 0046), injected by its preload script */
    visDesktop?: {
      pickDirectory(defaultPath?: string): Promise<{ path?: string; cancelled: boolean }>
      /** Tells the shell that this page reached the daemon; absent in older apps */
      connected?(): void
      /** Absent in older apps */
      updates?: DesktopUpdates
    }
  }
}

/** The desktop app shows its own folder dialog, attached to the window; the web host asks studiod to show the system one. */
export async function pickDirectory(rpc: Pick<RpcClient, 'call'>, defaultPath?: string): Promise<PickResult> {
  if (window.visDesktop) return { ...await window.visDesktop.pickDirectory(defaultPath), unsupported: false }
  return rpc.call<PickResult>('fs.pickDirectory', { ...(defaultPath ? { defaultPath } : {}) })
}
