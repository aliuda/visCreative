# visCreative contributor guide

For AI agents (Codex, Claude Code, …) and humans working in this repository. Design decisions live in `docs/rfc/`; if this file and an RFC disagree, the RFC wins — fix whichever is wrong in the same commit.

Before a product or UI choice, read [docs/PRODUCT.md](docs/PRODUCT.md) (who it is for, what wins when goals conflict) and [docs/DESIGN.md](docs/DESIGN.md) (interaction and visual principles).

## What this is

A multi-agent creative space: one shared canvas per project, several agent sessions (Codex, Claude, DeepSeek Harness/dsh, Antigravity, MiniMax Code, CodeBuddy) that read and write the canvas and submit generation jobs through formal interfaces. Work is organized as work items, dispatched from root workspaces, with a board and an inbox.

## Product principle

**Mechanism belongs to the product, proposals to the Agent, decisions to the author.** visCreative provides the foundations of creation and leaves taste to the person making the work. Check every RFC against this:

- The product never encodes what good looks like. Limits, safety and cost rules are mechanism; style, pacing, structure and tone are not.
- Agents bring craft and options. On open creative choices they offer distinct directions with reasons instead of one best answer, and they follow the author's direction.
- Default paths stay optional. A workflow or a vocabulary such as the shot table must not become the only way to make something.
- The author's work is protected, and choosing stays easy: writing and drawing change only through the author's own action. An Agent may add a version over media the author chose, but may not delete or empty the author's media nodes, interrupt their work on one, or, for a storyboard shot the author set, change the linked node or the picture storyboards offer it ([RFC 0061](docs/rfc/0061-author-media.md)). Enforce that in the gateway and the write transaction.
- Do not infer an author's taste behind their back. Anything remembered about it is written by them and editable by them.
- The author defines what good means and packages it their own way: skills today, plugins and workflows later. These are the extension points for taste, so they outrank built-in creative defaults, though never safety or cost rules. We ship the seams, not the taste.

## Layout

pnpm monorepo, Node 24+, TypeScript, zod 4, drizzle + better-sqlite3, React 19 + @xyflow/react 12.

| Path | Contents |
|---|---|
| `packages/protocol` | **The single contract**: zod schemas for RPC methods, events, error codes and views. `methods.ts` registers each method's callers (`ui` / `agent`) |
| `packages/domain`, `storage` | Domain ports; SQLite schema and drizzle migrations (one `space.db` per project, one global `app.db`, plus series databases and the disposable `telemetry.db`) |
| `packages/canvas/{core,layout,ui}` | Canvas service, shared layout logic and canvas UI |
| `packages/{timeline,previz,writing}/ui`, `packages/{scene,library}/{core,ui}` | Timeline, shot previz and writing editors; interactive scenes; asset library and settings |
| `packages/ui-kit` | Shared UI components and i18n helpers |
| `packages/workbench/{core,ui}` | Sessions, turns, message queue, approvals, shared ACP runtime; session and work-item UI |
| `packages/workbench/{codex,deepseek,claude,agy,minimax,codebuddy}` | Agent adapters; Codex, DeepSeek and Claude keep developer instructions in `prompt.ts` |
| `packages/generation`, `assets`, `hosting` | Generation jobs and providers (mock, render and vendors under `src/providers`); assets; server-only package builds and timeline exports for hosted projects |
| `services/studiod` | Background daemon: gateway (`gateway.ts`), work-item service and project execution slots |
| `apps/web` | Local web UI (`src/client`) and browser e2e (`e2e/`) |
| `apps/cli`, `desktop`, `devcli` | `vis` command and MCP server agents use; desktop app; development client |

Layering is enforced by `scripts/check-boundaries.mjs`: UI packages talk to the backend only through `protocol` and never depend on a backend core package (`scene-core` and `canvas-layout` are shared pure logic).

## Commands

```bash
pnpm install
pnpm verify:l0                           # fast gate for the current changes, also run by pre-push; prints the L1 command to run before review
pnpm check                               # agent-literal, boundary, i18n, English and privacy checks + typecheck + all unit tests
pnpm build                               # required before e2e
pnpm --filter @vis/web test:e2e          # browser e2e: real studiod + fake Codex, no models or paid services
pnpm --filter @vis/web perf              # timeline, canvas media, Library dock, memory, works and writing measurements; not part of check or e2e
pnpm --filter @vis/storage db:generate   # after schema changes; never hand-write migrations
pnpm dev:studiod                         # run locally; stays in the foreground; data lives in ~/.vis-dev
pnpm dev:web                             # run in a second terminal
```

To prove a change works, follow the `verify` skill in [`.claude/skills/verify/SKILL.md`](.claude/skills/verify/SKILL.md). Every agent uses this one copy: it covers which checks to pick, an isolated live run with screenshots, and cleanup.

Run `pnpm verify:l1` before review and `pnpm verify:l2` before a public snapshot ([RFC 0042 §7](docs/rfc/0042-open-source-practices.md#7-local-gates-and-hosted-runner-capacity-2026-12-27)).

**Definition of done**: `pnpm check` passes, and after `pnpm build` the full e2e suite passes **twice in a row**. Under heavy machine load e2e can hit timing failures; rerun the case alone to confirm. Never weaken an assertion to get green — if it is genuinely a timing issue, wait for the condition (`expect.poll`) and keep the assertion's intent.

## Code style

- No semicolons, single quotes. Comments explain *why*, not what; match the comment density of the file you are editing.
- Code is written in English: comments, test names, log lines and the fallback message of errors (`VisError.of(..., message)`, `new Error(...)`, zod messages). `pnpm check:english` (part of `pnpm check`) rejects Han characters there. Exceptions: UI copy dictionaries (`messages.ts`, the Chinese side of `error-messages.ts`), Agent-facing text (`prompt.ts`, overlays, capability `summary` / `description` in `protocol/methods.ts`, bilingual search terms in `protocol/mcp-search-terms.ts`), and test data that is user content (a node body like `'第一镜：清晨'` is data, not prose).
- New RFCs under `docs/rfc/` are written in English (from RFC 0025 on); earlier RFCs stay in Chinese and are not translated wholesale — notes added to them may be English. The README roadmap summarizes each RFC in English.
- UI copy never lives inline: put it in the package's `messages.ts` (`defineMessages` from `@vis/ui-kit`) in both Chinese and English, and format numbers and dates with `useFormat()`. `pnpm check:i18n` rejects hard-coded Chinese in UI code (RFC 0018).
- No new dependencies, icon libraries or CSS frameworks without discussion. Icons are inline SVG; colors come from theme variables in `app.css`.
- Change the contract in `packages/protocol` first, then implementations. Contract tests live in `protocol.test.ts` / `capabilities.test.ts`.
- e2e selectors use `aria-label` or visible text, not `data-testid`.
- Every animation respects `prefers-reduced-motion`.

## Hard rules

**Security (non-negotiable)**
- Provider API keys and media hosting secrets live only in the system credential store: macOS Keychain or Windows Credential Manager. On macOS, write through stdin to `security -i`, read with `security find-generic-password -s vis-creative.provider -a <providerId> -w`. Hosting uses service `vis-creative.hosting` and account `tos` with the same commands. On Windows, use WinRT `PasswordVault` through `powershell.exe -NoProfile -NonInteractive -Command -`, with both script and secret through stdin, resource `vis-creative.provider` / `vis-creative.hosting`, userName = providerId / `tos`; discard the error stream. A key must never reach a database, config file, log, event, error message, or any agent-visible output.
- Outbound proxy credentials (RFC 0056) use service/resource `vis-creative.proxy` with accounts `<namespace>:<scope>`, where the namespace is derived from the data directory and the scope is `global`, `hosting` or `provider:<providerId>`; `proxy.json` holds origins only.
- Never read or print the real `vis-creative.provider`, `vis-creative.hosting` or `vis-creative.proxy` credential entries. Tests use only memory stores or the fake `vis-creative.provider.test` / `vis-creative.hosting.test` / `vis-creative.proxy.test` entries and delete them in `finally`.
- Never open credential files under `~/.dsh` or `~/.codex`. The app only launches dsh; it does not read or store `DEEPSEEK_API_KEY`, and must never ask users to paste it.
- In ordinary macOS sessions, the sandbox prevents agents from reading provider keys, studiod tokens or database files. A hand-over (RFC 0062) is the author's exception for one task: the login Keychain is open, provider keys included, while the token, settings and databases stay out of direct reach. Ordinary sessions must never get any of that reach, also right after one ends. Windows has no equivalent isolation in RFC 0022: agents run as the current user and can technically access these resources; the UI must disclose this before key configuration. Gateway permissions, environment filtering and approval rules remain in force. The web UI never executes agent-produced HTML (Markdown goes through react-markdown with raw HTML disabled).
- The macOS Keychain exception for ordinary sessions (RFC 0041): in the Antigravity sign-in mode, the Google-signed `agy` CLI (team `EQHXZ8M8AV` and signing identifier `cli`), started by `sandbox-exec` from the exact canonical path and file (device, inode, size, modification time) that was verified and is checked again just before the launch, may start `/usr/bin/security` to read its own sign-in. That tool can read every item it created, our provider keys included, so the exception is only as strong as the locks around it: nothing else may start the tool or that binary, the binary lies outside everything a sandbox in studiod may write (refused before verification), inside its sandbox only that binary writes its runtime directory, nothing writes its MCP, hook or plugin configuration (runtime `config/`, `plugins/`, hook and MCP files, matched the way APFS folds names), nothing in its sandbox reads any `.agent*` name because other sessions can write the workspace, every macOS `agy` launch and every ACP model probe runs under Seatbelt, and launches with these locks use their own runtime directory (`agents/agy-keychain`), which Seatbelt keeps every sandboxed launch without them from writing. Processes outside Seatbelt, such as the author's own programs or an Agent in its read-only fallback, are not bound by these locks. Hand-over grants broader Keychain access, but the verified Antigravity launch still enforces the executable, configuration, runtime and hidden-name restrictions. Other handed-over Agents cannot write the trusted program or the dedicated runtime. Never add another client, unlock a path, or accept a wrapper script without a new probe. Any `agy` feature that starts a program named in some other agent-writable file is a security bug; re-probe the configuration roots when upgrading `agy`.
- Permissions are enforced in the gateway by caller and work-item relationships, never by prompt wording.

**Cost**
- Expensive things never repeat by accident: generation jobs are idempotent by `requestId`. Cancelling is not a refund — report `providerCancelled` honestly.
- A hand-over's count is read from its jobs inside the transaction that creates the next one, and the runner reads its state again before every send. It limits generation through the app only: never call it a hard limit.
- Tests and development never call a real vendor API. Any end-to-end run with real generation or real agents needs the maintainer's explicit approval, an isolated data directory, and tightened daily limits in `providers.json`.

**Telemetry (RFC 0063)**
- Off until the author agrees; consent is written by `ui` callers only. An event may hold only values listed in `packages/protocol/src/telemetry.ts`: never free text, a path, a name, a URL or a local ID. A new event or a wider purpose needs the RFC, both READMEs and, for a purpose, a new `TELEMETRY_NOTICE_VERSION`.
- Hooks run after the product's own commit, return at once and never throw. The endpoint is compiled in by the packaging job; no environment variable, setting or test may supply one to a real build.

**Data**
- SQLite is the source of truth. State changes happen in transactions and emit events; clients deduplicate by `seq`.
- Content edits carry `expectedRevision` (read before write). A work item's `revision` also bumps when derived fields change, so the UI rereads and retries once for state transitions and pin/title edits.
- The starter sample (RFC 0064) is a real project that runs nothing. A new method is refused there until `SAMPLE_ADMITTED` in `packages/protocol/src/method-scopes.ts` admits it, and nothing that starts an Agent, a job or a transfer may be admitted. Read projects through `registry.list()`, which leaves the sample out; use `liveIds()` only to follow open windows.

**Public repository (RFC 0042)**
- Everything written in the repository and on GitHub is public and permanent: code, docs, comments, fixtures, file names, commit messages, issues, pull requests and review comments. Editing text later does not remove it from history.
- No internal company services, repositories, tools, hosts, people, accounts or project ids. Examples use placeholders (`<project dir>`, `me@example.com`). Machine-specific values live in local config, never in the repository.
- `pnpm check:privacy` (part of `pnpm check`) must pass; install the hooks with `git config core.hooksPath scripts/hooks`. A public value that trips a rule gets `privacy-allow: <reason>` on its line or the line before.
- A new or changed image or other binary, and a new exemption, also needs its line in `scripts/privacy-reviewed.txt`: look at it, then copy the line from `node scripts/check-privacy.mjs --list-unreviewed`. CI refuses pull requests without it.
- Development is public-first (RFC 0042 §9): branch from `main` of `aliuda/visCreative`, commit with a noreply identity and open pull requests there. Never push archive branches to it. `scripts/release-public.mjs` remains only for work still in the archive; never run it with `--push`, or change repository visibility, without the maintainer's explicit request.
- Releases go through `scripts/release-daily.mjs` (`status`, `dry-run`, `prepare`, `publish`, `sync-site`). Migrations, telemetry changes and any version but the next `preview.N` always need the maintainer's approval: never pass `--ack-risk`, run `publish` or run `sync-site --deploy` without their explicit request.

## Work items and multi-agent (RFC 0009 + 0010 in brief)

- A work item is a workspace with its own directory and sessions. Sessions have no agent role; only root work items can dispatch direct children. Agent work writes require a linked, unarchived session and work-item relationships are checked in the gateway.
- States: todo → in_progress → in_review → done, plus reject, recall and reopen. Agents must follow these arrows (illegal transitions return `invalid_transition`); the user is never blocked — `work.move` lets the board move a card to any status with no reason or confirmation. An ordinary move only changes status. It leaves turns, generation and children running. When the author moves, recalls, reopens, reparents or deletes the lead's work item, its hand-over (RFC 0062) ends in the same transaction and its turns stop; done to a child, only that child leaves. Jobs already sent still finish. Those sessions stay on hold (`sessions.held`) until the author acts on them: `pumpQueue` starts every turn and refuses them, and only the author's own methods call `releaseHold`. Recall stops Agents.
- Projects have independent optional execution limits (1–32, unlimited by default). Waiting activations run in FIFO order within each project.
- Canvas nodes and assets belong to the project. Frames are ordinary organizational nodes, never work-item ownership or permission boundaries; deleting a work item keeps all canvas nodes. Adapters auto-accept vis tool confirmations in every session, including sessions without a work item. Ask reuses matching session grants. Auto (RFC 0015) also allows eligible commands started in the session or project directory, file writes there and native web reads. Claude Bash on Windows still needs approval. During a hand-over (RFC 0062) the app answers automatically, declining requests that need author input or lack a one-time approval. Check `hand_overs` on each decision. Security and cost rules still apply.
- Reports from child work items route to the parent’s main session: the first unarchived session ordered by `createdAt` ascending (then ID). Replies and review feedback route to the child’s main session. Root work items reply directly to the user instead of calling `work.report`.
- `work.changes` uses this activation’s canvas events from the work item’s own sessions, sorted by per-node `lastSeq` descending; `changeCount` counts distinct changed nodes.
- Work messages are delivered and acknowledged per batch; an unacknowledged batch is redelivered once after a failed turn or a restart.
- UI spec: `docs/rfc/0009-ui-spec.md`, revised by `docs/rfc/0010-workspaces-without-canvas-binding.md`.

## Commits and collaboration

- Default branch is `main`; work on feature branches with English commit messages.
- Push or merge only when the maintainer asks.
- Attribution trailer: Codex uses `Co-Authored-By: Codex <noreply@openai.com>`; Claude Code uses the trailer its environment provides. Public snapshots replace these with a generic credit that names no model ([RFC 0042](docs/rfc/0042-open-source-practices.md)).
- Before touching an area, read its file in `docs/lessons/`; when you hit a non-obvious pitfall, add an entry there in the same change (symptom, cause, what to do instead, link).
- When behavior or a contract changes, update the relevant RFC and both READMEs (English and Chinese) in the same change, including the roadmap.
- Screenshots (1600×1000, deviceScaleFactor 2) and scratch reports go under `/tmp`, not into the repo (`artifacts/` is gitignored).
