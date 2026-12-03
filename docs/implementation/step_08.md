# Step 08 — Offline operation and durable recovery

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Cached reading/search, draft editing and safe queued actions recover across offline, crash and reconnect.

## Research and sources

- [Cache and resync](https://developers.google.com/workspace/gmail/api/guides/sync)
- [Atomic commit](https://www.sqlite.org/atomiccommit.html)
- [Offline reference](https://help.superhuman.com/hc/en-us/articles/46005499629325-Offline-Access)

## Implementation and ownership

- Specify cache/attachment limits and coverage. Preserve durable local draft intentions independently of Gmail history/cache recovery.
- Queue supported reversible mutations through the existing journal; distinguish local intention from confirmed provider state.
- Handle app quit/crash/network restoration/token failures without silently submitting uncertain sends or stale edits.

## Product Design and UI guidance

Use R01/R04/R05 layouts with clear local-cache/saving status. Do not disguise offline coverage as a complete mailbox.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S08-C01 | Go offline, restart, read actually cached threads/attachments and search cached content; uncached material is honestly unavailable. | desktop |
| S08-C02 | Edit an actual draft offline, restart and reconnect; edits persist and a competing Gmail browser edit produces an explicit preserved conflict. | gmail_read, desktop |
| S08-C03 | Queue bounded reversible actions offline; reconnect applies them once and reconciles concurrent provider changes. | gmail_read, command |
| S08-C04 | Interrupt database write/migration on a private copy of the real cache; recovery preserves acknowledged drafts and fails safely on unavailable storage. | command, security |
| S08-C05 | Offline/stale/syncing/error/reconnect states and keyboard focus restoration are captured in the Electron app. | visual, desktop |

## Assigned personal feature closure

- **F016 — Offline work:** Define Volplane's own coverage/storage policy. Real cached reading, local search, drafts, queued safe mutations, restart, reconnect, and reconciliation must work. An offline scheduled-send guarantee is a hosted capability, not a cache feature.

## Review

Reviewer focus: **Challenge cache completeness, crash acknowledgment and replay; offline success cannot certify eventual send.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
