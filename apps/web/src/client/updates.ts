import type { UpdateReadiness, UpdateState } from '@vis/protocol'
import { saveEverything, watchTypedText } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import type { DesktopUpdates } from './desktop-bridge'

const SETTLE_MS = 5000
/** For what was typed last to reach whoever answers for it. A timer, because a hidden window draws no frames. */
const RENDER_MS = 100

/** The state of the desktop app's updater; undefined in a browser, and in builds that install no updates. */
export function useUpdates(updates: DesktopUpdates | undefined = window.visDesktop?.updates): UpdateState | undefined {
  const [state, setState] = useState<UpdateState>()
  useEffect(() => {
    if (!updates) return
    let told = false
    const stop = updates.onState(next => { told = true; setState(next) })
    // A change that arrives meanwhile is newer than this answer
    updates.getState().then(first => { if (!told && first) setState(first) }, () => {})
    return stop
  }, [updates])
  return state
}

/**
 * Stops all input until it is undone. `inert` on the page does not reach a modal dialog, and the update is usually started from
 * one, so those are locked as well, the ones that open meanwhile included.
 */
function lockPage(root: HTMLElement = document.documentElement) {
  const before = new Map<HTMLElement, boolean>()
  const lock = () => {
    for (const element of [root, ...document.querySelectorAll<HTMLElement>(':modal')]) {
      if (!before.has(element)) before.set(element, element.inert)
      // Set only when it changes, or the observer would hear itself forever
      if (!element.inert) element.inert = true
    }
  }
  lock()
  const observer = new MutationObserver(lock)
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'inert'] })
  return () => {
    observer.disconnect()
    for (const [element, inert] of before) element.inert = inert
  }
}

/**
 * RFC 0065: before the app closes for an update it asks the page to save and to stop taking input. The page stays locked
 * after a yes, because anything typed from then on would be lost, until the update is called off.
 */
export function createUpdateReadiness(pending: () => number) {
  let unlock: (() => void) | undefined
  let attempt = 0
  const release = () => { unlock?.(); unlock = undefined }
  return {
    async prepare(): Promise<UpdateReadiness> {
      const mine = ++attempt
      release()
      // Fields on the canvas save when they lose the focus
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      unlock = lockPage()
      let ready = false
      try {
        // The first round only makes everybody save: a title that was being typed is still on its way
        await saveEverything()
        // Nothing can be typed any more, but a form tells its dialog about the last key only after it has rendered
        await new Promise(resolve => setTimeout(resolve, RENDER_MS))
        for (const deadline = Date.now() + SETTLE_MS; pending() > 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50))
        ready = pending() === 0 && await saveEverything()
      } finally {
        // The app may have given up waiting and unlocked the page: a late yes must not lock it again
        if (mine !== attempt) ready = false
        else if (!ready) release()
      }
      return ready ? 'ready' : 'unsaved'
    },
    /** The update was called off. */
    resume() { attempt++; release() },
  }
}

export function useUpdateReadiness(pending: () => number, updates: DesktopUpdates | undefined = window.visDesktop?.updates) {
  useEffect(() => {
    if (!updates) return
    const readiness = createUpdateReadiness(pending)
    const stops = [updates.onPrepare(readiness.prepare), updates.onResume(readiness.resume)]
    let left = false
    // Builds and profiles that install nothing never ask, so nobody has to watch what is typed there
    updates.getState().then(state => { if (state && !left) stops.push(watchTypedText()) }, () => {})
    return () => { left = true; for (const stop of stops) stop() }
  }, [updates, pending])
}
