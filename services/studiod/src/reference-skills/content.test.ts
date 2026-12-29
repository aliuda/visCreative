import { describe, expect, it } from 'vitest'
import {
  METHODS,
  ReferenceSkillId,
  SkillContent,
  TimelinePatchOps,
  containsSecretLike,
} from '@vis/protocol'
import { parseSkillMetadata } from '../filesystem'
import { AUTHOR_RULES } from '@vis/workbench-core'
import { REFERENCE_SKILLS } from './index'
import { beatCut } from './beat-cut'
import { tightenToDuration } from './tighten-to-duration'
import { trimSilence } from './trim-silence'
import type { ReferenceSkillSource } from './types'
import { verticalReframe } from './vertical-reframe'

const editing: readonly ReferenceSkillSource[] = [
  beatCut,
  tightenToDuration,
  verticalReframe,
  trimSilence,
]

const MAX_BYTES = 8 * 1024

function renderSkillMarkdown(skill: ReferenceSkillSource): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}`
}

describe('reference editing skill templates', () => {
  it('covers every ReferenceSkillId in enum order with matching name', () => {
    expect(REFERENCE_SKILLS.map(s => s.referenceId)).toEqual(ReferenceSkillId.options)
    for (const skill of REFERENCE_SKILLS) {
      expect(skill.name).toBe(skill.referenceId)
    }
  })

  for (const skill of REFERENCE_SKILLS) {
    describe(skill.referenceId, () => {
      const rendered = renderSkillMarkdown(skill)

      it('satisfies SkillContent, frontmatter metadata, size, language, and secret hygiene', () => {
        expect(() => SkillContent.parse({
          name: skill.name,
          description: skill.description,
          body: skill.body,
        })).not.toThrow()

        expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThan(MAX_BYTES)
        expect(parseSkillMetadata(rendered)).toEqual({
          name: skill.name,
          description: skill.description,
        })
        expect(containsSecretLike(rendered)).toBe(false)
        expect(/\p{Script=Han}/u.test(rendered)).toBe(false)
      })

      it('references only real agent-callable methods in inline-code tokens and never cites timeline_patch', () => {
        expect(skill.body).not.toContain('timeline_patch')

        const tokens = [...skill.body.matchAll(/`((?:canvas|media|timeline)_[a-z_]+)`/g)].map(m => m[1]!)
        expect(tokens.length).toBeGreaterThan(0)

        for (const token of tokens) {
          const method = token.replaceAll('_', '.')
          const spec = METHODS[method as keyof typeof METHODS]
          expect(spec, `unknown method token \`${token}\` -> ${method}`).toBeDefined()
          expect(spec.callers, `method ${method} is not agent-callable`).toContain('agent')
        }
      })

      it('tags every JSON fence with a real agent method and parses against its live Zod params schema', () => {
        const allJsonFences = [...skill.body.matchAll(/^```json\b[^\n]*$/gm)]
        const taggedFences = [...skill.body.matchAll(/^```json ([a-z]+(?:\.[a-z]+)+)\n([\s\S]*?)^```$/gm)]

        expect(taggedFences.length).toBeGreaterThan(0)
        expect(taggedFences.length).toBe(allJsonFences.length)

        for (const [, method, rawJson] of taggedFences) {
          const spec = METHODS[method as keyof typeof METHODS]
          expect(spec, `unknown fenced method ${method}`).toBeDefined()
          expect(spec.callers, `fenced method ${method} is not agent-callable`).toContain('agent')

          const parsed = JSON.parse(rawJson!) as Record<string, unknown>
          expect(() => spec.params.parse(parsed), `params schema failed for ${method}`).not.toThrow()

          if ((method === 'timeline.validate' || method === 'timeline.propose') && 'ops' in parsed) {
            expect(() => TimelinePatchOps.parse(parsed.ops), `TimelinePatchOps failed for ${method}`).not.toThrow()
          }
        }
      })

      if (editing.includes(skill)) it('includes required workflow safety and time-mapping instructions', () => {
        expect(skill.body).toContain('`canvas_get`')
        expect(skill.body).toContain('revision')
        expect(skill.body).toContain('`timeline_validate`')
        expect(skill.body).toContain('`reviewRequired`')
        expect(skill.body).toContain('`timeline_propose`')
        expect(skill.body).toContain('`canvas_apply`')
        expect(skill.body).toContain('timeline.patch')
        expect(skill.body).toContain('`inMs`')
        expect(skill.body).toContain('`speed`')
        expect(skill.body).toContain('`timeline_inspect`')
        expect(/choice|option/i.test(skill.body)).toBe(true)
      })
    })
  }

  it('keeps the shared cue and alignment skills free of genre recipes', () => {
    const recipes = /short[- ]?drama|picture book|anime|product promo|(?:3|three|15|fifteen)[ -]*(?:s|seconds?)[ -]*(?:hook|twist)|短剧|黄金三秒|钩子|反转/i
    for (const text of [AUTHOR_RULES, ...REFERENCE_SKILLS.filter(skill => !editing.includes(skill)).map(renderSkillMarkdown)]) {
      expect(text).not.toMatch(recipes)
    }
  })

  it('documents 3-decimal CropRect precision and keyframe aspect tolerance in vertical-reframe', () => {
    expect(verticalReframe.body).toContain('0.316')
    expect(verticalReframe.body).toContain('height: 1')
    expect(verticalReframe.body).toContain('0.5%')
  })
})
