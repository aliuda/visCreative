/**
 * Scores a candidate tool listing against a baseline over several evaluation runs per arm, with the RFC 0066 Phase 2 exit
 * gates. Anything that cannot be measured fails its gate. Plain Node runs this file, which cannot resolve the workspace's
 * extensionless modules, so it imports types only.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ScenarioUsage } from './usage'

export type ArmName = 'baseline' | 'candidate' | 'flat'
export type ArmDirs = { baseline: string[]; candidate: string[]; flat?: string[] }

export type Tokens = { input: number; cached: number; cacheWrite: number; uncached: number; output: number; weightedInput01: number; weightedInput05: number }
export type Stats = {
  runs: number
  failingRuns: number
  checksPassed: number
  checksFailed: number
  /** Runs whose first specialist call broke its schema; null when a run did not record it. */
  schemaErrors: number | null
  /** Sums over the runs; null when any of them has incomplete usage. */
  tokens: Tokens | null
  meanDescribe: number | null
  meanModelCalls: number | null
  medianActiveMs: number | null
}
export type Gate = { id: string; title: string; verdict: 'pass' | 'fail' | 'n/a'; summary: string; failures: string[] }
export type Comparison = {
  verdict: 'pass' | 'fail'
  identity: { commit: string; agent: string; model: string | null; effort: string | null; dryRun: boolean }
  arms: Partial<Record<ArmName, { mcpMode: string; dirs: string[] }>>
  gates: Gate[]
  pooled: Partial<Record<ArmName, Stats>>
  scenarios: { id: string; arms: Partial<Record<ArmName, Stats>> }[]
  warnings: string[]
}

type Sample = {
  where: string
  scenario: string
  execution: string
  failing: boolean
  passed: number
  failed: number
  usage: ScenarioUsage | null
  /** Undefined when not recorded, null when the run made no specialist call. */
  specialist: { schemaError: boolean } | null | undefined
  describe: number | null
  activeMs: number | null
}
type Identity = Comparison['identity'] & { mcpMode: string; alignment: string | null; versions: string }

const read = (path: string): any => {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { throw new Error(`Cannot read ${path}: ${(error as Error).message}`) }
}
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const totalKeys = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'uncachedInputTokens', 'outputTokens', 'weightedInput01', 'weightedInput05'] as const

function readUsage(value: any): ScenarioUsage | null {
  if (!value || typeof value.complete !== 'boolean' || !Array.isArray(value.missingTurns) || !totalKeys.every(key => count(value.totals?.[key]))) return null
  return value as ScenarioUsage
}

/** Time the scenario session spent in turns. A turn without both ends leaves the run unmeasured. */
function activeTime(turns: unknown): number | null {
  if (!Array.isArray(turns) || !turns.length) return null
  let total = 0
  for (const turn of turns) {
    if (!turn?.turnId || !count(turn.turnStartedAt) || !count(turn.turnEndedAt) || turn.turnEndedAt < turn.turnStartedAt) return null
    total += turn.turnEndedAt - turn.turnStartedAt
  }
  return total
}

function loadRun(dir: string, warnings: string[]) {
  const metadata = read(join(dir, 'metadata.json'))
  const results = read(join(dir, 'results.json'))
  const options = metadata.options ?? {}
  if (!metadata.commit) throw new Error(`${dir}: metadata.json records no commit`)
  if (!options.mcpMode) throw new Error(`${dir}: metadata.json records no mcpMode`)
  if (!Array.isArray(results.results) || !results.results.length) throw new Error(`${dir}: results.json holds no scenario`)
  if (metadata.dirty) warnings.push(`${dir}: run from a dirty tree, so its commit does not identify the code`)
  if (results.error) warnings.push(`${dir}: the runner failed: ${results.error}`)
  return (results.results as any[]).map(row => {
    const path = join(dir, row.agent, row.scenario)
    const timing = read(join(path, 'timing.json'))
    const tools = read(join(path, 'timeline-tools.json'))
    const extracted = read(join(path, 'extracted.json'))
    const where = `${dir} ${row.scenario}`
    const effective = timing.agentConfig?.effective ?? {}
    const pinned = (key: 'model' | 'effort'): string | null => {
      if (options[key] && effective[key] && options[key] !== effective[key]) throw new Error(`${where}: ran with ${key} ${effective[key]}, not the pinned ${options[key]}`)
      const value = effective[key] ?? options[key] ?? null
      if (value === null && !options.dryRun) throw new Error(`${where}: unknown ${key}; pin --${key} on every run`)
      return value
    }
    const identity: Identity = {
      commit: metadata.commit, agent: row.agent, model: pinned('model'), effort: pinned('effort'), dryRun: !!options.dryRun,
      mcpMode: options.mcpMode, alignment: options.alignment ?? null, versions: JSON.stringify(metadata.versions ?? null),
    }
    const checks: { result: string }[] = row.checks ?? []
    const specialists = [extracted.firstSpecialist, tools.entries?.[0] && { seq: tools.entries[0].seq, schemaError: tools.entries[0].shapeError }].filter(Boolean)
    const usage = readUsage(timing.usage)
    const sample: Sample = {
      where, scenario: row.scenario, execution: row.execution, usage,
      failing: row.execution !== 'completed' || checks.some(check => check.result === 'fail'),
      passed: checks.filter(check => check.result === 'pass').length,
      failed: checks.filter(check => check.result === 'fail').length,
      specialist: extracted.firstSpecialist === undefined ? undefined : specialists.sort((a, b) => a.seq - b.seq)[0] ?? null,
      describe: count(extracted.mcp?.describe) ? extracted.mcp.describe : null,
      activeMs: activeTime(timing.turns),
    }
    if (row.execution !== 'completed') warnings.push(`${where}: execution ${row.execution}, so its tokens and time cover less work`)
    if (usage?.partial) warnings.push(`${where}: usage is partial, so its token counts may be low`)
    if (usage?.unreportedTurns?.length) warnings.push(`${where}: turns that did not complete and reported no usage are not counted: ${usage.unreportedTurns.join(', ')}`)
    return { identity, sample }
  })
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
/** Undefined measurements poison the aggregate: a missing one is never zero. */
const all = <T>(values: (T | null)[]): T[] | null => values.length && values.every(value => value !== null) ? values as T[] : null
const mean = (values: (number | null)[]) => { const known = all(values); return known && sum(known) / known.length }
const median = (values: (number | null)[]) => {
  const sorted = all(values)?.slice().sort((a, b) => a - b)
  return sorted ? (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.ceil((sorted.length - 1) / 2)]!) / 2 : null
}

function summarize(samples: Sample[]): Stats {
  const usage = all(samples.map(sample => sample.usage?.complete ? sample.usage : null))
  const total = (key: typeof totalKeys[number]) => sum(usage!.map(entry => entry.totals[key]))
  return {
    runs: samples.length,
    failingRuns: samples.filter(sample => sample.failing).length,
    checksPassed: sum(samples.map(sample => sample.passed)),
    checksFailed: sum(samples.map(sample => sample.failed)),
    schemaErrors: samples.some(sample => sample.specialist === undefined) ? null : samples.filter(sample => sample.specialist?.schemaError).length,
    tokens: usage && {
      input: total('inputTokens'), cached: total('cachedInputTokens'), cacheWrite: total('cacheWriteInputTokens'), uncached: total('uncachedInputTokens'),
      output: total('outputTokens'), weightedInput01: total('weightedInput01'), weightedInput05: total('weightedInput05'),
    },
    meanDescribe: mean(samples.map(sample => sample.describe)),
    meanModelCalls: mean(samples.map(sample => sample.usage?.complete ? sample.usage.totals.modelCalls : null)),
    medianActiveMs: median(samples.map(sample => sample.activeMs)),
  }
}

/** `value <= percent% of base`, forgiving only floating-point noise from the token weights. */
const atMost = (value: number, percent: number, base: number) => value * 100 <= base * percent * (1 + 1e-12)
const ratio = (value: number, base: number) => base ? `${(value / base * 100).toFixed(2)}%` : 'n/a'
const gate = (id: string, title: string, summary: string, failures: string[]): Gate => ({ id, title, verdict: failures.length ? 'fail' : 'pass', summary, failures })

type Paired = { id: string; baseline: Stats; candidate: Stats }
type Pooled = { baseline: Stats; candidate: Stats; flat?: Stats | undefined }

/** A token or time budget over the pooled runs and over each scenario on its own. */
function budget(label: string, value: (stats: Stats) => number | null, pooled: Pooled, scenarios: Paired[], limit: number, each?: number) {
  const failures: string[] = []
  const judge = (name: string, stats: { baseline: Stats; candidate: Stats }, percent: number) => {
    const base = value(stats.baseline), next = value(stats.candidate)
    if (base === null || next === null) failures.push(`${name} ${label}: not measurable (a missing value is never counted as zero)`)
    else if (base <= 0) failures.push(`${name} ${label}: baseline is zero, so there is nothing to compare against`)
    else if (!atMost(next, percent, base)) failures.push(`${name} ${label}: ${next} vs ${base} is ${ratio(next, base)}, above ${percent}%`)
    return base === null || next === null ? 'not measurable' : `${ratio(next, base)} of baseline`
  }
  const summary = `pooled ${label} ${judge('pooled', pooled, limit)} (limit ${limit}%${each === undefined ? '' : `, ${each}% per scenario`})`
  if (each !== undefined) for (const scenario of scenarios) judge(scenario.id, scenario, each)
  return { summary, failures }
}

function gates(samples: Partial<Record<ArmName, Sample[]>>, pooled: Pooled, scenarios: Paired[]): Gate[] {
  const incomplete = Object.entries(samples).flatMap(([arm, list]) => list.filter(sample => !sample.usage?.complete)
    .map(sample => `${arm} ${sample.where}: ${!sample.usage ? 'no usage recorded' : sample.usage.missingTurns.length ? `missing ${sample.usage.missingTurns.join(', ')}` : 'no completed turn'}`))

  const checkFailures = scenarios.filter(s => s.candidate.failingRuns > s.baseline.failingRuns)
    .map(s => `${s.id}: ${s.candidate.failingRuns} failing runs, baseline ${s.baseline.failingRuns}`)
  const rate = (stats: Stats) => `${stats.checksPassed}/${stats.checksPassed + stats.checksFailed}`
  for (const [name, floor] of [['baseline', pooled.baseline], ['flat', pooled.flat]] as const) {
    if (!floor) continue
    const next = pooled.candidate
    const scored = next.checksPassed + next.checksFailed, floorScored = floor.checksPassed + floor.checksFailed
    if (!scored || !floorScored) checkFailures.push(`pooled pass rate against ${name}: no deterministic check to compare`)
    else if (next.checksPassed * floorScored < floor.checksPassed * scored) checkFailures.push(`pooled pass rate ${rate(next)} is below ${name} ${rate(floor)}`)
  }

  // Scenarios where either arm needed a specialist schema, TV1, TV3, B1 and SC1 among them
  const specialist = new Set([...samples.baseline!, ...samples.candidate!].filter(sample => sample.specialist).map(sample => sample.scenario))
  const unrecorded = scenarios.filter(s => s.baseline.schemaErrors === null || s.candidate.schemaErrors === null)
  const schema = scenarios.filter(s => specialist.has(s.id) && !unrecorded.includes(s))
  const baseErrors = sum(schema.map(s => s.baseline.schemaErrors!)), nextErrors = sum(schema.map(s => s.candidate.schemaErrors!))
  const schemaFailures = unrecorded.map(s => `${s.id}: first specialist calls were not recorded`)
  if (nextErrors > baseErrors) schemaFailures.push(`${nextErrors} first-call schema errors, baseline ${baseErrors}`)
  for (const s of schema) {
    // Two of three runs, or the same share of more
    if (s.baseline.schemaErrors === 0 && s.candidate.schemaErrors! * 3 >= s.candidate.runs * 2) {
      schemaFailures.push(`${s.id}: ${s.candidate.schemaErrors} of ${s.candidate.runs} runs broke the schema on the first call, baseline none`)
    }
  }
  const schemaGate = gate('schema_errors', 'First specialist call schema errors', specialist.size ? `${nextErrors} vs baseline ${baseErrors} over ${[...specialist].join(', ')}` : 'no scenario made a specialist call', schemaFailures)
  if (!specialist.size && !schemaFailures.length) schemaGate.verdict = 'n/a'

  const weighted = (['weightedInput01', 'weightedInput05'] as const).map(key => budget(key, stats => stats.tokens?.[key] ?? null, pooled, scenarios, 90, 115))
  const output = budget('outputTokens', stats => stats.tokens?.output ?? null, pooled, scenarios, 110)
  const time = budget('median active turn time', stats => stats.medianActiveMs, pooled, scenarios, 110, 125)

  const discoveryFailures: string[] = []
  for (const s of scenarios) for (const [label, key, limit] of [['vis_describe calls', 'meanDescribe', 0.5], ['model calls', 'meanModelCalls', 1]] as const) {
    const base = s.baseline[key], next = s.candidate[key]
    if (base === null || next === null) discoveryFailures.push(`${s.id}: mean ${label} not measurable`)
    else if (next - base > limit + 1e-9) discoveryFailures.push(`${s.id}: mean ${label} +${(next - base).toFixed(2)}, above +${limit}`)
  }

  return [
    gate('usage_completeness', 'Usage completeness', incomplete.length ? `${incomplete.length} runs with incomplete usage` : 'every completed turn reported usage', incomplete),
    gate('deterministic_checks', 'Deterministic checks', `pooled ${rate(pooled.candidate)} vs baseline ${rate(pooled.baseline)}${pooled.flat ? `, flat ${rate(pooled.flat)}` : ''}`, checkFailures),
    schemaGate,
    gate('weighted_input_tokens', 'Weighted input tokens', weighted.map(entry => entry.summary).join('; '), weighted.flatMap(entry => entry.failures)),
    gate('output_tokens', 'Output tokens', output.summary, output.failures),
    gate('discovery', 'Discovery overhead', 'mean vis_describe at most +0.5 and mean model calls at most +1.0 per scenario', discoveryFailures),
    gate('active_turn_time', 'Active turn time', time.summary, time.failures),
  ]
}

export function compareModes(dirs: ArmDirs): Comparison {
  const warnings: string[] = []
  const seen = new Set<string>()
  const names = (['baseline', 'candidate', 'flat'] as const).filter(name => name !== 'flat' || dirs.flat)
  const loaded = names.map(name => {
    const list = dirs[name] ?? []
    if (!list.length) throw new Error(`The ${name} arm needs at least one run directory`)
    const rows = list.flatMap(dir => {
      const real = realpathSync(dir)
      if (seen.has(real)) throw new Error(`Run directory listed twice: ${dir}`)
      seen.add(real)
      return loadRun(dir, warnings)
    })
    return { name, dirs: list, rows }
  })

  const first = loaded[0]!.rows[0]!.identity
  for (const arm of loaded) {
    for (const { identity, sample } of arm.rows) {
      for (const key of ['commit', 'agent', 'model', 'effort', 'dryRun', 'alignment'] as const) {
        if (identity[key] !== first[key]) throw new Error(`Mismatched runs: ${key} is ${identity[key]} in ${arm.name} ${sample.where}, ${first[key]} elsewhere`)
      }
      if (identity.versions !== first.versions) warnings.push(`${sample.where}: a different Agent version or executable than the first run`)
    }
    const modes = [...new Set(arm.rows.map(row => row.identity.mcpMode))]
    if (modes.length > 1) throw new Error(`Mismatched runs: the ${arm.name} arm mixes mcpMode ${modes.join(' and ')}`)
    if (arm.name === 'flat' && modes[0] !== 'flat') throw new Error(`Mismatched runs: the flat arm ran with mcpMode ${modes[0]}`)
  }

  // Every arm must hold the same scenarios the same number of times, or pooled sums and failing runs do not compare
  const shape = (rows: (typeof loaded)[number]['rows']) => {
    const counts = new Map<string, number>()
    for (const { sample } of rows) counts.set(sample.scenario, (counts.get(sample.scenario) ?? 0) + 1)
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => `${id} x${n}`).join(', ')
  }
  for (const arm of loaded) {
    if (shape(arm.rows) !== shape(loaded[0]!.rows)) throw new Error(`Mismatched runs: scenarios differ, ${arm.name} has ${shape(arm.rows)}; baseline has ${shape(loaded[0]!.rows)}`)
  }

  const samples = Object.fromEntries(loaded.map(arm => [arm.name, arm.rows.map(row => row.sample)])) as Partial<Record<ArmName, Sample[]>>
  const byArm = (filter: (sample: Sample) => boolean) => Object.fromEntries(names.map(name => [name, summarize(samples[name]!.filter(filter))])) as Pooled & Partial<Record<ArmName, Stats>>
  const pooled = byArm(() => true)
  const scenarios = [...new Set(samples.baseline!.map(sample => sample.scenario))].map(id => ({ id, arms: byArm(sample => sample.scenario === id) }))
  const results = gates(samples, pooled, scenarios.map(({ id, arms }) => ({ id, ...arms })))
  const arms = Object.fromEntries(loaded.map(arm => [arm.name, { mcpMode: arm.rows[0]!.identity.mcpMode, dirs: arm.dirs }])) as Comparison['arms']
  if (arms.baseline!.mcpMode === arms.candidate!.mcpMode) warnings.push(`Baseline and candidate both ran with mcpMode ${arms.baseline!.mcpMode}`)
  const { commit, agent, model, effort, dryRun } = first
  return {
    verdict: results.some(result => result.verdict === 'fail') ? 'fail' : 'pass',
    identity: { commit, agent, model, effort, dryRun }, arms, gates: results, pooled, scenarios, warnings: [...new Set(warnings)],
  }
}

export function renderMarkdown(comparison: Comparison): string {
  const { identity, arms, gates, pooled, scenarios, warnings } = comparison
  const names = Object.keys(arms) as ArmName[]
  const tenth = (value: number) => String(Math.round(value * 10) / 10)
  const shown = (value: number | null, format: (value: number) => string = tenth) => value === null ? '—' : format(value)
  const row = (scenario: string, arm: ArmName, stats: Stats) => {
    const { tokens } = stats
    const cells = tokens ? [tokens.input, tokens.cached, tokens.cacheWrite, tokens.uncached, tokens.output, tokens.weightedInput01, tokens.weightedInput05].map(tenth) : Array<string>(7).fill('incomplete')
    return `| ${[scenario, arm, stats.runs, ...cells, stats.failingRuns, `${stats.checksPassed}/${stats.checksPassed + stats.checksFailed}`, shown(stats.schemaErrors), shown(stats.meanDescribe), shown(stats.meanModelCalls), shown(stats.medianActiveMs, ms => (ms / 1000).toFixed(2))].join(' | ')} |`
  }
  return [
    '# RFC 0066 tool listing comparison', '',
    `**Verdict: ${comparison.verdict}**`, '',
    `${identity.dryRun ? 'Dry run. ' : ''}${identity.agent}, ${identity.model ?? 'unknown model'} / ${identity.effort ?? 'unknown effort'}, commit ${identity.commit}.`,
    ...names.map(name => `- ${name}: ${arms[name]!.mcpMode}, ${arms[name]!.dirs.length} run directories`),
    '', '| Gate | Verdict | Measured |', '| --- | --- | --- |',
    ...gates.map(gate => `| ${gate.title} | ${gate.verdict} | ${gate.summary} |`),
    ...gates.filter(gate => gate.failures.length).flatMap(gate => ['', `## Failed: ${gate.title}`, '', ...gate.failures.map(failure => `- ${failure}`)]),
    ...(warnings.length ? ['', '## Warnings', '', ...warnings.map(warning => `- ${warning}`)] : []),
    '', '## Tokens, checks and time', '',
    'Token columns are sums over the runs of a row. Weighted input counts cache writes at 1.25 and cached reads at 0.1 or 0.5 of an uncached token.', '',
    '| Scenario | Arm | Runs | input | cached | cacheWrite | uncached | output | weighted 0.1 | weighted 0.5 | Failing runs | Checks passed | Schema errors | Mean describe | Mean model calls | Median active s |',
    `| --- | --- |${' ---: |'.repeat(14)}`,
    ...names.map(name => row('pooled', name, pooled[name]!)),
    ...scenarios.flatMap(scenario => names.map(name => row(scenario.id, name, scenario.arms[name]!))), '',
  ].join('\n')
}

const USAGE = 'Usage: node apps/web/agent-eval/compare-modes.ts --baseline <dir1,dir2,...> --candidate <dir1,dir2,...> [--flat <dir1,...>] [--out <dir>]'

/** Exit code 0 when every gate passes, 1 when one fails, 2 when the runs cannot be compared. */
export function main(args: string[]): number {
  try {
    if (args.includes('--help')) {
      console.log(USAGE)
      return 0
    }
    const flags = new Map<string, string>()
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i]!, value = args[i + 1]
      if (!['--baseline', '--candidate', '--flat', '--out'].includes(flag)) throw new Error(`Unknown option: ${flag}\n${USAGE}`)
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
      if (flags.has(flag)) throw new Error(`Duplicate option: ${flag}`)
      flags.set(flag, value)
    }
    const list = (flag: string) => flags.get(flag)?.split(',').filter(Boolean) ?? []
    const comparison = compareModes({ baseline: list('--baseline'), candidate: list('--candidate'), ...(flags.has('--flat') ? { flat: list('--flat') } : {}) })
    const markdown = renderMarkdown(comparison)
    const out = flags.get('--out')
    if (out) {
      mkdirSync(out, { recursive: true, mode: 0o700 })
      // Never overwrite an earlier verdict
      writeFileSync(join(out, 'comparison.json'), `${JSON.stringify(comparison, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      writeFileSync(join(out, 'comparison.md'), markdown, { flag: 'wx', mode: 0o600 })
    }
    console.log(markdown)
    return comparison.verdict === 'pass' ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
