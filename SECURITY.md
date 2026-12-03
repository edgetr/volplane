# Security

Volplane holds people's mail and the keys to their Gmail accounts, so security reports are taken seriously.

## Reporting

Report a vulnerability privately through [GitHub's private vulnerability reporting](https://github.com/edgetr/volplane/security/advisories/new), or by mail to founder@edgetr.tech. Don't open a public issue or PR, and don't share details publicly until a fixed version has shipped. Include the version, the platform (macOS or Windows), the steps, and what an attacker gains. Never send real mail content, tokens or keys; a made-up message that shows the problem is enough.

Only the latest release gets fixes.

## The model in one paragraph

Volplane runs on the user's own computer with no Volplane server. Mail is fetched from Gmail and cached in a local SQLite database. Credentials (Google tokens, AI keys, a ChatGPT sign-in) are encrypted by the macOS Keychain or Windows DPAPI and never reach a window. Incoming mail is untrusted: its HTML is sanitized and rendered in an isolated view that runs no script, and remote images load through the main process without cookies or referrer. Windows talk to the main process only through a narrow, validated bridge. AI never sends, deletes or changes anything without the user's click on a card that shows exactly what will happen.

## What counts

A real finding crosses one of these lines:

- A message, or anything else from outside, runs script, reads other mail, reaches the bridge, or leaks data from the reader view (tracking that should be blocked counts).
- Mail, tokens or keys reach somewhere they shouldn't: another account, logs, a third party, or a window that shouldn't hold them.
- Mail is sent, changed or deleted without the user's action, or a send happens twice.
- Text inside a message makes the AI take an action the user didn't approve.
- An update installs something that isn't an official release.
- A saved attachment skips the macOS quarantine flag or the Windows Mark of the Web.

## Not vulnerabilities

- **Malware already running as the user.** It can read what the user can. One known limit: until releases carry a Developer ID signature, a modified copy of the app on macOS can load its own code. That needs code on the machine already.
- **The Google client inside an official build.** A desktop app's OAuth client can always be read out of it; Google treats it as not confidential. The repository contains none.
- **An API key the user pasted.** It is the user's key on the user's computer; anyone with their login session can use it.
- **Anything that needs a self-built or modified copy** that the user chose to run.

## Where enforcement lives

Read these before auditing: [src/main/auth/AGENTS.md](src/main/auth/AGENTS.md) for credentials, [docs/agents/mail-invariants.md](docs/agents/mail-invariants.md) for mail, HTML, links and files, [docs/agents/architecture.md](docs/agents/architecture.md) for windows and IPC, [docs/agents/message-rendering.md](docs/agents/message-rendering.md) for the reader, and [docs/agents/ai-tools.md](docs/agents/ai-tools.md) for AI approval.
