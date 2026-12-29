import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import type { MethodResult } from '@vis/protocol'

type Types = MethodResult<'providers.list'>['providerTypes']
type Trial = { type: string; kind: string; model: string; url: string; status: number; bytes: number; ms: number; exit: number | null }

// This opt-in link check is separate from Agent turns. A DNS error, fixture, declared URL or claimed
// read without an observed HTTPS response is not a Gate 4 sample. No vendor content is retained.
export function summarize(trials: Trial[]) {
  const observed = new Map<string, Trial>()
  let noResponse = 0
  for (const trial of trials) {
    const key = JSON.stringify([trial.type, trial.kind, trial.model])
    const url = new URL(trial.url)
    if (url.protocol !== 'https:' || !official.has(url.hostname)) continue
    if (!Number.isInteger(trial.status) || trial.status < 100 || trial.status > 599) {
      noResponse++
      continue
    }
    if (!observed.has(key)) observed.set(key, trial)
  }
  const samples = [...observed.values()]
  const failures = samples.filter(t => t.exit !== 0 || t.status < 200 || t.status >= 300 || !t.bytes).length
  const latencies = samples.map(t => t.ms).sort((a, b) => a - b)
  return { observed: samples.length, excluded: trials.length - samples.length, noResponse,
    failures, rate: samples.length ? failures / samples.length : null,
    p95Ms: latencies[Math.ceil(samples.length * 0.95) - 1] ?? null }
}

const official = new Set(['docs.volcengine.com', 'kling.ai', 'developers.openai.com', 'www.alibabacloud.com', 'platform.minimax.io', 'aistudio.google.com'])

if (import.meta.main && process.argv[2] === '--live') {
  const types: Types = JSON.parse(readFileSync(process.argv[3]!, 'utf8'))
  const trials: Trial[] = []
  // Round-robin to avoid oversampling the first provider.
  for (let index = 0; index < Math.max(...types.map(type => type.knownModels.length)); index++) {
    for (const { type, knownModels } of types) {
      const model = knownModels[index]
      const link = model?.docs?.find(doc => doc.kind === 'prompt_guide') ?? model?.docs?.[0]
      if (!model || !link || trials.length >= 15) continue
      const url = new URL(link.url)
      if (!official.has(url.hostname) || url.protocol !== 'https:' || url.username || url.password) throw new Error('Unexpected model documentation link')
      const response = spawnSync('curl', ['-q', '--proto', '=https', '--max-time', '15', '--location', '--silent',
        '--output', '/dev/null', '--write-out', '%{http_code} %{size_download} %{time_total}', url.href], { encoding: 'utf8' })
      const [status = 0, bytes = 0, seconds = 0] = (response.stdout ?? '').trim().split(' ').map(Number)
      trials.push({ type, kind: model.kind, model: model.id, url: url.href, status, bytes, ms: Math.round(seconds * 1000), exit: response.status })
    }
  }
  const summary = summarize(trials)
  writeFileSync(process.argv[4]!, JSON.stringify({ trials, ...summary }, null, 2), { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(summary))
}
