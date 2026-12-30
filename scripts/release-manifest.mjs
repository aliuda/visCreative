#!/usr/bin/env node
// docs/releases/v<version>.json is the one description of a release, in both languages. The GitHub release notes, the
// README block and the website's entry are all rendered from it (RFC 0042 §8).
//
//   node scripts/release-manifest.mjs validate [<version>] [--no-pr-refs]      one manifest, or all of them
//   node scripts/release-manifest.mjs notes <version> [--commit <sha>]         GitHub release notes, to stdout
//   node scripts/release-manifest.mjs site <version>                           entry for the website's releases.json, to stdout
//   node scripts/release-manifest.mjs readme <version> [--check]               update the block in both READMEs, or only compare
//
// --no-pr-refs refuses `#123` and `/pull/123` in any text: such numbers belong to the archive and point elsewhere on the
// public repository.
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { desktopVersion } from '../apps/desktop/packaging-helpers.mjs'

export const REPO_URL = 'https://github.com/aliuda/visCreative'
/** Longest text installed apps read (Bilingual in packages/protocol/src/update.ts); the summary becomes the notes they show */
const FEED_TEXT_MAX = 280
export const CATEGORIES = ['added', 'improved', 'fixed']
export const READMES = { 'README.md': 'en', 'README.zh-CN.md': 'zh' }
const BEGIN = '<!-- release:begin -->'
const END = '<!-- release:end -->'

const COPY = {
  en: {
    added: 'Added', improved: 'Improved', fixed: 'Fixed',
    withdrawn: '**This version was withdrawn. Do not install it.**',
    unsigned: 'Unsigned desktop builds for **macOS (Apple silicon)** and **Windows (x64)**',
    builtFrom: commit => `, built from ${commit}.`, full: '.',
    downloads: 'Downloads and verification',
    mac: 'macOS (Apple silicon)', macHelp: 'on first launch, allow it in **System Settings › Privacy & Security › Open Anyway**',
    windows: 'Windows (x64)', windowsHelp: 'if SmartScreen warns, click **More info › Run anyway**',
    checksums: 'Checksums', sources: 'FFmpeg LGPL sources',
    latest: 'Latest preview', separator: ': ', headline: text => `${text}. `, open: ' (', close: ')',
  },
  zh: {
    added: '新增', improved: '优化', fixed: '修复',
    withdrawn: '**此版本已撤回，请勿安装。**',
    unsigned: '适用于 **macOS（Apple 芯片）** 和 **Windows（x64）** 的未签名桌面版',
    builtFrom: commit => `，构建自 ${commit}。`, full: '。',
    downloads: '下载与校验',
    mac: 'macOS（Apple 芯片）', macHelp: '首次启动时，在 **系统设置 › 隐私与安全性** 里点 **仍要打开**',
    windows: 'Windows（x64）', windowsHelp: '如果 SmartScreen 发出提示，点 **更多信息 › 仍要运行**',
    checksums: '校验和', sources: 'FFmpeg LGPL 源码',
    latest: '最新预览版', separator: '：', headline: text => `${text}。`, open: '（', close: '）',
  },
}

/** The four files of a release, in the order SHA256SUMS lists them. The packages' written offers link to these source names. */
export function assetNames(version) {
  return {
    macInstaller: `visCreative-${version}-arm64.dmg`,
    macSource: `visCreative-${version}-ffmpeg-source-darwin-arm64.tar`,
    windowsInstaller: `visCreative-${version}-win-x64-setup.exe`,
    windowsSource: 'ffmpeg-source-win32-x64.tar',
  }
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Every problem of a manifest, as readable lines; empty when it is valid. */
export function manifestProblems(manifest, { noPrRefs = false } = {}) {
  if (!isObject(manifest)) return ['the manifest must be an object']
  const problems = []
  const onlyKeys = (value, where, allowed) => { for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${where}${key} is not a known field`) }
  const text = (value, where, extra = []) => {
    if (!isObject(value)) return problems.push(`${where} must have zh and en`)
    onlyKeys(value, `${where}.`, ['zh', 'en', ...extra])
    for (const locale of ['zh', 'en']) {
      const line = value[locale]
      if (typeof line !== 'string' || !line.trim()) { problems.push(`${where}.${locale} is missing`); continue }
      if (/[\r\n]|<!--/.test(line)) problems.push(`${where}.${locale} must be one line without HTML comments`)
      // A copy of the other language is a missing translation too
      if (/\p{Script=Han}/u.test(line) !== (locale === 'zh')) problems.push(`${where}.${locale} is not translated`)
      if (noPrRefs && /#\d+|\/pull\/\d+/i.test(line)) problems.push(`${where}.${locale} has a pull request reference`)
    }
  }
  // Installed apps refuse a feed with a longer text
  const short = (value, where) => { for (const locale of ['zh', 'en']) if (value?.[locale]?.length > FEED_TEXT_MAX) problems.push(`${where}.${locale} is longer than ${FEED_TEXT_MAX} characters`) }

  onlyKeys(manifest, '', ['version', 'date', 'headline', 'summary', 'changes', 'withdrawn', 'withdrawnReason'])
  try {
    // Build metadata is left out, as in the release workflow: a plus sign does not survive in asset names
    if (desktopVersion(manifest.version).includes('+')) problems.push('version must not have build metadata')
  } catch (error) { problems.push(`version: ${error.message}`) }
  const { date } = manifest
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) problems.push('date must be a real day as YYYY-MM-DD')
  text(manifest.headline, 'headline')
  text(manifest.summary, 'summary')
  short(manifest.summary, 'summary')
  if (!Array.isArray(manifest.changes) || !manifest.changes.length) problems.push('changes must be a list with at least one entry')
  else manifest.changes.forEach((change, i) => {
    text(change, `changes[${i}]`, ['category'])
    if (change?.category !== undefined && !CATEGORIES.includes(change.category)) problems.push(`changes[${i}].category must be one of ${CATEGORIES.join(', ')}`)
  })
  if (manifest.withdrawn !== undefined && typeof manifest.withdrawn !== 'boolean') problems.push('withdrawn must be true or false')
  if (manifest.withdrawnReason !== undefined) {
    if (manifest.withdrawn !== true) problems.push('withdrawnReason needs withdrawn: true')
    text(manifest.withdrawnReason, 'withdrawnReason')
    short(manifest.withdrawnReason, 'withdrawnReason')
  }
  return problems
}

/** Changes by category, in a fixed order and without empty ones. A change without a category counts as an improvement. */
const grouped = ({ changes }) => CATEGORIES
  .map(category => [category, changes.filter(change => (change.category ?? 'improved') === category)])
  .filter(([, list]) => list.length)

export function renderNotes(manifest, { commit } = {}) {
  const names = assetNames(manifest.version)
  const section = locale => {
    const copy = COPY[locale]
    const link = commit && `[\`${commit.slice(0, 8)}\`](${REPO_URL}/commit/${commit})`
    return [
      ...(manifest.withdrawn ? [copy.withdrawn, ''] : []),
      `### ${manifest.headline[locale]}`, '', manifest.summary[locale], '',
      ...grouped(manifest).flatMap(([category, list]) => [`**${copy[category]}**`, '', ...list.map(change => `- ${change[locale]}`), '']),
      `### ${copy.downloads}`, '',
      `${copy.unsigned}${link ? copy.builtFrom(link) : copy.full}`, '',
      `- **${copy.mac}**${copy.separator}\`${names.macInstaller}\`${copy.open}${copy.macHelp}${copy.close}`,
      `- **${copy.windows}**${copy.separator}\`${names.windowsInstaller}\`${copy.open}${copy.windowsHelp}${copy.close}`,
      `- **${copy.checksums}**${copy.separator}\`SHA256SUMS\``,
      `- **${copy.sources}**${copy.separator}\`${names.macSource}\`, \`${names.windowsSource}\``,
    ].join('\n')
  }
  return `## visCreative ${manifest.version}\n\n${section('en')}\n\n---\n\n${section('zh')}\n`
}

export function renderReadmeBlock(manifest, locale) {
  if (manifest.withdrawn) throw new Error(`v${manifest.version} was withdrawn; point the READMEs at another version`)
  const copy = COPY[locale]
  const names = assetNames(manifest.version)
  const files = `${REPO_URL}/releases/download/v${manifest.version}`
  return [
    BEGIN,
    `**${copy.latest}${copy.separator}[${manifest.version}](${REPO_URL}/releases/tag/v${manifest.version})**${copy.open}${manifest.date}${copy.close}`,
    '',
    `${copy.headline(manifest.headline[locale])}${manifest.summary[locale]}`,
    '',
    `[${copy.mac}](${files}/${names.macInstaller}) · [${copy.windows}](${files}/${names.windowsInstaller}) · [SHA256SUMS](${files}/SHA256SUMS)`,
    END,
  ].join('\n')
}

/** Replace the one marked block and leave every other byte alone. */
export function updateReadme(text, block) {
  const begin = text.indexOf(BEGIN)
  const end = text.indexOf(END)
  if (begin < 0 || end < begin || text.indexOf(BEGIN, begin + 1) >= 0 || text.indexOf(END, end + 1) >= 0) throw new Error(`expected one ${BEGIN} … ${END} block`)
  return text.slice(0, begin) + block + text.slice(end + END.length)
}

/** The two packages an app can update to, from the files of a release: name → size and SHA-256. */
export function updateArtifacts(version, files) {
  const names = assetNames(version)
  const artifact = (format, name) => ({ format, url: `${REPO_URL}/releases/download/v${version}/${name}`, sha256: files.get(name).sha256, size: files.get(name).size })
  return { 'darwin-arm64': artifact('dmg', names.macInstaller), 'win32-x64': artifact('nsis', names.windowsInstaller) }
}

/** The website's shape: changes keyed by category, because its page shows one list for each. `evidence` is what sync-site verified. */
export function siteEntry({ version, date, headline, summary, withdrawn, withdrawnReason, ...manifest }, evidence) {
  const changes = Object.fromEntries(grouped(manifest).map(([category, list]) => [category, list.map(({ zh, en }) => ({ zh, en }))]))
  return { version, date, ...(withdrawn ? { withdrawn } : {}), ...(withdrawnReason ? { withdrawnReason } : {}), ...evidence, headline, summary, changes }
}

export function readManifest(root, version, options) {
  const name = `v${desktopVersion(version)}.json`
  let manifest
  try { manifest = JSON.parse(readFileSync(join(root, 'docs/releases', name), 'utf8')) }
  catch (error) { throw new Error(`cannot read docs/releases/${name}: ${error.message}`) }
  const problems = manifestProblems(manifest, options)
  if (manifest?.version !== version) problems.push('version does not match the file name')
  if (problems.length) throw new Error(`docs/releases/${name} is not valid:\n${problems.map(problem => `  ${problem}`).join('\n')}`)
  return manifest
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const { values, positionals: [command, version, ...rest] } = parseArgs({
    allowPositionals: true,
    options: { 'no-pr-refs': { type: 'boolean' }, commit: { type: 'string' }, check: { type: 'boolean' } },
  })
  if (rest.length || !['validate', 'notes', 'site', 'readme'].includes(command) || !version && command !== 'validate') throw new Error('expected validate [<version>], notes <version>, site <version> or readme <version>')
  if (values.commit !== undefined && !/^[0-9a-f]{40}$/.test(values.commit)) throw new Error('--commit needs a full commit SHA')
  const read = name => readManifest(root, name, { noPrRefs: values['no-pr-refs'] })

  if (command === 'validate') {
    const versions = version ? [version] : readdirSync(join(root, 'docs/releases')).filter(name => name.endsWith('.json')).map(name => name.slice(1, -5))
    for (const name of versions) read(name)
    console.log(`Release manifests passed (${versions.join(', ')})`)
  } else if (command === 'notes') process.stdout.write(renderNotes(read(version), { commit: values.commit }))
  else if (command === 'site') console.log(JSON.stringify(siteEntry(read(version)), null, 2))
  else {
    const manifest = read(version)
    // Render both before writing either, so an error leaves them in step
    const updates = Object.entries(READMES).map(([name, locale]) => {
      const text = readFileSync(join(root, name), 'utf8')
      return { name, text, next: updateReadme(text, renderReadmeBlock(manifest, locale)) }
    }).filter(({ text, next }) => text !== next)
    if (values.check && updates.length) throw new Error(`${updates.map(({ name }) => name).join(' and ')} out of date; run node scripts/release-manifest.mjs readme ${version}`)
    for (const { name, next } of updates) writeFileSync(join(root, name), next)
    console.log(updates.length ? `Updated ${updates.map(({ name }) => name).join(' and ')}` : 'READMEs are up to date')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() }
  catch (error) {
    console.error(`release-manifest: ${error.message}`)
    process.exitCode = 1
  }
}
