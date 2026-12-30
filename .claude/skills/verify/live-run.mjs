// Builds this checkout, serves it on throwaway data and a free port, runs your steps in headless Chrome, then
// stops what it started. One process owns the whole run, so there is no state to restore if a shell is lost.
//   node .claude/skills/verify/live-run.mjs <steps.mjs>
import { fork, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { chromePath } from '../../../apps/web/e2e/platform.ts'
import { studiodChildEnv } from '../../../runtime/studiod-env.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const windows = process.platform === 'win32'
const { chromium } = createRequire(join(root, 'apps/web/package.json'))('playwright-core')
const stepsPath = process.argv[2] && resolve(process.argv[2])
if (!stepsPath || !existsSync(stepsPath)) {
  console.error('Usage: node .claude/skills/verify/live-run.mjs <steps.mjs>')
  process.exit(2)
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
// The run happens in a detached worker that notices when this process is gone, so even `kill -9` on the shell cleans up.
if (process.argv[3] !== '--worker') {
  const worker = fork(fileURLToPath(import.meta.url), [stepsPath, '--worker'], { detached: true, windowsHide: true })
  for (const signal of signals) process.on(signal, () => worker.kill('SIGTERM'))
  process.exit(await new Promise(done => worker.once('exit', code => done(code ?? 1))))
}

const temp = realpathSync(windows ? tmpdir() : '/tmp')
const out = mkdtempSync(join(temp, 'vis-verify-out-'))
const dir = mkdtempSync(join(temp, 'vis-verify-run-'))
const data = join(dir, 'data')
const projects = join(dir, 'projects')
const children = []
let passed = false
let stopping = false

// Every failure, child exit or interrupt goes through fail(): the first is kept until the verdict after cleanup, and
// ends the wait in progress, since every wait below races against it.
let failure
let abort
const aborted = new Promise((_, reject) => { abort = reject })
aborted.catch(() => {})
const fail = reason => abort(failure ??= reason instanceof Error ? reason : new Error(`Failed with ${inspect(reason)}`))
const during = work => Promise.race([work, aborted])
for (const signal of signals) process.on(signal, () => fail(new Error('Interrupted')))
process.on('disconnect', () => fail(new Error('The calling process is gone')))
process.on('uncaughtException', fail)
const deadline = setTimeout(() => fail(new Error('The run took longer than 10 minutes')), 600_000)
// Steps that call process.exit() skip the cleanup below, so never let that pass or leave a child behind.
process.on('exit', () => {
  for (const child of children) signalChild(child, 'SIGKILL')
  if (passed) return
  if (!stopping) console.error('FAIL The steps ended the process')
  process.exitCode = 1
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* a child is still letting go of it */ }
})

// Inherited VIS_* settings could point at another instance; only tool locations are kept.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^VIS_/i.test(key) || /^VIS_(CHROME|FFMPEG|FFPROBE)_PATH$/i.test(key)))

function start(name, command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.group = Boolean(options.detached)
  child.output = ''
  const read = chunk => {
    child.output += chunk
    writeFileSync(join(out, `${name}.log`), child.output.replace(/#t=\S+/g, '#t=<token>'))
  }
  child.stdout.setEncoding('utf8').on('data', read)
  child.stderr.setEncoding('utf8').on('data', read)
  child.ended = new Promise(done => {
    child.once('error', error => { fail(new Error(`${name} did not start: ${error.message}`)); done() })
    child.once('exit', code => { child.exited = true; done(code) })
  })
  children.push(child)
  return child
}

/** Signals only a child this process still holds, so a reused PID can never be hit. */
function signalChild(child, signal) {
  if (!child.pid || child.exited) return
  try { child.group ? process.kill(-child.pid, signal) : child.kill(signal) } catch { /* it has just exited */ }
}

async function stop(child) {
  signalChild(child, 'SIGTERM')
  const force = setTimeout(() => signalChild(child, 'SIGKILL'), 15_000)
  await child.ended
  clearTimeout(force)
}

/** Starts a server and waits for its ready line. It must keep running until the end. */
async function serve(name, script, extra, ready) {
  const child = start(name, process.execPath, [join(root, script)], { env: { ...env, ...extra } })
  void child.ended.then(code => { if (!stopping || code) fail(new Error(`${name} exited unexpectedly (${code}); see ${name}.log`)) })
  const limit = Date.now() + 30_000
  for (;;) {
    const match = child.output.match(ready)
    if (match) return { match, output: child.output }
    if (Date.now() > limit) throw new Error(`${name} was not ready in 30 s; see ${name}.log`)
    await during(new Promise(done => setTimeout(done, 100)))
  }
}

let launch
let page
try {
  const steps = (await during(import(pathToFileURL(stepsPath).href))).default
  if (typeof steps !== 'function') throw new Error('The steps file must export a default async function')

  console.log('Building')
  // Its own process group, so an interrupt also stops the build's children.
  const build = start('build', 'pnpm', ['build'], { detached: !windows, shell: windows })
  if (await during(build.ended) !== 0) throw new Error('Build failed; see build.log')

  mkdirSync(data)
  mkdirSync(projects)
  // Steps start in an ordinary project. Without this file it would be a first run, which opens the sample (RFC 0064)
  writeFileSync(join(data, 'app.db'), '')
  await serve('studiod', 'services/studiod/dist/studiod.mjs', {
    ...studiodChildEnv(env), VIS_DATA_DIR: data, VIS_PROJECTS_DIR: projects, VIS_CLI_BIN_DIR: join(root, 'apps/cli/dist'),
    VIS_CODEX_PATH: join(root, 'apps/web/e2e/fake-codex.mjs'),
  }, /\[studiod\] Started /)
  const web = await serve('web', 'apps/web/dist/vis-web.mjs', { VIS_DATA_DIR: data, VIS_WEB_PORT: '0' }, /Open in browser: (http:\S+)\s/)
  if (!web.output.includes(`Data directory ${data}\n`)) throw new Error('The web host is not using this run\'s data directory')
  const url = web.match[1]
  const { origin } = new URL(url)

  // Playwright's own signal handlers would exit before the cleanup below.
  launch = chromium.launch({ executablePath: chromePath(), headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  const browser = await during(launch)
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  // Pages can only reach the app started here. Sockets opened inside a Web Worker are not covered; the app has none.
  await context.route(target => /^https?:$/.test(target.protocol) && target.origin !== origin, route => route.abort())
  await context.routeWebSocket(target => target.origin !== origin.replace('http', 'ws'), socket => socket.close())
  context.on('weberror', error => fail(error.error()))
  page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await during(page.goto(url))
  await during(page.locator('.react-flow__pane').waitFor())
  console.log('Running your steps')
  await during(steps({ page, out }))
} catch (error) {
  fail(error)
}

clearTimeout(deadline)
try {
  // On a failure this shows the state the steps stopped at.
  await page?.screenshot({ path: join(out, 'page.png'), timeout: 5_000 }).catch(fail)
  // Also covers an interrupt while Chrome was still starting.
  await (await launch)?.close()
} catch (error) {
  fail(error)
}
stopping = true
for (const child of children.reverse()) await stop(child)
try {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
} catch (error) {
  fail(error)
}
if (failure) console.error(`FAIL ${failure.stack ?? failure}`)
else passed = true
console.log(`${passed ? 'PASS' : 'Screenshot and logs:'} ${out}`)
process.exit(passed ? 0 : 1)
