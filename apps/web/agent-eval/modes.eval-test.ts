import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SpaceEvent, TurnUsage } from '@vis/protocol'
import { firstSpecialistCall, type ToolCall } from './checks'
import { compareModes, main, renderMarkdown, type ArmDirs, type Comparison } from './compare-modes'
import { extractTurnUsage } from './usage'

const temporary: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-eval-modes-'))
  temporary.push(dir)
  return dir
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temporary.splice(0)) rmSync(dir, { force: true, recursive: true })
})

const usage = (value: Partial<TurnUsage> = {}): TurnUsage => ({ source: 'app-server', inputTokens: 1000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, totalTokens: 1100, ...value })
const events = (...turns: [turnId: string, status: string, usage?: unknown][]) => turns.map(([turnId, status, turnUsage], index): SpaceEvent => ({
  seq: index + 1, type: 'turn.stateChanged', entityType: 'turn', entityId: turnId, payload: { turnId, status, ...(turnUsage === undefined ? {} : { usage: turnUsage }) },
}))

describe('turn usage', () => {
  it('splits input into uncached, cache writes and cached reads, weighted at both cached prices', () => {
    const { turns, summary } = extractTurnUsage(events(
      ['lead', 'running'],
      ['lead', 'completed', usage({ inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 100, modelCalls: 3, reasoningOutputTokens: 7 })],
      // A child session's turn in the same project
      ['child', 'completed', usage({ source: 'acp', inputTokens: 500, cachedInputTokens: 100, outputTokens: 40, totalTokens: 540, modelCalls: 2, reasoningOutputTokens: 1 })],
    ))
    expect([...turns.keys()]).toEqual(['lead', 'child'])
    expect(summary).toEqual({
      complete: true, missingTurns: [], unreportedTurns: [], partial: false,
      totals: {
        inputTokens: 1500, cachedInputTokens: 700, cacheWriteInputTokens: 100, uncachedInputTokens: 700, outputTokens: 140, reasoningOutputTokens: 8, totalTokens: 1640, modelCalls: 5,
        weightedInput01: 700 + 125 + 70, weightedInput05: 700 + 125 + 350,
      },
    })
  })

  it('never lets cached and written input push uncached input below zero', () => {
    const { summary } = extractTurnUsage(events(['a', 'completed', usage({ inputTokens: 10, cachedInputTokens: 8, cacheWriteInputTokens: 8 })], ['b', 'completed', usage({ inputTokens: 100 })]))
    expect(summary.totals.uncachedInputTokens).toBe(100)
  })

  it('marks a completed turn without valid usage, a child’s included, as incomplete rather than zero', () => {
    const { turns, summary } = extractTurnUsage(events(
      ['lead', 'completed', usage()], ['child', 'completed'], ['bad', 'completed', { ...usage(), inputTokens: -1 }],
    ))
    expect(summary.complete).toBe(false)
    expect(summary.missingTurns).toEqual(['child', 'bad'])
    expect(turns.has('child')).toBe(false)
  })

  it('counts what a failed or interrupted turn reported and names the turns that reported nothing', () => {
    const { summary } = extractTurnUsage(events(
      ['done', 'completed', usage()], ['failed', 'failed', usage()], ['stopped', 'interrupted'], ['open', 'running'],
    ))
    expect(summary).toMatchObject({ complete: true, missingTurns: [], unreportedTurns: ['stopped', 'open'], totals: { inputTokens: 2000 } })
  })

  it('is not complete without any completed turn', () => {
    expect(extractTurnUsage([]).summary.complete).toBe(false)
    expect(extractTurnUsage(events(['a', 'failed', usage()])).summary.complete).toBe(false)
  })

  it('carries partial and leaves an optional count unknown when any turn omits it', () => {
    const { summary } = extractTurnUsage(events(['a', 'completed', usage({ modelCalls: 2, partial: true })], ['b', 'completed', usage()]))
    expect(summary.partial).toBe(true)
    expect(summary.totals.modelCalls).toBeNull()
    expect(summary.totals.reasoningOutputTokens).toBeNull()
  })

  it('keeps an ended turn ended', () => {
    const { summary } = extractTurnUsage(events(['a', 'completed', usage()], ['a', 'running']))
    expect(summary).toMatchObject({ complete: true, unreportedTurns: [] })
  })
})

const call = (name: string, input: unknown, error = false, seq = 1): ToolCall => ({ name, input, seq, turnId: 't', toolUseId: `u${seq}`, hasResult: true, error, output: error ? '{"code":"invalid_params"}' : '{}' })

describe('first specialist call', () => {
  const badReplace = { op: 'script.replace', slotId: 's', expectedRevision: 1, doc: { shots: 'none' } }

  it('judges the first canvas call with specialist operations from its input', () => {
    const plain = call('canvas_apply', { ops: [{ op: 'node.create' }] }, true)
    expect(firstSpecialistCall([plain])).toBeNull()
    expect(firstSpecialistCall([plain, call('canvas_apply', { ops: [badReplace] }, true, 2), call('canvas_apply', { ops: [] }, false, 3)])).toEqual({ seq: 2, tool: 'canvas_apply', schemaError: true })
    // A well-formed write refused for another reason is not a schema error
    expect(firstSpecialistCall([call('canvas_apply', { ops: [{ op: 'script.patch', slotId: 's', ops: [{ kind: 'shot.delete', shotId: 'x', rev: 0 }] }] }, true)])?.schemaError).toBe(false)
    expect(firstSpecialistCall([call('canvas_apply', { ops: [{ op: 'scene.set', slotId: 's' }] }, true)])?.schemaError).toBe(true)
    // Only the first call counts
    expect(firstSpecialistCall([call('canvas_apply', { ops: [{ op: 'scene.set' }] }), call('canvas_apply', { ops: [badReplace] }, true, 2)])?.schemaError).toBe(false)
  })

  it('reads timeline tools, scene proposals and calls that stayed wrapped', () => {
    expect(firstSpecialistCall([call('timeline_validate', { nonsense: true }, true)])).toEqual({ seq: 1, tool: 'timeline_validate', schemaError: true })
    expect(firstSpecialistCall([call('scene_propose', { nonsense: true }, true)])).toEqual({ seq: 1, tool: 'scene_propose', schemaError: true })
    expect(firstSpecialistCall([call('vis_call', { method: 'canvas.apply', params: JSON.stringify({ ops: [{ op: 'scene.set' }] }) }, true)])).toEqual({ seq: 1, tool: 'canvas_apply', schemaError: true })
    expect(firstSpecialistCall([call('DeferExecuteTool', { toolName: 'mcp__vis__canvas_apply', params: { ops: [badReplace] } }, true)])?.schemaError).toBe(true)
  })
})

type Row = {
  scenario?: string; input?: number; cached?: number; output?: number; describe?: number; modelCalls?: number; activeMs?: number
  missing?: boolean; partial?: boolean; schemaError?: boolean; specialist?: boolean; passed?: number; failed?: number
}
type Setup = { mcpMode?: string; commit?: string; model?: string; effort?: string; agent?: string }

/** One run directory holding a row per scenario, as the runner writes it. */
function runDir(rows: Row[], setup: Setup = {}) {
  const dir = temp()
  const { mcpMode = 'progressive', commit = 'abc', model = 'm', effort = 'high', agent = 'codex' } = setup
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
  write(join(dir, 'metadata.json'), { commit, dirty: false, options: { mcpMode, model, effort, dryRun: false, agents: [agent] } })
  const results = rows.map(row => {
    const scenario = row.scenario ?? 'G1'
    const path = join(dir, agent, scenario)
    mkdirSync(path, { recursive: true })
    const input = row.input ?? 1000, cached = row.cached ?? 0, output = row.output ?? 100
    const turn = usage({ inputTokens: input, cachedInputTokens: cached, outputTokens: output, totalTokens: input + output, modelCalls: row.modelCalls ?? 10, ...(row.partial ? { partial: true as const } : {}) })
    const { summary } = extractTurnUsage(events(['a', 'completed', turn], ...(row.missing ? [['b', 'completed'] as [string, string]] : [])))
    write(join(path, 'timing.json'), { agentConfig: { effective: { model, effort } }, usage: summary, turns: [{ turnId: 'a', turnStartedAt: 5000, turnEndedAt: 5000 + (row.activeMs ?? 1000) }] })
    write(join(path, 'timeline-tools.json'), { entries: [] })
    write(join(path, 'extracted.json'), { mcp: { viaCall: 0, describe: row.describe ?? 0 }, firstSpecialist: row.specialist || row.schemaError ? { seq: 1, tool: 'canvas_apply', schemaError: !!row.schemaError } : null })
    const passed = row.passed ?? 2, failed = row.failed ?? 0
    return { agent, scenario, execution: 'completed', result: failed ? 'fail' : 'pass', checks: [...Array(passed).fill({ result: 'pass' }), ...Array(failed).fill({ result: 'fail' }), { result: 'review' }] }
  })
  write(join(dir, 'results.json'), { results })
  return dir
}

/** Each entry of an arm is one run; its rows are the scenarios of that run. */
const compareRuns = (baseline: Row[][], candidate: Row[][], flat?: Row[][]) => compareModes({
  baseline: baseline.map(rows => runDir(rows)), candidate: candidate.map(rows => runDir(rows, { mcpMode: 'c2' })),
  ...(flat ? { flat: flat.map(rows => runDir(rows, { mcpMode: 'flat' })) } : {}),
})
const one = (baseline: Row, candidate: Row) => compareRuns([[baseline]], [[{ input: 800, ...candidate }]])
const gateOf = (comparison: Comparison, id: string) => comparison.gates.find(gate => gate.id === id)!
const verdicts = (comparison: Comparison) => Object.fromEntries(comparison.gates.map(gate => [gate.id, gate.verdict]))

describe('mode gates', () => {
  it('passes a cheaper candidate and reports raw and weighted tokens per scenario and pooled', () => {
    const comparison = compareRuns([[{ cached: 400 }], [{ cached: 400 }]], [[{ input: 800, cached: 300 }], [{ input: 800, cached: 300 }]], [[{}], [{}]])
    expect(verdicts(comparison)).toEqual({
      usage_completeness: 'pass', deterministic_checks: 'pass', schema_errors: 'n/a', weighted_input_tokens: 'pass', output_tokens: 'pass', discovery: 'pass', active_turn_time: 'pass',
    })
    expect(comparison.verdict).toBe('pass')
    expect(comparison.pooled.candidate!.tokens).toEqual({ input: 1600, cached: 600, cacheWrite: 0, uncached: 1000, output: 200, weightedInput01: 1060, weightedInput05: 1300 })
    expect(comparison.scenarios.map(scenario => [scenario.id, scenario.arms.baseline!.runs, scenario.arms.flat!.runs])).toEqual([['G1', 2, 2]])
    const markdown = renderMarkdown(comparison)
    expect(markdown).toContain('| input | cached | cacheWrite | uncached | output | weighted 0.1 | weighted 0.5 |')
    expect(markdown).toContain('| pooled | candidate | 2 | 1600 | 600 | 0 | 1000 | 200 | 1060 | 1300 |')
    expect(markdown).toContain('| G1 | flat |')
  })

  it('requires pooled weighted input at most 0.90 of the baseline', () => {
    expect(gateOf(one({}, { input: 900 }), 'weighted_input_tokens').verdict).toBe('pass')
    expect(gateOf(one({}, { input: 901 }), 'weighted_input_tokens').verdict).toBe('fail')
  })

  it('requires the input budget under both cached weights', () => {
    // 400 uncached and 2000 cached: 600 at 0.1, 1400 at 0.5
    const gate = gateOf(one({}, { input: 2400, cached: 2000 }), 'weighted_input_tokens')
    expect(gate.verdict).toBe('fail')
    expect(gate.failures).toEqual(['pooled weightedInput05: 1400 vs 1000 is 140.00%, above 90%', 'G1 weightedInput05: 1400 vs 1000 is 140.00%, above 115%'])
    // And the other way round: a candidate that loses its cache fails only where cached input is cheap
    const lost = gateOf(one({ input: 2000, cached: 1500 }, { input: 1000 }), 'weighted_input_tokens')
    expect(lost.failures).toEqual(['pooled weightedInput01: 1000 vs 650 is 153.85%, above 90%', 'G1 weightedInput01: 1000 vs 650 is 153.85%, above 115%'])
  })

  it('allows no scenario above 1.15 of the baseline', () => {
    const at = (input: number) => gateOf(compareRuns([[{ scenario: 'G1' }, { scenario: 'G2' }]], [[{ scenario: 'G1', input }, { scenario: 'G2', input: 600 }]]), 'weighted_input_tokens')
    expect(at(1150).verdict).toBe('pass')
    expect(at(1151).verdict).toBe('fail')
    expect(at(1151).failures[0]).toMatch(/^G1 weightedInput01/)
  })

  it('requires pooled output at most 1.10 of the baseline', () => {
    expect(gateOf(one({}, { output: 110 }), 'output_tokens').verdict).toBe('pass')
    expect(gateOf(one({ output: 1000 }, { output: 1101 }), 'output_tokens').verdict).toBe('fail')
  })

  it('limits extra schema lookups to 0.5 and extra model calls to 1.0 per scenario, on the mean', () => {
    const at = (values: Row[]) => gateOf(compareRuns([[{}], [{}]], values.map(row => [{ input: 800, ...row }])), 'discovery').verdict
    expect(at([{ describe: 1 }, {}])).toBe('pass')
    expect(at([{ describe: 1 }, { describe: 1 }])).toBe('fail')
    expect(at([{ modelCalls: 11 }, { modelCalls: 11 }])).toBe('pass')
    expect(at([{ modelCalls: 12 }, { modelCalls: 11 }])).toBe('fail')
    // Thirds that differ by exactly one must not fail on rounding
    const thirds = compareRuns([2, 2, 3].map(modelCalls => [{ modelCalls }]), [3, 3, 4].map(modelCalls => [{ input: 800, modelCalls }]))
    expect(gateOf(thirds, 'discovery').verdict).toBe('pass')
  })

  it('does not hide one scenario’s extra lookups behind another’s savings', () => {
    const comparison = compareRuns([[{ scenario: 'G1' }, { scenario: 'G2', describe: 3 }]], [[{ scenario: 'G1', input: 800, describe: 1 }, { scenario: 'G2', input: 800 }]])
    expect(gateOf(comparison, 'discovery').failures).toEqual(['G1: mean vis_describe calls +1.00, above +0.5'])
  })

  it('allows pooled median turn time +10% and a scenario +25%', () => {
    expect(gateOf(one({}, { activeMs: 1100 }), 'active_turn_time').verdict).toBe('pass')
    expect(gateOf(one({}, { activeMs: 1101 }), 'active_turn_time').verdict).toBe('fail')
    const at = (activeMs: number) => gateOf(compareRuns([[{ scenario: 'G1' }, { scenario: 'G2' }]], [[{ scenario: 'G1', activeMs }, { scenario: 'G2', activeMs: 900 }]]), 'active_turn_time')
    expect(at(1250).verdict).toBe('pass')
    expect(at(1251).failures).toEqual(['G1 median active turn time: 1251 vs 1000 is 125.10%, above 125%'])
  })

  it('fails every token gate on missing usage instead of counting zero', () => {
    const comparison = one({}, { missing: true })
    expect(verdicts(comparison)).toMatchObject({ usage_completeness: 'fail', weighted_input_tokens: 'fail', output_tokens: 'fail', discovery: 'fail', deterministic_checks: 'pass', active_turn_time: 'pass' })
    expect(gateOf(comparison, 'usage_completeness').failures[0]).toContain('missing b')
    expect(comparison.pooled.candidate!.tokens).toBeNull()
    expect(comparison.pooled.candidate!.meanModelCalls).toBeNull()
    expect(renderMarkdown(comparison)).toContain('| pooled | candidate | 1 | incomplete | incomplete |')
    // A missing count in the baseline is no better
    expect(gateOf(one({ missing: true }, {}), 'weighted_input_tokens').verdict).toBe('fail')
  })

  it('requires complete usage from the flat arm too', () => {
    const comparison = compareRuns([[{}]], [[{ input: 800 }]], [[{ missing: true }]])
    expect(verdicts(comparison)).toMatchObject({ usage_completeness: 'fail', weighted_input_tokens: 'pass', output_tokens: 'pass' })
    expect(comparison.verdict).toBe('fail')
  })

  it('warns about partial usage', () => {
    expect(one({}, { partial: true }).warnings).toEqual([expect.stringContaining('usage is partial')])
  })

  it('allows no scenario more failing runs than the baseline, even when the pooled rate improves', () => {
    const comparison = compareRuns([[{ scenario: 'G1' }, { scenario: 'G2', passed: 0, failed: 5 }]], [[{ scenario: 'G1', input: 800, passed: 1, failed: 1 }, { scenario: 'G2', input: 800, passed: 5 }]])
    expect(gateOf(comparison, 'deterministic_checks').failures).toEqual(['G1: 1 failing runs, baseline 0'])
  })

  it('requires the pooled pass rate of the baseline and, when given, of flat', () => {
    const worse = one({ passed: 3, failed: 1 }, { passed: 2, failed: 1 })
    expect(gateOf(worse, 'deterministic_checks').failures).toEqual(['pooled pass rate 2/3 is below baseline 3/4'])
    expect(gateOf(one({ passed: 3, failed: 1 }, { passed: 6, failed: 2 }), 'deterministic_checks').verdict).toBe('pass')
    const floor = compareRuns([[{ passed: 1, failed: 1 }]], [[{ input: 800, passed: 1, failed: 1 }]], [[{ passed: 2 }]])
    expect(gateOf(floor, 'deterministic_checks').failures).toEqual(['pooled pass rate 1/2 is below flat 2/2'])
  })

  it('allows no more first-call schema errors than the baseline', () => {
    const at = (candidate: Row) => gateOf(one({ scenario: 'TV1', specialist: true }, { scenario: 'TV1', ...candidate }), 'schema_errors')
    expect(at({ specialist: true }).verdict).toBe('pass')
    expect(at({ schemaError: true }).verdict).toBe('fail')
  })

  it('refuses a scenario that breaks the schema in two of three runs where the baseline never did', () => {
    const runs = (tv1: boolean[], b1: boolean[]) => tv1.map((error, i) => [{ scenario: 'TV1', input: 800, specialist: true, schemaError: error }, { scenario: 'B1', input: 800, specialist: true, schemaError: b1[i]! }])
    const baseline = (tv1: boolean[], b1: boolean[]) => runs(tv1, b1).map(rows => rows.map(row => ({ ...row, input: 1000 })))
    const base = baseline([false, false, false], [true, true, false])
    // The same total as the baseline, but concentrated where it had none
    expect(gateOf(compareRuns(base, runs([true, true, false], [false, false, false])), 'schema_errors').failures).toEqual(['TV1: 2 of 3 runs broke the schema on the first call, baseline none'])
    expect(gateOf(compareRuns(base, runs([true, false, false], [true, false, false])), 'schema_errors').verdict).toBe('pass')
    // Where the baseline already broke it, only the total limits the candidate
    expect(gateOf(compareRuns(baseline([true, false, false], [true, false, false]), runs([true, true, false], [false, false, false])), 'schema_errors').verdict).toBe('pass')
  })
})

describe('comparable runs', () => {
  const pair = (baseline: Setup, candidate: Setup, rows: Row[] = [{}]): ArmDirs => ({ baseline: [runDir([{}], baseline)], candidate: [runDir(rows, candidate)] })

  it.each<[string, Setup]>([['commit', { commit: 'def' }], ['model', { model: 'other' }], ['effort', { effort: 'low' }], ['agent', { agent: 'deepseek' }]])('refuses a different %s', (key, setup) => {
    expect(() => compareModes(pair({}, setup))).toThrow(`Mismatched runs: ${key}`)
  })

  it('refuses different scenarios or repeat counts', () => {
    expect(() => compareModes(pair({}, {}, [{ scenario: 'G2' }]))).toThrow('scenarios differ')
    expect(() => compareModes({ baseline: [runDir([{}]), runDir([{}])], candidate: [runDir([{}])] })).toThrow('scenarios differ')
  })

  it('refuses an arm that mixes modes, a flat arm that was not flat and a directory listed twice', () => {
    expect(() => compareModes({ baseline: [runDir([{}]), runDir([{}], { mcpMode: 'flat' })], candidate: [runDir([{}]), runDir([{}])] })).toThrow('the baseline arm mixes mcpMode progressive and flat')
    expect(() => compareModes({ baseline: [runDir([{}])], candidate: [runDir([{}]), runDir([{}], { mcpMode: 'c2' })] })).toThrow('the candidate arm mixes mcpMode')
    expect(() => compareModes({ ...pair({}, {}), flat: [runDir([{}])] })).toThrow('the flat arm ran with mcpMode progressive')
    const dir = runDir([{}])
    expect(() => compareModes({ baseline: [dir], candidate: [dir] })).toThrow('listed twice')
    expect(() => compareModes({ baseline: [], candidate: [dir] })).toThrow('at least one run')
    expect(() => compareModes(pair({}, { mcpMode: '' }))).toThrow('records no mcpMode')
  })

  it('exits 0, 1 or 2 and writes both reports without overwriting them', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const baseline = [runDir([{}]), runDir([{}])].join(','), out = join(temp(), 'comparison')
    const cheaper = [runDir([{ input: 800 }], { mcpMode: 'c2' }), runDir([{ input: 800 }], { mcpMode: 'c2' })].join(',')
    expect(main(['--baseline', baseline, '--candidate', cheaper, '--out', out])).toBe(0)
    expect(JSON.parse(readFileSync(join(out, 'comparison.json'), 'utf8'))).toMatchObject({ verdict: 'pass', arms: { candidate: { mcpMode: 'c2' } } })
    expect(readFileSync(join(out, 'comparison.md'), 'utf8')).toContain('**Verdict: pass**')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('**Verdict: pass**'))
    expect(main(['--baseline', baseline, '--candidate', cheaper, '--out', out])).toBe(2)
    expect(main(['--baseline', baseline, '--candidate', [runDir([{}]), runDir([{}])].join(',')])).toBe(1)
    expect(main(['--baseline', baseline])).toBe(2)
    expect(main(['--mystery', 'x'])).toBe(2)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Unknown option'))
  })

  it('runs under plain Node, without a bundler', () => {
    const script = fileURLToPath(new URL('./compare-modes.ts', import.meta.url))
    const output = execFileSync(process.execPath, [script, '--baseline', runDir([{}]), '--candidate', runDir([{ input: 800 }], { mcpMode: 'c2' })], { encoding: 'utf8' })
    expect(output).toContain('**Verdict: pass**')
  })
})
