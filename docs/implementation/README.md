# Volplane personal implementation plan

**16 steps, 81 acceptance criteria, 35 active feature rows.** A private keyboard-first Gmail app for macOS and Windows with useful opt-in AI, Superhuman-inspired visuals and original Volplane branding. Several Gmail accounts on one computer (Outlook, iCloud Mail and Proton Mail were added on 2026-10-19 and removed again in [1.0.0](release-1.0.0.md)). AI runs on the user's own OpenAI, Anthropic or OpenRouter key (Step 16). Volplane is open source under GPL-3.0 (2026-12-03). Owner decisions and deferred features are in [SCOPE_CHANGE](SCOPE_CHANGE.md); how a step is proved and sealed is in [PROCESS](PROCESS.md).

```sh
node --experimental-strip-types docs/implementation/tools/receipt.ts status
```

Live journeys used as evidence are scripted in `tests/live/` (each file states its arguments); they run against the packaged app and real accounts and write only to the private evidence root.

| Step | End-state area | Status (2026-10-17) |
| --- | --- | --- |
| [01](step_01.md) | Verify the existing first implementation | accepted |
| [02](step_02.md) | Reliable reading, search, attachments and sync recovery | accepted |
| [03](step_03.md) | Mailbox actions, labels, selection and reversible bulk work | accepted |
| [04](step_04.md) | Composer, durable drafts and conflict recovery | accepted |
| [05](step_05.md) | Real delivery, reply/reply-all/forward and undo send | accepted |
| [06](step_06.md) | Complete command registry and keyboard workflow | accepted |
| [07](step_07.md) | Splits, snippets, signatures and fast composition | accepted |
| [08](step_08.md) | Offline operation and durable recovery | accepted |
| [09](step_09.md) | Reminders, snooze and local send later | current build: real reply cancels conditional timers, once-only return, edit/cancel, delivery with recipient correlation, quit/offline Overdue and resume; real Sleep → Wake waits for the owner session |
| [10](step_10.md) | ChatGPT authorization, model discovery and one completed request | superseded by Step 16 (keys replace Sign in with ChatGPT); sign-in, restart restore and automatic model discovery verified live; separate mail-sharing consent added; completed inference, cancel and disconnect wait for the owner session |
| [11](step_11.md) | On-demand AI writing, thread summaries and suggested replies | implemented; spellcheck, IME and writing preferences verified on the current build; inference waits for the owner session |
| [12](step_12.md) | Grounded Ask AI over selected personal mail | implemented (scoped retrieval, citations linked only from the request's own sources); inference waits for the owner session |
| [13](step_13.md) | Personal settings, notifications and desktop conveniences | current build: notification per preview/badge setting from real mail, print of selected messages, From identity, settings persistence, light/dark captures; macOS display, signing and Google reconnect wait for the owner session |
| [14](step_14.md) | Security, performance, recovery and packaged reliability | current build: all timing thresholds and idle CPU met, footprint 449.5 MiB within the owner-chosen ≤500 MiB limit (summed RSS 1153 MiB reported), migration/backup/full-disk recovery preserved drafts and journals; signed build and packaged AI wait for the owner session |
| [15](step_15.md) | Daily-use soak, final regression and private handoff | replay drivers pass on the current build (mail, keyboard, compose, workflow, offline/timers); final-build replay, AI, soak and handoff wait for the owner session |
| [16](step_16.md) | Bring your own key: OpenAI, Anthropic and OpenRouter replace Sign in with ChatGPT | current build, owner's OpenRouter key, free router only. `tests/live/ai-byok-check.mjs` 36/36: live catalog with Featured group, search and Reload; provider, model and effort persist across restart; effort reaches a named model in OpenRouter's shape and never the free router; real summaries complete with the zero-price no-retention pin and cost 0 read back; 429/402/404/401 fail once with honest recovery, 503 and a flooding stream are re-sent to three attempts with trace rows, cancel/supersede/partial streams apply nothing; no key in trace, status or renderer; settings, picker, rejected and no-key captures. `ai-check.mjs` 29/34 (previous build of the same day): summary with citations and a real reply marking it Outdated, suggested replies, all six writing actions with apply, undo and cancel, preference-shaped replies, cited Ask AI (contradiction and injection), token scan; its in-script faults did not intercept (the same faults pass in the driver); `ask-close-check.mjs` 3/3: closing Ask AI mid-stream (Escape or the close control) cancels the request with nothing re-sent. Findings fixed on the way: fetch captured at startup, cost record read too early, multi-ID citations, stream pacing and free-router re-send, cancel on closing Ask AI. Owner decisions: the stored key is never removed by a check; one paid-model incident (USD 0.007) is recorded. Direct OpenAI/Anthropic rows (S16-C07) wait for authorized credit |
| [17](step_17.md) | Volplane Sync: settings and API keys follow the Google account | planned for after Step 15; not in the manifest or Step 15's gate until the owner schedules it. S17-C01 ran early (2026-10-17) and passed: the Drive app folder is shared by every OAuth client in the Cloud project |

Step 15 requires sealed receipts for 01–14 and 16, a current-build replay of all 35 feature rows, real recipient delivery and completed AI requests, a final native UI/security/privacy/recovery review, an actual two-hour soak and a private handoff with artifact hashes and operating instructions. It makes no full-Superhuman, enterprise, mobile or multi-provider claim.

## References

- [Feature ledger](FEATURE_MATRIX.md), [manifest](manifest.json) (canonical criteria/feature data), [UI source map](UI_REFERENCES.md), [frontend guide](../design/frontend-guide.html).
- [Mail research](../research/implementation-mail-2026-10-13.md), [AI research](../research/implementation-ai-calendar-2026-10-13.md), [competitor research](../research/implementation-superhuman-2026-10-13.md) — informational; only this plan's requirements are authoritative.
