# Step 03 — Mailbox actions, labels, selection and reversible bulk work

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Archive/read/unread/star/labels/trash/spam and bounded bulk actions reconcile with Gmail and undo safely.

## Research and sources

- [Message labels](https://developers.google.com/workspace/gmail/api/guides/labels)
- [Existing-message thread modification](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/modify)
- [Bulk workflow](https://help.superhuman.com/hc/en-us/articles/46005611576589-Mass-Archive)

## Implementation and ownership

- Add gmail.modify capability using the existing Google credential owner; retain honest read-only states if the grant is missing.
- Use one durable operation journal with queued/submitting/uncertain/confirmed/reconciled states and reversible UI. Track per-message label deltas rather than one thread-wide label set.
- Implement add/remove versus move, label creation, exact selection scope, partial failure, undo and next-focus restoration. Never permanently delete mail for testing.

## Product Design and UI guidance

R02 selected rows/checks; R03 bounded filter/menu; R01 navigation. Bulk archive needs a clear affected-set preview, not hidden selection expansion.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S03-C01 | Perform each ordinary action on owner-controlled real test correspondence; Gmail browser/API and restart cache show the expected per-message labels. | gmail_read, desktop |
| S03-C02 | Undo archive/trash/label changes restores only applicable deltas while preserving a concurrent browser star/label change. | gmail_read, command |
| S03-C03 | A small bulk set is previewed with exact IDs/count; partial failures are visible, recoverable and never silently affect a different selection. | gmail_read, desktop |
| S03-C04 | A new real reply arriving during a thread action is reconciled; later messages do not inherit an assumed threads.modify result. | gmail_read, command |
| S03-C05 | Selection markers, focus, label picker, action errors and undo feedback pass native visual and keyboard review. | visual, desktop |

## Assigned personal feature closure

- **F002 — Read, unread, star, trash, spam:** Exercise each reversible action on owner-controlled test correspondence, compare the actual provider state, undo where supported, and reconcile concurrent Gmail edits. Permanent deletion is not needed for parity.
- **F003 — Labels and filing:** A label picker must distinguish apply/remove from move; verify per-message differences inside a thread and newly created labels. Confirm server and cached state after restart.
- **F004 — Multi-selection / mass archive:** Preview the exact affected set/count, execute a small real verification set, record partial failures, and restore applicable prior labels without overwriting unrelated concurrent changes. Large destructive mailbox tests are unnecessary.

## Review

Reviewer focus: **Try concurrent Gmail edits and a failed sub-operation; reject overwriting unrelated labels or restoring nonexistent blanket thread state.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
