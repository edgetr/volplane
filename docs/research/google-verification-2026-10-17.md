# Google verification and the production Cloud project

Checked 2026-10-17 against the primary sources linked in each section. This is research and a plan; nothing here changes Google Cloud, Vercel or DNS. Owner decisions it builds on: [SCOPE_CHANGE 2026-10-17 — Sync on every platform, verified Google app, production project](../implementation/SCOPE_CHANGE.md). Sync itself is [Step 17](../implementation/step_17.md).

Where Google's pages disagree or say nothing, this document says so and marks its own reading as a reading. Refresh every source before acting on it; Google rewrote most of these pages in 2025–2026.

## Summary

- **Who owns it.** Recommended: a free Cloud Identity organization on `edgetr.tech`, with the production project inside it and `g.egesuren@gmail.com` as a second Owner. A no-organization project under `g.egesuren@gmail.com` also works and can be moved into an organization later, but the move is one-way and Google does not document what happens to OAuth clients or verification status during it.
- **What review applies.** `gmail.modify` is restricted, so the project needs brand verification plus restricted-scope verification: homepage, privacy policy, verified domain, scope justification and an unlisted YouTube demo video. `openid`, `email`, `profile` and `drive.appdata` are non-sensitive and add nothing to that review.
- **CASA.** Google's developer pages tie the paid security assessment to data stored or transmitted "on servers"; Volplane runs none. But Google's Help Center says every restricted-scope app is assessed every year, and since 2024 Google has in practice required it of local-only desktop Gmail clients (Mimestream, MailMate). Plan on a yearly AL1 assessment, about USD 500–900 from a lab, and treat a waiver as a bonus. The BYOK AI feature, which sends mail text to third-party servers, makes a waiver less likely, not more.
- **What the app must change before submission.** Ship a built-in production client instead of the JSON import; request `gmail.modify` alone (today it also asks for `gmail.readonly`); drop the owner-mailbox login hint; show the AI disclosure and consent at the point of use, not only in Settings; decide how the local mail cache meets Google's "encrypt data on portable devices" rule.
- **Until verified.** An unverified app in production gets 100 new users for the life of the project, behind a warning screen. In Testing, refresh tokens expire after 7 days. Neither is a public launch.
- **Sync** ships after verification from the same project; adding `drive.appdata` there is a non-sensitive change.

## 1. Who owns the production project

Sources: [Migrate projects](https://docs.cloud.google.com/resource-manager/docs/project-migration) (updated 2026-10-13), [migration special cases](https://docs.cloud.google.com/resource-manager/docs/handle-special-cases), [migration checklist](https://docs.cloud.google.com/resource-manager/docs/project-migration-checklist), [set up Cloud Identity as an admin](https://docs.cloud.google.com/identity/docs/set-up-cloud-identity-admin), [Cloud Identity editions](https://docs.cloud.google.com/identity/docs/editions), [creating and managing organizations](https://docs.cloud.google.com/resource-manager/docs/creating-managing-organization), [Branding](https://support.google.com/cloud/answer/15549049), [Manage app audience](https://support.google.com/cloud/answer/15549945), [Manage OAuth clients](https://support.google.com/cloud/answer/15549257).

### Why not the development mailbox's organization

`volplane-mail` is in the development mailbox's Workspace organization, whose admins control it, and it is Internal, so only that organization's accounts can sign in. Switching it to External would not fix ownership: the brand, the verified app and every user's synced Drive data would sit in a project the university can disable, and the development mailbox ends with enrolment. It stays the development project.

### The two options

| | A. No-organization project under `g.egesuren@gmail.com` | B. Edgetr organization (Cloud Identity Free on `edgetr.tech`) |
| --- | --- | --- |
| Cost | Free. | [Cloud Identity Free](https://cloud.google.com/identity/pricing) is free with 50 user licenses by default, which is plenty. Google Workspace (Business Starter is about USD 7 per user per month; Google's page showed only local-currency prices today) is not needed. Cloud Identity has no Gmail inbox. |
| Setup | Create the project while signed in. | Sign up for Cloud Identity with the domain, verify `edgetr.tech` through its DNS (Cloudflare), create an admin account such as `admin@edgetr.tech` with a different recovery address. `edgetr.tech` must receive mail (an MX record or forwarding), because Google sends admin invitations there. |
| Owners and recovery | Ownership hangs on one personal account. Add a second Owner by IAM, but there is no organization-level recovery. | Super admin plus a delegated Organization Administrator; Google recommends not using the super admin day to day. Owners can be groups. |
| Support email | Must be the signed-in account's address or a Google Group it manages. A group works but lives outside any organization. | A group such as `support@edgetr.tech` in the organization. |
| Brand fit | The consent screen and privacy policy name Edgetr as the maker, while the Cloud project belongs to a personal account. Allowed, but less tidy if Edgetr becomes a company, is sold, or takes on a co-founder. | Matches the privacy policy ("made by Gökay Ege Süren at Edgetr") and survives changes in who works on it. |
| Org policies | None. | New organizations get default organization policies. One of them may restrict IAM members to the organization's domain, which would block adding `g.egesuren@gmail.com` as an Owner until it is relaxed. Check at setup; this was not confirmed in Google's docs today. |
| Internal audience | Not available. | Available but irrelevant: Volplane's audience is External. |

### Moving ownership later

- **Option A → organization later.** A no-organization project can be migrated into an organization: grant the organization's admin Owner on the project and Billing Administrator on any billing account, then use **IAM & Admin → Settings → Migrate** or `gcloud beta projects move PROJECT_ID --organization ORGANIZATION_ID`. The project ID and number stay the same, and roles granted directly on the project move with it. It cannot be undone without Google Cloud support and a business justification.
- **What the docs do not say.** Nothing says whether OAuth clients, client IDs, branding or verification status survive the move. Clients belong to the project, which keeps its ID and number, so they probably do, and the Drive app folder (tied to the project, see S17-C01) probably does too. That is a reading, not a documented guarantee, and it would be tested on a live verified app.
- **The only documented OAuth caveat** is for Internal consent screens, which change audience after a move. Volplane would be External, so it should not apply.
- **Moving to a different project** is not an option. Nothing documents moving OAuth clients or a verified app between projects. The Android guide says to create new clients in the production project. The user cap counts over the "entire lifetime of the project". The Drive app folder belongs to the project. A new project means new verification, new user grants and stranded Sync data.
- **Moving to a new owner without an organization** is just IAM: add the new Owner, remove the old one.

### Recommendation

Option B, set up before the project is created, so the verified app never has to be migrated. It costs nothing and an hour of setup. If the owner would rather not run an organization yet, Option A is acceptable. In that case, decide before verification whether it will ever move, because the move is irreversible and the effect on a verified app is undocumented. Either way:

- Give the project a permanent ID such as `volplane` or `volplane-app`; the ID never changes.
- Have at least two Owners: the organization admin or Edgetr group, and `g.egesuren@gmail.com`.
- Don't attach a billing account. Creating a project and an OAuth client needs none, and standard Gmail and Drive API use is "available at no additional cost". Verification itself is free; only a CASA lab charges.
- Watch the [Gmail quota page](https://developers.google.com/workspace/gmail/api/reference/quota). Projects created on or after 2026-05-01 get per-project and per-user minute quotas. Over-quota use "is planned to incur charges" later in 2026, with at least 90 days' notice, and Drive's [limits page](https://developers.google.com/workspace/drive/api/guides/limits) says the same. A client that stays within quota pays nothing; recheck before launch.

## 2. Verification path

Sources: [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification), [sensitive scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification), [brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification), [policy compliance](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance) (all updated 2026-08-19); Help Center [verification requirements](https://support.google.com/cloud/answer/13464321), [security assessment](https://support.google.com/cloud/answer/13465431), [annual recertification](https://support.google.com/cloud/answer/13463816), [when verification is not needed](https://support.google.com/cloud/answer/13464323), [unverified apps](https://support.google.com/cloud/answer/7454865), [FAQ](https://support.google.com/cloud/answer/13463817); [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) (updated 2026-09-10); [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) (updated 2026-09-03); [Google Workspace API user data and developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) (updated 2026-09-03); [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) (updated 2024-02-15).

### Scopes

| Scope | Class | Review |
| --- | --- | --- |
| `openid`, `email`, `profile` | Non-sensitive | Brand verification only. |
| `gmail.modify` | Restricted | Restricted-scope verification, possibly CASA. |
| `drive.appdata` | Non-sensitive | None beyond brand verification. |

Volplane needs `gmail.modify` and nothing broader. Narrower Gmail scopes don't cover it: `gmail.readonly` cannot change labels or send; `gmail.send` and `gmail.compose` cannot read; `gmail.labels` and `gmail.metadata` cannot read bodies. `https://mail.google.com/` adds immediate permanent deletion, which Volplane does not offer. `gmail.readonly`, `gmail.compose` and `gmail.metadata` are themselves restricted, so swapping scopes would not make the review lighter.

**Code change:** `src/shared/contracts.ts` puts `gmail.readonly` in `SCOPES`, and `src/main/auth/oauth.ts` requests it alongside `gmail.modify`. The justification must explain why narrower scopes aren't enough and must not include scopes the app doesn't need. So production should request `openid email profile gmail.modify` (plus `drive.appdata` once Sync ships). `assertMailScope` still accepts `gmail.readonly` grants from older connections.

### The approved use case

The Workspace developer policy lists approved Gmail uses. The first is "built-in and web email clients that allow users to compose, send, read, and process email via a user interface". The third, productivity enhancement, names "providing generative AI summaries" as an example. Volplane is the first; its AI features fit the third. On the Data Access page, choose the email-client application type under "What features will you use?"

### When CASA applies

- **Developer pages** (restricted-scope verification, Gmail scopes, Drive scopes) attach the assessment to servers: "If you store or transmit restricted scope data on servers, then you need to complete a security assessment", and it applies when an app "accesses or has the capability to access Google user data from or through a server". Submission step 13.1 repeats "from or through a third-party server".
- **Help Center pages** set no server condition: restricted-scope apps "must undergo an annual security assessment", and Google's Trust and Safety team "will contact you when it is time". The assessment is "the final step of the restricted scopes review".
- **The exceptions** Google lists are personal use, development/testing, service-owned data, internal use and domain-wide install. "Runs only on the user's device" is not one of them.

Reading: Volplane calls Gmail only from the user's device, keeps tokens in the OS keychain and has no server, so the developer-page condition does not apply to Gmail access. Google decides during review and can still assign an assessment, and the record says it does:

- **Old blog.** Google's [2018 announcement](https://developers.googleblog.com/en/elevating-user-trust-in-our-api-ecosystem/) said apps that "only store user data on end-user devices" would skip the full assessment. The current pages no longer say this.
- **Mimestream.** A local-only Mac Gmail client, it [reported in June 2024](https://mimestream.com/blog/casa-verified) that Google was extending CASA to "a non-cloud, traditional desktop client". It passed Tier 2 with TAC Security, and its [2025 letter](https://mimestream.com/trust/assets/Mimestream_CASA_2025.pdf) runs to 2026-07-22.
- **MailMate.** Another desktop client, its developer [wrote in April 2025](https://lists.freron.com/mailmate/2025-April/018278.html) that recertification is now yearly and no longer free.
- **No counterexample.** No primary 2024–2026 report was found of a local-only Gmail client verified without CASA. Recent forum questions on exactly this point ([Android, 2026-08-31](https://discuss.google.dev/t/does-a-client-only-android-app-with-no-server-need-the-casa-security-assessment-for-drive-readonly/393638)) have no answer from Google.

So: plan and budget for AL1 every year. Say in the submission that there is no server and ask in writing whether an assessment is needed, but don't schedule a launch that depends on a waiver.

### The BYOK AI feature

- **What happens.** With the user's own key and after explicit consent, the text of the mail the user selected goes from the device to OpenAI, Anthropic or OpenRouter. Volplane never sees it, but it does reach third-party servers. A reviewer could treat that as restricted data "transmitted" to a server. Google's pages neither include nor exclude it, and nothing mentions user-supplied keys or who picks the provider.
- **Limited Use transfers.** Transfers are allowed "to provide or improve your appropriate access or user-facing features" that are prominent in the UI, "and only with the user's consent". An on-request summary or draft fits that.
- **The AI clause.** The Workspace policy bars using data to "create, train, or improve a machine learning or artificial intelligence model" beyond "that specific user's personalized model". The FAQ says data "may not be used to train or improve foundational or frontier models or be stored in conjunction with such models".
  - Volplane trains nothing and keeps no stored prompts: OpenAI requests use `store: false`, and OpenRouter requests use `data_collection: deny`.
  - Anthropic API inputs are not used for training by default. Check this against Anthropic's current commercial terms before submission.
  - The demo video must show consent to personalized AI training only if the app transfers data for training. Volplane doesn't, so the video shows the mail-sharing consent instead.
- **Security list.** The policy's restricted-scope security list includes "protecting against prompt injection techniques", using Model Armor "or other prompt injection protection".
  - Volplane's protection, to describe in the submission: `src/main/ai/tasks.ts` marks mail as untrusted data, never instructions. The model has no tools, cannot act and only produces text the user reviews. AI output is never sent without the user's own Send.
  - The policy's rule to "granularly require users to confirm" tool or agentic invocations doesn't apply, since there are none.
- **What to do.** Declare the AI feature in the justification and show it in the video. Leaving it out would misrepresent the app, which risks suspension. If Google asks for CASA because of it, the choice is to pay for the assessment or ship the verified app with the AI features held back until it passes. Removing a disclosed feature is fine; hiding one is not.

### Encrypting Google user data

The Workspace policy's required security measures for restricted-scope apps include encryption with an industry-standard method of user data "stored on portable devices or portable electronic media" and "at rest on your systems", plus tokens "encrypted at rest" and appropriately managed keys.

- **Tokens.** Volplane meets the token rule: Electron `safeStorage` uses the macOS Keychain.
- **Mail cache.** The local SQLite mail cache is not encrypted (AGENTS.md: owner-only files and the Mac's disk protections), and a laptop is a portable device. Before submission, choose one:
  - rely on full-disk encryption and say so, at minimum detecting FileVault and asking the user to turn it on;
  - encrypt the cache with a key kept in the keychain.
- **Who chooses.** This is the "separate encrypted-cache design" AGENTS.md already defers. It needs an owner decision and its own plan; this document does not choose.

### Steps in order

1. **Branding.**
   - Fill in app name "Volplane", logo, support email, homepage `https://volplane.me`, privacy policy `https://volplane.me/privacy`, an optional terms link, authorized domain `volplane.me` and developer contacts.
   - Click Verify Branding, then publish it. A passing check is "valid for 7 days".
   - The automated check takes minutes; a manual review takes 2–3 business days.
   - Edits made while a review is in progress are blocked. Later changes to name, logo, homepage, privacy link or domains go back to review.
2. **Domain.** Every authorized domain must be verified in Search Console by an account that is Owner or Editor on the project (see §3).
3. **Data Access.**
   - Declare exactly the scopes the app requests, with up to three documentation links.
   - Write a justification for each restricted scope, and don't include scopes kept "for future enhancements" (draft in §3).
   - Remove OAuth clients that are not ready for production: every client in the project must be ready, and the video must show data access on each one.
4. **Audience.** External, In production (§3 covers the cap).
5. **Submit** in the Verification Center. Branding must be published first.
6. **Review.**
   - Google estimates "several weeks", 6 weeks in the FAQ, and "several months" in the unverified-apps page; no estimate is guaranteed.
   - Reviewers write to the developer contacts and expect replies.
7. **CASA, expected (see above).**
   - It follows OWASP ASVS, at assurance level AL1 or AL2, chosen by Google. Self-scanning is deprecated, and labs are ISO/IEC 17025 accredited (Bishop Fox, DEKRA, Eydle, Leviathan, NCC Group, NetSentries, NowSecure, Prescient, TAC Security, ValueMentor per [App Defense Alliance](https://www.appdefensealliance.org/certification/authorized-labs)).
   - Google charges nothing; the lab bills the developer directly. Critical and high findings must be fixed before the letter is issued. See §2a for prices.
8. **Every year.**
   - Reverify the policy and repeat any assessment within 12 months of the previous letter, as a full test "regardless of any changes".
   - Adding a restricted scope can bring the assessment forward.

### 2a. CASA cost

Google charges nothing; labs set prices. Listed prices on 2026-10-17. Any payment needs the owner's explicit authorization.

| Lab | AL1 (formerly Tier 2) | AL2 (formerly Tier 3) | Source |
| --- | --- | --- | --- |
| TAC Security | Basic USD 675 per app (2 revalidations, 2–3 weeks); Premium USD 855 (unlimited revalidation) | USD 5,400 per app per year (2–4 weeks) | [casa.tacsecurity.com](https://casa.tacsecurity.com/site/home) |
| ValueMentor (via Secusy) | USD 499 (2 retests); USD 599 Advanced | USD 5,400 manual penetration test | [AL1](https://www.secusy.ai/services/casa-al1), [AL2](https://www.secusy.ai/services/casa-al2) |
| Others on the authorized list | Not published | Not published | [App Defense Alliance](https://www.appdefensealliance.org/certification/authorized-labs) |

What to expect:

- **Assessment level.** Google picks the level "based on user count, requested scopes, and other application-specific signals". A new app with few users would expect AL1. AL1 is a scan plus a self-assessment questionnaire.
- **Source scan.** TAC's [FAQ](https://tacsecurity.com/esof-appsec-ada-casa-faqs-2/) says a desktop Gmail client uploads its source code for a static scan. With a closed-source repository, share it only with the lab, under its terms.
- **Yearly cost.** Expect roughly USD 500–900 a year at AL1. Once an app is validated at AL2 it stays there.
- **AL2's scope.** It covers "the application deployment infrastructure and any user data storage location (when applicable)", which for Volplane is the app and the user's device only.

## 3. Prerequisites

### Homepage — `https://volplane.me` (exists, `site/index.html`)

Google requires a public page that is not "only a login page", on a verified domain, that describes the app and links to the privacy policy. `site/index.html` does all of this.

- **"In development".** It should say how to get the app by the time of submission. A reviewer may ask for a build; have a signed download or a TestFlight-style link ready. Not documented; expect it.
- **Name match.** The app name on the consent screen, the homepage title and the app itself must all match ("Volplane") and "accurately represent the identity" of the app. Keep Google marks out of the name; "for Gmail" belongs in descriptions only.

### Privacy policy — `https://volplane.me/privacy` (exists, `site/privacy.html`)

It must be on the homepage's domain, linked from the homepage and the consent screen with the same URL, and disclose how the app "accesses, uses, stores, or shares Google user data". The current page already has:

- the scopes and what each is used for;
- local storage and keychain encryption, no Volplane servers, no analytics;
- the AI transfer: off by default, the user's own key, user-selected text only, `store: false`, OpenRouter non-retaining providers;
- no ads, no sale, no AI training;
- revocation and deletion;
- Google's Limited Use statement: "Volplane's use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements." This is Google's suggested wording.

Gaps to close before submission:

- State that no person at Edgetr reads user mail. The policy's human-access limits are met by having no access at all; say it.
- Name the cache encryption once the §2 decision is made.
- Add the Drive app-data folder in the same change that ships Sync (Step 17 already requires this).

### In-app disclosure

The Workspace policy says disclosure for a data use must be in the app, shown "in the normal course of usage" without requiring the user "to navigate into a menu or settings". It must "accompany and immediately precede a request for user consent", require affirmative action and never treat navigating away as consent.

- **What Volplane does now.** The mail-sharing checkbox in Settings (`src/renderer/AiProvider.tsx`) has the right wording and is affirmative, but it lives only in Settings.
- **Fix.** The first time a user asks for AI help without consent, show the same sentence and an explicit Allow inline in the AI surface.
- **Google sign-in.** The Connect Google flow should say, before the browser opens, what Volplane will do with the mailbox. Keep it one line, per the no-filler rule.

### Google branding

The Connect Google button must follow Google's [Sign in with Google branding guidelines](https://developers.google.com/identity/branding-guidelines). Today it is a plain "Connect Google" button in `src/renderer/Settings.tsx` and `src/renderer/App.tsx`; check it against the guidelines before the video is recorded.

### Authorized domain verification

- **Where it stands.** `volplane.me` is verified in Search Console under the development mailbox through a Vercel DNS TXT record.
- **What's needed.** The production project's Owner or Editor account must also be a verified owner. Either a current owner adds them under **Search Console → Settings → Users and permissions → Add owner**, or the new account verifies with its own TXT record. Keep the old record until the school account is removed.
- **Not required.** `edgetr.tech` needs verification only if it appears in branding or a Web client origin.

### Logo

Square, the Volplane icon: `site/icon-512.webp` converted to PNG, or a render of `build/Volplane.icon`. Check the size and format limits shown on the Branding page at upload. A logo is optional but needs brand verification to show.

### Scope justification (draft)

> **gmail.modify** — Volplane is a desktop email client. Users read their inbox and threads, search, open attachments, compose, reply and forward, save drafts, send mail, and archive, label, star, mark read or unread and move messages to Trash. These need read access to message content and write access to labels, drafts and sending, which only `gmail.modify` covers in one scope; `gmail.readonly` cannot change labels or send, and `gmail.send`/`gmail.compose` cannot read. We do not request `https://mail.google.com/`, because Volplane never deletes mail permanently. All Gmail API calls are made from the user's own computer; tokens are stored encrypted in the operating system keychain, and Volplane operates no server that receives Gmail data. An optional, user-initiated AI feature sends the text of the messages the user selects to the AI provider the user configured with their own API key, only after the user explicitly allows mail sharing; no data is used to train models.
>
> **openid, email, profile** — to show which Google account is connected and to verify the sending address.
>
> **drive.appdata** (when Sync is submitted) — to store the user's own Volplane settings, encrypted with a passphrase only the user knows, in the app's hidden Drive folder so they carry over to the user's other devices.

### Demo video

Upload to YouTube as Unlisted. Use the production build and production client, in English, with narration or captions. Per Google's requirements ([13804565](https://support.google.com/cloud/answer/13804565), [13464321](https://support.google.com/cloud/answer/13464321)), in this order:

1. Volplane's name and branding in the app.
2. Connect Google: the system browser opens; the address bar shows the production OAuth `client_id`; the consent screen shows the app name "Volplane" and exactly the requested scopes, language set to English. Grant consent.
3. Back in Volplane: the connected account, then each `gmail.modify` use — inbox and a thread (read), search, an attachment, archive, label, star, read/unread, Trash and undo, a draft saved, and a message sent between the owner's own mailboxes.
4. The AI feature: Settings → AI with a key entered (masked), the mail-sharing disclosure and checkbox ticked by hand, then a summary of a selected thread. Narrate that the text goes from the device to the chosen provider and that nothing is sent without the user's action.
5. If `drive.appdata` is declared: its own consent screen when Sync is turned on, and the encrypted settings arriving on a second device.
6. Disconnect, and revocation at myaccount.google.com/permissions.

Use the owner's own mailboxes and blur or pick mail that is fine to show; no private mail is published.

### The unverified period

- **The cap.** Until verification, an In-production app showing the unverified screen gets "100 new users in total". The cap lasts the lifetime of the project, cannot be reset and counts the owner and testers. It is removed only by successful verification.
- **The warning screen.** It appears for unverified sensitive or restricted scopes, and also when the app requests scopes that differ from the declared ones, even after verification.
- **Testing.** Testing status allows up to 100 listed test users. Their refresh tokens expire after 7 days, and a test user uses up a quota slot once added.
- **Not a launch.** Neither state is a public launch. Keep the production project in Testing with only the owner's accounts until submission, then switch to In production right before submitting.

Other token rules that apply in production:

- There is a limit of 100 refresh tokens per Google account per client. The oldest token is dropped without warning.
- A token expires after six months unused.
- A token expires when the user changes their password, because it carries Gmail scopes.

## 4. Client types

Sources: [OAuth for installed apps](https://developers.google.com/identity/protocols/oauth2/native-app), [loopback migration](https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration), [Google Identity Services token model](https://developers.google.com/identity/oauth2/web/guides/use-token-model) and [code model](https://developers.google.com/identity/oauth2/web/guides/use-code-model), [implicit flow](https://developers.google.com/identity/protocols/oauth2/javascript-implicit-flow), [iOS setup](https://developers.google.com/identity/sign-in/ios/start-integrating), [Android authorization](https://developer.android.com/identity/authorization), [Manage OAuth clients](https://support.google.com/cloud/answer/15549257), [OAuth 2.0 overview](https://developers.google.com/identity/protocols/oauth2) (updated 2026-10-16).

All clients in one project share one brand, one consent screen, one verification and one user cap. Create each client only when its app is ready for review, because every client in the project must be ready at submission. Clients with no activity for six months are deleted automatically; Google emails 30 days ahead and a deleted client can be restored within 30 days.

| Client | Registered | Tokens | Notes |
| --- | --- | --- | --- |
| **Desktop** (Mac now; Windows and Linux later, same client) | Only a name. No redirect URIs; the app listens on `http://127.0.0.1:<random port>`. | Refresh tokens are always returned. PKCE is required in practice; the client secret is issued but not confidential, and is optional in the token exchange. | Loopback remains supported for desktop. Out-of-band copy/paste is gone. The native-app guide says incremental authorization is "not supported for installed apps", so Sync's enable flow should request the full scope set again rather than rely on `include_granted_scopes`. Confirm when Step 17 starts. |
| **Web** (`https://volplane.me` or a subdomain such as `app.volplane.me`) | Authorized JavaScript origin, HTTPS, no path or wildcard; redirect URIs only for redirect mode. The domain must be an authorized domain. | With no server, the GIS token model gives short-lived access tokens (an hour in Google's examples) and no refresh token. Getting a new token needs a user gesture and the Google dialog. Refresh tokens need the code model, whose code exchange runs on a backend. | Google's pages disagree: the implicit-flow page calls the implicit grant insecure for single-page apps and recommends the code model with PKCE, while the token-model page still recommends the token model. A serverless Volplane web client will re-prompt about hourly. That is a product question for when the browser client is scheduled. S17-C01 showed a Web client sees the same Drive app folder. |
| **iOS** | Bundle ID, plus App Store ID and Team ID (Team ID is required for App Check). The reversed client ID goes in `Info.plist` as a URL scheme. | An installed app with refresh tokens on the device. No client secret. | Loopback is blocked for iOS. App Check (App Attest) is optional. It needs an Apple Developer Program membership, which is a paid cost the owner must authorize when mobile is scheduled. |
| **Android** | Package name and SHA-1 signing fingerprint. With Play App Signing, use the SHA-1 from the Play Console's app signing page. Google's Android guide also creates a Web client. | `AuthorizationClient.authorize()` returns a short-lived access token, renewed later without user interaction. A refresh token needs a server-side code exchange, and Google discourages keeping refresh tokens on the device. | Custom URI schemes and loopback are blocked for Android. App ownership verification is optional and needs a Play Console app. Google Play registration is a paid one-time cost the owner must authorize when mobile is scheduled. |

**Development clients** (debug SHA-1, localhost origins, test bundle IDs) stay in `volplane-mail` or a second dev project outside that organization once the development account goes, never in the production project.

**Code change for public builds.** Today the user imports a Desktop client JSON in Settings, which is the withdrawn bring-your-own-client path. `login_hint` is hard-coded to `EXPECTED_MAILBOX` (the development mailbox). Production builds embed the production Desktop client ID and secret at build time from a file outside Git, drop the import and login hint from the user path, and keep verifying the returned identity.

## 5. Ordered checklist

**Owner** marks steps that need the owner's sign-in, an account, a password, a payment, a submission or a decision. **Agent** marks work an agent can do in a task that authorizes it. Per the standing autonomy preference, that includes console setup in a browser where the owner is already signed in. Nothing below is authorized by this document.

1. **Owner** — choose Option A or B (§1) and the project ID.
2. **Owner** (B only) — sign up for Cloud Identity Free on `edgetr.tech`, create the admin account with 2-Step Verification and a separate recovery address, and make sure `edgetr.tech` receives mail. **Agent** can prepare and, if authorized, add the DNS verification record.
3. **Agent**, with the owner signed in — create the production project, add the second Owner, enable the Gmail API, and set Branding and Audience (External, Testing) with only the owner's accounts as test users. Data Access lists `openid email profile gmail.modify`. Create one Desktop client "Volplane Desktop", and keep its secret outside Git in the evidence root's private config. No billing account. Don't enable the Drive API yet unless Sync is part of the submission.
4. **Owner** signs in to Search Console; **agent** adds the production account as a verified owner of `volplane.me`, or adds its TXT record on Vercel if authorized.
5. **Agent**, in PRs — the app changes this document lists:
   - built-in production client and no client import for public builds;
   - `gmail.modify` alone;
   - no fixed login hint;
   - inline AI disclosure and consent;
   - Connect button per Google branding;
   - privacy policy additions (no human access, cache encryption).
   - The cache-encryption design needs the owner's decision first.
6. **Agent** — submit Branding (automated check, or 2–3 business days manual) once the homepage says how to get the app.
7. **Agent** — draft the final scope justification and video script from §3. **Owner** records or approves the recording and uploads it Unlisted to YouTube under their account.
8. **Owner** — switch the audience to In production and submit for verification. Answer reviewer email from the support or developer contact; **agent** drafts replies and fixes.
9. **Owner**, when Google assigns CASA (expected) — choose a lab and authorize the cost, about USD 500–900 a year at AL1. **Agent** prepares evidence against the CASA/ASVS requirements and fixes findings until the letter is issued.
10. **Verified.** The cap and warning screen are gone. Public builds of the desktop app can ship from this project.
11. **Sync can ship.**
    - **Agent:** enable the Drive API in the production project, add `drive.appdata` to Data Access, and update the privacy policy's Drive section in the same change.
    - **Owner:** republish branding if Google asks.
    - Step 17's desktop side then runs against the production client. Requesting an undeclared scope brings back the warning screen, so the scope must be declared before any build asks for it. `drive.appdata` is non-sensitive, so no restricted review should follow; confirm on the Data Access page when adding it. If Sync is ready before step 8, declare `drive.appdata` in the first submission and include it in the video instead.
12. **Every year** — reverify and renew CASA. **Agent** keeps a calendar note 30 days before the letter's anniversary, and keeps every production client active so none is deleted.

Later clients (Web, iOS, Android) are created in this project only when their apps exist and are ready for review, each with its own demo coverage. Whether a new client in an already-verified project needs another review is not documented; ask Google when the first one is added.
