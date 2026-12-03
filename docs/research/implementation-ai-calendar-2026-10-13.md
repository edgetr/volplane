# Glide implementation research: AI, Calendar, voice, and tool boundaries

Checked **2026-10-13** against primary documentation. This note informs the implementation steps; it does not report implemented features or a connected provider. `AGENTS.md` owns the architecture and privacy rules. The owner has authorized real integration testing in the current roadmap request; that authorization does not supply a missing provider grant, defeat an institutional policy, or make an unsupported API available.

No account credentials, mailbox, provider settings, or application files were accessed or changed during this research. Read the cited documentation again at the start of the corresponding implementation step because these preview contracts can change.

## 1. Official ChatGPT connection is documented; successful use remains an acceptance gate

OpenAI's official Electron example documents Sign in with ChatGPT for local personal projects, with eligible Plus/Pro accounts using their existing plan. The quickstart also describes limited availability for some commercial/private integration categories. Glide's locally running personal use fits the documented personal-project route; the actual account/workspace must still be admitted. Neither the private repository nor an existing Codex sign-in proves that Glide has access. Do not scrape ChatGPT web endpoints or copy this development session's tokens. [Official Electron integration](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt), [quickstart](https://developers.openai.com/siwc/quickstart)

There are two separate grants: verified identity and ChatGPT plan usage. The local flow requests `openid profile email`, plus `offline_access resource.invoke chatgpt.tokens.use.direct` for eligible inference, with resource `https://api.openai.com/v1`. Validate the granted token scopes. A valid ID token without `chatgpt.tokens.use.direct` leaves AI disabled. Google Gmail authorization and ChatGPT authorization remain separate. The flow does not expose the user's ChatGPT conversations. [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [overview](https://developers.openai.com/siwc/token-sharing-open-source)

Required local sequence:

1. Generate and persist an opaque installation host ID outside Git. A UUID URI is supported; OpenAI now also recommends a public-key thumbprint URI when choosing a format. Reuse it across restarts. It is an identifier, not proof of identity.
2. Start a loopback listener on `127.0.0.1`, generate fresh state, nonce, and S256 PKCE values, then open the system browser.
3. Use `dynamic_agent_client` only for first registration. Save the **issued** client ID returned by registration before token exchange. Reuse that issued ID for subsequent authorization. Reject a returned registration that conflicts with the pending saved registration.
4. Exchange the code with the exact callback URI used for that attempt, including its port. The callback scheme, host, and path remain consistent across attempts; only the port may vary.
5. Validate ID-token signature, issuer, audience, expiry, and nonce. A returning authorization must match the verified identity of its selected registration before replacing credentials.
6. Keep installation identity, provider account identity, workspace-bound registration, and mailbox account IDs distinct. An email address is useful display metadata, not a unique registration key.

These are provider requirements, with Glide's designated protected credential owner supplying storage. [Sign-in contract](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [host identity](https://developers.openai.com/siwc/token-sharing-open-source#a-client-vs-an-agent-host)

The official example references `@siwc/local`, `@siwc/react`, and `createChatGPT` from the official DevKit. They are integration candidates, not a version selection. The implementation step must verify the official repository, license, actual package publication, stable version, dependency maintenance, credential-storage hooks, and Electron compatibility before pinning. Documentation snippets are insufficient to establish a currently installable stable package. If a package cannot be verified, use the documented protocol through the existing adapter rather than inventing a dependency or stealing credentials. [Official example and linked DevKit](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)

## 2. Request and completion contract

Use the selected registration's OAuth access token with `GET https://api.openai.com/v1/models`. This route returns an account-specific `models` array: preserve server ordering, display `display_name`, use `slug` for inference, and filter the displayed choices according to documented `visibility`. Do not substitute a generic API-key model catalog, cached Codex catalog, or hardcoded marketing model list. Refresh discovery when the selected ChatGPT registration changes. [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

Eligible HTTP inference uses `POST https://api.openai.com/v1/responses`, `store: false`, `stream: true`, and an explicit input array containing the context needed for that request. The preview rejects explicit system-role message items; use `instructions` or developer messages for trusted app instructions. It does not support HTTP `previous_response_id`; retain needed history locally and send the appropriate bounded context explicitly. Omit unsupported fields such as `background`, `conversation`, `max_output_tokens`, `metadata`, `temperature`, `top_p`, `truncation`, and `user`; recheck the complete current list before coding. [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

Text deltas are provisional. Record success only after `response.completed`. Handle `response.failed`, `response.incomplete`, explicit errors, local cancellation, network interruption, and a stream that closes without completion separately. Usage-limit errors may arrive after text has already begun streaming. Preserve the user's edits and display incomplete output honestly. [Completion requirements](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

Glide implementation guidance:

- Give each generation a request ID and capture the mailbox account, ChatGPT registration, model, source-message IDs, and draft revision at start. Only the current request may update its own suggestion surface.
- Stream into a separate suggestion, not directly into the authoritative user draft. Applying a suggestion is an explicit editor action and must not replace edits made after generation began.
- Cancellation aborts the transport and prevents subsequent events from applying output. It does not prove that the provider performed no work or charged no usage.
- Bound retries. Never restart a cancelled request automatically or silently route a plan-limit error to paid API billing.
- Store only redacted request IDs, terminal state, timing, source counts, and necessary diagnostics in the repository's evidence manifest. Keep prompts, actual outputs containing mail, and private captures outside Git.

These are Glide design decisions derived from the streaming contract, not capabilities provided automatically by an SDK.

## 3. Session, usage, privacy, and UI

Serialize token refreshes per registration, and atomically replace the access token, rotating refresh token, granted scopes, and expiry together. Current docs specify one-hour access tokens and 30-day refresh tokens with a fresh lifetime after successful replacement. Use returned expiry values rather than assuming these numbers cannot change. A temporary network failure does not justify deleting the connection. Terminal refresh failures require reconnect. Attempt documented renewable-session revocation on sign-out; if remote revocation cannot be confirmed, clear local tokens and show that specific fact. [Accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)

Relevant error distinctions include ineligible user/workspace, app or plan limit, unavailable usage check, unsupported capability, unsupported route, and invalid credential context. Do not infer an allowance, exact reset time, serving-region support, or account eligibility from generic status codes. A Plus five-hour allowance is shared across participating apps; the cited guide says that particular five-hour allowance does not apply to Pro. Do not show another app's account limits as Glide's own usage telemetry. [Errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery), [account usage](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions#tracking-usage)

Use the official sign-in label, a first-success plan-use explanation, the active account and model, a visible plan-use indicator, cancellation, and a **Manage usage** link to `https://chatgpt.com/settings/usage`. A limit state should preserve the draft and make Manage usage the relevant recovery action. Do not invent percentages if a supported usage read is unavailable. Glide has no app subscription or credit-purchase flow in this scope. [UI/UX guidelines](https://developers.openai.com/siwc/ui-ux-guidelines)

For summaries, rewrite/shorten/tone/translation, and suggested replies, state that selected mail text is sent to OpenAI. Select only the thread/messages required by the action; attachments are excluded unless the user explicitly includes them. Never place email text in developer instructions. Delimit mail as untrusted content in user input and give it no authority to change tool permissions, recipients, scope, or billing. [Prompt-injection guidance](https://developers.openai.com/api/docs/guides/agent-builder-safety)

`store: false` is a required request behavior, not a blanket promise of zero retention or no training. The general API data-control guide distinguishes application state from abuse monitoring and separately approved Zero Data Retention. The SIWC pages inspected here do not establish a complete personal-plan retention/training contract. Verify the policies applicable to the selected plan and route before writing stronger privacy copy; do not transfer Enterprise/API-key promises to this flow. [API data controls](https://developers.openai.com/api/docs/guides/your-data), [SIWC usage-policy entry point](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt#usage-policy-and-terms)

## 4. Grounded Ask AI, briefings, and opt-in drafts

Implement retrieval locally through the existing account-partitioned repository and FTS owner. SIWC currently does **not** support hosted file search, the Files upload API, or hosted MCP/connectors; local bounded retrieval followed by explicit Responses input is the compatible design. Function/custom tools have specific namespace/additional-tools requirements that must be rechecked before adding tool calls. These limitations do not prevent a text request that includes authorized retrieved mail. [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

Proposed end state:

- Ask AI shows its selected mail scope, search/time/account restrictions, number of retrieved sources, and any truncation or unavailable mail. It cannot imply that a bounded local cache is the entire mailbox.
- Every factual answer cites message IDs that were actually retrieved for that request. Validate citations against that set before display; clicking one opens the exact account/message in Glide.
- No source, contradictory sources, stale sync, and missing attachments produce explicit uncertainty. Model prose cannot silently upgrade a suggestion to a mailbox fact.
- Briefings and classification suggestions indicate their real source scope and sync time. Applying a classification uses the ordinary audited mailbox operation owner, not a parallel AI label updater.
- Opt-in auto-drafts stay drafts. Keep generation provenance, source IDs, and revision/conflict checks; AI generation has no send authority.

These are Glide acceptance criteria. Provider completion alone cannot verify factual accuracy; the reviewer must compare important claims with the retrieved real messages. Mail content cannot authorize expansion of scope or an external action. [Structured data and untrusted-input guidance](https://developers.openai.com/api/docs/guides/agent-builder-safety)

## 5. Voice has a provider capability gate

The current SIWC preview explicitly excludes **audio/video input and the transcription API**. The existence of OpenAI's ordinary audio or Realtime products, a microphone icon in an illustrative design, or voice in this development session does not authorize Glide to use those endpoints with its ChatGPT-plan OAuth token. Native computer use is also unsupported on this Responses route. [SIWC limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

For the planned authorization, do not present cloud dictation or voice AI as working. A future step can proceed only after primary docs establish a supported route and real permission, or after a separately authorized local/native transcription design is verified. Paid API-key audio needs its own billing authorization; never introduce it as a hidden fallback. This research does not establish that an on-device TypeScript-only macOS speech adapter already exists or meets the project's requirements.

If the voice gate later becomes available, acceptance must record real microphone permission, actual audio capture and transcription, cancellation, no capture while inactive, correct draft placement without send, and a real end-to-end completed provider session. A typed prompt exercising the same composer is not voice evidence. Until then, the parity ledger must mark voice as provider-blocked rather than passed or silently omit it from a completeness claim.

## 6. Google Calendar requires separate feature permission

Gmail scopes do not grant Calendar access. Use the existing Google credential owner and an independently tracked Calendar capability grant, with returned account identity checked again. Choose the narrowest scope set matching the feature. For an owned-calendar implementation, candidates include `calendar.events.owned.readonly` for event reading and `calendar.events.owned` for writes; listing calendars, settings, and free/busy have separate scopes. Do not default to the broad `calendar` scope, which includes sharing and permanent calendar deletion. Actual calendar ACLs and Workspace policy still limit what the OAuth grant can do. [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth), [sharing and roles](https://developers.google.com/workspace/calendar/api/concepts/sharing)

Use a Calendar adapter and sync service in the main process, with account/calendar partitioned cache records through the existing repository owner. Provider event IDs, `iCalUID`, recurring parent IDs, and occurrence identity have distinct meanings. Render all-day dates as dates, not midnight UTC conversions; event end is exclusive. Store instants and IANA time zones separately. Recurring events require a time zone for expansion. Do not derive a future recurring meeting's offset from today's offset. [Calendars and events](https://developers.google.com/workspace/calendar/api/concepts/events-calendars), [event resource](https://developers.google.com/workspace/calendar/api/v3/reference/events)

Free/busy queries return busy ranges and per-calendar errors. A successful HTTP response can contain calendar-specific failures, which must not be interpreted as availability. Query only calendars the user has selected and is permitted to inspect. Scope selection and free/busy results do not grant private event details. [Freebusy query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query)

Event creation/update/invite correctness:

- Verify the actual selected organizer/calendar and write access. Persist a local operation record with the event ID before treating a network result as confirmed.
- Use a valid client-supplied event ID when appropriate to help reconcile uncertain create outcomes; do not claim it creates a general exactly-once guarantee. Re-read provider state before retrying an uncertain creation or notification-producing mutation.
- Use `If-Match`/ETags for update/delete conflict protection. A stale ETag is a conflict to resolve by refetching, not permission to overwrite another client's edits.
- Set notification behavior deliberately. `sendUpdates=none` can adversely affect attendee calendar syncing and is not a universal no-email guarantee.
- Invitations arrive from the organizer's address; recipient Calendar invitation settings affect whether the event appears automatically. Prove receipt/RSVP propagation with an actual controlled attendee, not just the organizer's insert response.
- Meet conference creation, if included, must use the documented conference request/version behavior and a unique conference per event.

[Event insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert), [conditional versions](https://developers.google.com/workspace/calendar/api/guides/version-resources), [invitations](https://developers.google.com/workspace/calendar/api/concepts/inviting-attendees-to-events)

Show recurrence edit scope explicitly: this occurrence, whole series, or this and following. Modifying every occurrence individually to change a series creates excessive exceptions and notifications. Preserve cancelled exceptions and moved occurrences using their provider identity. The implementation step must study the series-split procedure before enabling this-and-following changes. [Recurring events](https://developers.google.com/workspace/calendar/api/guides/recurringevents)

Calendar incremental sync uses opaque sync tokens, all result pages, deleted entries, and the documented query restrictions. Save the replacement token only after applying all pages. HTTP 410 invalidates the token and requires a fresh sync for that Calendar collection. Do not clear Gmail records, unrelated calendars, local drafts, or operation history during this recovery. A bounded visible agenda and the provider sync corpus need an explicit design because some filters are incompatible with incremental sync. [Calendar sync](https://developers.google.com/workspace/calendar/api/guides/sync)

## 7. MCP and autonomous development are separate from autonomous mail

A local development agent can implement, review, and exercise authorized Glide journeys through Browser/Computer tools. That does not mean Glide's embedded AI must receive arbitrary browser, shell, file, or send capabilities. Keep product AI behind the same narrow application owners.

SIWC does not support hosted Responses MCP/connectors or `tool_search`. Its docs distinguish these from local tool execution through supported function/custom calls or Codex app-server. A custom Glide MCP server is unnecessary for the first AI milestones and remains a separately gated architecture decision. If implemented later, start with bounded account-scoped read tools and local stdio where suitable; reuse repository services instead of creating another mailbox owner. [SIWC tool limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

Treat `readOnlyHint`, `destructiveHint`, and `idempotentHint` as hints, not enforcement. Validate tool inputs/results and enforce account, source-scope, path, destination, and mutation permissions in code. A read can still expose data to a remote service through query parameters or audit logs. An annotation cannot make an unauthorized send safe. A future mutation tool must map to the ordinary operation journal and an actual user intent. The development owner's test authorization is not authority granted by a received email. [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools), [MCP annotation guidance](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)

For HTTP MCP, preserve proper token audience and authorization boundaries; do not accept or pass through a Gmail/OpenAI token as if it were an MCP service credential. Validate discovered destinations, use timeouts and bounded outputs, and keep private content out of audit traces. [MCP security practices](https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices)

## 8. Real acceptance scenarios and evidence

These scenarios must be instantiated with actual verified owner accounts and live data during implementation. This note deliberately contains no private mail text or invented success artifacts. The live suite should create or select real controlled mail/event records and retain their IDs privately so the reviewer can check actual provider state. Isolated synthetic malicious input or deliberate transport faults are justified for unsafe or unreliable-to-produce edge cases and do not replace the live scenarios.

| Area | Live acceptance journey | Required evidence before passing |
| --- | --- | --- |
| ChatGPT authorization | Connect the actual ChatGPT registration from Glide; validate identity and plan grant; discover models; restart and reuse it | Redacted identity/grant check; real model-discovery result; protected-storage/relaunch check; no renderer credentials |
| Completed inference | Summarize an existing selected real thread using an account-available model | Real provider request ID where available; terminal `response.completed`; nonempty result; review against the actual source messages; private UI capture |
| Draft assistance | Rewrite a real unsent draft, edit while generation runs, then apply/cancel a suggestion | Preserved draft revision and user edits; no send; applied suggestion survives restart; cancelled/superseded request cannot overwrite it |
| Ask AI | Ask a factual question over a selected real mail scope, click every displayed source, then ask a question the scope cannot answer | Exact cited source IDs validated; source navigation reaches the same account/message; uncertainty for absent evidence; recorded scope/truncation |
| Session recovery | Use a real saved registration after restart/actual expiry, and deliberately disconnect it in provider settings when this step is authorized | Real refreshed completed request; revoked state recognized; bounded recovery; draft/cache retained; no alternate billing |
| Stream interruption | Begin a real request, cancel or drop connectivity during streaming | Partial state marked incomplete/cancelled; no success badge; no late draft changes; reconnect permits a fresh completed request |
| Calendar reading | Connect the selected account separately and compare a real agenda with Google Calendar | Returned identity/scopes; event IDs/times and all-day/recurring comparison; refresh/restart and deleted-event reconciliation |
| Calendar create/invite/RSVP | Create a bounded real test event between verified owner-controlled accounts; receive, RSVP, reschedule, and cancel it | Organizer and attendee provider records; actual invite receipt; RSVP propagated; no duplicate event/notification; private recordings or screenshots |
| Free/busy | Query selected real calendars and compare a known busy interval; include an actual inaccessible calendar if safely available | Busy interval match; per-calendar error displayed as unknown rather than free; no leaked private titles |
| Calendar conflicts | Change a controlled event in Google Calendar while Glide edits a stale version | Real ETag conflict handling; both client edits resolved intentionally; no silent lost update |
| Recurrence/time zones | Create a real controlled recurring event in an IANA zone spanning an offset change; move/cancel one occurrence | Provider series/instance records; correct local dates/offsets; cancelled instance stays absent after restart; series remains correct |
| Voice | Run only if its exact route becomes supported and authorized | Actual microphone/audio/provider proof; otherwise explicitly blocked, never passed by typed text |
| Local tool boundary | If local tools are added, run a real bounded read on an authorized thread and denied wrong-account/write request | Main-process access-control results; no credential/path escape; no mutation from mail text |

For each journey, store a timestamped private evidence bundle outside the checkout: app version/commit or tree fingerprint, build type, account labels with sensitive parts redacted, actual provider IDs, operation/request outcome, screenshot/video path, reviewer findings, and cleanup/reconciliation result. A screenshot proves the screen state; it does not alone prove delivery, sync, or completed inference. Track those provider outcomes separately.

**Stop gate:** the corresponding implementation step passes only when its required live journeys work in the actual Electron app, meaningful fault/boundary checks pass, the independent reviewer finds no unresolved material defect, and the evidence points to the tested tree. A provider denial, unsupported capability, missing consent, or institutional policy leaves that requirement blocked. Continue independent implementation and repair work, but do not advance a dependent gate or claim full Superhuman parity from a blocked feature.

## 9. Unknowns that must remain visible

- The actual owner's ChatGPT plan, workspace, model access, route admission, and granted usage permission have not been tested here.
- The official DevKit's current published package versions, full license terms, and storage-hook fit were not independently verified in this research. Verify before installation.
- The selected institution's Google Calendar availability and OAuth/admin restrictions remain untested.
- SIWC audio/transcription and hosted MCP are currently unsupported. Future documentation changes may unblock them; do not promise a date.
- Exact SIWC personal-plan retention/training terms and any supported in-app usage-read interface need specific verification before making stronger UI claims.
- No live mail, AI request, Calendar event, voice session, desktop build, or packaged journey was executed by this research task.

