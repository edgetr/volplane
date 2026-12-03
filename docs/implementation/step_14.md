# Step 14 — Security, performance, recovery and packaged reliability

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

The exact personal Mac release candidate is secure at trust boundaries, responsive under measured real use and recoverable.

## Research and sources

- [Security boundary](https://www.electronjs.org/docs/latest/tutorial/security)
- [Measure before optimize](https://www.electronjs.org/docs/latest/tutorial/performance)
- [Installed v26 packaging schema](https://www.electron.build/v26/docs/mac/)
- [Experimental Electron journeys](https://playwright.dev/docs/api/class-electron)

## Implementation and ownership

- Run independent trust-boundary/security review of IPC, OAuth, HTML, attachments, external links, selected AI context, account partitioning and redacted diagnostics. No tenant/enterprise/hosted authority is introduced.
- Measure actual startup/list/search/editor/sync/AI cancellation costs on the real mailbox; virtualize or add data worker only where measured and keep keyboard focus.
- Verify migrations/backups/storage failure, protected credentials, dependency compatibility and packaged native modules on each claimed CPU/OS.

## Product Design and UI guidance

Compare all saved references against actual Electron captures in equal states; tokens/spacing hierarchy must be coherent across every implemented route.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S14-C01 | Isolated malicious HTML/IPC/attachment/AI-context cases cannot execute privileged behavior, leak tokens or load remote trackers; real mail and AI flows still pass afterward. | security, command |
| S14-C02 | Freeze actual Mac hardware/environment and sample methodology before measurement: 10 cold launches, 100 warm navigations/searches and 100 composer edits over the same real cached set. Require P95 cold usable window ≤3 s, keyboard navigation ≤50 ms, cached reader ≤200 ms, local FTS ≤250 ms and composer edit ≤16 ms. Report actual real thread/message counts, P50/P95, sample sizes, settled aggregate physical footprint ≤500 MiB (summed RSS also reported) and idle CPU ≤5% of one core averaged 60 s after settle. Never invent 2,000 messages to fill a performance fixture; disclose bounded-cache coverage and scale limits. Provider/AI network time is separate. | desktop, command |
| S14-C03 | Migration/backup/restore on a private real-data copy and low/unavailable storage preserve acknowledged drafts/journal, with recoverable errors. | security, command |
| S14-C04 | Packaged .app launches outside the dev checkout, loads SQLite, restores Keychain-backed credentials and completes actual Gmail read/send/receive and ChatGPT plan-usage AI requests. No paid Apple membership, notarization, public release or hosting is required. | packaged, gmail_recipient, ai_completed |
| S14-C05 | Native window/theme/zoom and keyboard-focus states have comparison evidence; independent reviewer reports zero unresolved P0/P1/P2. | visual, desktop |

## Assigned personal feature closure

This cross-cutting gate has no separate feature assignment; every criterion is still mandatory.

## Review

Reviewer focus: **Review actual tested binary/source fingerprint and malicious boundaries. Build success alone does not prove native runtime or protected storage.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
