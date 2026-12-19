import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchModalDialogs } from './modal-dialogs'

// A MutationObserver that delivers a mutation only when the options it observes with would record it.
class FakeObserver {
  static current: FakeObserver
  options: MutationObserverInit = {}
  connected = false
  constructor(readonly callback: () => void) { FakeObserver.current = this }
  observe(_target: unknown, options: MutationObserverInit) { this.options = options; this.connected = true }
  disconnect() { this.connected = false }
  mutate(kind: 'attributes' | 'childList') {
    if (this.connected && (kind === 'attributes' ? this.options.attributes : this.options.childList)) this.callback()
  }
}

beforeEach(() => { vi.stubGlobal('MutationObserver', FakeObserver) })
afterEach(() => { vi.unstubAllGlobals() })

function fixture() {
  let modal = false
  const changes: boolean[] = []
  const root = { body: {} as HTMLElement, querySelector: (selector: string) => selector === 'dialog:modal' && modal ? {} : null } as unknown as Document
  const stop = watchModalDialogs(root, open => changes.push(open))
  return { changes, stop, set: (open: boolean) => { modal = open } }
}

describe('Modal dialog watch', () => {
  it('releases when an open dialog is removed without being closed', () => {
    const { changes, stop, set } = fixture()
    expect(changes).toEqual([])
    // Opening sets the open attribute.
    set(true)
    FakeObserver.current.mutate('attributes')
    expect(changes).toEqual([true])
    // A script editor's portal unmounts its dialog: only the tree changes, and the open attribute stays.
    set(false)
    FakeObserver.current.mutate('childList')
    expect(changes).toEqual([true, false])
    // With no dialog open, mounting and unmounting cards is not watched at all.
    expect(FakeObserver.current.options.childList).toBe(false)
    stop()
    expect(FakeObserver.current.connected).toBe(false)
  })

  it('misses the removal when watching only open attributes (counterexample)', () => {
    const { changes, set } = fixture()
    set(true)
    FakeObserver.current.mutate('attributes')
    FakeObserver.current.options = { ...FakeObserver.current.options, childList: false }
    set(false)
    FakeObserver.current.mutate('childList')
    expect(changes).toEqual([true])
  })
})
