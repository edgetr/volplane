# Personal workflow integration — 2026-10-15

Implementation research and decisions; this document is not a passing app receipt.

## Refreshed primary facts

- Electron 44.7.0 documents native `context-menu` selection text and its originating frame. Main can inspect direct frame identity, document URL/origin, name, process and frame token. Frame-tree-node identity represents a frame lifetime rather than a document revision. [Pinned webContents](https://raw.githubusercontent.com/electron/electron/v44.7.0/docs/api/web-contents.md), [pinned WebFrameMain](https://raw.githubusercontent.com/electron/electron/v44.7.0/docs/api/web-frame-main.md).
- The pinned Electron execution implementation honors Chromium JavaScript content settings. The linked sandboxed script restriction makes injected selection extraction unsuitable for the no-scripts reader. This is a source-based inference, not an observed runtime rejection. Glide instead uses native context-menu selection text without injecting code or loosening sandbox/CSP. [Pinned implementation](https://raw.githubusercontent.com/electron/electron/v44.7.0/shell/browser/api/electron_api_web_frame_main.cc), [HTML iframe sandbox](https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox).
- Gmail labels belong to messages; thread label projections cannot prove that multiple conditions matched the same message. [Gmail labels](https://developers.google.com/workspace/gmail/api/guides/labels).
- The existing `gmail.modify` grant supports read-only `sendAs.list`; it does not authorize a settings update feature. Glide keeps its verified primary From and local signature content. [sendAs.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs/list).
- Tiptap content replacement supports explicit update-event control; programmatic durable-draft replacement keeps `emitUpdate: false` so observation does not become another edit. No new dependencies were adopted. [Tiptap setContent](https://tiptap.dev/docs/editor/api/commands/content/set-content).

## Chosen behavior

The default saved views are Important, Other and Starred inbox. Important uses any delivered inbox message bearing Gmail IMPORTANT; Other is its complement. A local account/conversation correction overrides this classification until reset. Custom conditions apply together to one delivered inbox message, then aggregate by any matching message. Custom views may overlap. Counts and reachable rows use the same complete downloaded inbox universe, including cache entries beyond the older 400-row Inbox projection. Saved views never mutate Gmail. Empty saved views stay visible unless hidden or inactive.

The SQLite repository remains the only durable owner. Reusable content is private per account. Files are copied into independent draft ownership with fresh IDs/CIDs, so library deletion cannot remove inserted bytes. A plain source is converted from its active plain body when saved; dormant rich content is not revived. Variables remain explicit; selected missing values remain unresolved. The authoritative send check shares the actual emitted body projection with MIME generation and checks rendered text and retained rich attributes before freezing a send.

A signature is selected for the connected primary From with explicit new/reply/forward policy. The draft records its insertion identity. Reopening does not reapply it, and edits to a footer are retained. Existing footers are never removed by substring matching. Linked and CID image content uses the existing sanitizer and MIME/file owner.

Quick Quote is a native context-menu action on selected reader text. Main issues a per-view source token, verifies the actual direct opaque frame and current account/thread/message, and retains text only for one short-lived native menu. Source changes, navigation, collapse, destruction and dismissal invalidate it. Selection is limited to 16,384 Unicode scalars and 64 KiB UTF-8; invalid or oversized selection fails closed rather than truncating. CRLF/CR is canonicalized to LF. Selected plain text is escaped once into one quote boundary. The action creates a new reply using the existing source/header owner; an open composer disables it to preserve edits. It never sends automatically. This boundary does not claim to authenticate DOM content after complete parent-renderer compromise.

Contact context is a projection of actual downloaded From/To/Cc headers and recent cached thread IDs. Received names are mail-supplied claims. Copy/search/compose use the selected address, with no enrichment service.

## Visual sources and verification limits

The existing Glide app and saved Superhuman/Mobbin sources remain the target. Actual split settings `42663b04-e5ac-4c40-b3c9-7544bf1e97da`, private snippets `7cfbd651-0716-4d32-838b-d5b25836ad34`, editor `947ec2d9-0340-479c-845d-ff3d927c7010` and picker `895fb640-c446-4e57-b829-133db965b3a2` were inspected. Glide retains compact rows, concise controls, existing tokens and branding; competitor team/analytics/Calendar controls are outside scope. Native light/dark/control, persistence, provider delivery and decoded recipient MIME observations belong in private Step 07 evidence. Isolated metadata, hostile-content, storage and concurrency tests supplement those observations and cannot replace real acceptance. No accessibility work is included.
