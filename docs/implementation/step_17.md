# Step 17 — Volplane Sync: settings and API keys follow the Google account

Follow [PROCESS](PROCESS.md); evidence kinds are defined there. Owner decision: [SCOPE_CHANGE 2026-10-17 — Volplane Sync planned](SCOPE_CHANGE.md).

**Planned, not scheduled.** This step is not part of Mac acceptance. It comes after Step 15 and ahead of the Windows and Linux ports. It joins `manifest.json` (criteria S17-C01–C08, feature F065) when the owner schedules it, so Step 15's final gate does not require it early. No app code is written until then. The S17-C01 gate was run early, on 2026-10-17, and passed: the Drive app folder belongs to the Cloud project, not to one OAuth client.

## Required end state

A user turns on Sync on one device, signs into the same Google account on another device and enters one passphrase. Their Volplane setup then arrives without retyping anything: appearance, AI provider, model, effort and API keys, snippets, signatures, splits, importance corrections and writing preferences. Everything is stored as ciphertext in the user's own Google Drive app-data folder; Volplane runs no server and stores nothing. Each device signs into Google itself, keeps its own copy of the keys in its own credential store, asks for AI mail-sharing consent itself and runs only its own send-later deliveries. Sync covers every Volplane client: desktop on Mac, Windows and Linux, the browser client and the mobile app ([owner decision](SCOPE_CHANGE.md)). This step builds the versioned file format and the desktop side; each later client implements the same format. Users never open Google Cloud Console: Sync rides on Volplane's own verified OAuth app.

## Research and sources

- [Drive: store application-specific data](https://developers.google.com/workspace/drive/api/guides/appdata) — `appDataFolder` is hidden from the Drive UI and from other apps, and is reached with the non-sensitive `drive.appdata` scope. The user can delete it, and it goes when the app is uninstalled from Drive. Google says only "the application that created the data" can read it, without defining "application". S17-C01 showed on 2026-10-17 that it means the Cloud project: a Desktop client and a Web client of `volplane-mail` read and wrote the same folder.
- [Drive API scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) — `drive.appdata` is listed as non-sensitive, needing basic app verification only; it does not change the restricted-scope review that `gmail.modify` already triggers.
- [Drive files reference](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) — list with `spaces=appDataFolder`, create with `parents: ["appDataFolder"]`, media update, `alt=media` download and delete. Whether v3 honours conditional writes (`If-Match`) was not confirmed on 2026-10-17; the design below does not depend on them.
- [OAuth for installed apps](https://developers.google.com/identity/protocols/oauth2/native-app) — Sync asks for `drive.appdata` only when it is turned on, adding it to the existing grant; confirm the incremental-authorization parameters for Desktop clients at implementation time.
- [Node crypto](https://nodejs.org/api/crypto.html) — `scrypt` and AES-256-GCM, so no new dependency. Node's default `maxmem` (32 MiB) must be raised for the parameters below.
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) — scrypt minimum N=2^17, r=8, p=1.
- Hybrid logical clocks (Kulkarni et al., 2014) — merge stamps that keep causal order when device clocks disagree.

Refresh these against the live docs when implementation starts.

## Implementation and ownership

- **Gate (S17-C01) — passed 2026-10-17.**
  - **Setup:** the Drive API was enabled in `volplane-mail` and `drive.appdata` was added on its Data Access page (both kept). A throwaway local script signed in as the development mailbox with the real "Volplane Desktop" client (loopback, PKCE, its client secret), found the app folder empty and wrote a test file.
  - **Web client check:** a temporary Web client in the same project ran Google's browser-only token flow, which needs only a client ID, on a localhost page.
  - **Result:** the Web client listed the Desktop client's file, then wrote its own, and the Desktop client listed that one too. So sharing works in both directions, and the folder belongs to the project.
  - **Cleanup:** both test files were deleted (the folder listed empty afterwards), and the Web client was deleted (Google keeps it restorable for 30 days).
  - **Evidence:** `step_17/s17-c01-dd1757e5c840.json` in the evidence root.
  - **Side effects:** the Volplane Desktop grant for the development mailbox now also includes `drive.appdata`, which Sync needs anyway. It was not revoked, because revoking at Google removes the whole grant and would disconnect the app. The refresh token Google issued to the script lived only in its memory and was never stored.
  - **Browser and mobile:** Web, iOS and Android clients in the same project can join Sync. The test also showed Drive list, multipart create and delete work from page JavaScript, with a token from the browser-only flow.
  - **Desktop clients need their secret:** a code exchange without it is refused with "client_secret is missing".
  - **The folder is tied to the project.** Sync must ship from the Cloud project Volplane will be verified under. Moving to another project later would strand every user's synced data, and they would set up Sync again from one device. Owner decision: Sync ships from a production project created outside the development mailbox's organization, the one Google verifies and the one every client lives in; `volplane-mail` (the development mailbox's organization, Internal) stays the development project.
- **Scope.** Sync is off by default. Turning it on asks Google for `drive.appdata` on top of the existing grant; the first Gmail connect never asks for it. `assertMailScope` accepts it as optional. Declining leaves mail untouched and Sync off. One Google credential carries both scopes through the existing credential owner; Gmail and Drive calls stay in separate adapters.
- **Files.** Everything lives in `appDataFolder`:
  - `keyring.json` — format `volplane-sync/1`, the KDF name, parameters and salt, the data key wrapped by the passphrase key, a keyring generation and the list of removed device IDs.
  - `device-<id>.json` — one per device, written only by that device. A plaintext header (format, device ID, keyring generation) and one AES-256-GCM payload holding everything else, including the device's name and platform.
  - No mail content anywhere: no bodies, subjects, attachments, message headers, tokens or Google credentials. Addresses appear only where the user typed them into a split or correction rule.
- **Encryption.** On first enable the device generates a random 256-bit data key and wraps it with a key derived from the passphrase (scrypt N=2^17, r=8, p=1, 16-byte random salt; parameters stored in the keyring so they can be raised later). Payloads use AES-256-GCM with a fresh 96-bit nonce per write. The associated data binds the Google account ID, device ID and file kind, so a payload cannot be moved between accounts, devices or files. A wrong passphrase fails the wrapped key's authentication tag and stores nothing. Each device keeps the unwrapped data key in its own Keychain-encrypted record (`sync-key.encrypted`, `ProtectedRecord`, `0600`), so the passphrase is typed once per device; the passphrase itself is never stored. Passphrases are at least 12 characters.
- **What syncs.** Theme, density and text scale; the active AI provider and, per provider, its key, model and effort (applied through `keys.ts`); snippets, signatures and their image bytes (capped per file); saved splits and local importance corrections; writing preferences. **Never synced:** notification, preview and badge settings (per device), the AI mail-sharing consent (each device asks), Google credentials, the mail cache, drafts (Gmail owns them), the operation and send journals, and the notification high-water mark.
- **Merge.** Each synced value carries a hybrid-logical-clock stamp and the writing device's ID. For every value the highest (stamp, device ID) wins. Deletions are tombstones kept for 90 days. Each device writes only its own file, so device files never race. A remote change applies through the owner of that data (`desktop.ts`, `workflow.ts`, `keys.ts`) in one SQLite transaction plus one vault write; a payload that fails validation applies nothing. A key arriving from another device keeps its source's `verifiedAt`; if the provider later rejects it, the existing `reconnect` path applies. There are no conflict dialogs: the last write to each value wins.
- **Keyring writes.** Only first enable, a passphrase change and a device removal write the keyring. Because conditional writes are not confirmed, the writer re-reads after each write, and a lost race resolves as follows:
  - the higher keyring generation wins;
  - removed-device lists merge by union;
  - a device whose passphrase change lost asks for the passphrase again;
  - when two devices enable Sync at once on an empty folder, the keyring with the earliest `createdTime` stays and the other device re-encrypts under it.
- **Schedules.** Every reminder, snooze and send-later records its owning device.
  - Send-later runs only on its owner. Other devices show it read-only with the owner's name and that it runs only while that device is awake with Volplane open.
  - Snooze and reminders change only what the inbox shows, so other devices apply the same hide and return from the synced deadline without owning anything. Edit and cancel happen on the owner.
  - Schedule entries carry thread and draft IDs and deadlines, never mail text.
  - If another device edits a scheduled draft, the owner's existing final guard (intent generation, draft version, newer replies) holds the send as Overdue instead of sending stale text.
  - Moving a schedule to another device is out of scope.
- **Cycle.** Sync runs:
  - when it is turned on and at app start;
  - about 5 s after a local change;
  - on window focus;
  - every 5 minutes while the app runs.

  Each run lists the folder and downloads only files whose Drive `version` changed. Drive failures (offline, a revoked scope, 429, 5xx, an oversized or foreign file) show in the Sync status and never block mail or AI. A newer format version is refused with "Update Volplane to sync".
- **Devices.** Settings lists devices with name, platform and last sync.
  - **Remove** deletes that device's file and adds its ID to the keyring's removed list. A removed device that comes back online stops syncing and erases its sync key. Removing a device does not erase keys already on it; the UI says so and points to rotating the provider key and changing the passphrase.
  - **Change passphrase** generates a new data key and re-encrypts; other devices ask for the new passphrase.
- **Off and reset.**
  - **Turn off Sync** on a device: syncing stops, the local sync key is erased and this device's file is deleted. Local settings stay.
  - **Delete synced data** removes every file in the folder; other devices turn Sync off with a notice.
  - **Forgotten passphrase:** it cannot be recovered, because no server holds anything. Reset Sync deletes the synced data and starts over from the current device's settings.
  - **Disconnecting Google** stops Sync and erases the sync key along with the account's credentials.
- **Owners.**
  - New `src/main/sync/`: `drive.ts` (Drive adapter), `crypto.ts`, `service.ts`.
  - Sync state (device ID, stamps, last-seen file versions) in the SQLite repository, partitioned by account.
  - The validated format in `src/shared/sync.ts`; typed IPC for status, enable, passphrase and devices.
  - The renderer receives status and device metadata only — never the passphrase, a derived key, the data key or an API key.
  - The same change amends AGENTS.md: Sync becomes the only way besides pasting for a key to reach a device, still only through `keys.ts` and only after the passphrase.
  - The privacy policy on volplane.me describes the Drive folder in the same change that ships it.

## Product Design and UI guidance

One Settings section, "Sync", following R08 and [DESIGN.md](../design/DESIGN.md):
- **Off:** a Turn on action.
- **Passphrase dialog:** create (passphrase and confirm) when the folder has no keyring, enter (passphrase) when it has one. One sentence that a lost passphrase cannot be recovered; that is essential recovery information, not filler.
- **On:** last sync time, Sync now, the device list with Remove, Change passphrase, Turn off, and Delete synced data, which asks for confirmation because it affects other devices.
- **Schedules:** read-only schedule rows from another device show that device's name.
- **Commands:** "Sync now" and "Open Sync settings" go in the command registry.

## Real acceptance matrix

Two devices means the owner's Mac under two macOS user accounts (separate Keychains and app data); a second computer counts once the ports exist. Passphrases and keys used in checks never appear in evidence, chat or the repository.

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S17-C01 | Gate: a file written to `appDataFolder` by the Volplane Desktop client is or is not visible to a Web client in the same Cloud project. The result is recorded here, the browser and mobile consequence is written down, and the test file and Web client are removed. **Passed 2026-10-17: visible in both directions** (see Gate). | command |
| S17-C02 | Turning on Sync adds only `drive.appdata` to the existing grant; declining leaves mail working and Sync off. The raw Drive files contain no API key, setting value, mail text or token in readable form. The sync key sits in a Keychain-encrypted `0600` record, and the renderer bridge never exposes the passphrase, a derived key or an API key. The packaged build loads with Sync on. | security, desktop, packaged |
| S17-C03 | On the second device, connecting the same Gmail account and entering the passphrase brings over appearance, provider, model, effort, keys, snippets, signatures, splits, corrections and writing preferences. Notification settings, mail-sharing consent and Google credentials do not come over. After consenting on that device, the synced OpenRouter key completes a free-router summary with zero recorded cost. A wrong passphrase is rejected and nothing is stored. | desktop, ai_completed |
| S17-C04 | The same value changed on both devices while offline converges to the later stamp after reconnecting. Deletions propagate. A payload that fails validation applies nothing. Unit tests cover merge order, clock skew and tombstone expiry (supplemental). | desktop, command |
| S17-C05 | A send-later created on device A shows read-only on device B with A's name and is delivered exactly once, by A, between the owner's mailboxes. B never sends it. Editing the scheduled draft on B makes A hold it as Overdue. A snooze set on A hides the thread on B until its deadline. | gmail_sender, gmail_recipient, timer, desktop |
| S17-C06 | Changing the passphrase on A makes B ask for the new one. A removed device stops syncing and erases its sync key. Turn off, Delete synced data and Reset Sync behave as specified, and local settings stay intact. | security, desktop |
| S17-C07 | Offline, revoked scope, 429, 5xx, an oversized file, a foreign file and a newer format version each show an honest Sync status and never block mail or AI. No key or passphrase appears in traces, logs or error text. | security, command |
| S17-C08 | Native captures of the Sync section (off, passphrase create and enter, on with two devices, error), a read-only schedule from another device and the device removal confirmation match DESIGN.md. | visual |

## Assigned personal feature closure

- **F065 — Volplane Sync:** Settings, AI keys and writing setup follow the user's Google account between devices through the user's own Drive app-data folder. Everything is encrypted under a passphrase only the user knows, with no Volplane server. Send-later stays with the device that owns it.

## Blockers and cost

No cost. The Drive API is free within quotas, and the files are a few kilobytes of the user's own Drive storage. The Drive API and the `drive.appdata` scope are already set up in `volplane-mail` (2026-10-17). Still needed from the owner:
- a second macOS user account or a second computer;
- the production Cloud project, outside the development mailbox's organization and verified by Google, before Sync reaches any public user. It needs its own Drive API and `drive.appdata` setup.

Development and the owner's checks run in `volplane-mail`, which only that organization's accounts can use. The browser and mobile clients themselves are later work; they read the same format.
