// The helper is a shell script, so these run it. The app is a real process; the system's tools are stand-ins that can lie.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Handoff, MAC_TOOLS, startMacHandoff } from './mac-handoff'
import { macStartTime } from './processes'

// Each case starts dozens of processes, beside many other test files. These only bound a hang; nothing here is decided by time.
const PATIENCE = 45_000
vi.setConfig({ testTimeout: 150_000 })

const BORN = 'Wed Dec 30 11:23:58 2026'
let root: string
let app: ChildProcess
let handoff: Handoff | undefined
const flag = (name: string) => writeFileSync(join(root, name), '')
const bundle = () => join(root, 'My App.app')
const exe = () => join(bundle(), 'Contents', 'MacOS', 'App')
/** The PID of the second copy that the image's hashing brought up; it is a real process */
const second = () => Number(readFileSync(join(root, 'second.pid'), 'utf8'))
const opened = () => { try { return readFileSync(join(root, 'opened'), 'utf8').trim() } catch { return undefined } }
function tool(name: string, body: string) {
  const path = join(root, name)
  writeFileSync(path, `#!/bin/sh\nroot='${root}'\nhelper=$(cat "$root/attempt/helper.pid")\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
const start = () => startMacHandoff({
  dir: join(root, 'attempt'), pid: app.pid!, born: BORN, bundle: bundle(), exe: exe(), dmg: join(root, 'update.dmg'), sha256: createHash('sha256').update('image').digest('hex'), armTimeoutMs: PATIENCE,
  tools: {
    ps: tool('ps', `[ -e "$root/ps-fails" ] && exit 1
[ -e "$root/ps-no-init" ] || echo "    1 Tue Dec 29 10:17:57 2026     /sbin/launchd"
[ -e "$root/ps-no-helper" ] || echo "$helper ${BORN}     /bin/sh"
[ -e "$root/ps-no-app" ] || ! kill -0 ${app.pid} 2>/dev/null || echo "${app.pid} ${BORN}     ${bundle()}/Contents/MacOS/App"
[ -e "$root/ps-reused" ] && echo "${app.pid} Wed Dec 30 12:00:00 2026     /usr/bin/other"
[ -e "$root/ps-second" ] && echo "99999 ${BORN}     ${bundle()}/Contents/MacOS/App"
[ -e "$root/second.pid" ] && [ ! -e "$root/ps-blind" ] && kill -0 "$(cat "$root/second.pid")" 2>/dev/null && echo "$(cat "$root/second.pid") ${BORN}     ${bundle()}/Contents/MacOS/App"
exit 0`),
    // Asked about one file: who has it open, and 1 when it found nobody or could not look everywhere
    lsof: tool('lsof', `[ "$4" = '${exe()}' ] || exit 1
[ -e "$root/lsof-empty" ] && exit 1
printf 'p%s\\nf9\\n' "$helper"
[ -e "$root/lsof-breaks-off" ] && exit 1
kill -0 ${app.pid} 2>/dev/null && printf 'p%s\\nftxt\\n' ${app.pid}
[ -e "$root/lsof-second" ] && printf 'p99999\\nftxt\\n'
[ -e "$root/second.pid" ] && kill -0 "$(cat "$root/second.pid")" 2>/dev/null && printf 'p%s\\nftxt\\n' "$(cat "$root/second.pid")"
exit 0`),
    caffeinate: tool('caffeinate', `[ -e "$root/wait-slow" ] && sleep 1
[ -e "$root/wait-refused" ] && exit 1
echo $$ > "$root/waiter.pid"
while kill -0 "$2" 2>/dev/null; do sleep 0.05; done`),
    // Lists the wait once it is there, as the real one does
    pmset: tool('pmset', `waiter=$(cat "$root/waiter.pid" 2>/dev/null) && kill -0 "$waiter" 2>/dev/null && echo "   pid $waiter(caffeinate): [0x1] 00:00:00 PreventUserIdleSystemSleep named: \\"caffeinate command-line tool\\""
exit 0`),
    shasum: tool('shasum', `echo hashed >> "$root/hashes"
if [ -e "$root/second-during-hash" ] && [ ! -e "$root/second.pid" ]; then sleep 60 >/dev/null 2>&1 & echo $! > "$root/second.pid"; fi
[ -e "$root/list-breaks-during-hash" ] && : > "$root/lsof-breaks-off"
node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex")+"  x")' "$3"`),
    open: tool('open', `[ -e "$root/open-fails" ] && exit 1
echo "$1" >> "$root/opened"`),
  },
})
const quit = () => new Promise<void>(resolve => { app.once('exit', () => resolve()); app.kill('SIGKILL') })
const result = async () => { await expect.poll(() => handoff!.result(), { timeout: PATIENCE }).toBeDefined(); return handoff!.result() }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vis-handoff-'))
  mkdirSync(join(root, 'attempt'))
  mkdirSync(join(bundle(), 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(exe(), 'the app')
  writeFileSync(join(root, 'update.dmg'), 'image')
  app = spawn('sleep', ['60'], { stdio: 'ignore' })
  handoff = undefined
})
afterEach(async () => {
  await handoff?.cancel()
  app.kill('SIGKILL')
  try { process.kill(second(), 'SIGKILL') } catch { /* There was none, or it has ended */ }
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('macOS handoff', () => {
  it('opens the image once, only after the app has exited and was allowed to', async () => {
    handoff = await start()
    handoff.authorize()
    await new Promise(resolve => setTimeout(resolve, 400))
    expect([handoff.result(), opened()]).toEqual([undefined, undefined])
    await quit()
    expect(await result()).toBe('handed_to_author')
    expect(opened()).toBe(join(root, 'update.dmg'))
  })

  // P1.5: each of these lists would have passed for an exit
  it.each([
    ['a list with the helper but without the app', ['ps-no-app']],
    ['a list without the helper', ['ps-no-helper']],
    ['a list without the first process', ['ps-no-init']],
    ['a failed list', ['ps-fails']],
    ['an empty second list', ['lsof-empty']],
    ['a second list that broke off after the helper', ['lsof-breaks-off']],
  ])('does not even arm on %s', async (_name, flags) => {
    flags.forEach(flag)
    await expect(start()).rejects.toThrow('not_observed')
    expect(existsSync(join(root, 'attempt', 'armed'))).toBe(false)
  })

  // On a busy machine the refusal comes long after the start, and so does the wait itself
  it.each([['at once', ['wait-refused']], ['late', ['wait-refused', 'wait-slow']]])('does not arm when the wait on the app cannot be registered, which shows %s', async (_name, flags) => {
    flags.forEach(flag)
    await expect(start()).rejects.toThrow('wait_failed')
    expect(existsSync(join(root, 'attempt', 'armed'))).toBe(false)
  })

  it('is not armed before a slow wait is registered', async () => {
    flag('wait-slow')
    handoff = await start()
    expect(() => process.kill(Number(readFileSync(join(root, 'waiter.pid'), 'utf8')), 0)).not.toThrow()
    handoff.authorize()
    await quit()
    expect(await result()).toBe('handed_to_author')
  })

  it('does not arm when the app ends before the wait is registered', async () => {
    flag('wait-slow')
    const starting = start()
    starting.catch(() => {})
    await expect.poll(() => existsSync(join(root, 'attempt', 'helper.pid')), { timeout: PATIENCE }).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 500))
    await quit()
    await expect(starting).rejects.toThrow(/wait_failed|not_observed/)
  })

  it('opens nothing when the wait dies while the app runs, whatever the list says', async () => {
    handoff = await start()
    handoff.authorize()
    flag('ps-no-app')
    process.kill(Number(readFileSync(join(root, 'waiter.pid'), 'utf8')), 'SIGKILL')
    expect(await result()).toBe('wait_failed')
    expect(opened()).toBeUndefined()
  })

  it.each(['ps', 'lsof'])('waits for a live second copy that only %s shows', async sees => {
    flag(`${sees}-second`)
    handoff = await start()
    handoff.authorize()
    await quit()
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect([handoff.result(), opened()]).toEqual([undefined, undefined])
    rmSync(join(root, `${sees}-second`))
    expect(await result()).toBe('handed_to_author')
  })

  it.each([['ps-no-helper', 'not_observed'], ['lsof-empty', 'not_observed'], ['lsof-breaks-off', 'not_observed']])('opens nothing when a list turns partial after the exit (%s)', async (name, expected) => {
    handoff = await start()
    handoff.authorize()
    flag(name)
    await quit()
    expect(await result()).toBe(expected)
    expect(opened()).toBeUndefined()
  })

  // P1.5: hashing 280 MB takes long enough to open the app again
  it.each([['both lists show', []], ['only lsof shows', ['ps-blind']]])('waits for a real second copy that starts while the image is hashed and that %s, and hashes again', async (_name, flags) => {
    flags.forEach(flag)
    flag('second-during-hash')
    handoff = await start()
    handoff.authorize()
    await quit()
    await expect.poll(() => existsSync(join(root, 'second.pid')), { timeout: PATIENCE }).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect([handoff.result(), opened()]).toEqual([undefined, undefined])
    process.kill(second(), 'SIGKILL')
    expect(await result()).toBe('handed_to_author')
    expect(readFileSync(join(root, 'hashes'), 'utf8').trim().split('\n')).toHaveLength(2)
  })

  it('opens nothing when a list breaks off while the image is hashed', async () => {
    flag('list-breaks-during-hash')
    handoff = await start()
    handoff.authorize()
    await quit()
    expect(await result()).toBe('not_observed')
    expect(opened()).toBeUndefined()
  })

  it('opens nothing once the permission was taken back, although the helper lives on', async () => {
    handoff = await start()
    handoff.authorize()
    handoff.revoke()
    await quit()
    expect(await result()).toBe('not_authorized')
    expect(opened()).toBeUndefined()
  })

  it('does not call a permission taken back that it may not look up', async () => {
    handoff = await start()
    handoff.authorize()
    chmodSync(join(root, 'attempt'), 0o000)
    try { expect(() => handoff!.revoke()).toThrow('could not be taken back') } finally { chmodSync(join(root, 'attempt'), 0o700) }
    handoff.revoke()
    handoff.revoke()
    expect(existsSync(join(root, 'attempt', 'step'))).toBe(false)
  })

  it('is not held up by another process that got the same PID', async () => {
    handoff = await start()
    handoff.authorize()
    flag('ps-reused')
    await quit()
    expect(await result()).toBe('handed_to_author')
  })

  it('opens nothing without permission', async () => {
    handoff = await start()
    await quit()
    expect(await result()).toBe('not_authorized')
    expect(opened()).toBeUndefined()
  })

  it('opens nothing when the image changed after permission was given', async () => {
    handoff = await start()
    handoff.authorize()
    writeFileSync(join(root, 'update.dmg'), 'imagE')
    await quit()
    expect(await result()).toBe('payload_changed')
    expect(opened()).toBeUndefined()
  })

  it('says when the image could not be opened', async () => {
    flag('open-fails')
    handoff = await start()
    handoff.authorize()
    await quit()
    expect(await result()).toBe('dmg_not_opened')
  })

  it('leaves neither the helper nor its wait behind when cancelled', async () => {
    handoff = await start()
    const alive = (file: string) => { try { process.kill(Number(readFileSync(file, 'utf8')), 0); return true } catch { return false } }
    const pids = [join(root, 'attempt', 'helper.pid'), join(root, 'waiter.pid')]
    expect(pids.map(alive)).toEqual([true, true])
    await handoff.cancel()
    await expect.poll(() => pids.map(alive), { timeout: PATIENCE }).toEqual([false, false])
    await quit()
    expect([handoff.result(), opened()]).toEqual([undefined, undefined])
  })

  it('refuses an identity that could change the pattern it is looked up with', async () => {
    await expect(startMacHandoff({ dir: join(root, 'attempt'), pid: app.pid!, born: '.*', bundle: bundle(), exe: exe(), dmg: 'x', sha256: 'x' })).rejects.toThrow('identified')
  })

  it.runIf(process.platform === 'darwin')('sees a second copy with the real tools of the system', async () => {
    app.kill('SIGKILL')
    // A re-signed copy of /bin/sleep crashed on macOS 15. Build the executable in place and let it expire if the test runner dies.
    root = realpathSync(root)
    execFileSync('/usr/bin/cc', ['-x', 'c', '-', '-o', exe()], {
      input: '#include <unistd.h>\nint main(void) { sleep(180); return 0; }\n',
    })
    const copy = () => spawn(exe(), { stdio: 'ignore' })
    app = copy()
    const other = copy()
    try {
      const born = await macStartTime(app.pid!)
      // Otherwise the helper would rightly refuse, and the reason would not show
      for (const { exitCode, signalCode } of [app, other]) expect([exitCode, signalCode]).toEqual([null, null])
      handoff = await startMacHandoff({ dir: join(root, 'attempt'), pid: app.pid!, born, bundle: bundle(), exe: exe(), dmg: join(root, 'update.dmg'), sha256: createHash('sha256').update('image').digest('hex'), armTimeoutMs: PATIENCE,
        tools: { ...MAC_TOOLS, open: tool('open', `echo "$1" >> "$root/opened"`) } })
      handoff.authorize()
      await quit()
      await new Promise(resolve => setTimeout(resolve, 2000))
      const pid = String(other.pid)
      expect(execFileSync(MAC_TOOLS.ps, ['-ww', '-p', pid, '-o', 'comm='], { encoding: 'utf8' }).trim()).toBe(exe())
      const files = execFileSync(MAC_TOOLS.lsof, ['-nPw', '-a', '-p', pid, '-Fpf', '--', exe()], { encoding: 'utf8' })
      expect(files.split('\n')).toEqual(expect.arrayContaining([`p${pid}`, 'ftxt']))
      expect([handoff.result(), opened()]).toEqual([undefined, undefined])
      other.kill('SIGKILL')
      await expect.poll(() => handoff!.result(), { timeout: PATIENCE }).toBe('handed_to_author')
      expect(opened()).toBe(join(root, 'update.dmg'))
    } finally { other.kill('SIGKILL') }
  })
})
