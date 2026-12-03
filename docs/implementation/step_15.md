# Step 15 — Personal daily-use soak, regression and private handoff

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

The final packaged personal Gmail + AI app passes all current personal requirements, real daily-use regression and a two-hour soak, with reproducible private handoff.

## Research and sources

- [Native journey automation](https://playwright.dev/docs/api/class-electron)
- [Provider reconciliation](https://developers.google.com/workspace/gmail/api/guides/sync)
- [AI completion](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [Final trust review](https://www.electronjs.org/docs/latest/tutorial/security)

## Implementation and ownership

- Run at least two actual hours across repeated launch/quit, offline/reconnect, sleep/resume, incoming replies, draft editing, local reminders/send-later and user-triggered AI on the same final packaged build. Record crashes, duplicate sends, lost edits, stale data/notifications, resource growth and cleanup.
- Replay every retained step and all active personal feature rows on the final build. A valid historical receipt does not prove current correctness. Deferred competitor capabilities are not missing acceptance requirements and must not become app toggles or background work.
- Fresh independent review covers final functionality, security/privacy and every implemented native screen/state against existing Superhuman references. Supply local artifact hashes, operating/recovery instructions and honest runtime/plan limitations; keep the repository private.

## Product Design and UI guidance

Compare every implemented personal route/state against its existing saved Superhuman source, preserving original Volplane branding. Calendar, collaboration, enterprise and companion source captures remain optional research, not implementation obligations.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S15-C01 | Steps 01–14 have valid independent passing receipts; every active personal feature row and predecessor functional family has current final-build replay evidence. Deferred/removed capabilities are excluded by the owner scope revision, never marked implemented. | command, gmail_read |
| S15-C02 | Full packaged real Gmail compose/reply/reply-all/forward/send/receive/draft/sync/search/offline/undo/reminder/local scheduled-send and user-triggered ChatGPT requests meet earlier expectations, including recipient receipts, terminal inference completion and zero duplicate uncertain retries. | packaged, gmail_sender, gmail_recipient, ai_completed, timer |
| S15-C03 | Final native UI audit preserves Superhuman-inspired hierarchy/density/keyboard behavior and original Volplane branding across all implemented screens/states; keyboard/themes/zoom have zero unresolved P0/P1/P2. | visual, desktop |
| S15-C04 | Final security/privacy/recovery review finds no acknowledged draft loss, privilege/token/mail leak, unbounded queue/resource growth or unresolved P0/P1/P2. Original provider test state is restored and retained test artifacts are documented. No paid fallback or external service/enterprise dependency is enabled. | security, command |
| S15-C05 | An actual elapsed two-hour soak has a correlated native timeline on the exact candidate. Private handoff includes source/binary hashes, UTC times, environment, evidence index and operating/recovery instructions, Google Testing reconnect and local-scheduler/ChatGPT limits. No public release or claim of full Superhuman parity. | packaged, soak, desktop |

## Assigned personal feature closure

This final gate replays **every active personal feature row** in [FEATURE_MATRIX.md](FEATURE_MATRIX.md). Include all active feature IDs in the final result.

## Review

Reviewer focus: **Replay all current personal gates/features on the final tested build. Reject false delivery/completion claims, skipped personal requirements and scope expansion into deferred capabilities.**

External gate: Actual mail and eligible existing ChatGPT grants, native runtime and complete personal evidence are required. No enterprise account, CRM, hosted service, paid subscription or extra platform device is a dependency.
