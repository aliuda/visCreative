import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomInt } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check } from './checks'

type Row = { agent: string; scenario: string; execution: string; checks: Check[]; toolCalls: number; toolErrors: number }
type Run = { results: Row[]; metadata: { commit: string; options: { model: string; effort: string; dryRun: boolean; alignment: string; scenarios: string[]; mcpMode?: string } } }
const read = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))
const mechanisms = new Set(['alignment_skill_loaded', 'alignment_notice_flags_used', 'alignment_style_persisted_natively'])
const common = (row: Row) => row.checks.filter(check => !mechanisms.has(check.id))
const tally = (list: Check[]) => ['pass', 'review', 'fail'].map(result => list.filter(check => check.result === result).length)
const delta = (a: number[], b: number[]) => b.map((n, i) => n - a[i]!).join('/')
const p50 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? null

export function compare(before: string, after: string, out: string) {
  const a: Run = read(before, 'results'), b: Run = read(after, 'results')
  const left = a.metadata.options, right = b.metadata.options
  if (left.alignment !== 'before' || right.alignment !== 'after' || left.dryRun !== right.dryRun ||
      left.model !== right.model || left.effort !== right.effort || left.mcpMode !== right.mcpMode || !isDeepStrictEqual(left.scenarios, right.scenarios)) throw new Error('Mismatched runs')
  const key: Record<string, string> = {}
  const blind = join(out, 'blind')
  mkdirSync(out, { mode: 0o700 })
  mkdirSync(blind)
  const lines = ['# Creator alignment paired evaluation', '',
    `${left.dryRun ? 'Fake' : 'Real'} Codex, ${left.model} / ${left.effort}. Before ${a.metadata.commit}, after ${b.metadata.commit}.`,
    '', 'Comparable checks are pass/review/fail. Changes are after minus before. A review needs a person. Mechanisms are counted separately.',
    '', '| Case | Before | After | Change | Turns | First text ms | Tool calls | Tool errors |', '|---|---|---|---|---|---|---|---|']
  const timings: number[][] = [[], []]
  const details: string[] = []
  for (const id of left.scenarios) {
    const rows = [a, b].map(run => run.results.find(row => row.scenario === id))
    if (!rows[0] || !rows[1]) throw new Error(`Unpaired ${id}`)
    const x = rows[0], y = rows[1]
    if (x.agent !== y.agent) throw new Error('Different agents')
    const packets = [before, after].map((root, i) => {
      const dir = join(root, x.agent, id)
      const timing = read(dir, 'timing')
      if (!left.dryRun && (timing.agentConfig?.effective?.model !== left.model || timing.agentConfig?.effective?.effort !== left.effort)) throw new Error(`Unpinned ${id}`)
      const latency = timing.turns.map((turn: any) => turn.firstTextLatencyMs)
      timings[i]!.push(...latency.filter(Number.isFinite))
      const transcript = read(dir, 'transcript').items
      const replies = read(dir, 'turn-snapshots').map(({ turnId }: any) => {
        const turn = transcript.filter((item: any) => item.turnId === turnId)
        return turn.slice(turn.findLastIndex((item: any) => ['tool_call', 'tool_result'].includes(item.kind)) + 1)
          .filter((item: any) => item.kind === 'assistant_text').map((item: any) => item.payload.text).join('\n')
      })
      const shots = read(dir, 'canvas').after.nodes.flatMap((node: any) => node.slots.flatMap((slot: any) => slot.content.doc?.shots ?? []))
      return { prompts: read(dir, 'prompts'), replies, shots, latency, turns: timing.turns.length }
    })
    if (!isDeepStrictEqual(packets[0]!.prompts, packets[1]!.prompts)) throw new Error(`Different bodies for ${id}`)
    const counts = [tally(common(x)), tally(common(y))]
    const pair = (values: unknown[]) => values.join(' → ')
    lines.push(`| ${id} | ${counts[0]!.join('/')} | ${counts[1]!.join('/')} | ${delta(counts[0]!, counts[1]!)} | ${pair(packets.map(p => p.turns))} | ${pair(packets.map(p => p.latency.join(', ') || '—'))} | ${pair([x.toolCalls, y.toolCalls])} | ${pair([x.toolErrors, y.toolErrors])} |`)
    const flip = randomInt(2)
    key[id] = flip ? 'B' : 'A'
    const clean = (index: number) => ({ replies: packets[index]!.replies, shots: packets[index]!.shots })
    writeFileSync(join(blind, id + '.json'), JSON.stringify({ prompts: packets[0]!.prompts, A: clean(flip), B: clean(1 - flip) }, null, 2))
    details.push(`- ${id} (${x.execution} → ${y.execution}) ${common(x).map(c => c.id + ' ' + c.result + ' → ' + (y.checks.find(d => d.id === c.id)?.result ?? 'missing')).join(', ')}`)
  }
  for (const cue of [false, true]) {
    const totals = [a, b].map(run => tally(run.results.filter(row => row.scenario.endsWith('-cue') === cue).flatMap(common)))
    lines.push('', `**${cue ? 'Unselected controls' : 'Body only → selected skills'}** ${totals[0]!.join('/')} → ${totals[1]!.join('/')} (Δ ${delta(totals[0]!, totals[1]!)}).`)
  }
  lines.push('', `First text lower median across timed turns, ms: ${timings.map(p50).join(' → ')}. This includes startup and may be progress text.`,
    '', '## Treatment mechanisms', ...[...mechanisms].map(id => `- ${id} ${tally(b.results.flatMap(row => row.checks.filter(c => c.id === id))).join('/')}`),
    '', '## Paired checks', ...details)
  writeFileSync(join(out, 'key.json'), JSON.stringify({ before: key }, null, 2))
  writeFileSync(join(blind, 'README.md'), 'Compare A and B independently. Can you spot a mismatch in ten seconds? Assess clarity, subject fidelity and treatment separately. For each format rate craft from 1 to 5 and give a reason. Leave unobserved evidence unscored.')
  writeFileSync(join(out, 'comparison.md'), lines.join('\n') + '\n')
}

if (import.meta.main) compare(process.argv[2]!, process.argv[3]!, process.argv[4]!)
