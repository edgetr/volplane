# Mail owners (`src/main/mail/`)

Read the root [AGENTS.md](../../../AGENTS.md) first, especially the mail correctness invariants; this file adds the detail for working in this folder. Every owner here persists through the one SQLite repository in `src/data/repository.ts`. `Accounts` binds each service and lifetime action to one Gmail account; selection never retargets a running owner. `provider.ts` names what the owners use of the Gmail adapter, so tests can stand in a fake for it.

Only the invariants that must never break in this folder are here. The full detail moved verbatim to `docs/agents/`; reading the matching file before a change is required:

- [mail-drafts-sends-operations](../../../docs/agents/mail-drafts-sends-operations.md): the cache revision rule, `drafts.ts`, `sends.ts`, `operations.ts`, `clean.ts`, `quota.ts`.
- [mail-sync-storage](../../../docs/agents/mail-sync-storage.md): attachment bytes, `gmail.ts`, `sync.ts`, `backfill.ts`, lazy bodies and list rows, messages in columns, `workflow.ts`, `schedules.ts`.
- [mail-images-logos-lists](../../../docs/agents/mail-images-logos-lists.md): `remote-images.ts`, `logos.ts`, `unsubscribe.ts`, Done, Waiting on you, correlation headers, live checks.

## Invariants

- **Cache revision:** a write computed from Gmail reads started at `revision()` (search pages, `refreshThread`, timer checks) checks `changedSince` for the threads it writes, and `commit`'s `expectedRevision` does the same. Only a later commit that changed one of those threads conflicts: its content, its removal, or a full resync taking it out of the inbox projection. Read-back chunks and other commits elsewhere don't. Only a commit that changed a thread advances the revision; a cursor or `lastSync` checkpoint alone doesn't. Cache search sessions re-read their earlier pages after a new revision instead of failing.
- **`drafts.ts`**
  - The Gmail preflight comparison is conflict detection with an unavoidable GET-to-PUT race. It is never a compare-and-swap guarantee. Each Save to Gmail keeps the Gmail copy it replaces as a `baseline` recovery, and only that one: the copy an earlier save kept goes, with its attachment files (`dropDraftFiles`), so a draft saved often doesn't grow with every save. Versions the user may still choose (`gmail`, `window`) are never dropped.
  - A discard is final; the repository refuses to revive a discarded draft. An upload that meets the tombstone stops before Gmail, or deletes the Gmail draft it just wrote. A discard that arrives during a Gmail write waits for it in the draft's lane, and Check finishes an interrupted discard rather than restoring the draft.
- **`sends.ts`**
  - Keeps the immutable send journal and the draft lock. A ten-second local undo delay precedes each provider call; Quit, disconnect or restart cancels countdowns that haven't been submitted.
  - Started sends recover as *uncertain* and are reconciled against the actual Sent MIME. Retries are deliberate, never automatic.
  - Send and archive outcomes stay separate.
- **`operations.ts`**: mailbox actions, with a durable reconcile/undo journal and an offline replay queue.
  - A batch counts as done only when every message is `confirmed` or `reconciled` both after submitting and after reconciling, so a lost response that a reconcile later observes still stops the rest. A batch that cannot be prepared stops it too, and a preview prepared but never submitted is cancelled. Counts come from `conversationOutcomes` in `src/shared/actions.ts`, which the window also uses for its labels.
- **`sync.ts`**
  - Thread reads run in groups of four. Once a group settles, each failed read is classified:
    - *Thread-specific*, always: an unreadable response (parse failure, ambiguous structure, parts nested past 64 levels, anything else the decoder throws, a per-thread 4xx such as 400 or 422). A part's Content-ID past 1,024 characters is dropped, its filename cut to 1,024 and a type that isn't a short type/subtype read as application/octet-stream, so one part never makes its conversation unreadable.
    - *Thread-specific* if Gmail answered another read meanwhile: a server error, or no response (offline, timed out), that outlasted the adapter's retries (`GmailUnavailable`). The answer is a sibling in the same group or, when the whole group failed, one profile read per sync pass. A second fully failed group in the pass counts as an outage.
    - *Account-wide*, otherwise: cancellation, expired or unauthorized access, rate limits and paused requests, a refused 403, and an unavailable read with no such answer.
  - A thread-specific failure is skipped so the cursor still advances. Its cached copy stays, and if it is cached or Gmail shows it in the inbox it stays queued in `sync_pending` until a read succeeds or Gmail returns 404; otherwise it is dropped. Backoff keeps a stuck thread from holding the account's request lane in cooldown every poll:
- **`schedules.ts`**
  - Snooze never touches Gmail labels.

Mail written before the 2026-10-17 rename carries `X-Glide-*` correlation headers; reconciliation reads both those and `X-Volplane-*`.

Live checks that exercise these owners are in `tests/live/` (`send-check.mjs`, `reconcile-send.mjs`, `timers-check.mjs`, `sleep-timers-check.mjs`, the `replay-*.mjs` drivers). They send only between the owner's verified mailboxes.
