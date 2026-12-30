import type { UpdateAction, UpdateReadiness, UpdateState } from '@vis/protocol'
import type { Page } from 'playwright-core'

declare global { interface Window { updateFake: { set(state: UpdateState): void; actions: UpdateAction[]; prepare(): Promise<UpdateReadiness>; resume(): void } } }

export const IDLE: UpdateState = { currentVersion: '0.2.0-preview.5', phase: { kind: 'idle', result: 'current' }, autoCheck: true, dismissed: false, lastCheckedAt: Date.now() - 2 * 3_600_000 }
export const OFFER: UpdateState['offer'] = { version: '0.2.0-preview.6', size: 285_373_134, publishedAt: '2026-12-30T00:00:00Z', mode: 'open_dmg',
  // english-exempt: release notes come in both languages
  notes: { zh: '修复了时间线导出的问题。', en: 'Fixes timeline exports.' } }

/** Stands in for the desktop app's preload script. The page sees the same shape; the test sets the state and plays main. */
export async function fakeUpdates(page: Page, first: UpdateState | null) {
  await page.addInitScript(state => {
    let listener: ((state: unknown) => void) | undefined
    let prepare: (() => Promise<unknown>) | undefined
    let resume: (() => void) | undefined
    const actions: unknown[] = []
    Object.assign(window, {
      updateFake: { set: (next: unknown) => listener?.(next), actions, prepare: () => prepare!(), resume: () => resume?.() },
      visDesktop: {
        pickDirectory: async () => ({ cancelled: true }),
        updates: {
          getState: async () => state, act: async (action: unknown) => { actions.push(action) },
          onState: (callback: typeof listener) => { listener = callback; return () => { listener = undefined } },
          onPrepare: (handler: typeof prepare) => { prepare = handler; return () => { prepare = undefined } },
          onResume: (callback: typeof resume) => { resume = callback; return () => { resume = undefined } },
        },
      },
    })
  }, first)
}
