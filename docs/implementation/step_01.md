# Step 01 — Verify the existing first implementation

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

The first thread’s real read-only Electron milestone has an independently verified receipt and a runnable packaged app.

## Research and sources

- [Gmail sync](https://developers.google.com/workspace/gmail/api/guides/sync)
- [Electron trust boundaries](https://www.electronjs.org/docs/latest/tutorial/security)
- [Native module ABI](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules)

## Implementation and ownership

- Treat this as the handoff gate for the already-running implementation. Do not start a competing scaffold or edit concurrently with its owner.
- Inspect the actual implementation, package scripts, account scopes, source snapshot and first-thread report. Repair missing first-milestone behavior only after ownership has transferred.
- Confirm the renderer/main/preload/repository boundaries and that credentials and mailbox cache live outside Git.

## Product Design and UI guidance

R01/R02 for inbox; R04 for reader. Read the field guide; its stylesheet is not the app theme.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S01-C01 | Connect the development mailbox through Volplane; validated provider identity and actual paginated inbox/thread data agree with Gmail browser state. | gmail_read, desktop |
| S01-C02 | Restart and perform a protected authenticated read; cancel/retry authorization and disconnect without late data repopulation. | gmail_read, security |
| S01-C03 | Load two real pages, receive a real inbound test message, refresh, reopen a cached thread after restart; no duplicated IDs or lost selection. | gmail_read, desktop |
| S01-C04 | Typecheck and relevant tests/build pass; packaged local .app launches, reads real mail, loads SQLite and restores protected credentials. | command, packaged |
| S01-C05 | Light/dark inbox/reader, keyboard focus and connection/error states have inspected native screenshots and an independent comparison report. | visual, desktop |

## Assigned personal feature closure

This cross-cutting gate has no separate feature assignment; every criterion is still mandatory.

## Review

Reviewer focus: **Reject a browser-only demo, API-only evidence, build-only packaging claim, copied credentials, or an assumed connected state.**

External gate: The first thread is still the implementation owner until it finishes. A browser session/password is not an OAuth/API receipt.
