# Step 02 — Reliable reading, search, attachments and sync recovery

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Real Gmail reading and search remain correct across pagination, other-client changes, restart and history recovery.

## Research and sources

- [History pagination](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list)
- [Server queries](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)
- [FTS5](https://www.sqlite.org/fts5.html)

## Implementation and ownership

- Extend the existing Gmail adapter/coordinator/repository. Fully consume history pages before an atomic cursor commit; preserve local owners during stale-history recovery.
- Implement server search and FTS5 cached search with explicit coverage, account/query-scoped page tokens, cancellation and correct thread/message deduplication.
- Complete expand/collapse message reading, safe links, inline CID resolution, attachment preview/download and exact account/message identity.

## Product Design and UI guidance

R02 for dense results and R04 for thread/message hierarchy. Acquire a dedicated search/attachment state before claiming visual matching; never infer it from the inbox screenshot.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S02-C01 | Compare a supported quoted/AND/OR/from/has:attachment query with actual Gmail result IDs over two pages; stale search cannot replace the newer result. | gmail_read, desktop |
| S02-C02 | Change a dedicated test thread in Gmail; Volplane reflects message-level labels, new replies and removal from Inbox after refresh and restart. | gmail_read, desktop |
| S02-C03 | Interrupt a multi-page sync then restart; applied records and cursor remain consistent. Expired-cursor recovery preserves drafts/settings/journal and bounded-cache absence never becomes deletion. | command, gmail_read |
| S02-C04 | Download harmless real received attachments to a selected private location, compare byte hashes, and verify inline images without default remote-image loads. | gmail_read, security |
| S02-C05 | Native captures cover long subject, Unicode/Turkish text, expanded messages, search results, empty search, incomplete-cache disclosure and a failed download. | visual, desktop |

## Assigned personal feature closure

- **F007 — Search:** Compare exact real Gmail result IDs for the supported grammar; paginate; cancel obsolete requests; disclose local coverage and server search errors. “No results” cannot mean “cache incomplete.”

## Review

Reviewer focus: **Challenge cursor advancement, account/query cancellation races, incomplete-cache false negatives and unauthorized file access.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
