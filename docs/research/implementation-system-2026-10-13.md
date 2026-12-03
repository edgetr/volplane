# Glide implementation-system and extended-provider research

Checked **2026-10-13**. This note records primary-source contracts and implementation choices for the numbered workflow. It does not report executed Glide steps, providers, deployments or devices.

## Agent execution and independent gates

Official Codex documentation supports scripted `codex exec`, JSONL events, schema-constrained final output and `--output-last-message`. Current local CLI help also exposes those options, top-level `--ask-for-approval never`, `--sandbox workspace-write` and `--add-dir`. A fresh invocation supplies a separate session rather than resuming the implementer's history. The planned runner uses this to separate implementation from review; schema conformance alone cannot prove the report is true. [Non-interactive mode](https://developers.openai.com/codex/noninteractive), [developer command reference](https://learn.chatgpt.com/docs/developer-commands#codex-exec)

The official iterative-repair example separates findings, repair and validation, retains per-attempt records and stops for passing validation, exhausted attempts, stalled progress or an external decision. Glide adopts structured feedback, bounded retries and private audit trails as engineering choices. Unlike a notebook pass flag, a Glide gate additionally requires actual native/provider/recipient evidence and an independent reviewer. [Iterative repair loops](https://developers.openai.com/cookbook/examples/codex/build_iterative_repair_loops_with_codex)

Local verification during authoring established Node **22.22.3** and an installed `codex` CLI with the required help options. The runner uses erasable TypeScript and Node built-ins, without another dependency/runtime installation. Type stripping executes eligible `.ts` syntax; it does not typecheck. Runtime gate tests and a separate typecheck are therefore distinct evidence. Do not copy a documentation's newer runtime number into project dependencies. [Node TypeScript support](https://nodejs.org/api/typescript.html)

The runner inherits existing authenticated CLI configuration and uses workspace-write plus the private evidence directory; it never adds approval/sandbox bypass flags, changes global configuration, copies auth files or supplies API billing credentials. Tool availability can differ from the Codex desktop task. It must report blocked if native/browser/provider tools cannot produce required evidence; the in-app execution prompt uses the same evidence gates. Authenticated browser access, CLI availability and structured output support were verified separately from actual autonomous app implementation, which this authoring task does not run.

## Electron and packaged evidence

Electron recommends isolating untrusted content, keeping Node privileges away from remote content, sandboxing renderers, restrictive navigation/permissions and validating IPC senders. The exact app bridge/sanitization/isolation must be exercised; a renderer screenshot does not prove these boundaries. [Electron security](https://www.electronjs.org/docs/latest/tutorial/security)

Native Node modules require an Electron-compatible build and packaged dependency loading. Playwright's Electron API is documented as experimental. Tests may automate the actual Electron journey, but successful dev launch/build does not establish the installed `.app` on another architecture. [Native modules](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules), [Playwright Electron](https://playwright.dev/docs/api/class-electron)

The first implementation's live package manifest currently chooses electron-builder v26. The official site now documents v27 signing options under `mac.sign`; the versioned v26 documentation retains the earlier structure. Use docs matching the installed version and inspect actual signing/native behavior. Private local `.app` verification does not require claiming App Store/notarized public distribution. No signing identity, security-setting change or release is performed in this documentation task. [Versioned v26 macOS configuration](https://www.electron.build/v26/docs/mac/), [current macOS configuration](https://www.electron.build/docs/mac/)

SQLite FTS5 is a search index mechanism, not an independent owner of mailbox facts. Persistent drafts/preferences/journal and account-partitioned message/thread records remain behind one repository. Validate migrations on a private copy of actual data, crash acknowledgment and restoration. [FTS5](https://www.sqlite.org/fts5.html), [SQLite atomic commit](https://www.sqlite.org/atomiccommit.html)

## Additional Gmail behavior

Out of Office is an actual provider setting; `users.settings.updateVacation` requires `gmail.settings.basic`, separately from ordinary `gmail.modify`. Implement explicit capability and restore test settings. A real unattended responder can contact others, so live testing must use an appropriate controlled test scope/account; do not enable an ordinary inbox-wide responder merely for a screenshot. [Update vacation](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings/updateVacation)

List-Unsubscribe URLs are untrusted and cannot be prefetched as operations. RFC 8058 specifies user-triggered one-click behavior and distinguishes it from ordinary resource retrieval. Respect action intent and URL validation; an HTTP response is not proof the publisher stopped future mail. [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)

## CRM contracts that can drift

The actual opened HubSpot latest overview reports **2026-09** APIs; a search result still mentioned 2026-03. Do not pin a legacy path from a snippet. Each implementation must verify the current version, actual scopes and account edition. A real returned record/edit/rollback or ingestion receipt is required; cards populated with sample contacts do not qualify. [HubSpot latest API overview](https://developers.hubspot.com/docs/api-reference/latest/overview)

Salesforce's current REST authorization page says new connected-app creation is restricted starting Spring 2026 and recommends external client apps. Verify the actual org route and permissions rather than blindly following older connected-app instructions. [Salesforce authorization](https://developer.salesforce.com/docs/platform/api-rest/guide/intro-oauth-and-connected-apps.html)

Pipedrive documents app registration and OAuth grants. Its webhook delivery requires a publicly reachable subscription URL and has independent scopes/permissions. Neither an OAuth guide nor Gmail access establishes available CRM accounts. Preserve the Superhuman Pipedrive edit/display documentation conflict until actual supported behavior resolves it. [Pipedrive OAuth](https://developers.pipedrive.com/docs/api/v1/Oauth), [Pipedrive webhooks](https://developers.pipedrive.com/docs/api/v1/Webhooks)

## Microsoft and platform extensions

Graph message delta is folder-specific and returns opaque pagination/delta links. A Gmail history cursor cannot be reused for Outlook. `sendMail` uses delegated Mail.Send and returns `202 Accepted`, explicitly not a completed delivery guarantee. Destination receipt and reconciliation remain required. [Graph delta messages](https://learn.microsoft.com/en-us/graph/delta-query-messages), [Graph sendMail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0)

iOS/Android are separate native lifecycle/permission/notification targets. React Native is a possible TypeScript companion, not a chosen installed runtime. Research current runtime/security stores and Mobbin mobile references before architecture selection. Simulators cannot certify physical-device push/background behavior. Actual devices/provider grants are not established by this research. [React Native accessibility](https://reactnative.dev/docs/accessibility), [Apple notifications](https://developer.apple.com/documentation/usernotifications), [Android notifications](https://developer.android.com/develop/ui/views/notifications)

## Hosted capabilities, enterprise controls and completion limits

Always-on send, recipient-accessible booking, collaboration and tracking need actual remote execution/endpoints and independent-client proof. A static local page or duplicate renderer cannot demonstrate these semantics. The future step must make the architecture and target reviewable, obtain actual authorized deployment/access, and preserve core mailbox owners. None of those services are created by this plan. See the [Superhuman inventory](implementation-superhuman-2026-10-13.md) for first-party workflow sources.

Customer-managed encryption uses a distinct key layer. Google's envelope design wraps locally used data keys with a managed key; IAM limits key operations by principal/resource. Electron credential encryption is not this enterprise capability. Exercise only dedicated test keys with reversible denial/recovery; never destroy real keys or claim Superhuman's vendor certifications. [Envelope encryption](https://docs.cloud.google.com/kms/docs/envelope-encryption), [KMS IAM](https://docs.cloud.google.com/kms/docs/iam), [SCIM protocol](https://www.rfc-editor.org/rfc/rfc7644)

The final acceptance target is dated functional reference parity over explicitly tested accounts/platforms/providers, with zero open mandatory rows. The workflow cannot manufacture unsupported audio access, unavailable accounts, user-only consent, hosting/hardware or evidence of proprietary internals. Unavailable requirements remain blocked; a partial personal desktop milestone may be useful but must not be called everything implemented. Current first-party text, Mobbin images and planning documents are research evidence only.
