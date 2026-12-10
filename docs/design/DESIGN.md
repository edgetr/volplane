# Edgetr design language, v1

Decided 2026-10-17 by the owner. Edgetr is a design-first studio in Istanbul, Türkiye. Its products are Volplane (this repository; keyboard-first desktop Gmail client; https://volplane.me), Sayzen (dictation, answers and coding agents by voice for the Mac; https://sayzen-app.vercel.app; repository `edgetr/Sayzen`) and FitLink (weekly plan for meals, workouts and habits; https://fitlink.page; repository `edgetr/FitLink`). The company site is https://edgetr.tech (repository `edgetr/edgetr`, whose `AGENTS.md` holds the design language shared by the Edgetr sites). All of them share one principle and each keeps its own look. Volplane's desktop app and its marketing site do not share a signature. Where a rule below is the app's, it says so. [volplane.me](#volplaneme-owner-2026-10-29) owns `site/`, and it wins there. `AGENTS.md` owns project rules; this file owns visual and writing decisions. The [frontend field guide](frontend-guide.html) holds saved visual references for the app and is guidance only. It does not describe the marketing site.

## Principle: calm instruments

Every surface is quiet. The one memorable thing on a page is the product itself, working. Spend boldness in one place and keep the rest plain.

**Volplane app: simple first (owner, 2026-10-30).** Volplane should feel like a mail app made for someone with ADHD: a screen shows only what needs the user's attention or action, and everything else waits one level down (a menu, Advanced, a hover). No status the user didn't ask for (a read needs no toast), no setting shown that most people never change, no two-step detour where one click in place would do. When unsure, hide it. But everything the user does answers at once: a control whose work takes time shows that it is working (the AI sparkle pulses, a spinner turns, a bar fills) until the result appears where the user is looking, so nothing ever seems frozen.

Each product owns a **paper** (the background family) and an **instrument** (the typeface), and one **signature** element that carries its character.

| | Volplane | FitLink | Edgetr studio |
| --- | --- | --- | --- |
| Paper | cool | warm | neutral |
| Instrument | Funnel Display + Funnel Sans (site); system UI font, SF Pro (app) | editorial serif stack | Geist (statements and text) + Geist Mono (labels) |
| Signature | the keycap in the app; on volplane.me, one short inbox frame | the week (plan cards, day marks) | the fold engraving, and specimens of its products |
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
| muted | `#6C7385` | |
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

The selected row is a rounded inset highlight: tint background, 8px radius, a 1px ring of the stronger tint, inset 8px from the list edge. Never use a coloured side bar. Keyboard focus adds a 2px focus ring (`#6F61E6`, light and dark). Checked (multi-select) rows use the check tint. Selection stays stable during sync. The marketing frame may show one row in that same highlight. That frame is not a mail client.

## Type scale

| Role | Websites | App |
| --- | --- | --- |
| body | 17px / 1.55 | 14px system font |
| lede | 19–21px / 1.45 | |
| h3 | 22px | |
| h2 | `clamp(28px, 3.6vw, 40px)` | |
| h1 | `clamp(42px, 7.4vw, 78px)` / 0.98, letter-spacing −0.03em | |
| small | 14–15px | |
| list rows | | 40px (50px comfortable density) |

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

## Writing

- Sentence case. Plain verbs. Name actions by what the user understands.
- Status lines are plain sentences. Errors say what happened and what to do.
- No taglines, eyebrow labels, numbered markers, middle-dot meta strings, trailing arrows on links, reassurance paragraphs, fake calls to action or invented statistics.
- An unreleased product is "in development", not "download".
- The public contact on every site is `founder@edgetr.tech`. Git authorship uses `founder@edgetr.tech` too.

## Websites

- Static HTML and CSS with a small optional script; hosted on Vercel.
- Self-hosted fonts; no Google Fonts requests at runtime.
- Strict CSP: `default-src 'none'`; `img-src`, `style-src`, `script-src` and `font-src` set to `'self'`.
- Responsive down to 375px. Dark mode through `prefers-color-scheme`, with a light/dark switch where the site has one (its choice is kept in `localStorage`).
- Header with wordmark and nav. Footer with wordmark, product links, contact and © line.
- Every page gets an `og:image` without transparency (link previews fill transparency with white).

### volplane.me (owner, 2026-10-29)

Quiet indigo marketing for `site/` (volplane.me and `/download`). This is the marketing surface. The app keeps its own language above, including the keycap. This replaces the bolder homepage of 2026-10-24 (flight path, keycaps, indigo grain stages) and the shorter note of 2026-10-28.

**Principle.** Type, the mail desk, and the real download buttons. Flat indigo is the contrast behind that desk, not a shared Edgetr panel template. Light and dark are the site's own. Sayzen's accent swatches and FitLink's plan cards are not this page.

**What the pages are.**

- Funnel Display and Funnel Sans, on the type scale above. Headline letter-spacing stays around −0.03em and never goes to the old −0.055em or −0.07em.
- Homepage: the headline, a download for this computer (Mac or Windows), then a flat indigo band whose inbox list steps, archives, and undoes while it is on screen. Shortcuts stay plain text and light as that motion runs. Command on Mac, Ctrl on Windows.
- That frame has no folder rail, search field, command palette, shortcut sheet, or row of keys. The Ask, sort, and send desks beside it are the specimens from the homepage on main (`site/home.js`), playing while on screen.
- Download: lead with this computer's build. Link the real files, `Volplane.dmg` and `Volplane-Setup.exe`. The first open is written out: Mac builds are signed and notarized with Apple (drag to Applications and open); on Windows, More info, then Run anyway. Linux is in development, not a download.
- A floating top bar stays at the top of every page, with no shadow under it. It is a compact centered pill: wordmark, Docs, Privacy, the theme switch, and Download. It does not link to a section on the same page.
- Docs (owner, 2026-11-25): `/docs` and `/docs/*`, modeled on Sayzen's structure in Volplane's own look. An overview with a card per page, then one page per area, each with a side list of pages (the current one in the selection tint, never a side bar), a Previous and Next link at the end, and Docs in the top bar and footer. Keys are flat chips, not keycaps; shortcut tables give the Mac and Windows key side by side. The text documents only shipped behaviour.
- Homepage sections are a fixed rail of dots along the side. One dot per section, and the dot for the section in view is marked. That mark is not a scroll-driven animation.
- Sections ease in as they arrive. That entrance is not tied to scroll position. `prefers-reduced-motion` leaves everything at rest.
- FAQ rows sit between horizontal rules. A plus at the end of the question turns a quarter turn into a cross when the row is open. Answers open over 280ms and close over 180ms, height and opacity together, with cubic-bezier(0.2, 0, 0, 1), and the answer settles in from 6px above and a light blur. Reduced motion opens and closes them at once.
- Still not used: numbered or eyebrow labels, and scroll-linked motion. The section rail's current dot is the exception, and it only marks which section is in view.

**Banned on the marketing site.** Do not put these back:

- A fake full Gmail client, or any of its chrome: folder rail, search field, command palette, shortcut sheet, ten-key bar.
- Keycap chips as decoration in copy, feature lists, or the nav. The one exception is the homepage shortcut list, where the keys are keycaps. The app still uses the keycap.
- A flight-path engraving or keyboard diagram.
- Grain as a required stage, gradient indigo, or a purple tint stacked on it.
- Citation marks, split counts, and Send / Edit / Undo as decoration in marketing copy. They belong only inside the Ask, sort, and send desks restored from main.
- A giant wordmark with crushed tracking.
- Install theater on the download page: drag-to-Applications scenes, fake macOS alerts, glowing icon trails, sheen, halo, or shimmer.

**What fills the colour.** Body copy is about 52 characters wide, and the gap between sections is larger than the gap inside them. Indigo panels are solid `#5A4BD6` with no gradient or grain, and they are not empty: one holds the moving inbox, the next holds the Ask, sort, and send desks. Those motions are the ones from main, not a new illustration, and not the Superhuman screens linked from `docs/design/references/`. The download page's indigo is only the lead (`Volplane.dmg`, `Volplane-Setup.exe`, the version line). It fades in. The install steps stay written on the paper. Do not replace this desk with the flat-panel layout used on the other Edgetr sites, and do not bring back keycaps, the flight engraving, grain, or the drag-to-Applications scenes.

The shared website rules above (static files, self-hosted fonts, CSP, a header and footer, an `og:image`) still apply.

## Do not

- Warm cream with a serif and a terracotta accent. That is FitLink's territory, and only on its own paper.
- Near-black with acid green.
- Broadsheet hairlines everywhere.
- Identical rounded cards with one grey shadow.
- Gradient washes.
- Template chrome.
