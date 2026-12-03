# Glide implementation research: mail correctness and evidence

Checked **2026-10-13** against the primary sources linked below. This note supports the numbered implementation runbooks; it does not authorize implementation by itself and does not claim any Glide feature has passed. `AGENTS.md` owns the stack and mailbox decisions. The live implementation thread must inspect its actual code and evidence before adopting these proposals.

Research scope: Gmail authorization, sync, search, mailbox actions, drafts, MIME, attachments, send reconciliation, local scheduling, account isolation, and the Electron/SQLite boundaries necessary to support them. No credentials, mailbox, provider configuration, or application were accessed in this research task.

## 1. Authorization and verified identity

### Documented contracts

- Google supports installed Desktop OAuth clients with a system-browser flow, PKCE, and a loopback listener. The desktop loopback route remains supported; the deprecation for mobile/Chrome app client types does not remove desktop support. Request refreshable authorization through the installed-app flow rather than keeping a Google password. [OAuth 2.0 for iOS & Desktop Apps](https://developers.google.com/identity/protocols/oauth2/native-app), [Loopback IP Address flow Migration Guide](https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration)
- Identity scopes and mailbox scopes are distinct. A user can grant identity while withholding the requested Gmail permission; inspect granted scopes and make unavailable capabilities explicit. [How to handle granular permissions](https://developers.google.com/identity/protocols/oauth2/resources/granular-permissions)
- `gmail.readonly` provides the first read/sync journey. `gmail.modify` permits ordinary mailbox changes and sending while excluding immediate permanent deletion. Both are restricted scopes. Avoid `https://mail.google.com/` for this client. [Choose Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- Google OpenID Connect documents token signature, issuer, audience, and expiry validation. Its stable subject identifier, `sub`, is appropriate for account identity; email addresses can change. A requested login hint is not authenticated identity. [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- `users.getProfile` returns the authenticated mailbox's `emailAddress` and current `historyId`. `userId=me` refers to the account associated with the token, not whichever account is selected in an unrelated browser tab. [users.getProfile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)
- A refresh token may stop working after revocation, a password change affecting Gmail scopes, or policy changes. An external OAuth app left in Testing receives seven-day refresh tokens when Gmail scopes are included. [Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2)
- Workspace administrators can restrict third-party app access to Gmail. Browser access to a school mailbox does not prove that a new OAuth client is permitted. [Control which apps access Google Workspace data](https://support.google.com/a/answer/7281227?hl=en&p=app_access_apps)

### Glide implementation proposal

Use the development mailbox as the initial development mailbox, following the explicit owner override. Keep `g.egesuren@gmail.com` as the work/Git/Cloud project identity. Persist an internal account ID linked to the validated Google subject and returned mailbox identity. Keep credential ownership in Electron main and account-specific refresh coordination in one service. Return only safe identity, scope, expiry/recovery, and connection metadata through the bridge.

Use a single-use authorization attempt with fresh state, PKCE verifier, cancellation, expiry, and a listener bound to loopback. Reject unexpected callbacks and identity mismatches. Preserve an existing valid refresh credential if a later token response does not supply a replacement. Disable writing when only read permission is granted. Never interpret a saved browser login or an agent's possession of a password as a completed Glide OAuth journey.

### Real acceptance and evidence

- Connect in Glide; inspect its returned identity and granted capability state. Compare the chosen browser account independently.
- Restart both a development build and the packaged app; perform an authenticated read after credential restoration. Exercise refresh using the real token lifecycle where possible.
- Cancel an authorization attempt and retry without leaving an open listener or adopting the cancelled attempt's credentials.
- Verify disconnect cancels active account requests and prevents late responses from repopulating disconnected UI. Exercise reconnect without duplicating the internal account.
- Keep token values and authorization URLs out of screenshots/logs. Record private evidence of the returned mailbox identity, scope names, build identifier, timestamps, and a completed read. A forced invalid-token test may supplement live recovery; it does not establish durable seven-day or institutional-policy behavior.

**Stop gate:** identity, granted read scope, protected restart, actual read, cancellation, and recovery have evidence. A provider consent/admin challenge that cannot be completed is an external blocker, never a fake connected state.

## 2. Inbox pagination, sync, and recovery

### Documented contracts

- `messages.list` returns message and thread identifiers, an optional `nextPageToken`, and an estimated result count. It accepts up to 500 results per page, label filters, `q`, and explicit inclusion of Spam/Trash. Additional message data requires `messages.get`. Treat `resultSizeEstimate` as an estimate. [users.messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)
- Google's initial-sync guidance permits caching the recent content required by the client, then using mailbox history for partial sync. An out-of-range history cursor requires a new full sync. History retention is variable rather than a dependable fixed one-week window. [Synchronize clients with Gmail](https://developers.google.com/workspace/gmail/api/guides/sync)
- `history.list` returns chronological changes after a string `startHistoryId`, with non-contiguous IDs and pagination. The specific added/deleted/label-change collections can repeat IDs present in the generic collection. History message objects usually carry identifiers rather than full content. Only after the final page can the response cursor represent a fully processed result. `messagesDeleted` means deletion, not moving to Trash. [users.history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list)
- Google documents rate/concurrency errors and exponential backoff. Sending limits are shared across the account's clients; ordinary reads and uncertain sends need different retry decisions. [Resolve errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors)
- Gmail HTTP batching is limited to 100 calls and batches over 50 calls are discouraged. A batch can execute calls in a different order, so dependent operations must not rely on batch ordering. [Batch requests](https://developers.google.com/workspace/gmail/api/guides/batch)

### Glide implementation proposal

Maintain one coordinator per account, bounded fetch concurrency, a durable cursor, and query-specific pagination state. Choose and document a concrete initial bound, such as the newest 100 inbox threads, rather than representing it as the whole mailbox. Page tokens belong to their query/account/filter; changing search or account invalidates an old token.

Obtain a baseline before the initial listing, reconcile changes spanning that baseline, and avoid a gap in which messages arriving during initial pagination disappear. Deduplicate provider IDs, fetch current content/labels for affected messages, and apply a sync batch and its cursor in the same repository transaction. Stage large multi-page results or keep the old committed cursor until the complete batch is applied. A crash or cancelled fetch must leave a replayable cursor. Do not advance it past a failed page.

On stale-history recovery, preserve local drafts, preferences, reminders, operation records, and useful cached content. A message missing from a bounded inbox response may have moved out of that query or fallen outside the bound; absence is not proof that the server deleted it. Reconcile cached IDs and relevant views explicitly. Do not retain an inbox-only label filter that hides a message's transition out of Inbox without another reconciliation path.

Refresh on launch, resume, manual refresh, and a modest running-app polling interval. Surface stale cached content, last completed sync, active work, and recoverable failures separately. Keep selected thread identity stable while list order changes. Reconcile writes with current provider state rather than treating optimistic UI as provider confirmation.

### Real acceptance and evidence

1. Page through at least two actual provider pages with a deliberately small page size and verify stable, non-duplicated thread IDs. Compare the same label/query in Gmail; do not compare a bounded Glide list with Gmail's total count as though they were equivalent.
2. Receive a real message in the authorized mailbox while Glide is running. Show actual provider retrieval, cache insertion, and UI arrival. Reply from the owner-controlled other mailbox and show the conversation expanding.
3. Change a test message's label/read state in Gmail browser; refresh Glide and show matching per-message state. Reverse direction later when mutation support lands.
4. Interrupt a multi-page sync or close Glide mid-sync. Relaunch and verify replay without lost new mail, duplicate cached IDs, or cursor advancement beyond applied changes.
5. Exercise stale-cursor recovery. If a real stale cursor cannot be produced promptly, explain the need for a controlled cursor fault using the real mailbox and verify the resulting real resync. Do not replace the mailbox with a fixture.
6. Disconnect network, open genuinely cached threads, reconnect, and observe a completed incremental refresh. Show an uncached thread as unavailable offline.

Private artifacts: sync trace containing request method/status, page count, durations, opaque ID hashes, pre/post cursor hashes, applied change counts, account key, and transaction outcome; a local database check; app/Gmail screenshots or a short recording. No token, full raw response, subject/body, or third-party address belongs in shareable logs.

**Stop gate:** live pagination, inbound sync, other-client reconciliation, crash/restart, offline reading, and real resync pass. Unit cursor checks or a screenshot of Inbox alone do not complete this gate.

## 3. Search and coverage honesty

### Documented contracts

- Gmail API `q` supports most Gmail search syntax, with important differences: the browser expands aliases and allows thread-wide search behavior that the API does not reproduce. API date strings use midnight in PST; Unix-second query boundaries avoid silently imposing that timezone. [Search and filter messages](https://developers.google.com/workspace/gmail/api/guides/filtering)
- The thread guide describes returning a thread when a constituent message matches. This does not imply that predicates can be satisfied across separate messages as in every Gmail browser search. Replies join an existing thread only with the intended thread ID, compliant reply/reference headers, and matching subject. [Manage threads](https://developers.google.com/workspace/gmail/api/guides/threads)
- SQLite FTS5 supports local full-text indexing. If an external-content index is used, the application must keep it consistent with the content table; adding triggers later does not index pre-existing rows automatically. FTS integrity checks/rebuilds support verification and repair. [SQLite FTS5 Extension](https://sqlite.org/fts5.html)

### Glide implementation proposal

Offer clearly scoped server search and cached offline search. A bounded cache cannot establish whole-mailbox recall. Define the supported syntax, rejected/unsupported operators, Spam/Trash policy, pagination, account scope, result grouping, and highlighted-message behavior. Do not pass arbitrary Gmail syntax through FTS and claim equivalent behavior.

Require account-scoped repository queries even after FTS matches. Keep index updates/deletions transactional with message updates and label/query membership. Index chosen body text without remote fetches or attachment text extraction unless that feature is explicitly implemented. An uncached server match must fetch its real thread before showing a body; never fabricate a preview.

### Real acceptance and evidence

- Find known real messages by sender, subject/body phrase, unread/label, attachment presence, and a timezone-sensitive date boundary. Exercise a query with enough matches to paginate.
- Compare IDs returned by Glide's API query and Gmail browser after accounting for documented alias/thread differences. Record the differences honestly rather than masking them.
- Go offline and show matching cached results with a visible cache-coverage boundary; return online and locate a real uncached older message.
- Restart, reindex existing cached mail, and verify insert/update/delete search consistency. Preserve actual mail outside Git.

**Stop gate:** each advertised operator and coverage mode has real result evidence, pagination works, and offline search never claims full-mailbox completeness.

## 4. Labels, archive, read/unread, star, trash, and bulk undo

### Documented contracts

- System and user labels are distinct. Labels reside on messages; a thread's label set is an aggregate. Thread label changes affect existing messages, while later replies do not automatically inherit an earlier thread label operation. Drafts cannot be given arbitrary labels. [Manage labels](https://developers.google.com/workspace/gmail/api/guides/labels)
- `messages.modify` adds/removes explicitly named label IDs, with up to 100 additions and 100 removals per call. Ordinary label changes use `gmail.modify`. [users.messages.modify](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/modify)
- `messages.batchModify` supports up to 1,000 message IDs per request and returns an empty success body. That response is not a per-message label snapshot. [users.messages.batchModify](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/batchModify)
- `messages.trash` moves a message to Trash; `messages.untrash` removes it from Trash. The latter contract does not promise restoration of every previous label. [users.messages.trash](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/trash), [users.messages.untrash](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/untrash)

### Glide implementation proposal

Archive removes `INBOX`; mark-read removes `UNREAD`; mark-unread adds it; star/unstar adjusts `STARRED`. Resolve system IDs and actual user-label IDs rather than inventing labels by display name. Define whether a command acts on the selected message or all current messages of a thread and show that consistently in buttons and command metadata.

Before a command, journal the target account/messages, intent, per-message previous relevant labels, optimistic projection, and operation state. After the provider request, refresh/reconcile rather than treating a local label write as server truth. On failure, show retryability and reverse the optimistic projection.

Undo uses compensating per-message deltas, not wholesale replacement of old label sets. Preserve unrelated concurrent labels/read state added from Gmail. Re-fetch state before compensation, identify changed target bits, and show any conflict that cannot be resolved safely. Bulk operations must track chunks, partial outcomes, and recovery after restart; never apply “success” to all selected messages from a partial response.

### Real acceptance and evidence

- Choose a small owner-controlled acceptance thread set with recorded before-state. Perform each action in Glide, confirm the result via actual API/history and Gmail browser, then restore appropriate state.
- Test a thread where one message is unread or labeled differently from another. Confirm exact message-level behavior; add a later real reply and verify the chosen thread policy.
- Archive, change an unrelated label in Gmail, then undo in Glide. The unrelated change must remain. Trash/untrash must restore the applicable previous location without permanently deleting mail.
- Perform a bulk action across heterogeneous label sets; verify all targets individually, keyboard selection/focus after removal, and compensating undo after a restart where supported.
- Use isolated fault inputs only if a real partial batch failure cannot be reproduced safely. Re-run the happy path on actual mail after any repair.

**Stop gate:** every visible mutation is provider-confirmed and its advertised undo/recovery policy passes on real mail. Permanent message deletion and broad mailbox cleanup are unnecessary to establish this gate.

## 5. Durable drafts, reply-all, forwarding, MIME, and attachments

### Documented contracts

- Gmail's draft container has a stable draft ID, but replacing its message changes the contained message ID. Sending deletes the draft and creates a new `SENT` message with a different ID. [Create and send draft emails](https://developers.google.com/workspace/gmail/api/guides/drafts)
- `drafts.update` replaces content and returns a draft; its documented schema does not expose a revision/CAS precondition. Do not infer atomic edit conflict exclusion from an undocumented `If-Match` header. [users.drafts.update](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/update)
- Gmail sends RFC-compliant MIME in base64url `raw`, including multipart attachments, using direct send or a draft. A JSON body does not by itself implement HTML/plain text alternatives, Unicode headers, or reply threading. [Create and send email messages](https://developers.google.com/workspace/gmail/api/guides/sending)
- `Message` distinguishes provider ID, thread ID, headers, MIME parts, and `internalDate`. Normal received-message ordering uses Google's acceptance timestamp, not an arbitrary sender `Date` header. [users.messages resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)
- MIME part body data is base64url; a separate attachment ID directs the app to `messages.attachments.get`. Container parts can have no direct body data. [users.messages.attachments resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments), [users.messages.attachments.get](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments/get)
- Nodemailer's MailComposer supports explicit Message-ID, reply/reference headers, and inline CID attachments. It removes Bcc headers by default. Gmail's raw-send recipients come from the To/Cc/Bcc headers, so removing Bcc before the API handoff can omit delivery. Configure this handoff deliberately and test privacy at recipients. MailComposer can also fetch URLs/files unless those capabilities are constrained. [Mailcomposer](https://nodemailer.com/extras/mailcomposer), [users.messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send)
- MailParser produces parsed MIME content but does not sanitize HTML. Its buffered parser and streaming parser have different memory implications for large attachments. [MailParser](https://nodemailer.com/extras/mailparser)
- Gmail documents simple, multipart, and resumable upload modes. Upload limits depend on the relevant method and account constraints; validate current limits at implementation rather than equating attachment byte count with encoded MIME size. [Upload attachments](https://developers.google.com/workspace/gmail/api/guides/uploads)
- `sendAs.list` works with `gmail.readonly` or `gmail.modify`. Returned aliases distinguish the primary/default address and accepted/pending verification. A Gmail browser signature setting is not evidence that Glide included that signature in its MIME. [users.settings.sendAs.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs/list), [users.settings.sendAs resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs)

### Glide implementation proposal

Persist compose/reply state in the local repository before displaying Saved. Store a stable local draft ID, revision, account/From/recipients, structured editor representation, attachments, and remote draft mapping. Report Saved locally versus Synced to Gmail accurately. Keep the last remote baseline and preserve recoverable local revisions.

Fetch and compare the remote draft before replacement; detect external Gmail edits against the baseline, preserve both versions, and present a coherent conflict resolution. Serialize Glide's own uploads. This detects conflicts but does not create a provider-side atomic lock against another client; preserve local recovery and describe that limit. Remote draft disappearance could mean deletion or sending elsewhere, so reconcile rather than recreating and resending automatically.

Reply honors the original Reply-To where applicable and keeps the thread's reference chain. Reply-all deduplicates recipients, excludes the selected account's verified own addresses, and never invents previous Bcc recipients. Forwarding explicitly defines quoted content and attachment inclusion; it must not silently forward every private attachment. Model signatures/snippets per account and insert them into editable text without sending automatically.

Resolve incoming nested multipart/alternative and multipart/related bodies, charsets, CID references, and attachments. Select output plain text plus HTML; preserve actual formatting through local save, Gmail upload, reopen, and delivery. Keep attachment ownership in main, use user-selected files/destinations, sanitize download names, and prevent renderer-supplied arbitrary file paths or MIME-driven execution.

### Real acceptance and evidence

1. Create a genuine draft to an owner-controlled account, edit, force-close Glide after Saved, relaunch, and confirm exact recovery. Repeat offline, then sync to Gmail and reopen in both clients.
2. Edit the same draft in Gmail browser. Return to Glide and verify a detected conflict with both local and remote text recoverable, including attachment/recipient differences.
3. Test compose, reply, reply-all, and forward on a controlled real conversation. Inspect To/Cc/Bcc/From, threading, plain text/HTML, and Unicode at the destination. Confirm expected recipients receive it, omitted recipients do not, and To/Cc recipients cannot see Bcc addresses.
4. Receive and download a harmless real attachment to a user-selected directory; compare byte length and SHA-256 with the source file. Send an attachment and verify the recipient download hash. Include an actual inline image and nested conversation where available.
5. Verify no attachment download or remote image request starts merely by selecting the thread. Test intentional download cancellation and offline availability truthfully.

**Stop gate:** draft durability, external conflict preservation, all recipient modes, real threading, MIME round-trip, and attachment integrity pass. A formatted compose screenshot or a `drafts.create` response alone does not complete the journey.

## 6. Sending, uncertain results, and independent delivery proof

### Documented contracts

- `messages.send` returns a `Message` on success. `drafts.send` returns a sent `Message`, not a retained draft. Neither documented method provides a general client idempotency key. This is an observation of the current published schema, not a guarantee that arbitrary retries are safe. [users.messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send), [users.drafts.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send)
- Google's error guide explicitly warns that sending-limit pipeline behavior can produce a 200 response before a send is rejected. Provider request success must therefore be distinguished from downstream delivery. [Resolve errors — Mail sending limits](https://developers.google.com/workspace/gmail/api/guides/handle-errors#mail_sending_limits)
- Gmail search accepts the `rfc822msgid:` operator, useful for locating a MIME Message-ID after an interrupted send. [users.messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)
- The Internet Message Format standard defines Message-ID as a unique identifier for a message version and describes reference/reply relationships. This identifier is different from Gmail's provider message ID. [RFC 5322, section 3.6.4](https://datatracker.ietf.org/doc/html/rfc5322#section-3.6.4)

### Glide implementation proposal

Before provider handoff, persist an operation containing the final recipient/From selection, local revision, MIME identity/hash, and send state. Freeze that attempted version; subsequent user edits belong to a new editable revision. Disable duplicate triggers through keyboard/button/lifecycle races and claim the journal entry transactionally.

Use explicit states such as waiting, transmitting, accepted by Gmail, uncertain, reconciled in Sent, received during acceptance, and failed before handoff. A timeout, application crash, or cancelled network read after handoff is uncertain until reconciled. Cancellation can abort local generation or a pre-send queue; it cannot promise recall after provider handoff.

Reconcile the stable Message-ID against the real sender mailbox and inspect the retrieved message's headers/recipients before correlating. Prove in live testing that Gmail preserves the chosen Message-ID; do not assume it is an idempotency token or that search is instant. Search/history absence does not prove non-delivery. If unresolved, retain an honest uncertain state and require a deliberate retry rather than blindly resubmitting on restart, refresh, or reconnect. A vanished draft alone also cannot prove sending.

Delivery proof for an acceptance run requires inspection of the actual recipient mailbox, its verified identity, matching message/version, header chain, timestamp, recipients, and attachment hashes where applicable. A sender's Sent screenshot is valuable but insufficient receipt evidence. No tracking pixel/read receipt is needed.

### Real acceptance and evidence

- Send a small genuine acceptance message from Glide to a verified owner-controlled other address. Capture the API operation/result, sender Sent reconciliation, and recipient inbox/thread in Aside. Reply from that mailbox and receive the real response in Glide.
- Exercise repeated-click/shortcut overlap and restart after handoff: exactly one matching sent message and one received copy must exist.
- To cover ambiguous results without randomly duplicating important mail, use an isolated fault harness that withholds a real provider response after one authorized acceptance send or use isolated state-machine tests if safer. Explain why the fault cannot reliably be induced normally. The harness must not fabricate mailbox contents or provider success; verify the actual send and recipient afterward.
- Confirm a dropped response yields uncertain UI, is reconciled, and never triggers another send automatically. Record all actual Gmail send-call counts for that operation.
- Test invalid recipients or large attachments through preflight validation where possible; do not deliberately send to strangers or consume sending quota until a failure is reached.

**Stop gate:** real bidirectional receipt, correct From/recipients, single-attempt handling, crash/restart, and ambiguity behavior pass with both sender and destination evidence. Never mark delivery passed from HTTP 200 alone.

## 7. Undo send, send later, reminders, and snooze

### Documented contracts

- Gmail's public REST catalog reviewed on this date has no documented resource for native schedule-send or snooze. This is a limitation of the reviewed public API, not a claim that Gmail's own UI lacks these features. [Gmail API REST reference](https://developers.google.com/workspace/gmail/api/reference/rest)
- Gmail's browser offers a short configured cancellation window. Glide's undo-send design must be implemented before its own provider call; the API does not supply recall of delivered mail. [Send or unsend Gmail messages](https://support.google.com/mail/answer/2819488), [users.messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send)
- Electron main emits power suspend/resume events. Node timers do not guarantee exact callback timing or ordering; very large delays can be clamped rather than scheduled as intended. [powerMonitor](https://www.electronjs.org/docs/latest/api/power-monitor), [Node.js Timers](https://nodejs.org/api/timers.html)

### Glide implementation proposal

Use durable jobs with account/draft identity, intended UTC instant, display timezone, lifecycle state, and an immutable authorized send version. Use timers only to wake a due-job scan, not as the source of truth. Define date parsing, DST gaps/ambiguities, time-zone changes, cancellation, editing, app quit, offline mode, system sleep, restart, overdue handling, and send uncertainty before adding controls.

Undo send holds the operation locally for a visible finite delay. Undo cancels that durable waiting operation before handoff and restores the editable draft. Once provider handoff begins, replace the cancellation promise with accurate operation state. A crash in the delay and a crash after handoff require different recovery paths.

Send later is local execution on this Mac; show that the app must run and be connected. Store the overdue policy explicitly and display delayed execution. A scheduled send is already user-authorized; a generic reminder is not authorization to send. Resuming a due job must use the same operation journal and single-attempt safeguards.

Local reminders/snooze belong to SQLite and must remain distinguishable from Gmail labels. Define whether the local view merely hides a thread or also archives it through an authorized Gmail action. A new reply, concurrent Gmail change, and reminder firing must not accidentally rewrite labels or enqueue mail. Notification content should avoid private message bodies by default.

### Real acceptance and evidence

- Begin a real send, undo within the delay, and verify no provider send call and no matching Sent/recipient message after the delay. Reopen the recovered draft.
- Let another real send pass the delay, inspect actual handoff and destination receipt, and confirm Undo is no longer presented as recall.
- Schedule an owner-controlled message for a near-future time, cancel/edit another, and verify the destination timestamps and exactly one delivered copy.
- Exercise real app quit/relaunch, brief offline/reconnect, and system sleep/resume around a due job. Show truthful waiting/overdue state and the documented recovery policy.
- Use isolated clock/DST inputs if changing the Mac's global time would affect unrelated work; retain live near-term schedule proof. Do not claim all DST cases from a normal next-minute run.
- Snooze/remind on real mail, restart, receive a reply, and verify local resurfacing/focus without unintended sending or unrelated provider-label changes.

**Stop gate:** cancellation and due execution are durable and single-attempt, every advertised recovery policy has evidence, and the UI never promises delivery while Glide cannot execute.

## 8. Local data, account isolation, and packaged execution

### Documented contracts

- SQLite supports multiple readers and one concurrent writer; writes and commits can encounter busy/error states. Transaction boundaries must encompass related cache/index/cursor changes. [SQLite transactions](https://sqlite.org/lang_transaction.html)
- WAL permits concurrent reading/writing but still has one writer. Its database/WAL/shared-memory state is local-machine data; incomplete copying and network filesystems require care. Durability also depends on synchronous/checkpoint choices. [SQLite Write-Ahead Logging](https://sqlite.org/wal.html)
- Electron native Node modules must match Electron's ABI and may need rebuilding even if they load under system Node. [Native Node Modules](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules)
- macOS `safeStorage` uses Keychain-protected keys. Consistent signing affects Keychain identity across builds and permission prompts. Encrypting credential records does not encrypt an unrelated SQLite mailbox file. [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

### Glide implementation proposal

Keep the database, attachment cache, encrypted credentials, and private acceptance artifacts under appropriate owner-only directories outside the checkout. Migrations, account-scoped repository access, FTS consistency, and lifecycle handling belong to one data owner. A recoverable cache and an irreplaceable unsynced draft have different durability requirements; verify storage policy deliberately rather than copying a generic SQLite pragma list.

Every provider ID, draft, label, search result, reminder, job, preference, operation, and attachment reference must include its account boundary. Credential refresh and sync cancellation belong to the matching account. Stale async responses cannot cross an account switch. Treat the selected From address as account-specific verified metadata.

One account is the initial product target. If a later runbook adds an owner-controlled second Gmail account, it must perform its own OAuth identity/scope journey and separate all state; browser multi-login is not permission for Glide to reuse another account's token. Disconnect/purge must affect only the targeted account and must not erase unsynced drafts silently.

### Real acceptance and evidence

- Build and launch the packaged local `.app`; read genuinely cached mail, run a SQLite/FTS query, refresh real Gmail, save/reopen a draft, and verify protected credentials after restart.
- Record architecture, Electron version, native adapter version, build hash/path, database migration version, and command results. A system-Node import or dev run does not prove packaged loading.
- Check draft and cursor behavior after process termination using the actual local database. Use isolated disk-full/corrupt-migration inputs if producing those conditions on the real mailbox would risk private data.
- For a second account only if included in that milestone, switch during a slow actual read/AI operation; verify no first-account content, recipient suggestions, From address, search result, or queued send enters the other account. Disconnect one and prove the other survives restart.

**Stop gate:** the packaged app's real database/provider journey passes, migrations preserve local records, and account boundaries have meaningful evidence for the number of accounts advertised.

## 9. HTML isolation, remote content, IPC, links, and downloads

### Documented contracts

- Electron recommends disabled Node integration for untrusted content, context isolation, sandboxing, a restrictive CSP, controlled permissions/navigation/new windows, IPC sender validation, and avoiding untrusted `shell.openExternal` targets. Context isolation alone does not determine whether a custom bridge is overpowered. [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)
- HTML iframe sandbox flags control script/form/navigation/origin capabilities. Combining origin and script privileges can defeat the intended isolation for same-origin content. The sandbox must be selected as an actual boundary, not a styling wrapper. [HTML Standard — iframe sandbox](https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox)
- DOMPurify is a configurable sanitizer; changing sanitized markup afterward can invalidate its guarantees. It does not replace an isolated mail surface or network policy. [DOMPurify maintainer source](https://github.com/cure53/DOMPurify)

### Glide implementation proposal

Treat all sender HTML, MIME headers, attachment names, and embedded instructions as untrusted. Render sanitized content in a surface with no app bridge, no scripts/forms, restrictive resource policy, and controlled navigation. Keep application DOM, composer state, and mail DOM separate. Validate bridge payloads and the exact sender frame; an untrusted subframe must not invoke a main-process capability.

Block remote images, CSS resource URLs/imports, fonts, media, frames, tracking beacons, and external attachment fetches by default. CID content must resolve only to the current account/message's authorized cached attachment, with bounded size/type handling. A sanitized `<img>` can still issue network requests without a separate network/resource policy.

Parse external URLs and allow only intentionally supported schemes. Keep opening links behind explicit user interaction and the main owner. Downloads choose a destination and safe basename, avoid path traversal/collision surprises, and never execute by selecting a mail row. Keep diagnostic collection redacted and avoid screenshots that expose private content in Git.

### Acceptance and evidence

- Open real HTML mail in the actual packaged app and verify body readability and blocked remote loads using an app/network trace. Open an allowed external link with a user gesture, then download a real harmless attachment to the chosen destination.
- Use isolated malicious HTML and IPC inputs only because testing attacker payloads through the owner's real incoming mail is unnecessary and unreliable. Cover scripts/event handlers, forms, iframe/popups, remote CSS/images, URL schemes, path traversal, oversized bodies, and wrong sender frames. These checks must fail at the intended boundaries, not merely hide visible output.
- Re-run real thread reading/composition after security repairs so the boundary does not quietly break normal mail.

**Stop gate:** real mail renders, external resource policy is measured, untrusted frames cannot access the bridge, downloads remain user-directed, and necessary adversarial tests pass.

## 10. Evidence requirements shared by the numbered runbooks

The following is a Glide verification proposal, not existing proof:

| Evidence class | What it establishes | What it cannot establish alone |
| --- | --- | --- |
| Focused unit/boundary checks | The tested invariant under the supplied input | Real Google authorization, sync, or receipt |
| Authenticated API trace | The identified account's actual request/result | Correct Electron rendering or destination receipt |
| Local database inspection | Durable cache/draft/journal/cursor state | That every mailbox item was cached or delivered |
| Electron journey recording | UI, focus, operation state, and actual app behavior | Packaged native dependency loading unless recorded in the package |
| Gmail browser comparison | Independent mailbox state at a point in time | Glide OAuth or cache correctness without matching app/API evidence |
| Recipient mailbox receipt | Actual receipt of the correlated attempted version | Every recipient's receipt or arbitrary future deliverability |
| Packaged `.app` journey | This architecture/build's installed behavior | Other CPU architectures, signing updates, or hosted CI |

Each acceptance run needs an exact code/build identifier, timestamp, environment, account boundary, scenario, expected outcome, observed result, command exit status, and artifact path/hash. Private screenshots/recordings, raw provider metadata, mail, and databases stay outside Git. A shareable manifest may contain redacted scenario results, ID hashes, counts, and pointers; it must not leak subjects, bodies, attachments, tokens, or third-party addresses.

Real test messages exchanged between verified owner-controlled accounts are actual provider-delivered messages. Do not manufacture an inbox dataset, replace API responses with successful fixtures, or falsely imply an existing personal thread was sent by the app. Give acceptance mail a clear purpose and a unique run marker, preserve receipt evidence, and avoid disturbing important correspondence.

The reviewer must independently inspect implementation and captured results at the exact tested revision, identify missing evidence, and distinguish pass, failure, blocked, and untested. A repaired invariant needs fresh focused verification and any affected real journey. Screenshots/recordings support the outcome but never substitute for API, durable-state, and receiver checks.

**Final mail gate:** every advertised mail workflow has completed its real end-to-end acceptance and recovery checks at the candidate packaged build; all unresolved defects and missing evidence remain visible. A blocked provider or unavailable second account cannot be marked passed by an autonomous implementation loop.
