# Edgetr design language, v1

Decided 2026-10-17 by the owner. Edgetr is a design-first studio in Istanbul, Türkiye. Its products are Volplane (this repository; keyboard-first desktop Gmail client; https://volplane.me), Sayzen (dictation, answers and coding agents by voice for the Mac; https://sayzen-app.vercel.app; repository `edgetr/Sayzen`) and FitLink (weekly plan for meals, workouts and habits; https://fitlink.page; repository `edgetr/FitLink`). The company site is https://edgetr.tech (repository `edgetr/edgetr`, whose `AGENTS.md` holds the design language shared by the Edgetr sites). All of them share one principle and each keeps its own look. Volplane's desktop app and its marketing site do not share a signature. Where a rule below is the app's, it says so. [volplane.me](#volplaneme-owner-2026-10-29) owns `site/`, and it wins there. `AGENTS.md` owns project rules; this file owns visual and writing decisions. The [frontend field guide](frontend-guide.html) holds saved visual references for the app and is guidance only. It does not describe the marketing site.

## Principle: calm instruments

Every surface is quiet. The one memorable thing on a page is the product itself, working. Spend boldness in one place and keep the rest plain.

**Volplane app: simple first (owner, 2026-10-30).** Volplane should feel like a mail app made for someone with ADHD: a screen shows only what needs the user's attention or action, and everything else waits one level down (a menu, Advanced, a hover). No status the user didn't ask for (a read needs no toast), no setting shown that most people never change, no two-step detour where one click in place would do. When unsure, hide it. But everything the user does answers at once: a control whose work takes time shows that it is working (a spinner turns, a bar fills) until the result appears where the user is looking, so nothing ever seems frozen.

Each product owns a **paper** (the background family) and an **instrument** (the typeface), and one **signature** element that carries its character.

| | Volplane | FitLink | Edgetr studio |
| --- | --- | --- | --- |
| Paper | cool | warm | neutral |
| Instrument | Funnel Display + Funnel Sans, with Georgia italic for one phrase of a headline (site); system UI font, SF Pro (app) | editorial serif stack | Geist (statements and text) + Geist Mono (labels) |
| Signature | the keycap in the app; on volplane.me, the paper plane and the inbox demo | the week (plan cards, day marks) | the fold engraving, and specimens of its products |
| Accent | indigo | its own | none; the products bring colour |
| Buttons | 12px radius | dark pills | pills |

## Tokens

Volplane (site and app).

| Token | Light | Dark |
| --- | --- | --- |
| page | `#F4F5F9` | `#17191F` |
| surface | `#FFFFFF` | `#20242B` |
| ink | `#1B2030` | `#ECEEF4` |
| ink-2 | `#353C4E` | |
| muted | `#62697B` | `#9AA1B2` |
| faint | `#666D7E` | `#9299AA` |
| line | `#EAECF2` | |
| accent | `#5A4BD6` | `#A39BFF` |
| tint | `#F2F0FD` | |
| focus ring | `#6F61E6` | `#6F61E6` |

FitLink.

| Token | Light |
| --- | --- |
| page | `#EFE7DA` |
| surface | `#F7F2E9` |
| ink | `#1D1C17` |
| muted | `#6B6760` |
| type | `'Iowan Old Style', 'Palatino Linotype', Palatino, Baskerville, Georgia` |

Edgetr studio.

| Token | Light | Dark |
| --- | --- | --- |
| page | `#F2F1ED` | `#15161A` |
| surface | `#FAF9F6` | `#1C1D22` |
| ink | `#1A1B20` | `#ECEBE6` |
| muted | `#66676E` | |
| line | `#E2E0DA` | |

Dark values not listed here are derived from the same relationships and recorded in the product's CSS; update this file when they are fixed.

## Shape

| Radius | Use |
| --- | --- |
| 4px | kbd chips in the app |
| 7px | keycaps in the app, small controls |
| 8px | list rows, menu items |
| 12px | cards, buttons |
| 14px | windows, panels |

Pills are used only for FitLink and Edgetr buttons.

## Signatures

- **Volplane app, the keycap**: dark cap `#1B2030`, light glyph, 7px radius, a 2px darker bottom edge, and it depresses 2px when pressed. It is drawn where the app teaches or lists keys: the welcome's coach marks, the Keyboard shortcuts sheet, and the key a toast offers (Undo's Z). Menus, the command palette, the navigation and buttons keep the flat 4px chip. On dark surfaces the cap is lighter so it still reads (`--cap`, `--cap-ink`, `--cap-edge` in the app's CSS: `#434958` on `#171A21` on dark dialogs; on the toast `#444A60` on `#0B0E18` in light and `#50566A` on `#1B1E28` in dark). The marketing site does not use it. See [volplane.me](#volplaneme-owner-2026-10-29).
- **FitLink week**: plan cards and day marks show the week as the product works with it.
- **Edgetr specimens**: studio pages show the products themselves, not descriptions of them.

## Paper texture (Volplane app, owner 2026-10-30)

Grain only where something sits over the app: dialogs, the composer and the navigation over the mail sit on a blurred scrim with a faint grain, the grain of the app icon's paper (dark specks on light, light on dark). The command palette is the exception (owner, 2026-11-11): it opens dozens of times a day, so it sits over a light dim (about 9% in light, 28% black in dark) with no blur and no grain. The app's own surfaces and mail stay plain: grain on every surface was tried and was tiring. The marketing site keeps its own rule (no grain).

## The envelope (Volplane app, owner 2026-11-11)

The app has one drawing, the icon's paper envelope, and it appears twice. On the first-run screen it is the app icon over the one sentence and the Google button, and that screen has the app's one orchestrated entrance (icon, sentence, button, under 400ms). At Inbox zero it is the same envelope with its unread bead gone, about 112px, in the theme's own tokens, settling in once. No other empty state, dialog or setting gets an illustration.

## Selection and focus (Volplane app)

The selected row is a rounded inset highlight: tint background, 8px radius, a 1px ring of the stronger tint, inset 8px from the list edge. Never use a coloured side bar. Keyboard focus adds a 2px focus ring (`#6F61E6`, light and dark). Checked (multi-select) rows use the check tint. Selection stays stable during sync. The website’s inbox demo uses the tint without the ring.

## Type scale

| Role | Websites | App |
| --- | --- | --- |
| body | 17px / 1.55 | 14px system font |
| lede | 19–21px / 1.45 | |
| h3 | 22px | |
| h2 | `clamp(28px, 3.6vw, 40px)` | |
| h1 | `clamp(42px, 7.4vw, 78px)` / 0.98, letter-spacing −0.03em | |
| small | 14–15px | |
| list rows | | 36px on one line, 52px beside the reader (50px and 76px in Comfortable) |

Line length stays at or under 70 characters. Headline letter-spacing stays at or under −0.03em. The crushed tracking used on the old marketing homepage (−0.055em, and −0.07em on the wordmark) is not used.

## Motion

The owner likes motion (2026-10-17: "transitions, hover, cute and cozy things"), so every site and app surface should feel alive without getting busy.

- 120ms for state changes in the app; 120–400ms with ease-out curves on the websites.
- One orchestrated entrance per page (a short stagger of the hero), never an entrance on every section.
- In the app, every interactive element answers hover and press: keycaps lift on hover and depress on press, buttons lift, nav links grow an underline, rows tint, footer links slide a few pixels.
- Motion that shows change is welcome in the app: rows leave and arrive, palettes pop, toasts rise, tabs crossfade.
- Small cozy touches that fit the app are encouraged; particles, bouncing icons and scroll-triggered effects are not. The marketing site does not take the app's keycap motion, a nudging key, or a demo window. Its motion rules are in [volplane.me](#volplaneme-owner-2026-10-29).
- Animate only transform and opacity; no layout shift. The one exception is Ask AI's column in the app, which eases its width open and closed while the mail gives way beside it.
- `prefers-reduced-motion` disables entrances, autoplay and transforms and keeps colour transitions.

## Interface rules (owner, 2026-12-23)

These cover the app and volplane.me, and win over an older rule that disagrees.

**Text.** Delete all text the user can act without, sublabels first. Use words customers understand and one term per thing; no codebase words. Put a helpful but secondary explanation in a tooltip (`Hint` in the app). Show a fact once per page. An input has one label, and only an error goes under it. Copy is plain and literal: no slogans, cute headings or "X, not Y". A button names its exact action. No eyebrow labels, zero-padded numbers or all caps. Never join words with a separator character; use layout.

**Less UI.** Leave out data the user can't act on: counts, timestamps, version numbers, KPI tiles. Use the fewest borders and never nest them. No coloured left border. A badge marks only an exception the user must notice. Colour carries meaning. No glows, gradients, pulsing dots or decorative icons, and never a sparkle for AI: pick the icon of what the button does. Hide a section that doesn't apply, and give an empty state a button only when the user can add what is missing.

**Layout.** A control sits next to what it changes. The main content is above the fold on a 14-inch laptop; check narrow widths. One element dominates a view. Use the available width before wrapping or truncating. Sibling controls are the same size. Nothing shifts, and selection never changes font weight.

**Behaviour.** A row is clickable across its width and shows it before hover. Summary first; a long list stops at a few rows with Show more. One loading state in the shape of the result, never an empty state first. One filled button per view. A dialog never opens over a dialog. A tab or filter is remembered.

**Consistency.** Reuse the component that exists and change every sibling screen with it. A brand is shown by its logo where one exists (`BrandMark` in the app). Monospace is for literal machine text, such as keys, code and paths.

## Writing

- Sentence case. Plain verbs. Name actions by what the user understands.
- Status lines are plain sentences. Errors say what happened and what to do.
- No taglines, trailing arrows on links, reassurance paragraphs, fake calls to action or invented statistics.
- An unreleased product is "in development", not "download".
- The public contact on every site is `founder@edgetr.tech`. Git authorship uses `founder@edgetr.tech` too.

## Websites

- Static HTML and CSS with a small optional script; hosted on Vercel.
- Self-hosted fonts; no Google Fonts requests at runtime.
- Strict CSP: `default-src 'none'`; `img-src`, `style-src`, `script-src` and `font-src` set to `'self'`.
- Responsive down to 375px. Dark mode through `prefers-color-scheme`, with a light/dark switch where the site has one (its choice is kept in `localStorage`).
- Header with wordmark and nav. Footer with wordmark, product links, contact and © line.
- Every page gets an `og:image` without transparency (link previews fill transparency with white).

### volplane.me (owner, 2026-12)

`site/` is volplane.me: the home page, `/download`, `/docs` and the legal pages. The app keeps its own language above.

**Look.** An illustrated dusk sky with a paper plane (`site/art/glider.webp`, `site/art/dawn.webp`), Funnel Display and Funnel Sans, and Georgia italic for one phrase of each home page headline. Dark by default, with a light mode the visitor switches on (`theme.js`). `flight.css` holds the final colours for both. The illustrations are the only place with a gradient, the shade that keeps the text over them readable.

**Pages.**

- **Top bar**, on every page: wordmark, Demo, Guides, Privacy, the GitHub mark, site search (`⌘K`, `Ctrl K` on Windows), the theme switch and Download. Download is outlined on the home page, whose own download button is the filled one, and absent on the download page. Site search lists every page by name and nothing else.
- **Home:** the headline, the download for this computer and Try the demo; the inbox demo; Ask AI, splits and undo send as one tabbed demo; privacy; both downloads. The keys are taught on the demo itself, so no section lists them again.
- **Inbox demo:** tabs, rows, and one bar with the four keys it answers to (J K, E, R, Z) as buttons. No window dots, icon rail, sync state, position or counts. A line beside the keys says what the last key did.
- **Download:** this computer's build first, then the other one, then links to the guides. `Volplane.dmg` and `Volplane-Setup.exe` are the real files. Linux is mentioned only to a Linux visitor.
- **Guides** (`/docs`): the index is the grouped list of guides with Getting started first. Each guide has the list at its side (one All guides link on a phone), and Previous and Next at the end. Shortcut tables give the Mac and Windows key side by side. The text covers only what ships, in the app's own labels: a label renamed in the app is renamed here in the same change.
- Frames are flat: a demo sits straight on the page or the illustration, with no frame inside a frame.

**Not used:** eyebrow or numbered labels, scroll-linked motion, install scenes, fake alerts, grain, glows and invented numbers.

The shared website rules above (static files, self-hosted fonts, CSP, a header and footer, an `og:image`) still apply.

## Do not

- Warm cream with a serif and a terracotta accent. That is FitLink's territory, and only on its own paper.
- Near-black with acid green.
- Broadsheet hairlines everywhere.
- Identical rounded cards with one grey shadow.
- Gradient washes.
- Template chrome.
