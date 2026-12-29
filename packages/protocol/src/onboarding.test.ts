import { describe, expect, it } from 'vitest'
import { NOTIFICATIONS } from './events'
import { methodScope, SAMPLE_ADMITTED, SAMPLE_LIFECYCLE } from './method-scopes'
import { METHODS, type MethodName } from './methods'
import { onboarding } from './onboarding'

const names = Object.keys(METHODS) as MethodName[]

describe('RFC 0064 contract', () => {
  it('keeps the guide and the sample with the author, apart from any project', () => {
    const methods = names.filter(name => name.startsWith('onboarding.'))
    expect(methods).toEqual(['onboarding.get', 'onboarding.readiness', 'onboarding.openSample', 'onboarding.advance', 'onboarding.finish', 'onboarding.removeSample'])
    for (const name of methods) {
      expect(METHODS[name].callers, name).toEqual(['ui'])
      expect(methodScope(name), name).toEqual({ kind: 'global' })
    }
    expect(NOTIFICATIONS['events.onboardingChanged'].safeParse({ revision: 3 }).success).toBe(true)
  })

  it('pins what may reach the sample; a new method is refused there until this list says otherwise', () => {
    expect([...SAMPLE_ADMITTED].sort()).toEqual([
      'asset.get', 'asset.list', 'asset.versions', 'canvas.apply', 'canvas.frame.release', 'canvas.get', 'canvas.redo', 'canvas.undo',
      'events.subscribe', 'font.list', 'media.preview', 'model.list', 'slot.history',
    ])
    expect([...SAMPLE_LIFECYCLE].filter(name => SAMPLE_ADMITTED.has(name))).toEqual([])
  })

  it('requires the state a change is based on, and has no way to reset the sample in place', () => {
    for (const [name, params] of [['advance', { step: 2 }], ['finish', { outcome: 'dismissed' }], ['removeSample', {}]] as const) {
      expect(onboarding[name].params.safeParse(params).success, name).toBe(false)
      expect(onboarding[name].params.safeParse({ ...params, expectedRevision: 1 }).success, name).toBe(true)
    }
    expect(onboarding.openSample.params.safeParse({ reset: true }).success).toBe(false)
    expect(onboarding.advance.params.safeParse({ expectedRevision: 1, step: 5 }).success).toBe(false)
  })
})
