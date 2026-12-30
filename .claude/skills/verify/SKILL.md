---
name: verify
description: Prove a visCreative change works end to end. Use after changing code here, before saying it is done, or when asked to run, test, drive or screenshot the web or desktop app.
---

# Verify a change

Pick the checks for your change, run them, look at the real UI if it changed, clean up, then report. [AGENTS.md](../../../AGENTS.md) owns the rules and the definition of done; [CONTRIBUTING.md](../../../CONTRIBUTING.md) covers prerequisites and expected skips. Run everything from the repository root.

## Stay isolated

- Someone may be using a live instance (`~/.vis-dev`, often port 4173). Plain `pnpm dev:studiod`, `dev:web` and `dev:desktop` use that data, so use the live run below instead. Never stop a process you did not start.
- No real Agents, models or vendors. The live run below fakes **Codex only**: do not start a session with another Agent.
- Provider, hosting and proxy keys live in the system credential store, which every data directory shares. Do not save or delete them in the live run; the e2e suite covers those screens with fakes.

## Set up

```sh
pnpm install --frozen-lockfile
pnpm fonts:fetch    # without the fonts, caption tests skip silently
pnpm build          # repeat after every code change: e2e runs dist/
```

If `pnpm` is not on `PATH`, see [the lesson](../../../docs/lessons/tooling.md#pnpm-is-missing-from-path-in-non-interactive-shells).

## Pick the checks

First run `git add -N <new files>`: the privacy check cannot see untracked files. `git status --short` must show no `??` line for a file you mean to commit.

`pnpm verify:l0` runs the fast checks for your changes and prints the browser files to run next (`pnpm verify:l1`). Neither replaces the full gate.

| Change | While working | Before calling it done |
| --- | --- | --- |
| Docs or skills only | `pnpm check:privacy` | the same; open the links you added |
| Logic, protocol, storage, studiod | `pnpm exec vitest run <test file>` | full gate |
| Web UI | the closest e2e file, then the live run with a screenshot | full gate |
| Agent, CLI or MCP path | unit test, then `web.e2e.ts` or `work-agents.e2e.ts` | full gate |
| `apps/desktop` or `runtime/` | unit tests, `pnpm --filter @vis/desktop build` | full gate and the desktop smoke test |

One e2e file: `pnpm --filter @vis/web test:e2e e2e/right-dock.e2e.ts`

Full gate:

```sh
pnpm check
pnpm build
pnpm --filter @vis/web test:e2e    # must pass twice in a row
pnpm --filter @vis/web test:e2e
```

## Live run

[`live-run.mjs`](live-run.mjs) builds this checkout, starts the real daemon and web host on throwaway data and a free port, runs your steps in headless Chrome, and stops what it started, also after a failure or an interrupt. Write the steps outside the repository, and assert the behavior you changed, not just that the page loads:

```sh
cat > /tmp/verify-steps.mjs <<'JS'
export default async ({ page }) => {
  // Example: add a text node and check it was saved.
  await page.getByRole('button', { name: 'Text', exact: true }).click()
  await page.locator('.react-flow__node').first().waitFor()
  await page.reload()
  await page.locator('.react-flow__node').first().waitFor()
  // console.log(await page.locator('body').ariaSnapshot()) lists the names to select by.
}
JS
node .claude/skills/verify/live-run.mjs /tmp/verify-steps.mjs
```

It prints `PASS` or `FAIL` and a directory with `page.png` and the logs. Open the screenshot and look at it; delete the directory when you are done. Do not run it alongside e2e, because it rebuilds `dist/`. Two cases can leave the throwaway app running: its worker process (`live-run.mjs … --worker`) is force-killed, or your steps loop forever without awaiting. To exercise an Agent turn, choose Start creating → Codex → Create workspace and send a message; the fake echoes it back.

## Desktop smoke test

```sh
pnpm --filter @vis/desktop build
pnpm --filter @vis/desktop test:smoke
```

It uses isolated data and stops its own daemon, but opens a real window that takes focus, so ask first on a machine someone is using. *Not verified when this skill was written, for that reason; only the build was run.* Packaged builds: see `test:packaged` in the [README](../../../README.md).

The same command runs `e2e/updater-wire.e2e.ts`, which reads the updater's requests from the wire of a real Electron. It opens no window, needs `openssl` and also runs without a display: `pnpm --filter @vis/desktop test:smoke e2e/updater-wire.e2e.ts`.

## What counts as a pass

- Every command exits 0, **and** the tests you rely on ran. Suites skip themselves when the build, Chrome or fonts are missing, so a green run with skipped files proves nothing about them. Read the counts.
- For a fix, the check fails without your change and passes with it.
- If a test fails, rerun its file alone. If it then passes, report it as flaky under load, with both results. If it still fails, run that file on an unmodified, freshly built `main`: only a failure there too is pre-existing, and you report it instead of calling the gate green. Never weaken an assertion.
- Report the commands, pass, fail and skip counts, the screenshot path, and whatever you did not run and why.
