// Stands in for the website's scripts/update-manifest.ts in the release tests: the same rules, written down here a second time
// only as far as sync-site depends on them. site-feed-cases.json holds both to one contract; with VIS_SITE_REPO set to a
// checkout of the website, the tests run its real script instead of this one.
import { readFileSync } from 'node:fs'

type Entry = Record<string, any>
const KEYS = ['version', 'date', 'withdrawn', 'withdrawnReason', 'publishedAt', 'artifacts', 'headline', 'summary', 'changes', 'media']
const FILES = { 'darwin-arm64': ['dmg', 'arm64.dmg'], 'win32-x64': ['nsis', 'win-x64-setup.exe'] } as const

function feed([newest]: Entry[]) {
  const fail = (problem: string): never => { throw new Error(`releases.json, ${newest?.version}: ${problem}`) }
  if (!newest) return fail('it is empty')
  const { version, publishedAt, withdrawn = false, withdrawnReason, artifacts, summary } = newest
  const unknown = Object.keys(newest).find(key => !KEYS.includes(key))
  if (unknown) fail(`the release has an unknown field ${JSON.stringify(unknown)}`)
  if (withdrawn !== (withdrawnReason !== undefined)) fail('withdrawn and withdrawnReason belong together')
  const time = new Date(publishedAt)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(publishedAt) || Number.isNaN(time.getTime()) || time.toISOString().slice(0, 19) !== publishedAt.slice(0, 19)) fail('publishedAt is not a UTC time')
  for (const text of [summary, withdrawnReason]) if (text && ![text.zh, text.en].every(line => typeof line === 'string' && line.trim() && line.length <= 280)) fail('a text needs zh and en, each with 1 to 280 characters')
  for (const [platform, [format, file]] of Object.entries(FILES)) {
    const { format: found, url, sha256, size } = artifacts?.[platform] ?? fail(`artifacts.${platform} is missing`)
    if (found !== format || !url.endsWith(`/releases/download/v${version}/visCreative-${version}-${file}`) || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) fail(`artifacts.${platform} is not valid`)
  }
  return { schemaVersion: 1, version, tag: `v${version}`, channel: version.includes('-') ? 'preview' : 'release', publishedAt, retracted: withdrawn, ...(withdrawn ? { reason: withdrawnReason } : {}), artifacts, notes: summary }
}

try { process.stdout.write(`${JSON.stringify(feed(JSON.parse(readFileSync(new URL('../src/data/releases.json', import.meta.url), 'utf8'))), null, 2)}\n`) }
catch (error) { console.error(`ERROR: ${(error as Error).message}`); process.exitCode = 1 }
