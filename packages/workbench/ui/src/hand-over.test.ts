import { HandOverBlock, type HandOverPlan } from '@vis/protocol'
import { describeError } from '@vis/ui-kit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startingLimits } from './HandOverDialog'
import { handOverReportId } from './HandOverReport'
import { handOverMessages } from './hand-over-messages'

afterEach(() => { vi.unstubAllGlobals() })

it.each(['en', 'zh-CN'] as const)('words every reason a hand-over cannot start (%s)', locale => {
  for (const block of HandOverBlock.options) {
    // Without copy for a reason the message comes through instead
    expect(describeError({ message: 'no copy', data: { reason: `handover.${block}` } }, locale), block).not.toMatch(/^(no copy)?$/)
  }
})

it.each(['en', 'zh-CN'] as const)('distinguishes automatic answers from blanket permission in %s', locale => {
  const m = handOverMessages[locale]
  expect(m.askHint).toMatch(/already|同意过/)
  expect(m.autoHint).toMatch(/Most project actions|多数操作/)
  expect(m.endBody).toMatch(/within seconds|几秒内/)
  const reason = (name: string) => describeError({ message: 'no copy', data: { reason: `handover.${name}` } }, locale)
  expect(reason('sandbox_unavailable')).not.toMatch(/folder|文件夹|no copy/)
  expect(reason('form_required')).toContain('Codex')
})

it('says in both languages what can hurt the author, and never calls the limit hard or safe', () => {
  const all = (locale: 'en' | 'zh-CN') => Object.values(handOverMessages[locale] as Record<string, unknown>).map(value => typeof value === 'function' ? String(value(['1'])) : String(value)).join('\n')
  const en = all('en'), zh = all('zh-CN')
  for (const part of [/Full access to this computer/, /sign-ins and passwords/, /No undo/, /nothing limits or counts it/]) expect(en).toMatch(part)
  for (const part of ['完全访问这台电脑', '登录和密码', '无法撤销', '不受限也不计数']) expect(zh).toContain(part)
  expect(en).not.toMatch(/hard limit|guarantee|\bsafe\b/i)
  expect(zh).not.toMatch(/放手|保证|安全/)
})

describe('the numbers the dialog starts with', () => {
  const plan = (image: number | null, video: number | null, audio: number | null): HandOverPlan => ({ blocked: null, working: false, generation: true, remainingToday: { image, video, audio } })
  const remember = (value: string | null) => vi.stubGlobal('localStorage', { getItem: () => value })

  it('are small the first time, and no more than today still allows', () => {
    remember(null)
    expect(startingLimits(plan(null, 50, 50))).toEqual({ image: 10, video: 5, audio: 3 })
    expect(startingLimits(plan(4, 0, null))).toEqual({ image: 4, video: 0, audio: 3 })
  })
  it('are the author’s last ones after that, and small again when those cannot be read', () => {
    remember('{"image":40,"video":2,"audio":0}')
    expect(startingLimits(plan(4, 4, 4))).toEqual({ image: 40, video: 2, audio: 0 })
    for (const broken of ['{"image":-1,"video":2,"audio":0}', '{"image":5}', 'nonsense']) {
      remember(broken)
      expect(startingLimits(plan(null, null, null)), broken).toEqual({ image: 10, video: 5, audio: 3 })
    }
  })
})

it('replaces only the ended notice with a report', () => {
  expect(handOverReportId({ code: 'hand_over_ended', handOverId: 'ho-9' })).toBe('ho-9')
  for (const other of [{ code: 'hand_over_ended' }, { code: 'runtime_restarted', handOverId: 'ho-9' }, null, undefined]) expect(handOverReportId(other)).toBeUndefined()
})
