# Implementation dependency selection

Checked 2026-10-13 using maintainer-published npm manifests, release dates, engines, peers and installed license metadata. All direct versions are pinned without ranges in package.json; package-lock.json records transitive resolutions. No repository distribution license was selected.

| Package                       | Version | Published  | License                 | Primary package source                                                         |
| ----------------------------- | ------- | ---------- | ----------------------- | ------------------------------------------------------------------------------ |
| `@radix-ui/react-dialog`      | 1.3.1   | 2026-10-12 | MIT                     | [manifest](https://www.npmjs.com/package/@radix-ui/react-dialog/v/1.3.1)       |
| `better-sqlite3`              | 13.0.3  | 2026-08-05 | MIT                     | [manifest](https://www.npmjs.com/package/better-sqlite3/v/13.0.3)              |
| `cmdk`                        | 1.1.1   | 2025-03-14 | MIT                     | [manifest](https://www.npmjs.com/package/cmdk/v/1.1.1)                         |
| `dompurify`                   | 3.4.17  | 2026-10-12 | (MPL-2.0 OR Apache-2.0) | [manifest](https://www.npmjs.com/package/dompurify/v/3.4.17)                   |
| `react`                       | 19.3.0  | 2026-09-09 | MIT                     | [manifest](https://www.npmjs.com/package/react/v/19.3.0)                       |
| `react-dom`                   | 19.3.0  | 2026-09-09 | MIT                     | [manifest](https://www.npmjs.com/package/react-dom/v/19.3.0)                   |
| `zod`                         | 4.6.7   | 2026-10-12 | MIT                     | [manifest](https://www.npmjs.com/package/zod/v/4.6.7)                          |
| `@playwright/test`            | 1.64.0  | 2026-10-07 | Apache-2.0              | [manifest](https://www.npmjs.com/package/@playwright/test/v/1.64.0)            |
| `@tailwindcss/vite`           | 4.3.3   | 2026-07-16 | MIT                     | [manifest](https://www.npmjs.com/package/@tailwindcss/vite/v/4.3.3)            |
| `@testing-library/react`      | 16.3.3  | 2026-08-27 | MIT                     | [manifest](https://www.npmjs.com/package/@testing-library/react/v/16.3.3)      |
| `@testing-library/user-event` | 14.6.8  | 2026-10-13 | MIT                     | [manifest](https://www.npmjs.com/package/@testing-library/user-event/v/14.6.8) |
| `@types/better-sqlite3`       | 9.6.0   | 2026-08-01 | MIT                     | [manifest](https://www.npmjs.com/package/@types/better-sqlite3/v/9.6.0)        |
| `@types/node`                 | 22.20.5 | 2026-10-01 | MIT                     | [manifest](https://www.npmjs.com/package/@types/node/v/22.20.5)                |
| `@types/react`                | 19.3.0  | 2026-09-09 | MIT                     | [manifest](https://www.npmjs.com/package/@types/react/v/19.3.0)                |
| `@types/react-dom`            | 19.3.0  | 2026-09-09 | MIT                     | [manifest](https://www.npmjs.com/package/@types/react-dom/v/19.3.0)            |
| `@vitejs/plugin-react`        | 5.2.0   | 2026-03-12 | MIT                     | [manifest](https://www.npmjs.com/package/@vitejs/plugin-react/v/5.2.0)         |
| `electron`                    | 44.7.0  | 2026-10-07 | MIT                     | [manifest](https://www.npmjs.com/package/electron/v/44.7.0)                    |
| `electron-builder`            | 26.15.3 | 2026-06-09 | MIT                     | [manifest](https://www.npmjs.com/package/electron-builder/v/26.15.3)           |
| `electron-vite`               | 5.0.0   | 2025-12-07 | MIT                     | [manifest](https://www.npmjs.com/package/electron-vite/v/5.0.0)                |
| `jsdom`                       | 30.1.2  | 2026-10-04 | MIT                     | [manifest](https://www.npmjs.com/package/jsdom/v/30.1.2)                       |
| `prettier`                    | 3.9.10  | 2026-10-10 | MIT                     | [manifest](https://www.npmjs.com/package/prettier/v/3.9.10)                    |
| `tailwindcss`                 | 4.3.3   | 2026-07-16 | MIT                     | [manifest](https://www.npmjs.com/package/tailwindcss/v/4.3.3)                  |
| `typescript`                  | 7.0.2   | 2026-07-08 | Apache-2.0              | [manifest](https://www.npmjs.com/package/typescript/v/7.0.2)                   |
| `vite`                        | 7.3.7   | 2026-10-06 | MIT                     | [manifest](https://www.npmjs.com/package/vite/v/7.3.7)                         |
| `vitest`                      | 5.0.4   | 2026-10-12 | MIT                     | [manifest](https://www.npmjs.com/package/vitest/v/5.0.4)                       |

The host is Node 22.22.3/npm 10.9.8 on arm64 macOS. Electron 44.7.0 embeds Node 24.21.0. electron-vite 5.0.0 is the stable npm release; its Vite peer permits versions 5, 6 and 7. Vite 7.3.7 was selected instead of latest Vite 8.3.4 or electron-vite 6 beta. Plugin React 5.2.0, Vitest 5.0.4 and jsdom 30.1.2 support this host. Native better-sqlite3 13.0.3 was rebuilt against Electron 44.7.0 for arm64. Both source and packaged native loading were checked.

Maintenance was checked through recent maintainer-published stable release timestamps and primary release pages: [Electron](https://github.com/electron/electron/releases/tag/v44.7.0), [electron-vite](https://github.com/alex8088/electron-vite/releases), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3/releases), [DOMPurify](https://github.com/cure53/DOMPurify/releases/tag/3.4.17). Release freshness is evidence of activity, not a guarantee of future support. DOMPurify offers MPL-2.0 or Apache-2.0; Playwright/TypeScript use Apache-2.0; the other selected packages use MIT. Electron also ships Chromium third-party notices.

## Build-tool dependency override

The current electron-builder tree brought global-agent 3 and roarr/sprintf-js. [GHSA-hp3w-g68c-fv3c](https://github.com/advisories/GHSA-hp3w-g68c-fv3c) reports no patched sprintf-js release. A pinned global-agent 4.1.3 override removes that dependency chain while retaining its CommonJS bootstrap interface; install/rebuild and macOS packaging were verified with it. It is build tooling, not a provider/mail runtime dependency. npm audit reports zero vulnerabilities after the override. No forced dependency downgrade was applied.
