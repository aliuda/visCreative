# Security policy

## Reporting a vulnerability

Report vulnerabilities through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/aliuda/visCreative/security/advisories/new)). Do not open a public issue, discussion or pull request for a security problem.

Include the version or commit, the platform, the steps to reproduce and what an attacker gains. **Never include a real provider API key, Agent login file or token**, even a revoked one; describe the value's shape instead, or use a key you created for the report and have already deleted.

You will get an acknowledgement as soon as the maintainer can, and the fix and advisory are coordinated with you before anything is disclosed. visCreative is maintained by one person, so there is no fixed response time.

## Scope

In scope, in particular:

- **Credential handling**: a provider key reaching a database, config file, log, event, error message or any Agent-visible output; reading credential-store entries the app should not read.
- **Agent isolation**: an Agent escaping the macOS sandbox, or reading provider keys, studiod tokens or database files it should not reach.
- **Gateway permissions**: an Agent or session performing an action its caller or work-item relationship does not allow, or, without the author's action, changing their writing or drawings, deleting or emptying their media nodes, or, for a storyboard shot they set, changing the linked node or which picture the storyboards offer it. A new version added to a media node is allowed, because earlier versions stay.
- **Cost limits**: bypassing daily limits, or making generation jobs repeat despite `requestId` idempotency.
- **The web UI**: executing Agent-produced HTML or script, or a local web page reaching studiod without its token.

Out of scope: problems that need an already-compromised user account or machine, and the known limitation that Windows has no Agent isolation (RFC 0022; the UI discloses it before a key is configured).

## Hand over

While a session is handed over ([RFC 0062](docs/rfc/0062-hand-over.md)), its Agents can run commands, access files across the computer, use the network and, on macOS, access the login Keychain with its saved sign-ins and passwords. The author chooses this for one task. What an Agent then reads, changes, deletes or sends is not a vulnerability by itself.

- **The limit on generation covers generation through the app only.** It guards against mistakes. An Agent can read the provider keys, on macOS as on Windows, and generate with them directly, unlimited and uncounted.
- **On macOS the sandbox blocks direct access to the app's token, settings, databases and backups.** Stored media is read-only, trusted Antigravity files stay protected, and commands such as `sudo` and `ps` cannot run inside the sandbox. An Agent can still start a program outside it. Windows has no such sandbox.

Ending a hand-over blocks new app calls immediately. An independently launched program can keep running with its original access. On Windows a tool can also survive if its Agent exits before the app stops the process tree.

Report any hand-over started, extended or taken past its limits through the app without the author’s permission. Also report ordinary Ask or Auto sessions that acquire hand-over privileges, or new paid submissions through the app from ended hand-over sessions before the author writes to them again. Previously sent jobs may finish.

## Supported versions

Fixes land on `main` and in the next release. Older snapshots are not patched.
