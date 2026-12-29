import './delivery-desktop'
import './sayzen-desktop'
import { _electron as electron, test, expect, type Page } from '@playwright/test'
import { mkdtemp, rm, readdir, stat, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readerPipeline } from './desktop-reader'
import { corpus } from './desktop-corpus'
import { contrast, luminance, over, parseColor, type Rgba } from '../src/shared/mail-colors'
import { parseable } from '../src/shared/html-cost'

// Windows has no POSIX modes; the profile folder's ACL keeps Volplane's files private there.
const posix = process.platform !== 'win32'

const launchWith = (directory: string, args: string[] = []) =>
  electron.launch({
    ...(process.env.VOLPLANE_EXECUTABLE
      ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args }
      : { args: [resolve('out/main/index.js'), ...args] }),
    env: { ...process.env, VOLPLANE_USER_DATA: directory }
  })

test('AI keys use actual protected storage; corrupt AI storage leaves mail startup available', async () => {
  // This test starts Electron three times on the same profile, including the runner’s first launch.
  test.slow()
  const directory = await mkdtemp(join(tmpdir(), 'volplane-ai-protected-runtime-'))
  const launch = () => launchWith(directory)
  let app = await launch()
  try {
    let page = await app.firstWindow(); await page.waitForFunction(() => !!window.volplane)
    const first = await page.evaluate(() => window.volplane.aiStatus({}))
    expect(first.connection).toBe('disconnected'); expect(first.provider).toBeNull()
    expect(first.providers.map((value) => value.configured)).toEqual([false, false, false, false])
    const configured = (await page.evaluate(() => window.volplane.snapshot({}))).status.configured
    const file = join(directory, 'ai-keys.encrypted')
    const vault = async () => app.evaluate(({ safeStorage }, encrypted: number[]) =>
      JSON.parse(safeStorage.decryptString(Buffer.from(encrypted))) as { provider: unknown; keys: Record<string, unknown>; mailConsent: Record<string, boolean> },
    [...await readFile(file)])
    expect(await vault()).toEqual({ provider: null, keys: { openai: null, anthropic: null, openrouter: null, chatgpt: null }, mailConsent: { openai: false, anthropic: false, openrouter: false }, accounts: {} })
    if (posix) {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      // ChatGPT's sign-in is its own protected record, written empty at start.
      expect((await stat(join(directory, 'chatgpt.encrypted'))).mode & 0o777).toBe(0o600)
      expect((await stat(directory)).mode & 0o777).toBe(0o700)
    }
    // A malformed key never reaches the network or the record; the bridge never returns one.
    await expect(page.evaluate(() => window.volplane.aiSetKey({ provider: 'openai', key: 'not a key' }))).rejects.toThrow('does not look like')
    expect(await vault()).toMatchObject({ keys: { openai: null } })
    expect(JSON.stringify(await page.evaluate(() => window.volplane.aiStatus({})))).not.toContain('"key"')
    await app.close(); app = await launch()
    page = await app.firstWindow(); await page.waitForFunction(() => !!window.volplane)
    expect(await vault()).toMatchObject({ provider: null })
    await app.close()
    const corrupt = Buffer.from('isolated corrupt AI-vault fault, not credentials')
    await writeFile(file, corrupt, { mode: 0o600 })
    app = await launch(); page = await app.firstWindow(); await page.waitForFunction(() => !!window.volplane)
    // A fresh profile is signed out. A build with its Google client embedded is ready to connect;
    // only a build without one needs setup. An AI vault fault must change neither mail state.
    const mail = await page.evaluate(() => window.volplane.snapshot({}))
    expect(mail.rows).toEqual([])
    expect(mail.status).toMatchObject({
      account: null, configured, connection: configured ? 'disconnected' : 'setup', sync: 'idle', canModify: false
    })
    expect((await page.evaluate(() => window.volplane.aiStatus({}))).error?.code).toBe('protected_storage_unavailable')
    expect(await readFile(file)).toEqual(corrupt)
    await expect(page.evaluate(() => window.volplane.aiUsage({}))).rejects.toThrow('could not be unlocked')
  } finally { await app.close().catch(() => {}); await rm(directory, { recursive: true, force: true }) }
})

test('actual Electron runtime: sandbox, narrow bridge, empty real cache and restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-desktop-runtime-'))
  const launch = () => launchWith(directory, ['--use-mock-keychain'])
  let app = await launch()
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const state = await page.evaluate(() => window.volplane.snapshot({}))
    expect(state.rows).toEqual([])
    // The desktop checks also run on builds with the production Google client embedded. That
    // makes an empty profile disconnected, rather than missing client setup, on either platform.
    expect(state.status).toMatchObject({
      account: null, connection: state.status.configured ? 'disconnected' : 'setup', sync: 'idle', canModify: false
    })
    // The tokenizer's ranks are in the build, beside main, and not loaded until a token count.
    expect(await app.evaluate(({ app }) => {
      const { createRequire } = process.getBuiltinModule('node:module')
      const load = createRequire(`${app.getAppPath()}/`)
      const path = load.resolve(app.isPackaged ? './out/main/o200k_base.js' : './o200k_base.js')
      return { atStart: path in load.cache, ranks: (load(path) as { default: unknown[] }).default.length > 199_000 }
    })).toEqual({ atStart: false, ranks: true })
    const isolation = await page.evaluate(() => ({
      node: typeof (window as unknown as { require?: unknown }).require,
      process: typeof (window as unknown as { process?: unknown }).process,
      methods: Object.keys(window.volplane).sort()
    }))
    expect(isolation.node).toBe('undefined')
    expect(isolation.process).toBe('undefined')
    expect(isolation.methods).toEqual(
      [
        'accounts', 'allInboxes', 'waiting', 'senderLogos', 'unsubscribe', 'unsubscribed', 'importGoogleClient', 'forgetGoogleClient', 'connectAccount', 'cancelAccountConnection', 'selectAccount', 'renameAccount', 'accountRemoval', 'removeAccount', 'choosePhoto', 'resetPhoto', 'onAccounts', 'onOpenAccountThread', 'onOpenAccountDraft',
        'onOpenAiChat', 'aiPeople', 'aiSavePerson', 'aiForgetPerson', 'aiFiles', 'aiSaveFiles', 'aiChooseFolder', 'aiAutoDraftStatus', 'aiSaveAutoDraft', 'aiAutoDraft',
        'agents', 'saveAgents', 'addAgentProject', 'importAgentProject', 'chooseProjectsFolder', 'cancelAgentTask', 'openAgentProject', 'onAgents',
        'aiStatus', 'aiDeliveries', 'aiDeliveryConsent', 'aiReceived',
        'aiKeyScope',
        'aiStyle',
        'aiLearnStyle',
        'aiCancelStyle',
        'aiSaveStyle',
        'aiForgetStyle',
        'aiPreviewStyle',
        'aiCancelPreview',
        'aiStyleConversations',
        'aiModels',
        'aiUsage',
        'aiModel',
        'aiSource',
        'aiGenerate',
        'aiOrganize',
        'aiCancel',
        'onAiStatus',
        'aiSummary',
        'aiPreferences',
        'forgetNoiseFeedback',
        'restoreNoiseFeedback',
        'aiSavePreference',
        'aiDeletePreference',
        'aiChats',
        'aiChat',
        'aiDeleteChat',
        'aiRestoreChat',
        'aiDecide',
        'aiSend',
        'settings',
        'saveSettings',
        'testNotification',
        'diskEncryption',
        'openFileVault',
        'printMessages',
        'identities',
        'measureMessage',
        'probeBody',
        'openInvite',
        'onOpenThread',
        'bindReader',
        'releaseReader',
        'workflow',
        'saveAutomation',
        'saveSplits',
        'correctSplit',
        'assignSplit',
        'saveContent',
        'deleteContent',
        'contentFromDraft',
        'selectSignature',
        'insertContent',
        'contactContext',
        'copyContact',
        'publishCommands',
        'onMenuCommand',
        'schedules',
        'saveSchedule',
        'cancelSchedule',
        'resumeSchedule',
        'sends',
        'queueSend',
        'cancelSend',
        'reconcileSend',
        'retrySend',
        'includeDraftAttachments',
        'recoverDraftEdit',
        'inlineDraft',
        'showDraft',
        'releaseComposer',
        'ackComposerClose',
        'cancelComposerClose',
        'holdInput',
        'flushedInput',
        'droppedInput',
        'onFlushInput',
        'onDiscardInput',
        'onInputResumed',
        'exportDraftRecovery',
        'attachDraft',
        'checkDraft',
        'contacts',
        'createDraft',
        'prepareDraftDiscard', 'cancelDraftDiscard',
        'discardDraft',
        'draft',
        'drafts',
        'adoptDrafts',
        'dropDraft',
        'onComposerCloseCancelled',
        'onCloseDraft',
        'onDraft',
        'onOpenDraft',
        'onCompose',
        'popinDraft',
        'popoutDraft',
        'resolveDraft',
        'saveDraft',
        'uploadDraft',
        'bulkAction',
        'cancel',
        'cancelAction',
        'cancelSearch',
        'connect',
        'createLabel',
        'downloadAttachment',
        'executeAction',
        'labels',
        'loadOlder',
        'rearmOlder',
        'mailbox',
        'onReaderShortcut',
        'onStatus',
        'onSettings',
        'openLink',
        'operations',
        'prepareAction',
        'prefetch',
        'previewAttachment',
        'reconcileAction',
        'remoteImages',
        'refresh',
        'refreshThread',
        'retryAction',
        'search',
        'snapshot',
        'thread',
        'threadLabels',
        'undoAction',
        'cleanPreview',
        'cleanStart',
        'cleanControl',
        'aiProvider',
        'aiChatGpt',
        'aiChatGptCancel',
        'aiRemoveKey',
        'aiReasoning',
        'aiSetKey',
        'updateStatus',
        'updateCheck',
        'updateDownload',
        'updateInstall',
        'onUpdate'
      ].sort()
    )
    // Packaging writes app-update.yml; only the installed build enables its updater.
    const packaged = await app.evaluate(({ app }) => app.isPackaged)
    expect(await page.evaluate(() => window.volplane.updateStatus({}))).toMatchObject({
      enabled: packaged,
      checking: false,
      update: { state: 'idle' }
    })
    if (!packaged) expect((await page.evaluate(() => window.volplane.updateCheck({}))).update).toEqual({
      state: 'idle'
    })
    await expect(
      page.evaluate(() => window.volplane.updateInstall({ now: true } as never))
    ).rejects.toThrow()
    const invalid = await page.evaluate(async () => {
      try {
        await window.volplane.openLink({ url: 'file:///private/credentials' })
        return false
      } catch {
        return true
      }
    })
    expect(invalid).toBe(true)
    const preferences = await app.evaluate(({ BrowserWindow, safeStorage }) => ({
      preferences: (
        BrowserWindow.getAllWindows().find((window) => window.isVisible() && window.isFocusable())!.webContents as Electron.WebContents & {
          getLastWebPreferences: () => Electron.WebPreferences
        }
      ).getLastWebPreferences(),
      keychain: safeStorage.isEncryptionAvailable(),
      roundtrip:
        safeStorage.decryptString(safeStorage.encryptString('isolated encryption check')) ===
        'isolated encryption check'
    }))
    expect(preferences.preferences.sandbox).toBe(true)
    expect(preferences.preferences.contextIsolation).toBe(true)
    expect(preferences.preferences.nodeIntegration).toBe(false)
    expect(preferences.keychain).toBe(true)
    expect(preferences.roundtrip).toBe(true)
    expect(await readdir(directory)).toContain('mail.sqlite3')
    if (posix) expect((await stat(join(directory, 'mail.sqlite3'))).mode & 0o777).toBe(0o600)
    await app.close()
    app = await launch()
    const restarted = await app.firstWindow()
    await restarted.waitForFunction(() => !!window.volplane)
    expect((await restarted.evaluate(() => window.volplane.snapshot({}))).rows).toEqual([])
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the hidden measurer reports a message body’s own height, however short', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-measure-runtime-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    // The reader's frame styles: 15px/1.6 text with 4px and 8px of padding, so a line is 24px, and
    // the rules of its own layer that measuring rewrites to fit a body.
    const doc = (body: string, css = '') =>
      `<!doctype html><html><head><style>@layer vp00{html{zoom:1!important}}/*fit*/html,body{overflow:hidden}body{margin:0;padding:4px 0 8px;font:15px/1.6 sans-serif}pre{margin:0;font:inherit}${css}</style></head><body>${body}</body></html>`
    const measure = (html: string) =>
      page.evaluate((value) => window.volplane.measureMessage({ html: value, width: 600 }), html)
    expect((await measure(doc('<pre>Thanks, see you then.</pre>'))).height).toBe(36)
    expect((await measure(doc(`<pre>${'line\n'.repeat(49)}line</pre>`))).height).toBe(1212)
    // A body pinned to the viewport's height still reports what it holds.
    expect(
      (await measure(doc('<p style="margin:0">One line</p>', 'html,body{height:100%}'))).height
    ).toBe(36)
    // A box sized from the viewport that clips its overflow still gets room for its two lines,
    // which end 4px + 2 × 24px down.
    expect(
      (await measure(doc('<div style="height:100vh;overflow:hidden">First line<br>Second line</div>')))
        .height
    ).toBeGreaterThanOrEqual(52)
    // Text mail conceals on purpose (a preheader) adds nothing, in a viewport-sized layout too.
    const hidden = `<div style="height:0;max-height:0;overflow:hidden;opacity:0">${'hidden<br>'.repeat(1000)}</div>`
    expect((await measure(doc(`<pre>One line</pre>${hidden}`))).height).toBe(36)
    expect(
      (await measure(doc(`<p style="margin:0">One line</p>${hidden}`, 'html,body{height:100%}'))).height
    ).toBe(36)
    // Viewport-sized layouts that clip keep their text, however they collapse at 1px.
    const lines = '<span>First line</span><br><span>Second line</span>'
    expect(
      (await measure(doc(`<div style="height:100vh;overflow:hidden">${lines}</div>`, 'body{padding:0}')))
        .height
    ).toBeGreaterThanOrEqual(48)
    expect(
      (
        await measure(
          doc(
            `<div style="height:100%;overflow:hidden">${lines}</div>`,
            'html,body{height:100%;box-sizing:border-box}'
          )
        )
      ).height
    ).toBeGreaterThanOrEqual(52)
    expect(
      (
        await measure(
          doc(`<div style="height:100vh;overflow:hidden"><div style="display:contents">${lines}</div></div>`)
        )
      ).height
    ).toBeGreaterThanOrEqual(52)
    // A longer viewport-sized box gets all of its lines, not a fixed fallback height.
    expect(
      (
        await measure(
          doc(`<div style="height:100vh;overflow:hidden">${'line<br>'.repeat(9)}line</div>`)
        )
      ).height
    ).toBeGreaterThanOrEqual(4 + 240)
    // A percentage max-height on an automatic box doesn't bring back the 100px floor (the body's
    // own padding may stay below a 100% height).
    expect(
      (
        await measure(
          doc('<div style="max-height:100%;overflow:auto">One line</div>', 'html,body{height:100%}')
        )
      ).height
    ).toBeLessThanOrEqual(48)
    // A viewport-sized box hidden inside a collapsed one changes nothing.
    expect(
      (
        await measure(
          doc(
            '<pre>One line</pre><div style="height:0;max-height:0;overflow:hidden"><div style="height:100vh;overflow:hidden">hidden<br>hidden</div></div>'
          )
        )
      ).height
    ).toBe(36)
    // A display:contents wrapper hides nothing; a capped box doesn't grow the frame; a box a
    // tenth of the viewport tall still gets all of its lines.
    const ten = `${'line<br>'.repeat(9)}line`
    expect(
      (
        await measure(
          doc(
            `<div style="display:contents;overflow:hidden"><div style="height:100vh;overflow:hidden">${ten}</div></div>`
          )
        )
      ).height
    ).toBeGreaterThanOrEqual(244)
    expect(
      (
        await measure(
          doc(`<div style="height:100vh;max-height:20px;overflow:hidden">${'line<br>'.repeat(1000)}</div>`)
        )
      ).height
    ).toBeLessThanOrEqual(40)
    const tenth = (await measure(doc(`<div style="height:10vh;overflow:hidden">${ten}</div>`))).height
    expect(tenth / 10).toBeGreaterThanOrEqual(239)
    expect(tenth).toBeLessThan(2500)
    // Uncapped viewport-sized content keeps every line, however tall.
    expect(
      (await measure(doc(`<div style="height:100vh;overflow:hidden">${'line<br>'.repeat(999)}line</div>`)))
        .height
    ).toBeGreaterThanOrEqual(24000)
    // Styles that change with the frame's height never leave text cut off: a cap above 1000px
    // tall finds the short fit, and a cap only between 400 and 12000px may only cost room.
    const capped = (query: string) =>
      measure(
        doc(
          `<div class="c" style="height:100vh;overflow:hidden">${ten}</div>`,
          `@media ${query}{.c{max-height:20px}}`
        )
      )
    const above = (await capped('(min-height:1000px)')).height
    expect(above).toBeGreaterThanOrEqual(244)
    expect(above).toBeLessThan(400)
    expect(
      (await capped('(min-height:400px) and (max-height:12000px)')).height
    ).toBeGreaterThanOrEqual(244)
    // The height reported is checked too, not only the frame it was read from.
    expect((await capped('(min-height:251px) and (max-height:260px)')).height).toBeGreaterThan(260)
    // A zero-size preheader adds nothing either.
    const tiny = `<div style="font-size:0;line-height:24px;max-height:1px;overflow:hidden">${'hidden<br>'.repeat(1000)}</div>`
    expect((await measure(doc(`<pre>One line</pre>${tiny}`))).height).toBeLessThanOrEqual(37)
    // A body that fits keeps its size.
    expect(await measure(doc('<pre>One line</pre>'))).toEqual({ height: 36, fit: 1, wide: false, scroll: false, images: [], trackers: [], partial: false, paints: [], colors: null })
    // A fixed-width newsletter twice the frame's width is fitted: zoomed to half, and its height
    // (4px, twenty 24px lines, the table's own 6px and 8px at full size) measured at that zoom.
    const at = (html: string, width: number) =>
      page.evaluate((value) => window.volplane.measureMessage(value), { html, width })
    const newsletter = doc(
      `<table style="width:1200px" cellspacing="0" cellpadding="0"><tr><td>${'line<br>'.repeat(19)}line</td></tr></table>`
    )
    const fitted = await at(newsletter, 600)
    expect(fitted.fit).toBeCloseTo(0.5, 2)
    expect(fitted.wide).toBe(false)
    expect(fitted.height).toBeGreaterThanOrEqual(246)
    expect(fitted.height).toBeLessThanOrEqual(248)
    // At the app's larger text the zoom compounds, and the height still comes out in frame pixels.
    const largerText = (html: string) => html.replace('html{zoom:1!important}', 'html{zoom:1.25!important}')
    expect((await at(largerText(newsletter), 600)).height).toBeGreaterThanOrEqual(246)
    // A body that is itself fixed-width (its scroll width equals its client width, both 1200px) is
    // fitted the same way: what counts is its width in the frame, at the app's text size too.
    for (const css of ['body{min-width:1200px}', 'body{width:1200px}']) {
      const fixed = await at(doc(`${'line<br>'.repeat(19)}line`, css), 600)
      expect(fixed.fit).toBeCloseTo(0.5, 2)
      expect(fixed.wide).toBe(false)
      expect(fixed.height).toBeGreaterThanOrEqual(246)
      expect(fixed.height).toBeLessThanOrEqual(248)
    }
    const larger = await at(largerText(doc('One line', 'body{min-width:1200px}')), 600)
    expect(larger.fit).toBeCloseTo(0.4, 2)
    expect(larger.wide).toBe(false)
    // Wider than the smallest zoom can fit: it scrolls sideways, with room for a scrollbar.
    const sideways = await at(doc('<div style="width:9000px">Wide</div>'), 600)
    expect(sideways.fit).toBeCloseTo(0.3, 5)
    expect(sideways.wide).toBe(true)
    const wideBody = await at(doc('Wide', 'body{min-width:9000px}'), 600)
    expect(wideBody.fit).toBeCloseTo(0.3, 5)
    expect(wideBody.wide).toBe(true)
    // A message taller than the height cap (10,000 lines of plain text) scrolls in its frame
    // instead of losing what lies below the cap.
    expect(await measure(doc(`<pre>${'line\n'.repeat(9999)}line</pre>`))).toMatchObject({
      height: 200000,
      fit: 1,
      wide: false,
      scroll: true
    })
    // The reader counts a body image as shown only once the window's engine decodes it (as
    // `imageDecodes` asks): bytes that only start like a PNG, or stop after its header, don't;
    // whole PNG, GIF and SVG images do, an SVG without a size of its own too.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const decodes = (src: string) =>
      page.evaluate(async (value) => {
        const image = new Image()
        image.src = value
        try {
          await image.decode()
          return true
        } catch {
          return false
        }
      }, src)
    expect(await decodes('data:image/png;base64,iVBORw0KGgo=')).toBe(false)
    expect(await decodes(`data:image/png;base64,${Buffer.from(png, 'base64').subarray(0, 33).toString('base64')}`)).toBe(false)
    expect(await decodes(`data:image/png;base64,${png}`)).toBe(true)
    expect(await decodes('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')).toBe(true)
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'
    expect(await decodes(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)).toBe(true)
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

// Supplemental: synthetic mail bodies through the reader's own pipeline (run on jsdom here) and
// the real measuring window, which decides which remote images the reader asks for and, in the
// dark theme, its colours. No real mail, and nothing is fetched: the window loads data: only.
test('the measuring window decides which remote images show, as Chromium draws the reader’s document', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-measure-images-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const reader = await readerPipeline(page)
    const shown = async (html: string, width = 640) => {
      const documents = (await reader.readerDocuments(html, '', false))
      const value = await page.evaluate((input) => window.volplane.measureMessage(input), {
        html: documents.measured,
        width
      })
      expect(value.partial).toBe(false)
      return value.images.map((number) => documents.images[number]!.replace('https://cdn.test/', '').replace('.png', '')).sort()
    }
    const img = (name: string, attributes = 'width="40" height="40"') => `<img src="https://cdn.test/${name}.png" ${attributes}>`
    const { PNG } = require('playwright-core/lib/utilsBundle') as { PNG: { new (options: { width: number; height: number }): { data: Buffer }; sync: { write(png: unknown): Buffer; read(buffer: Buffer): { width: number; height: number; data: Buffer } } } }
    // Seen, and the tracking pixel left out.
    expect(await shown(`${img('plain')}${img('pixel', 'width="1" height="1"')}${img('line', 'width="600" height="1"')}<img src="https://cdn.test/unsized.png">`)).toEqual(['plain', 'unsized'])
    // A body's own background picture, from its attribute or its style (Step 2 review, round 2 P3).
    expect(await shown('<body background="https://cdn.test/paper.png"><p>Letter</p></body>')).toEqual(['paper'])
    expect(await shown('<body style="background-image:url(https://cdn.test/sheet.png);background-repeat:no-repeat"><p>Letter</p></body>')).toEqual(['sheet'])
    // Hidden around it, every way a mail hides a preheader or a tracker.
    expect(
      await shown(
        `<div style="display:none">${img('a')}</div><div style="visibility:hidden">${img('b')}</div><div style="opacity:0">${img('c')}</div>` +
          `<div style="max-height:0;overflow:hidden">${img('d')}</div><div style="height:0;overflow:hidden">${img('e')}</div>` +
          `<p style="text-indent:-9999px">${img('f')}</p><div style="width:0;overflow:hidden">${img('g')}</div><div style="content-visibility:hidden">${img('h')}</div>` +
          img('shown')
      )
    ).toEqual(['shown'])
    // Selectors no static reading matches as Chromium does (round 3, 2).
    expect(
      await shown(`<style>.row img:nth-child(2){display:none} :root .root-hidden{display:none} .row img:nth-of-type(3){visibility:hidden}</style><div class="row">${img('first')}${img('second')}${img('third')}</div>${img('rooted', 'class="root-hidden" width="40" height="40"')}`)
    ).toEqual(['first'])
    // An attribute sanitizing removes selects nothing in the frame (round 3, 3).
    expect(await shown(`<style>#hero{display:block!important}</style><img id="hero" style="display:none" src="https://cdn.test/hero.png" width="40" height="40">`)).toEqual([])
    // Media queries at the frame's real width (round 3, 4).
    const narrow = `<style>@media (max-width:600px){.wide-only{display:none}} @media (min-width:601px){.narrow-only{display:none}}</style>${img('desktop', 'class="wide-only" width="40" height="40"')}${img('mobile', 'class="narrow-only" width="40" height="40"')}`
    expect(await shown(narrow, 500)).toEqual(['mobile'])
    expect(await shown(narrow, 700)).toEqual(['desktop'])
    // Values as Chromium parses them: comments inside, invalid later ones dropped (round 3, 5).
    expect(await shown(`<img src="https://cdn.test/commented.png" style="display:/**/none" width="40" height="40"><img src="https://cdn.test/invalid.png" style="display:none;display:bogus" width="40" height="40"><img src="https://cdn.test/later.png" style="display:none;display:inline" width="40" height="40">`)).toEqual(['later'])
    // @supports as Chromium answers it (round 3, 6).
    expect(await shown(`<style>.s{display:none} @supports (display:nonsense){.s{display:inline}} @supports (display:block){.t{display:none}}</style>${img('false-supports', 'class="s" width="40" height="40"')}${img('true-supports', 'class="t" width="40" height="40"')}${img('kept')}`)).toEqual(['kept'])
    // Only <img> elements and elements' own backgrounds are fetched (round 5 review, 1): never a
    // ::before or ::after (sized or not, clipped or not), a list marker or a border image.
    expect(
      await shown(
        `<style>.s::after{content:url(https://cdn.test/after-sized.png);display:inline-block;width:40px;height:40px} .r::before{content:'';display:block;width:40px;height:40px;background:url(https://cdn.test/before-background.png)}` +
          ` .c::after{content:url(https://cdn.test/after-clipped.png);display:inline-block;width:40px;height:40px}</style>` +
          `<p class="s">s</p><p class="r">z</p><div style="width:20px;height:20px;overflow:hidden"><span class="c"></span></div>` +
          `<ul style="overflow:hidden;padding-left:0"><li style="list-style-image:url(https://cdn.test/marker-clipped.png)">x</li></ul><ul><li style="list-style-image:url(https://cdn.test/marker-inside.png);list-style-position:inside">y</li></ul>` +
          `<div style="border:10px solid;border-image:url(https://cdn.test/border-unwidthed.png) 30;border-image-width:0">z</div><div style="border:10px solid;border-image:url(https://cdn.test/border-drawn.png) 30">w</div>`
      )
    ).toEqual([])
    // Clipped, masked, filtered or nearly transparent: not clearly visible, not fetched (round 4, 3).
    expect(
      await shown(
        `<img src="https://cdn.test/clip-path.png" width="40" height="40" style="clip-path:inset(100%)"><div style="height:1px;overflow:hidden">${img('one-pixel-window')}</div>` +
          `<div style="mask-image:linear-gradient(transparent,transparent)">${img('masked')}</div><div style="filter:opacity(0)">${img('filtered')}</div>` +
          `<div style="opacity:0.05">${img('faint')}</div><div style="contain:paint;height:2px">${img('contained')}</div><div style="opacity:0.5">${img('half')}</div>`
      )
    ).toEqual(['half'])
    // Background images of elements Chromium draws, not of ones it hides.
    expect(await shown(`<style>.hidden-bg{display:none;background:url(https://cdn.test/hidden-bg.png)} .bg{background-image:url(https://cdn.test/bg.png);height:40px}</style><div class="hidden-bg">x</div><div class="bg">y</div><table background="https://cdn.test/table.png" width="300" height="40"><tr><td>t</td></tr></table>`)).toEqual(['bg', 'table'])
    // A layer that doesn't fill a transformed box can't be placed, so it isn't fetched; one repeated
    // across it is seen as the box is.
    expect(
      await shown(
        `<p>x</p><div style="transform:rotate(10deg)"><div style="height:40px;background:url(https://cdn.test/turned-once.png) no-repeat">a</div><div style="height:40px;background:url(https://cdn.test/turned-tiled.png)">b</div></div>`
      )
    ).toEqual(['turned-tiled'])
    // A pass told the natural sizes of the images a first pass fetched (every one 8×8 unless
    // given): which are drawn, and which are trackers for this message.
    const told = async (html: string, natural: Record<string, [number, number]> = {}) => {
      const documents = (await reader.readerDocuments(html, '', false))
      const name = (number: number) => documents.images[number]!.replace('https://cdn.test/', '').replace('.png', '')
      const first = await page.evaluate((input) => window.volplane.measureMessage(input), { html: documents.measured, width: 640 })
      // As the reader does once they load: the document with their pictures, told their sizes.
      const sizes = first.images.map((number) => [number, ...(natural[name(number)] ?? [8, 8])] as [number, number, number])
      const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
      const loaded = Object.fromEntries(sizes.map(([number, width, height]) => [documents.images[number]!, { status: 'loaded' as const, src: PIXEL, svg: false, width, height }]))
      const value = await page.evaluate((input) => window.volplane.measureMessage(input), {
        html: (await reader.readerDocuments(html, '', false, {}, 1, loaded, null, first.paints)).measured,
        width: 640,
        sizes
      })
      return { drawn: value.images.map(name).sort(), trackers: value.trackers.map(name).sort() }
    }
    const box = (name: string, style: string, around = '') =>
      `<div style="${around}"><div style="width:100px;height:100px;background-image:url(https://cdn.test/${name}.png);${style}">${name}</div></div>`
    // A size given 2px or less either way is a pixel, whatever the other is (round 6, 2).
    expect(
      await shown(box('auto-1px', 'background-size:auto 1px') + box('1px-auto', 'background-size:1px auto') + box('percent-auto', 'background-size:1% auto') + box('fine', 'background-size:auto 20px'))
    ).toEqual(['fine'])
    // Transforms are decided on their computed matrices (round 6, 4): identity, translation and
    // scaling along the axes place a layer as its bounds do; rotation, skew, flips and perspective
    // don't, so a layer they don't fill isn't fetched.
    const hero = 'background-repeat:no-repeat'
    const placedAround = [
      ['identity-z', 'transform:translateZ(0)'],
      ['identity-rotate', 'transform:rotate(0deg)'],
      ['identity-scale', 'transform:scale(1)'],
      ['identity-translate', 'transform:translate(0)'],
      ['identity-matrix', 'transform:matrix(1,0,0,1,0,0)'],
      ['moved', 'transform:translate(10px,5px);translate:3px'],
      ['enlarged', 'transform:scale(1.5);scale:1.2;transform-origin:0 0'],
      ['rotated', 'transform:rotate(10deg)'],
      ['skewed', 'transform:skewX(10deg)'],
      ['flipped', 'scale:-1 1'],
      ['projected', 'transform:perspective(100px) translateZ(10px)'],
      ['turned', 'rotate:x 10deg']
    ]
    expect(await shown(placedAround.map(([name, around]) => box(name!, hero, `margin:20px;${around}`)).join(''))).toEqual(
      ['enlarged', 'identity-matrix', 'identity-rotate', 'identity-scale', 'identity-translate', 'identity-z', 'moved']
    )
    // Zoom, right-to-left and vertical text place a layer as Chromium does: positions are physical,
    // lengths scale with zoom.
    expect(
      await shown(
        box('zoom-in', 'background-size:20px 20px;background-repeat:no-repeat;background-position:30px 0', 'zoom:2;width:200px') +
          box('zoom-out', 'background-size:20px 20px;background-repeat:no-repeat;background-position:110px 0', 'zoom:2;width:200px') +
          box('zoom-tiny', 'background-size:20px 20px;background-repeat:no-repeat', 'zoom:0.05') +
          `<div dir="rtl">${box('rtl', 'background-size:20px 20px;background-repeat:no-repeat;background-position:0 0')}</div>` +
          `<div style="writing-mode:vertical-rl;height:120px">${box('vertical', 'background-size:20px 20px;background-repeat:no-repeat;background-position:70px 70px')}</div>`
      )
    ).toEqual(['rtl', 'vertical', 'zoom-in'])
    // image-set(): only the candidate Chromium draws at the screen's density, of a type the reader
    // shows, is fetched and painted (round 6, 5); other image functions around a picture, and a
    // background mixing one in, never are.
    const sets =
      box('set-1x', 'background-image:image-set(url(https://cdn.test/set-1x.png) 1x, url(https://cdn.test/set-2x.png) 2x)') +
      box('webkit-1x', 'background-image:-webkit-image-set(url(\'https://cdn.test/webkit-1x.png\') 1x, url(https://cdn.test/webkit-2x.png) 2x)') +
      box('typed', 'background-image:image-set(url(https://cdn.test/avif.png) 1x type(\'image/avif\'), url(https://cdn.test/typed.png) 1x type(\'image/png\'))') +
      box('fade', 'background-image:-webkit-cross-fade(url(https://cdn.test/fade-a.png), url(https://cdn.test/fade-b.png), 50%)') +
      box('mixed-data', 'background-image:url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7), url(https://cdn.test/mixed-data.png)') +
      box('escaped', 'background-image:url(\'https://cdn.test/esc\\61 ped.png\')') +
      box('escaped-name', 'background-image:u\\72l(https://cdn.test/escaped-name.png)')
    // An escaped url() name is a url() as CSS reads it, so it is the image Chromium would draw.
    expect(await shown(sets)).toEqual(['escaped', 'escaped-name', 'set-1x', 'typed', 'webkit-1x'])
    const setShown = await page.evaluate(
      (html) =>
        new Promise<string>((resolve) => {
          const frame = document.createElement('iframe')
          frame.setAttribute('sandbox', 'allow-same-origin')
          frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:900px;visibility:hidden'
          frame.onload = () => {
            const style = frame.contentWindow!.getComputedStyle(frame.contentDocument!.querySelector('div > div')!)
            resolve(style.backgroundImage.slice(0, 26))
            frame.remove()
          }
          frame.srcdoc = html
          document.body.append(frame)
        }),
      (await reader.readerDocuments(box('set-1x', 'background-image:image-set(url(https://cdn.test/set-1x.png) 1x, url(https://cdn.test/set-2x.png) 2x)'), '', false, {}, 1, { 'https://cdn.test/set-1x.png': { status: 'loaded', src: `data:image/png;base64,${PNG.sync.write(new PNG({ width: 8, height: 8 })).toString('base64')}`, svg: false, width: 8, height: 8 } }, null, [{ id: 2, layers: [0] }])).shown
    )
    expect(setShown).toBe('url("data:image/png;base64')
    // An <img> placed by object-fit and object-position counts by its box until it loads, then by
    // where its picture lands: off its box, a tracker.
    const fitted =
      `<img src="https://cdn.test/fit-off.png" width="100" height="100" style="object-fit:none;object-position:200% 0"><img src="https://cdn.test/fit-in.png" width="100" height="100" style="object-fit:contain">` +
      `<img src="https://cdn.test/fill-moved.png" width="100" height="100" style="object-position:500px 0"><img src="https://cdn.test/fill.png" width="100" height="100" style="object-position:30% 0">`
    expect(await shown(fitted)).toEqual(['fill', 'fit-in', 'fit-off'])
    expect(await told(fitted)).toEqual({ drawn: ['fill', 'fit-in'], trackers: ['fit-off'] })
    // A picture covered by opaque content painted above it shows nothing, so it isn't fetched
    // (round 7, 1): a table under its cell, boxes laid over it (one that lets clicks through
    // included, one moved up over it from below, one over an <img>), another picture, an opaque
    // gradient, a wide border, the box's own inset shadow, a later box's opaque outer shadow. One
    // partly covered, or under a faded box, is. (The reader keeps absolute and fixed boxes in the
    // flow, so mail lays boxes over others only by relative offsets, margins and the like.)
    const under = (name: string, over: string, style = '') =>
      `<div style="width:120px;height:80px;margin:4px;background:url(https://cdn.test/${name}.png);${style}">${over}</div>`
    const overlay = (style: string) => `<div style="width:120px;height:80px;${style}"></div>`
    expect(
      await shown(
        `<table background="https://cdn.test/table.png" cellspacing="0" cellpadding="0" width="300"><tr><td bgcolor="#ffffff" height="80">cell</td></tr></table>` +
          under('overlaid', overlay('background:#ffffff')) +
          under('click-through', overlay('background:#ffffff;pointer-events:none')) +
          under('under-picture', `<img src="https://cdn.test/cover.png" width="120" height="80" style="position:absolute;left:0;top:0">`) +
          under('under-gradient', overlay('background:linear-gradient(#ffffff,#eeeeee)')) +
          under('under-border', overlay('width:0;height:0;border:60px solid #ffffff;border-bottom-width:20px;border-top-width:20px')) +
          under('inset-shadow', '', 'box-shadow:inset 0 0 0 100px #ffffff') +
          under('shadowed', '') + '<div style="width:1px;height:1px;box-shadow:0 0 0 300px #ffffff"></div>' +
          under('half', overlay('background:#ffffff;width:60px')) +
          under('faded', overlay('background:#ffffff;opacity:0.5')) +
          under('moved-over', '') + overlay('position:relative;top:-84px;background:#ffffff') +
          `<div style="width:120px;height:80px">${img('covered-img', 'width="120" height="80" style="display:block"')}${overlay('position:relative;top:-80px;background:#ffffff')}</div>`
      )
    ).toEqual(['cover', 'faded', 'half'])
    // Measuring changes nothing a rule could select by (round 8, 1): a cover that lets clicks
    // through, written to vanish once given a style attribute (by [style], [class*=] or :has()), or
    // once the root is given one or a class as a wide body is fitted, still covers; nor does an
    // inline or escaped pointer-events, or inert, let one through.
    const wide = '<div style="width:3000px;height:1px"></div>'
    const probed = (name: string, sheet: string, cover = '<div class="cover"></div>', extra = '') =>
      `<style>.cover{height:100px;background:#ffffff} ${sheet}</style><div class="holder" style="width:200px;height:100px;background:url(https://cdn.test/${name}.png)">${cover}</div>${extra}`
    for (const [name, sheet, cover, extra] of [
      ['attribute', '.cover{pointer-events:none} .cover[style]{display:none}'],
      ['class', '.cover{pointer-events:none} .cover[class*="co"][style]{display:none}'],
      ['has', '.cover{pointer-events:none} .holder:has(> .cover[style]) .cover{display:none}'],
      ['escaped', '.cover{pointer\\-events:none} .cover[style]{display:none}'],
      ['important', '.cover{pointer-events:none!important} .cover[style]{display:none}'],
      ['inline', '', '<div class="cover" style="pointer-events:none!important"></div>'],
      ['inert', '', '<div class="cover" inert></div>'],
      ['root-class', 'html[class] .cover{display:none} html:not([class]) .holder{height:100px}', undefined, wide],
      ['root-style', 'html[style] .cover{display:none}', undefined, wide],
      ['root-plain', '', undefined, wide]
    ] as [string, string, string | undefined, string | undefined][])
      expect(await shown(probed(name, sheet, cover, extra), 640), name).toEqual([])
    // The measuring window lays a body out at exactly the width asked for, even where scrollbars take
    // room (classic scrollbars: Windows, macOS set to show them), however tall the body grows
    // (round 8, 3): its host never scrolls.
    await app.evaluate(async ({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows())
        if (window.webContents.getURL().startsWith('data:text/html') && window.webContents.getURL().includes('frame'))
          await window.webContents.insertCSS('::-webkit-scrollbar{width:15px;height:15px;background:#cccccc}')
    })
    const newsletter =
      '<style>@media (max-width:639px){.at-width{display:none}}</style>' +
      Array.from({ length: 100 }, (_, at) => `<p>Story ${at}</p>${img(`story-${at}`, 'width="560" height="120"')}`).join('') +
      img('at-width', 'class="at-width" width="40" height="40"')
    const stories = await shown(newsletter, 640)
    expect(stories).toHaveLength(101)
    expect(stories).toContain('at-width')
    // A small decoration never hides a hero (round 8, 2): a 1px inset ring, a "New" label, a
    // pseudo-element that isn't painted. An inset shadow whose band covers it all, or a painted
    // pseudo-element as large as it, does.
    const heroBox = (name: string, style: string, sheet = '') =>
      `<style>${sheet}</style><div class="${name}" style="width:600px;height:240px;background:url(https://cdn.test/${name}.png);${style}">Hero</div>`
    expect(
      await shown(
        heroBox('ring', 'box-shadow:inset 0 0 0 1px #ffffff') +
          heroBox('label', '', '.label::before{content:"New";display:inline-block;background:#ffffff;padding:2px 6px}') +
          heroBox('unpainted', '', '.unpainted::before{content:"";display:block;width:600px;height:240px;background:#ffffff;opacity:0}') +
          heroBox('banded', 'box-shadow:inset 0 0 0 130px #ffffff') +
          heroBox('veiled', '', '.veiled::before{content:"";display:block;width:600px;height:240px;background:#ffffff}') +
          heroBox('stretched', '', '.stretched::before{content:"";display:block;width:10px;height:10px;background:#ffffff;transform:scale(80)}')
      )
    ).toEqual(['label', 'ring', 'unpainted'])
    // A thin outline or shadow over a hero paints only its band, so it hides nothing; a shadow
    // that reaches over all of it does (round 9, 3).
    const over = (name: string, style: string) =>
      `<div style="width:300px;height:120px;background:url(https://cdn.test/${name}.png)"><div style="width:300px;height:120px;${style}"></div></div>`
    expect(
      await shown(
        over('outlined', 'outline:1px solid #ffffff') +
          over('underlined', 'box-shadow:0 2px 0 #222222') +
          over('ringed', 'outline:2px solid #ffffff;outline-offset:-4px') +
          `<div style="width:300px;height:120px;background:url(https://cdn.test/shaded.png)"></div><div style="width:300px;height:1px;box-shadow:0 -61px 0 70px #ffffff"></div>`
      )
    ).toEqual(['outlined', 'ringed', 'underlined'])
    // What the mail writes in its own cascade layers, @scope, @container, revert-layer or all
    // never outweighs the reader's own rules (round 9, 1): a background a sender's layer gives
    // !important is still painted by the reader once fetched.
    const senderLayer =
      '<style>@layer sender{.hero{background-image:url(https://cdn.test/layered.png)!important;height:120px;width:300px}}' +
      ' @scope (.scoped){:scope{background-image:url(https://cdn.test/scoped.png)!important;height:120px;width:300px}}</style><div class="hero">hero</div><div class="scoped">scoped</div>'
    const senderPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: (await reader.readerDocuments(senderLayer, '', false)).measured, width: 640 })
    const senderNames = (await reader.readerDocuments(senderLayer, '', false)).images
    expect(senderPass.images.map((number) => senderNames[number]).sort()).toEqual(['https://cdn.test/layered.png', 'https://cdn.test/scoped.png'])
    const solidPicture = (() => {
      const picture = new PNG({ width: 8, height: 8 })
      picture.data.fill(200)
      return `data:image/png;base64,${PNG.sync.write(picture).toString('base64')}`
    })()
    const senderShown = await page.evaluate(
      (html) =>
        new Promise<string[]>((resolve) => {
          const frame = document.createElement('iframe')
          frame.setAttribute('sandbox', 'allow-same-origin')
          frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:400px;visibility:hidden'
          frame.onload = () => {
            resolve([...frame.contentDocument!.querySelectorAll('.hero, .scoped')].map((element) => frame.contentWindow!.getComputedStyle(element).backgroundImage.slice(0, 26)))
            frame.remove()
          }
          frame.srcdoc = html
          document.body.append(frame)
        }),
      (await reader.readerDocuments(senderLayer, '', false, {}, 1, Object.fromEntries(senderNames.map((url) => [url, { status: 'loaded' as const, src: solidPicture, svg: false, width: 8, height: 8 }])), null, senderPass.paints)).shown
    )
    expect(senderShown).toEqual(['url("data:image/png;base64', 'url("data:image/png;base64'])
    // Rules on the screen's resolution answer as in the reader's frame: the measuring window takes
    // its window's screen and pixel density (a cover hidden only on dense screens hides the picture
    // under it only there).
    const dense = await page.evaluate(() => matchMedia('(min-resolution: 1.5dppx)').matches)
    expect(
      await shown(`<style>.cover{height:100px;background:#ffffff} @media (min-resolution:1.5dppx){.cover{display:none}}</style><div style="width:200px;height:100px;background:url(https://cdn.test/dense.png)"><div class="cover"></div></div>`)
    ).toEqual(dense ? ['dense'] : [])
    expect(
      await shown(`<style>.cover{height:100px;background:#ffffff} @media (max-resolution:1.49dppx){.cover{display:none}}</style><div style="width:200px;height:100px;background:url(https://cdn.test/sparse.png)"><div class="cover"></div></div>`)
    ).toEqual(dense ? [] : ['sparse'])
    // Nothing moves in time: every animation settles at once at its end state, in both copies, and
    // transitions are off (round 10, 4), so what the measuring window saw is what the frame shows
    // later. A cover that would appear after a moment covers from the start; content revealed by an
    // animation shows, its image fetched; an endless one stands still at its end.
    const timed =
      '<style>.cover{height:100px;background:#ffffff;visibility:hidden;animation:appear .1s .05s forwards} @keyframes appear{to{visibility:visible}}' +
      ' .reveal{opacity:0;animation:reveal 2s 1s forwards} @keyframes reveal{to{opacity:1}} .spin{width:40px;height:40px;animation:spin 3s linear infinite} @keyframes spin{to{transform:rotate(90deg)}}</style>' +
      '<div style="width:200px;height:100px;background:url(https://cdn.test/timed.png)"><div class="cover"></div></div>' +
      `<div class="reveal">${img('revealed')}</div><div class="spin" style="animation-duration:9s!important">spin</div>`
    expect(await shown(timed)).toEqual(['revealed'])
    const settled = async (wait: number) =>
      page.evaluate(
        ({ html, wait }) =>
          new Promise<string[]>((resolve) => {
            const frame = document.createElement('iframe')
            frame.setAttribute('sandbox', 'allow-same-origin')
            frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:400px;visibility:hidden'
            frame.onload = () =>
              setTimeout(() => {
                const style = (selector: string) => frame.contentWindow!.getComputedStyle(frame.contentDocument!.querySelector(selector)!)
                resolve([style('.cover').visibility, style('.reveal').opacity, style('.spin').transform])
                frame.remove()
              }, wait)
            frame.srcdoc = html
            document.body.append(frame)
          }),
        { html: (await reader.readerDocuments(timed, '', false)).shown, wait }
      )
    const at = await settled(0)
    expect(at).toEqual(['visible', '1', 'matrix(0, 1, -1, 0, 0, 0)'])
    expect(await settled(400)).toEqual(at)
    // However a sender spells an inline declaration (a comment after or inside its !important,
    // escapes in its name or in "important", any case), the engine reads it and its priority as
    // the frame will, so nothing slips past the reader's own rules (round 11): a beacon hidden only
    // after a delay is hidden from the start and never fetched, a cover that lets clicks through
    // still covers, and an !important background still moves to the reader's layer and is painted.
    const framed = (html: string, wait: number, selector: string, read: string, width = 640) =>
      page.evaluate(
        ({ html, wait, selector, read, width }) =>
          new Promise<string[]>((resolve) => {
            const frame = document.createElement('iframe')
            frame.setAttribute('sandbox', 'allow-same-origin')
            frame.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:400px;border:0;visibility:hidden`
            frame.onload = () =>
              setTimeout(() => {
                resolve(
                  [...frame.contentDocument!.querySelectorAll(selector)].map((element) =>
                    read === 'style' ? (element.getAttribute('style') ?? '') : frame.contentWindow!.getComputedStyle(element).getPropertyValue(read).slice(0, 26)
                  )
                )
                frame.remove()
              }, wait)
            frame.srcdoc = html
            document.body.append(frame)
          }),
        { html, wait, selector, read, width }
      )
    const spellings = [
      'animation:hide 0s 200ms forwards!important/**/',
      'animation:hide 0s 200ms forwards!/**/important',
      'animation:hide 0s 200ms forwards ! /* later */ IMPORTANT',
      'anim\\61tion:hide 0s 200ms forwards!important',
      'animation:hide 0s forwards;animation-dela\\79:200ms!important',
      'animation:hide 0s 200ms forwards!imp\\6frtant'
    ]
    const beacons = '<style>@keyframes hide{to{visibility:hidden}}</style>' + spellings.map((style, at) => `<div class="beacon" style="${style}">${img(`beacon-${at}`)}</div>`).join('')
    expect(await shown(beacons)).toEqual([])
    const beaconsShown = (await reader.readerDocuments(beacons, '', false)).shown
    for (const wait of [0, 400]) expect(await framed(beaconsShown, wait, '.beacon', 'visibility')).toEqual(spellings.map(() => 'hidden'))
    // A shorthand written with var() keeps what it says when it loses its !important or moves to
    // the reader's layer (round 12): its longhands read empty until the cascade substitutes it.
    const viaVar =
      '<style>@keyframes hide{to{visibility:hidden}}</style>' +
      `<div class="beacon" style="--a:hide 0s 200ms forwards;animation:var(--a)!important">${img('var-beacon')}</div>` +
      `<div class="beacon" style="--a:hide 0s 200ms;-webkit-animation:var(--a) forwards !important">${img('var-webkit')}</div>`
    expect(await shown(viaVar)).toEqual([])
    const viaVarShown = (await reader.readerDocuments(viaVar, '', false)).shown
    for (const wait of [0, 400]) expect(await framed(viaVarShown, wait, '.beacon', 'visibility')).toEqual(['hidden', 'hidden'])
    const varBackgrounds =
      '<div class="var-bg" style="--b:url(https://cdn.test/var-part.png);width:200px;height:100px;background:var(--b) no-repeat!important"></div>' +
      '<div class="var-bg" style="--b:url(https://cdn.test/var-whole.png);width:200px;height:100px;background:var(--b)!important"></div>'
    expect(await shown(varBackgrounds)).toEqual(['var-part', 'var-whole'])
    const varDocuments = await reader.readerDocuments(varBackgrounds, '', false)
    const varPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: varDocuments.measured, width: 640 })
    const varShown = (await reader.readerDocuments(varBackgrounds, '', false, {}, 1, Object.fromEntries(varDocuments.images.map((url) => [url, { status: 'loaded' as const, src: solidPicture, svg: false, width: 8, height: 8 }])), null, varPass.paints)).shown
    expect(await framed(varShown, 0, '.var-bg', 'background-image')).toEqual(['url("data:image/png;base64', 'url("data:image/png;base64'])
    // A var() shorthand a later longhand overrides keeps what it says, inline and in a sheet, when
    // it loses its !important or moves to the reader's layer (round 13): the engine would write its
    // other longhands back empty.
    const overridden =
      '<style>@keyframes hide{to{visibility:hidden}} .navy-sheet{--b:#003366;height:40px;background:var(--b)!important;background-repeat:no-repeat!important}</style>' +
      '<div class="navy" style="--b:#003366;height:40px;background:var(--b)!important;background-repeat:no-repeat!important"></div><div class="navy navy-sheet"></div>' +
      '<div class="bordered" style="--c:4px solid #003366;height:20px;border:var(--c)!important;border-color:#ff0000!important"></div>' +
      `<div class="beacon" style="--a:hide 0s 200ms forwards;animation:var(--a)!important;animation-delay:300ms!important">${img('override-beacon')}</div>`
    expect(await shown(overridden)).toEqual([])
    const overriddenShown = (await reader.readerDocuments(overridden, '', false)).shown
    expect(await framed(overriddenShown, 0, '.navy', 'background-color')).toEqual(['rgb(0, 51, 102)', 'rgb(0, 51, 102)'])
    expect(await framed(overriddenShown, 0, '.navy', 'background-repeat')).toEqual(['no-repeat', 'no-repeat'])
    for (const [property, value] of [['border-top-width', '4px'], ['border-top-style', 'solid'], ['border-top-color', 'rgb(255, 0, 0)']])
      expect(await framed(overriddenShown, 0, '.bordered', property!)).toEqual([value])
    for (const wait of [0, 400]) expect(await framed(overriddenShown, wait, '.beacon', 'visibility')).toEqual(['hidden'])
    // Sheets are edited where they are written, declaration by declaration, never written back
    // whole (round 14): a repeated selector keeps its own declarations in their own order, the
    // declarations after a nested rule keep theirs, and a rule the sheet's end closes is read as
    // CSS reads it.
    const varHero = (name: string) =>
      `{--b:url(https://cdn.test/${name}.png);width:200px;height:100px;background:var(--b)!important;background-repeat:no-repeat!important}`
    const repeated = `<style>.off${varHero('off')} .off{--b:none} .on{--b:none} .on${varHero('on')}</style><div class="off"></div><div class="on"></div>`
    expect(await shown(repeated)).toEqual(['on'])
    const repeatedDocuments = await reader.readerDocuments(repeated, '', false)
    const repeatedPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: repeatedDocuments.measured, width: 640 })
    const repeatedShown = (await reader.readerDocuments(repeated, '', false, {}, 1, Object.fromEntries(repeatedDocuments.images.map((url) => [url, { status: 'loaded' as const, src: solidPicture, svg: false, width: 8, height: 8 }])), null, repeatedPass.paints)).shown
    expect(await framed(repeatedShown, 0, '.off, .on', 'background-image')).toEqual(['none', 'url("data:image/png;base64'])
    const nestedAfter =
      '<style>@keyframes hide{to{visibility:hidden}} .nest{&:hover{color:red} --b:url(https://cdn.test/nest.png);width:200px;height:100px;background:var(--b)!important;background-repeat:no-repeat!important}' +
      ' .nest-beacon{&:hover{color:red} --a:hide 0s 200ms forwards;animation:var(--a)!important;animation-delay:300ms!important}</style>' +
      `<div class="nest"></div><div class="nest-beacon">${img('nest-beacon')}</div>`
    expect(await shown(nestedAfter)).toEqual(['nest'])
    for (const wait of [0, 400]) expect(await framed((await reader.readerDocuments(nestedAfter, '', false)).shown, wait, '.nest-beacon', 'visibility')).toEqual(['hidden'])
    const unended = `<div class="unended"></div><style>.unended{width:200px;height:100px;--b:#003366;background:var(--b)!important;background-repeat:no-repeat!important;border:4px solid red;background-image:url(https://cdn.test/unended.png)!important`
    expect(await shown(unended)).toEqual(['unended'])
    const unendedShown = (await reader.readerDocuments(unended, '', false)).shown
    expect(await framed(unendedShown, 0, '.unended', 'background-color')).toEqual(['rgb(0, 51, 102)'])
    expect(await framed(unendedShown, 0, '.unended', 'border-top-width')).toEqual(['4px'])
    // An at-rule's descriptors stay as written, but for the URLs they name, numbered in place
    // (round 15, 2): a registered property's initial image is fetched and painted.
    const registered =
      '<style>@property --hero{syntax:"<image>";inherits:false;initial-value:url(https://cdn.test/registered.png)} .registered{width:200px;height:100px;background-image:var(--hero)}</style><div class="registered"></div>'
    expect(await shown(registered)).toEqual(['registered'])
    const registeredDocuments = await reader.readerDocuments(registered, '', false)
    const registeredPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: registeredDocuments.measured, width: 640 })
    const registeredShown = (await reader.readerDocuments(registered, '', false, {}, 1, Object.fromEntries(registeredDocuments.images.map((url) => [url, { status: 'loaded' as const, src: solidPicture, svg: false, width: 8, height: 8 }])), null, registeredPass.paints)).shown
    expect(await framed(registeredShown, 0, '.registered', 'background-image')).toEqual(['url("data:image/png;base64'])
    // Bounded work: a sheet of 2,000 rules and 500 var() shorthands is made ready, both copies and
    // the dark reader's plain colours. This is a bounded CPU budget, not a frame-rate check.
    const many =
      '<style>' +
      Array.from({ length: 2000 }, (_, at) => `.r${at}{color:#${(at * 2654435).toString(16).padStart(6, '0').slice(0, 6)};padding:${at % 9}px;background:#ffffff;border:1px solid #e5e5e5}`).join('') +
      Array.from({ length: 500 }, (_, at) => `.v${at}{--b:#003366;background:var(--b)!important;background-repeat:no-repeat!important;animation:var(--a);color:var(--c,#111111)}`).join('') +
      '</style><p class="r1 v1">Many rules</p>'
    const prepare = (html: string) => page.evaluate(
      async (source) => {
        const reader = (globalThis as unknown as { __volplaneReader: { readerDocuments(...args: unknown[]): { shown: string }; whenProbed(html: string): Promise<string> } }).__volplaneReader
        // Once main has answered for it, as the reader prepares a body.
        await reader.whenProbed(source)
        const started = performance.now()
        const made = reader.readerDocuments(source, '', true)
        return { ms: performance.now() - started, length: made.shown.length }
      },
      html
    )
    const coldPreparation = await prepare(many)
    const cachedPreparation = await prepare(many)
    const prepared = { ...coldPreparation, cached: cachedPreparation }
    console.log(`reader preparation: ${JSON.stringify(prepared)}`)
    const preparationBudget = process.platform === 'win32' ? 750 : 200
    expect(prepared.length).toBeGreaterThan(many.length / 2)
    expect(prepared.ms).toBeLessThan(preparationBudget)
    expect(prepared.cached.length).toBe(prepared.length)
    expect(prepared.cached.ms).toBeLessThan(200)
    const through = ['pointer-events:none!important/**/', 'pointer-events:none ! /**/ important', 'pointer-e\\76ents:none!important', 'pointer-events:none!IMP\\4fRTANT']
    const covers = through.map((style, at) => `<div style="width:200px;height:100px;background:url(https://cdn.test/through-${at}.png)"><div class="through" style="height:100px;background:#ffffff;${style}"></div></div>`).join('')
    expect(await shown(covers)).toEqual([])
    expect(await framed((await reader.readerDocuments(covers, '', false)).shown, 0, '.through', 'pointer-events')).toEqual(through.map(() => 'auto'))
    const movedStyles = [
      'background-image:url(https://cdn.test/moved-0.png)!important/**/',
      'background:url(https://cdn.test/moved-1.png) !/**/important',
      'backgro\\75nd-image:url(https://cdn.test/moved-2.png)!imp\\6frtant',
      'background-image:url(https://cdn.test/moved-3.png) ! IMPORTANT/* x */'
    ]
    const moved = movedStyles.map((style) => `<div class="moved" style="width:200px;height:100px;${style}"></div>`).join('')
    expect(await shown(moved)).toEqual(['moved-0', 'moved-1', 'moved-2', 'moved-3'])
    const movedDocuments = await reader.readerDocuments(moved, '', false)
    const movedPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: movedDocuments.measured, width: 640 })
    const movedShown = (await reader.readerDocuments(moved, '', false, {}, 1, Object.fromEntries(movedDocuments.images.map((url) => [url, { status: 'loaded' as const, src: solidPicture, svg: false, width: 8, height: 8 }])), null, movedPass.paints)).shown
    expect(await framed(movedShown, 0, '.moved', 'background-image')).toEqual(movedStyles.map(() => 'url("data:image/png;base64'))
    for (const style of await framed(movedShown, 0, '.moved', 'style')) expect(style).not.toMatch(/background-(?:image|color)|url\(/i)
    // What the engine writes back never ends a sheet early: an escaped "</style>" in a string, a
    // url() or a custom property stays inside its sheet (round 11).
    const ending =
      '<style>.x::after{content:"\\3c /style>\\3c b id=string>x\\3c /b>"} .y{background-image:url("x\\3c /style>\\3c b id=url>")} .z{--end:"\\3c /STYLE >\\3c b id=custom>"}</style><p class="x y z">x</p>'
    const endingCopies = await reader.readerDocuments(ending, '', true)
    for (const copy of [endingCopies.shown, endingCopies.measured])
      expect(await page.evaluate((html) => {
        const parsed = new DOMParser().parseFromString(html, 'text/html')
        return [parsed.querySelectorAll('b').length, parsed.querySelectorAll('p.x').length]
      }, copy)).toEqual([0, 1])
    // A "<" the engine writes escaped (a selector's) is still the one character it was.
    expect(await framed((await reader.readerDocuments('<style>.lt\\<b{visibility:hidden}</style><p class="lt&lt;b">x</p>', '', false)).shown, 0, 'p', 'visibility')).toEqual(['hidden'])
    // Range media and container queries, however tightly written, keep their meaning through the
    // sanitizer and the engine's rewriting, alike in both copies: each image shows only on its
    // side of a boundary (round 11).
    const ranged =
      '<style>.below,.tight,.between,.queried{display:none} @media (width < 600px){.below{display:inline}} @media (width<600px){.tight{display:inline}}' +
      ' @media (400px <= width <= 700px){.between{display:inline}} .holder{container-type:inline-size} @container (inline-size < 30em){.queried{display:inline}}</style>' +
      ['below', 'tight', 'between'].map((name) => img(name, `class="${name}" width="40" height="40"`)).join('') +
      `<div class="holder">${img('queried', 'class="queried" width="40" height="40"')}</div>`
    const sides: [number, string[]][] = [
      [350, ['below', 'queried', 'tight']],
      [500, ['below', 'between', 'tight']],
      [650, ['between']],
      [800, []]
    ]
    const rangedCopies = await reader.readerDocuments(ranged, '', false)
    const sheetOf = (html: string) => html.slice(html.indexOf('<body'))
    expect(sheetOf(rangedCopies.shown)).toBe(sheetOf(rangedCopies.measured))
    for (const [width, names] of sides) {
      expect(await shown(ranged, width), `${width}px`).toEqual(names)
      const displays = await framed(rangedCopies.shown, 0, '.below, .tight, .between, .queried', 'display', width)
      expect(['below', 'tight', 'between', 'queried'].filter((_name, at) => displays[at] !== 'none').sort(), `${width}px`).toEqual(names)
    }
    // A body found to need scrolling is laid out again with the frame's scrollbar in place before
    // anything is reported (round 10, 1): an image a container query shows only without that
    // scrollbar is never asked for.
    const queried =
      `<div style="container-type:inline-size"><style>@container (max-width:595px){.queried{display:none}}</style>${img('queried', 'class="queried" width="40" height="40"')}</div><div style="height:200100px"></div>`
    const tallBody = (await reader.readerDocuments(queried, '', false))
    const tallPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: tallBody.measured, width: 600 })
    expect(tallPass.scroll).toBe(true)
    expect(tallPass.images).toEqual([])
    // The window's zoom changes its pixel density: measuring follows it (round 10, 2).
    const zoomed = `<style>.cover{height:100px;background:#ffffff} @media (min-resolution:${(await page.evaluate(() => devicePixelRatio)) * 1.5}dppx){.cover{display:none}}</style><div style="width:200px;height:100px;background:url(https://cdn.test/zoomed.png)"><div class="cover"></div></div>`
    expect(await shown(zoomed)).toEqual([])
    const zoom = (factor: number) =>
      app.evaluate(({ BrowserWindow }, value) => {
        for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().includes('index.html')) window.webContents.setZoomFactor(value)
      }, factor)
    await zoom(2)
    try {
      expect(await shown(zoomed)).toEqual(['zoomed'])
    } finally {
      await zoom(1)
    }
    // A body that scrolls in its frame is measured at the frame's width with the frame's scrollbar
    // in place, so media rules answer as in the frame (round 9, 2).
    const scrolled = '<style>@media (min-width:635px){.at-width{display:none}}</style><p>x</p>' + img('at-width', 'class="at-width" width="40" height="40"') + img('always')
    const scrolling = (await reader.readerDocuments(scrolled, '', false))
    const scrollPass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: scrolling.measured, width: 640, scroll: true })
    expect(scrollPass.images.map((number) => scrolling.images[number])).toEqual(['https://cdn.test/always.png'])
    // An image-set() candidate keeps its density (round 7, 3): at a 2x screen the 2x candidate is
    // chosen, measured and painted at half its pixels; a 4×4 one is then 2×2, a tracker.
    await reader.density(2)
    try {
      const doubled = `<div style="width:100px;height:100px;background:image-set(url(https://cdn.test/one-x.png) 1x, url(https://cdn.test/two-x.png) 2x) no-repeat">set</div>`
      const twice = (await reader.readerDocuments(doubled, '', false))
      expect(twice.measured.replace(/&quot;/g, '')).toMatch(/image-set\(url\(https:\/\/image\.volplane\.invalid\/\d+\) 2x\)/)
      // Only the candidate drawn is numbered.
      expect(twice.images).toEqual(['https://cdn.test/two-x.png'])
      expect(await told(doubled, { 'two-x': [64, 64] })).toEqual({ drawn: ['two-x'], trackers: [] })
      expect(await told(doubled, { 'two-x': [4, 4] })).toEqual({ drawn: [], trackers: ['two-x'] })
      const red = new PNG({ width: 64, height: 64 })
      for (let at = 0; at < red.data.length; at += 4) red.data.set([255, 0, 0, 255], at)
      const src = `data:image/png;base64,${PNG.sync.write(red).toString('base64')}`
      const painted = async (html: string, url: string) => {
        const pass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: (await reader.readerDocuments(html, '', false)).measured, width: 640 })
        const shownHtml = (await reader.readerDocuments(html, '', false, {}, 1, { [url]: { status: 'loaded', src, svg: false, width: 64, height: 64 } }, null, pass.paints)).shown
        await page.evaluate(
          (input) =>
            new Promise<void>((resolve) => {
              document.getElementById('density')?.remove()
              const frame = document.createElement('iframe')
              frame.id = 'density'
              frame.setAttribute('sandbox', 'allow-same-origin')
              frame.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;width:200px;height:200px;border:0;background:#ffffff'
              frame.onload = () => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 60)
              frame.srcdoc = input
              document.body.append(frame)
            }),
          shownHtml
        )
        const shot = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 200, height: 200 } }))
        let right = -1
        for (let y = 0; y < shot.height; y++)
          for (let x = 0; x < shot.width; x++) {
            const at = (y * shot.width + x) * 4
            if (shot.data[at]! > 200 && shot.data[at + 1]! < 60 && shot.data[at + 2]! < 60) right = Math.max(right, x)
          }
        await page.evaluate(() => document.getElementById('density')?.remove())
        return Math.round((right + 1) / (shot.width / 200))
      }
      expect(await painted(doubled, 'https://cdn.test/two-x.png')).toBe(32)
      await reader.density(1)
      expect(await painted(doubled, 'https://cdn.test/one-x.png')).toBe(64)
      // An <img> with only a srcset shows its 2x candidate at half its pixels too.
      expect(await painted('<img srcset="https://cdn.test/one-x.png 1x, https://cdn.test/two-x.png 2x" alt="">', 'https://cdn.test/two-x.png')).toBe(32)
    } finally {
      await reader.density(1)
    }
    // Every background size, against its positioning area, painted area cut by its clip box and
    // its ancestors (round 5 review, 2): a 1% tile of a 100px box is a pixel, repeated or not. A size
    // that is the image's own (auto, cover, contain) counts by the painting area until the image
    // loads, then by its natural size: an 8×8 picture set by contain and space at 200px lands off
    // its box and is a tracker.
    const layer = (name: string, style: string) => `<div style="width:100px;height:100px;background-image:url(https://cdn.test/${name}.png);${style}">${name}</div>`
    const layered =
        layer('percent-once', 'background-size:1% 1%;background-repeat:no-repeat') +
          layer('percent-tiled', 'background-size:1% 1%') +
          layer('percent-large', 'background-size:50% 50%;background-repeat:no-repeat') +
          layer('auto-once', 'background-repeat:no-repeat') +
          layer('auto-row', 'background-repeat:repeat-x;background-size:auto 20px') +
          layer('cover', 'background-size:cover;background-repeat:no-repeat;background-position:center') +
          layer('contain', 'background-size:contain;background-repeat:no-repeat') +
          layer('em-size', 'font-size:10px;background-size:3em 3em;background-repeat:no-repeat') +
          layer('off-box', 'background-size:20px 20px;background-repeat:no-repeat;background-position:200px 0') +
          layer('space-once', 'background-size:contain;background-repeat:space;background-position:200px 0') +
          layer('space-tiled', 'background-size:20px 20px;background-repeat:space;background-position:200px 0') +
          layer('content-pixel', 'box-sizing:border-box;padding:49px;background-clip:content-box') +
          layer('origin-out', 'box-sizing:border-box;padding:30px;background-size:20px 20px;background-repeat:no-repeat;background-origin:border-box;background-clip:content-box') +
          layer('origin-in', 'box-sizing:border-box;padding:30px;background-size:20px 20px;background-repeat:no-repeat;background-origin:content-box;background-clip:content-box') +
          `<div style="width:100px;height:10px;overflow:hidden">${layer('parent-clipped', 'background-size:20px 20px;background-repeat:no-repeat;background-position:0 50px')}</div>`
    expect(await shown(layered)).toEqual(['auto-once', 'auto-row', 'contain', 'cover', 'em-size', 'origin-in', 'percent-large', 'space-once', 'space-tiled'])
    // Each of those fetched, and 8×8.
    const layeredDocument = (await reader.readerDocuments(layered, '', false))
    const fetched = await page.evaluate((input) => window.volplane.measureMessage(input), { html: layeredDocument.measured, width: 640 })
    const layeredSized = await page.evaluate((input) => window.volplane.measureMessage(input), {
      html: layeredDocument.measured,
      width: 640,
      sizes: fetched.images.map((number) => [number, 8, 8] as [number, number, number])
    })
    const names = (numbers: number[]) => numbers.map((number) => layeredDocument.images[number]!.replace('https://cdn.test/', '').replace('.png', '')).sort()
    expect(names(layeredSized.images)).toEqual(['auto-once', 'auto-row', 'contain', 'cover', 'em-size', 'origin-in', 'percent-large', 'space-tiled'])
    expect(names(layeredSized.trackers)).toEqual(['space-once'])
    // Selectors over the reader's own marks see the same in the frame as in the measured copy
    // (round 4, 1): the two bodies are identical.
    const marks = `<style>img:not([data-vp-image]){display:none} [data-vp-quote] ~ img{display:none}</style>${img('marked')}<blockquote>q</blockquote>${img('after-quote')}`
    const marked = (await reader.readerDocuments(marks, '', false))
    expect(marked.shown.slice(marked.shown.indexOf('<body'))).toBe(marked.measured.slice(marked.measured.indexOf('<body')))
    expect(await shown(marks)).toEqual(['marked'])
    const tall = new PNG({ width: 100, height: 400 })
    tall.data.fill(255)
    const loaded = { 'https://cdn.test/tall.png': { status: 'loaded' as const, src: `data:image/png;base64,${PNG.sync.write(tall).toString('base64')}`, svg: false, width: 100, height: 400 } }
    // A background sized by its own image counts by its painting area until it loads, as an unsized
    // <img> counts by its box; once loaded its natural size places it. A hero shows; a 1×1 pixel, or
    // a picture placed off its box, paints 2×2 or less and is a tracker (discarded and remembered).
    const solidPng = (width: number, height: number) => {
      const picture = new PNG({ width, height })
      picture.data.fill(200)
      return `data:image/png;base64,${PNG.sync.write(picture).toString('base64')}`
    }
    const unsized =
      '<table width="600"><tr><td background="https://cdn.test/hero.png" style="background-repeat:no-repeat" height="200">Hero</td></tr></table>' +
      '<div title="hero" style="height:200px;background:url(https://cdn.test/hero-div.png) no-repeat">Hero</div>' +
      '<div style="width:300px;height:300px;background:url(https://cdn.test/pixel.png) no-repeat">Pixel</div>' +
      '<div style="width:300px;height:300px;background:url(https://cdn.test/off-box.png) 400px 0 no-repeat">Off</div>'
    const sizedBy = (await reader.readerDocuments(unsized, '', false))
    const named = (numbers: number[]) => numbers.map((number) => sizedBy.images[number]!.replace('https://cdn.test/', '').replace('.png', '')).sort()
    const first = await page.evaluate((input) => window.volplane.measureMessage(input), { html: sizedBy.measured, width: 640 })
    expect(named(first.images)).toEqual(['hero', 'hero-div', 'off-box', 'pixel'])
    expect(first.trackers).toEqual([])
    const natural: Record<string, [number, number]> = { hero: [600, 200], 'hero-div': [600, 200], pixel: [1, 1], 'off-box': [8, 8] }
    const sizes = sizedBy.images.map((url, number) => [number, ...natural[url.replace('https://cdn.test/', '').replace('.png', '')]!] as [number, number, number])
    const second = await page.evaluate((input) => window.volplane.measureMessage(input), { html: sizedBy.measured, width: 640, sizes })
    expect(named(second.images)).toEqual(['hero', 'hero-div'])
    expect(named(second.trackers)).toEqual(['off-box', 'pixel'])
    // One that won't load (main refused it, or the window discarded it) counts neither way.
    const refused = await page.evaluate((input) => window.volplane.measureMessage(input), { html: sizedBy.measured, width: 640, sizes: sizes.slice(0, 2), refused: [2, 3] })
    expect(named(refused.images)).toEqual(['hero', 'hero-div'])
    expect(refused.trackers).toEqual([])
    // The hero is painted from the head at its natural size.
    const heroes = { 'https://cdn.test/hero.png': { status: 'loaded' as const, src: solidPng(600, 200), svg: false, width: 600, height: 200 }, 'https://cdn.test/hero-div.png': { status: 'loaded' as const, src: solidPng(600, 200), svg: false, width: 600, height: 200 } }
    const heroShown = await page.evaluate(
      (html) =>
        new Promise<string>((resolve) => {
          const frame = document.createElement('iframe')
          frame.setAttribute('sandbox', 'allow-same-origin')
          frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:900px;visibility:hidden'
          frame.onload = () => {
            resolve(frame.contentWindow!.getComputedStyle(frame.contentDocument!.querySelector('[title="hero"]')!).backgroundImage.slice(0, 26))
            frame.remove()
          }
          frame.srcdoc = html
          document.body.append(frame)
        }),
      (await reader.readerDocuments(unsized, '', false, {}, 1, heroes, null, second.paints)).shown
    )
    expect(heroShown).toBe('url("data:image/png;base64')
    // An image or colour a style declares !important is drawn as measuring found it, the image
    // painted from the head (round 5, 2).
    const important =
      '<div title="important" style="height:40px;width:40px;background-image:url(https://cdn.test/important.png)!important"></div>' +
      '<p title="shorthand" style="color:#123456!important;height:40px;background:url(https://cdn.test/shorthand.png) 0 0 / 20px 20px no-repeat !important">x</p>'
    const declared = (await reader.readerDocuments(important, '', false))
    const found = await page.evaluate((input) => window.volplane.measureMessage(input), { html: declared.measured, width: 640 })
    expect(found.images.map((number) => declared.images[number]).sort()).toEqual(['https://cdn.test/important.png', 'https://cdn.test/shorthand.png'])
    const pictures = { 'https://cdn.test/important.png': loaded['https://cdn.test/tall.png'], 'https://cdn.test/shorthand.png': loaded['https://cdn.test/tall.png'] }
    const drawn = await page.evaluate(
      (html) =>
        new Promise<{ image: string; color: string }[]>((resolve) => {
          const frame = document.createElement('iframe')
          frame.setAttribute('sandbox', 'allow-same-origin')
          frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:400px;visibility:hidden'
          frame.onload = () => {
            const view = frame.contentWindow!
            resolve(
              ['important', 'shorthand'].map((title) => {
                const style = view.getComputedStyle(frame.contentDocument!.querySelector(`[title="${title}"]`)!)
                return { image: style.backgroundImage.slice(0, 26), color: style.color }
              })
            )
            frame.remove()
          }
          frame.srcdoc = html
          document.body.append(frame)
        }),
      (await reader.readerDocuments(important, '', false, {}, 1, pictures, null, found.paints)).shown
    )
    expect(drawn).toEqual([
      { image: 'url("data:image/png;base64', color: 'rgb(29, 33, 41)' },
      { image: 'url("data:image/png;base64', color: 'rgb(18, 52, 86)' }
    ])
    // A folded quote changes what the reply's own selectors match: the reader measures what it
    // shows (round 3, 10).
    const reply = `<style>.reply > div:last-child img{display:none}</style><div class="reply"><div>Thanks!${img('signature')}</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 19, 2026 at 10:00 Bo &lt;b@x.test&gt; wrote:</div><blockquote class="gmail_quote">${img('quoted')}old</blockquote></div></div>`
    const folded = (await reader.foldQuote(reply, ''))
    expect(folded.folded).toBe(true)
    expect(await shown(folded.html)).toEqual([])
    expect(await shown(reply)).toEqual(['signature'])
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

// The colour of each titled element of a document as the reader's frame draws it, and the
// background it sits on (its own and its ancestors' backgrounds over the message card's surface):
// laid out in a frame in the app's window, as the reader lays out its own.
async function drawnColors(page: Page, html: string, titles: string[]) {
  // A title may name an element's ::before or ::after ("title::before"); a gradient counts as the
  // average of its colours.
  const found = await page.evaluate(
    (input) =>
      new Promise<({ color: string; grounds: string[][] } | null)[]>((resolve) => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', 'allow-same-origin')
        frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:900px;visibility:hidden;color-scheme:dark'
        frame.onload = () => {
          const doc = frame.contentDocument!
          const view = frame.contentWindow!
          const layers = (style: CSSStyleDeclaration) => [style.backgroundColor, ...(style.backgroundImage.match(/rgba?\([^)]*\)/g) ?? [])]
          resolve(
            input.titles.map((title) => {
              const [name, pseudo] = title.split('::')
              const element = doc.querySelector('[title="' + name + '"]')
              if (!element) return null
              const grounds: string[][] = []
              const own = pseudo ? view.getComputedStyle(element, '::' + pseudo) : view.getComputedStyle(element)
              if (pseudo) grounds.push(layers(own))
              for (let node: Element | null = element; node; node = node.parentElement) grounds.push(layers(view.getComputedStyle(node)))
              return { color: own.webkitTextFillColor || own.color, grounds }
            })
          )
          frame.remove()
        }
        frame.srcdoc = input.html
        document.body.append(frame)
      }),
    { html, titles }
  )
  return found.map((value) => {
    if (!value) throw new Error('missing element')
    let ground = parseColor('#20242b')!
    for (const layers of [...value.grounds].reverse()) {
      ground = over(parseColor(layers[0]!) ?? { r: 0, g: 0, b: 0, a: 0 }, ground)
      const stops = layers.slice(1).map((layer) => parseColor(layer)).filter((color): color is Rgba => !!color)
      if (stops.length)
        ground = over({ r: stops.reduce((n, c) => n + c.r, 0) / stops.length, g: stops.reduce((n, c) => n + c.g, 0) / stops.length, b: stops.reduce((n, c) => n + c.b, 0) / stops.length, a: Math.max(...stops.map((c) => c.a)) }, ground)
    }
    const color = over(parseColor(value.color)!, ground)
    return { color, ground: { ...ground, r: Math.round(ground.r), g: Math.round(ground.g), b: Math.round(ground.b) }, contrast: contrast(color, ground) }
  })
}

// The paint oracle: a seeded corpus of hostile and real-world-shaped bodies (tests/desktop-corpus.ts)
// through the reader's own passes and the real measuring window, every image a solid colour of its
// own. (a) An image the window reports drawn must change more than 2×2 px of the frame's document
// when it is made transparent; (b) in the dark theme no text keeps a light ground under 3:1.
test('over a corpus, nothing is reported drawn that the frame doesn’t paint, and dark text stays readable on no white slab', async () => {
  test.setTimeout(600000)
  const directory = await mkdtemp(join(tmpdir(), 'volplane-measure-corpus-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    await app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) if (window.isVisible() && window.isFocusable()) window.setContentSize(1100, 1000)
    })
    const reader = await readerPipeline(page)
    const { PNG } = require('playwright-core/lib/utilsBundle') as { PNG: { new (options: { width: number; height: number }): { data: Buffer }; sync: { write(png: unknown): Buffer; read(buffer: Buffer): { width: number; height: number; data: Buffer } } } }
    const solid = (width: number, height: number, color: [number, number, number], alpha = 255) => {
      const png = new PNG({ width, height })
      for (let at = 0; at < width * height; at++) png.data.set([...color, alpha], at * 4)
      return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`
    }
    type Hints = { sizes?: [number, number, number][]; refused?: number[] }
    const measure = (html: string, width: number, dark: boolean, colors = false, declared?: { scheme: boolean; media: boolean; mediaBackground: boolean }, hints: Hints = {}) =>
      page.evaluate((input) => window.volplane.measureMessage(input), { html, width, dark, colors, ...(declared ? { declared } : {}), ...hints })
    // Lays a document out in a frame on the app's page, over the card's surface, and photographs it.
    const render = async (html: string, width: number, height: number, dark: boolean) => {
      await page.evaluate(
        (input) =>
          new Promise<void>((resolve) => {
            document.getElementById('oracle')?.remove()
            const holder = document.createElement('div')
            holder.id = 'oracle'
            holder.style.cssText = `position:fixed;left:0;top:0;z-index:2147483647;width:${input.width}px;height:${input.height}px;background:${input.dark ? '#20242b' : '#ffffff'}`
            const frame = document.createElement('iframe')
            frame.setAttribute('sandbox', 'allow-same-origin')
            frame.style.cssText = `border:0;display:block;width:${input.width}px;height:${input.height}px;color-scheme:${input.dark ? 'dark' : 'light'}`
            // Loaded, then given time for images (CSS ones decode after load) to be drawn.
            frame.onload = () => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 60)
            frame.srcdoc = input.html
            holder.append(frame)
            document.body.append(holder)
          }),
        { html, width, height, dark }
      )
      return PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width, height } }))
    }
    // Each visible element with text of its own, its fill and the grounds under it, as the frame
    // draws them (null where a picture is under it).
    const texts = () =>
      page.evaluate(() => {
        const frame = document.querySelector('#oracle iframe') as HTMLIFrameElement
        const doc = frame.contentDocument!
        const view = frame.contentWindow!
        const found: { text: string; fill: string; grounds: string[][]; picture: boolean }[] = []
        for (const element of doc.body.querySelectorAll('*')) {
          if (![...element.childNodes].some((node) => node.nodeType === 3 && /\S/.test(node.textContent || ''))) continue
          const rect = element.getBoundingClientRect()
          if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || rect.width < 1 || rect.height < 1) continue
          const grounds: string[][] = []
          // A loaded picture painted under it (a number's token paints nothing), with nothing of
          // meaningful alpha between it and the words: no veil above it, no translucent box between.
          const alpha = (color: string) => {
            const parts = /rgba?\(([^)]*)\)/.exec(color)?.[1]?.split(/[\s,/]+/).filter(Boolean)
            return parts && parts.length > 3 ? Number(parts[3]) : parts ? 1 : 0
          }
          // Whether nine tenths or more of the words lie where a loaded picture is the first thing
          // painted under them (an <img>, or a background not veiled), not a box with a background.
          const pictured = (x: number, y: number) => {
            const stack = doc.elementsFromPoint(x, y)
            const at = stack.indexOf(element)
            if (at < 0) return false
            for (let index = at; index < stack.length; index++) {
              const node = stack[index]!
              if (node.localName === 'img') {
                if (node === element) continue
                return /data:image\/(png|jpeg|gif|webp)/.test(view.getComputedStyle(node).content + (node.getAttribute('src') ?? ''))
              }
              const style = view.getComputedStyle(node)
              const image = style.backgroundImage
              const at = image.search(/url\("?data:image/)
              if (at >= 0) return !(image.slice(0, at).match(/rgba?\([^)]*\)/g) ?? []).some((color) => alpha(color) >= 0.2)
              if (alpha(style.backgroundColor) >= 0.2 || /gradient\(/.test(image)) return false
            }
            return false
          }
          let total = 0,
            over = 0
          for (const node of element.childNodes)
            if (node.nodeType === 3 && /\S/.test(node.textContent || '')) {
              const range = doc.createRange()
              range.selectNodeContents(node)
              for (const line of range.getClientRects()) {
                total += line.width * line.height
                if (pictured((line.left + line.right) / 2, (line.top + line.bottom) / 2)) over += line.width * line.height
              }
            }
          const picture = total > 0 && over / total >= 0.9
          for (let node: Element | null = element; node; node = node.parentElement) {
            const style = view.getComputedStyle(node)
            grounds.push([style.backgroundColor, ...(style.backgroundImage.match(/rgba?\([^)]*\)/g) ?? [])])
          }
          // Words drawn through a background (background-clip: text) show in its colours.
          const own = view.getComputedStyle(element)
          const clipped = /text/.test(own.backgroundClip) ? (own.backgroundImage.match(/rgba?\([^)]*\)/) ?? [own.backgroundColor])[0]! : null
          found.push({ text: (element.textContent || '').trim().slice(0, 30), fill: clipped ?? own.webkitTextFillColor, grounds: clipped ? grounds.slice(1) : grounds, picture })
        }
        return found
      })
    const scale = (await page.evaluate(() => window.devicePixelRatio)) || 1
    const painted: string[] = []
    const unreadable: string[] = []
    const slabs: string[] = []
    let checked = 0,
      reported = 0
    for (const doc of corpus(Number(process.env.VOLPLANE_CORPUS ?? 240))) {
      if (process.env.VOLPLANE_CORPUS_ONLY && doc.name !== process.env.VOLPLANE_CORPUS_ONLY) continue
      // The reader's passes: one before any image loads (colours too, in the dark theme); then, as
      // the images it found drawn load, one told the background images' natural sizes, which may
      // find more drawn, or find some paint 2×2 or less (trackers: discarded, and the colours
      // measured again without them).
      const picture = (url: string) => {
        const image = doc.images.find((candidate) => candidate.url === url)!
        return { status: 'loaded' as const, src: solid(image.width, image.height, image.color), svg: false, width: image.width, height: image.height }
      }
      const before = (await reader.readerDocuments(doc.html, '', doc.dark))
      const pending = await measure(before.measured, doc.width, doc.dark, doc.dark, before.declared)
      let colors = doc.dark ? pending.colors : null
      const remote: Record<string, ReturnType<typeof picture>> = {}
      const drawn = new Set<string>()
      const discarded = new Set<string>()
      let after = pending
      for (let round = 0, found = pending; round < 4; round++) {
        let fresh = false
        for (const number of found.images) {
          const url = before.images[number]!
          drawn.add(url)
          if (!remote[url] && !discarded.has(url)) {
            remote[url] = picture(url)
            fresh = true
          }
        }
        for (const number of found.trackers ?? []) {
          const url = before.images[number]!
          if (remote[url]) {
            delete remote[url]
            discarded.add(url)
            fresh = true
          }
        }
        if (!fresh && round) break
        const backgrounds = new Set(found.paints.flatMap((paint) => paint.layers.flatMap((layer) => (typeof layer === 'number' ? [layer] : Array.isArray(layer) ? [layer[0]] : []))))
        const hints = {
          sizes: before.images.flatMap((url, number) => (remote[url] ? [[number, remote[url]!.width, remote[url]!.height] as [number, number, number]] : [])),
          refused: [...backgrounds].filter((number) => discarded.has(before.images[number]!))
        }
        const loaded = (await reader.readerDocuments(doc.html, '', doc.dark, {}, 1, remote, colors, found.paints ?? []))
        after = await measure(loaded.measured, doc.width, doc.dark, doc.dark, loaded.declared, hints)
        if (doc.dark) colors = after.colors
        found = after
      }
      for (const url of discarded) drawn.delete(url)
      const paints = after.paints ?? []
      const height = Math.ceil(after.height)
      if (height > 950 || after.wide || after.scroll) continue
      checked++
      reported += drawn.size
      const shown = async (images: typeof remote) => reader.fittedDocument((await reader.readerDocuments(doc.html, '', doc.dark, {}, 1, images, colors, paints)).shown, after.fit, null)
      const whole = await render(await shown(remote), doc.width, height, doc.dark)
      if (doc.dark)
        for (const value of await texts()) {
          let ground = parseColor(doc.dark ? '#20242b' : '#ffffff')!
          for (const layers of [...value.grounds].reverse()) {
            const stops = layers.slice(1).map((layer) => parseColor(layer)).filter((color): color is Rgba => !!color)
            ground = over(parseColor(layers[0]!) ?? { r: 0, g: 0, b: 0, a: 0 }, ground)
            if (stops.length) ground = over({ r: stops.reduce((n, c) => n + c.r, 0) / stops.length, g: stops.reduce((n, c) => n + c.g, 0) / stops.length, b: stops.reduce((n, c) => n + c.b, 0) / stops.length, a: Math.max(...stops.map((c) => c.a)) }, ground)
          }
          const fill = over(parseColor(value.fill) ?? { r: 0, g: 0, b: 0, a: 0 }, ground)
          // (b) no light ground under unreadable text; and no text below 3:1 on any ground (the
          // corpus draws none so in its light design).
          // Words over a loaded picture keep their sender's colours, chosen for the picture.
          if (!value.picture && contrast(fill, ground) < 3) unreadable.push(`${doc.name} "${value.text}" ${value.fill} on ${JSON.stringify(ground)}${luminance(ground) > 0.4 ? ' (light ground)' : ''}`)
          // (c) no white slab left: every near-white ground (brightness over 205) goes dark.
          if ((299 * ground.r + 587 * ground.g + 114 * ground.b) / 1000 > 205) slabs.push(`${doc.name} "${value.text}" on ${JSON.stringify(ground)}`)
        }
      for (const url of drawn) {
        const image = doc.images.find((candidate) => candidate.url === url)!
        const without = await render(await shown({ ...remote, [url]: { ...remote[url]!, src: solid(image.width, image.height, [0, 0, 0], 0) } }), doc.width, height, doc.dark)
        let left = Infinity,
          top = Infinity,
          right = -1,
          bottom = -1
        for (let at = 0; at < whole.data.length; at += 4)
          if (Math.abs(whole.data[at]! - without.data[at]!) + Math.abs(whole.data[at + 1]! - without.data[at + 1]!) + Math.abs(whole.data[at + 2]! - without.data[at + 2]!) > 24) {
            const x = (at / 4) % whole.width,
              y = Math.floor(at / 4 / whole.width)
            left = Math.min(left, x)
            right = Math.max(right, x)
            top = Math.min(top, y)
            bottom = Math.max(bottom, y)
          }
        if (!(right - left + 1 > 2 * scale && bottom - top + 1 > 2 * scale)) {
          painted.push(`${doc.name} ${url} (${doc.dark ? 'dark' : 'light'}, ${doc.width}px)`)
          if (process.env.VOLPLANE_CORPUS_DEBUG) console.log('VIOLATION', doc.name, url, right - left + 1, bottom - top + 1, pending.images.map((n) => before.images[n]), after.images.map((n) => before.images[n]), [...discarded], '\n', doc.html.slice(doc.html.indexOf('</style><style>')))
        }
      }
    }
    console.log(`corpus: ${checked} documents, ${reported} images reported drawn`)
    expect(painted).toEqual([])
    expect(unreadable).toEqual([])
    expect(slabs).toEqual([])
    expect(checked).toBeGreaterThan(100)
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('the dark reader’s colours come from what Chromium computes for each element', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-measure-colors-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const reader = await readerPipeline(page)
    // The reader's pipeline: measure the document, then show it with the colours measured.
    const dark = async (html: string, titles: string[], remote: Parameters<typeof reader.readerDocuments>[5] = {}) => {
      const documents = (await reader.readerDocuments(html, '', true))
      const value = await page.evaluate((input) => window.volplane.measureMessage(input), {
        html: documents.measured,
        width: 640,
        dark: true,
        colors: true,
        declared: documents.declared
      })
      expect(value.colors).not.toBeNull()
      // As the reader does once images answer: measured again, told their natural sizes.
      const sizes = documents.images.flatMap((url, number) => {
        const view = remote[url]
        return view?.status === 'loaded' && view.width && view.height ? [[number, view.width, view.height] as [number, number, number]] : []
      })
      const final = sizes.length
        ? await page.evaluate((input) => window.volplane.measureMessage(input), {
            html: (await reader.readerDocuments(html, '', true, {}, 1, remote, value.colors, value.paints ?? [])).measured,
            width: 640,
            dark: true,
            colors: true,
            declared: documents.declared,
            sizes
          })
        : value
      const shown = (await reader.readerDocuments(html, '', true, {}, 1, remote, final.colors, final.paints ?? []))
      return { mode: final.colors!.mode, drawn: await drawnColors(page, shown.shown, titles), images: value.images.map((number) => documents.images[number]) }
    }
    const light = (color: Rgba) => luminance(color) > 0.6
    // A plain reply stays in the app's colours.
    const reply = await dark('<div dir="ltr" title="reply">Hi Ada, see <a href="https://x.test">the doc</a>.</div>', ['reply', 'https://x.test/'])
    expect(reply.mode).toBe('plain')
    expect(reply.drawn[0]!.color).toEqual(parseColor('#eceef4'))
    expect(reply.drawn[1]!.color).toEqual(parseColor('#a39bff'))
    // Custom properties with fallbacks, comments inside values, @supports that fails: what
    // Chromium computes is what is adapted, so no white slab is left and text stays readable
    // (round 3, 5, 6 and 9).
    const designed = await dark(
      '<style>.c{background:#ffffff;color:#111111} @supports (color:nonsense){.c{background:#000000}}</style>' +
        '<table width="600" style="background:var(--paper,#ffffff)"><tr><td title="var" style="color:var(--ink,#222222);padding:8px">Custom property text</td></tr>' +
        '<tr><td title="comment" style="background:/**/#ffffff;color:/**/#333333">Commented values</td></tr>' +
        '<tr><td class="c" title="supports">Supports text</td></tr>' +
        '<tr><td title="brand" style="background:#003366;color:#ffffff">Brand band</td></tr></table>',
      ['var', 'comment', 'supports', 'brand']
    )
    expect(designed.mode).toBe('designed')
    for (const value of designed.drawn) {
      expect(light(value.ground)).toBe(false)
      expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    }
    expect(designed.drawn[3]!.ground).toEqual(parseColor('#003366'))
    // Rules that select through html and body, and a light panel the design keeps: its text is made
    // readable against the panel it is actually on (round 3, 8).
    const panel = await dark(
      '<style>body .panel{background:#ffd700;color:#333333;padding:8px} html .note{background:#ffffff;color:#222222}</style>' +
        '<div class="panel" title="panel">Gold panel text</div><div class="note" title="note">Note text</div>',
      ['panel', 'note']
    )
    expect(panel.drawn[0]!.ground).toEqual(parseColor('#ffd700'))
    for (const value of panel.drawn) expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    expect(light(panel.drawn[1]!.ground)).toBe(false)
    // A sheet that paints the document's root (html{background:#fff}) leaves no white page either.
    const rooted = await dark('<style>html{background-color:#fff} body{background:#fff}</style><p title="root">Support reply</p>', ['root'])
    expect(rooted.mode).toBe('plain')
    expect(rooted.drawn[0]!.ground).toEqual(parseColor('#20242b'))
    expect(rooted.drawn[0]!.contrast).toBeGreaterThanOrEqual(4.5)
    // Mail made for dark mode shows with its own dark rules; a light panel they draw keeps its dark
    // text, and its white page goes.
    const native = await dark(
      '<head><meta name="color-scheme" content="light dark"><style>.page{background:#ffffff;color:#222222} .card{padding:8px} @media (prefers-color-scheme: dark){.page{background:#111111!important;color:#eeeeee!important} .card{background:#dddddd;color:#111111}}</style></head>' +
        '<div class="page"><p title="page">Page text</p><div class="card" title="card">Card text</div></div>',
      ['page', 'card']
    )
    expect(native.mode).toBe('native')
    expect(native.drawn[0]!.ground).toEqual(parseColor('#111111'))
    expect(native.drawn[1]!.ground).toEqual(parseColor('#dddddd'))
    expect(native.drawn[1]!.color).toEqual(parseColor('#111111'))
    // Text drawn with -webkit-text-fill-color, a light gradient, a white ::before panel, and styles
    // left open (a comment, a string): each adapted, each readable (round 4, 4 to 7).
    const edges = await dark(
      '<style>.pseudo::before{content:"Pseudo panel";display:block;background:#ffffff;color:#222222;padding:6px}</style>' +
        '<table width="600" bgcolor="#ffffff"><tr><td><p title="fill" style="-webkit-text-fill-color:#111111;color:#111111">Filled text</p>' +
        '<div title="gradient" style="background:linear-gradient(#ffffff,#f0f0f0);color:#222222;padding:6px">Light gradient</div>' +
        '<div class="pseudo" title="pseudo">After the panel</div>' +
        '<div title="comment" style="background:#ffffff;color:#111111;/*">Open comment</div>' +
        '<div title="string" style="background:#ffffff;color:#111111;--x:\'open">Open string</div></td></tr></table>',
      ['fill', 'gradient', 'pseudo::before', 'comment', 'string']
    )
    expect(edges.mode).toBe('designed')
    for (const value of edges.drawn) {
      expect(luminance(value.ground)).toBeLessThan(0.2)
      expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    }
    // Gradients and background colours are adapted whatever pictures share the background; only
    // words lying mostly over a loaded picture keep their sender's colours (round 5 review, 4 and
    // round 6, 3): a white gradient over a picture it covers (not fetched), a small picture above a
    // white gradient on a wide panel, and a tiled picture over a gradient, before and after loading.
    const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAIklEQVR4AYXBAQEAMAiAME7/YMa6CWR7szhIkCBBggQJEj46pQMwlMVpkAAAAABJRU5ErkJggg=='
    const picture = { status: 'loaded' as const, src: pixel, svg: false, width: 8, height: 8 }
    const layered =
      '<div title="covered" style="background-image:linear-gradient(#ffffff,#ffffff),url(https://cdn.test/under.png);color:#111111;padding:6px">Gradient over a picture</div>' +
      '<div title="small" style="width:600px;height:200px;background:url(https://cdn.test/small.png) no-repeat,linear-gradient(#ffffff,#ffffff);color:#111111">Small picture on a wide white panel</div>' +
      '<div title="exposed" style="background-image:url(https://cdn.test/top.png),linear-gradient(#ffffff,#ffffff);color:#111111;padding:6px">Picture over a gradient</div>'
    const loadedPictures = { 'https://cdn.test/under.png': picture, 'https://cdn.test/small.png': picture, 'https://cdn.test/top.png': picture }
    for (const remote of [{}, loadedPictures] as Parameters<typeof reader.readerDocuments>[5][]) {
      const mixed = await dark(layered, ['covered', 'small', 'exposed'], remote)
      expect(mixed.images).toEqual(['https://cdn.test/small.png', 'https://cdn.test/top.png'])
      for (const value of mixed.drawn.slice(0, remote === loadedPictures ? 2 : 3)) {
        expect(luminance(value.ground)).toBeLessThan(0.2)
        expect(value.contrast).toBeGreaterThanOrEqual(4.5)
      }
      if (remote === loadedPictures) expect(mixed.drawn[2]!.color).toEqual(parseColor('#111111'))
    }
    // A title drawn through its text (background-clip: text) in dark colours is adapted as text:
    // its colours become readable on the darkened page.
    const clipped = await page.evaluate((input) => window.volplane.measureMessage(input), {
      html: (await reader.readerDocuments('<div style="background:#ffffff;padding:8px"><h1 class="title" style="background:linear-gradient(#000000,#333333);-webkit-background-clip:text;background-clip:text;color:transparent">Gradient title</h1></div>', '', true)).measured,
      width: 640,
      dark: true,
      colors: true,
      declared: { scheme: false, media: false, mediaBackground: false }
    })
    const clippedGradient = clipped.colors!.groups.find((group) => group.gradient)!.gradient!
    for (const stop of clippedGradient.match(/#[0-9a-f]{6}/g)!) expect(luminance(parseColor(stop)!)).toBeGreaterThan(0.4)
    // Words laid over a loaded <img> (moved up over it) keep their sender's colours, as words on a
    // background picture do; before it loads they are adapted.
    const laid = '<img src="https://cdn.test/laid.png" width="300" height="100" style="display:block"><div title="laid" style="margin-top:-100px;height:100px;color:#111111">Words on a photo</div>'
    const laidOn = await dark(laid, ['laid'], { 'https://cdn.test/laid.png': picture })
    expect(laidOn.drawn[0]!.color).toEqual(parseColor('#111111'))
    expect(luminance((await dark(laid, ['laid'])).drawn[0]!.color)).toBeGreaterThan(0.5)
    // Words keep their sender's colours only where every line lies over the picture: two long lines
    // over a photo and a short one past it are adapted, readable on the page and on the photo
    // (round 10, 3).
    const lined =
      '<div title="lined" style="width:400px;background:url(https://cdn.test/lined.png) no-repeat;background-size:400px 48px;color:#111111;line-height:24px">Words over the photo on the first line<br>Words over the photo on the second line<br>Terms</div>'
    const linedOn = await dark(lined, ['lined'], { 'https://cdn.test/lined.png': picture })
    expect(linedOn.drawn[0]!.color).not.toEqual(parseColor('#111111'))
    expect(linedOn.drawn[0]!.contrast).toBeGreaterThanOrEqual(3)
    expect(contrast(linedOn.drawn[0]!.color, parseColor('#ffffff')!)).toBeGreaterThanOrEqual(3)
    // A sender's cascade layer, @scope, revert-layer or all:revert can't keep a white slab: the
    // reader's colours come from its own layer (round 9, 1).
    const senderColours = await dark(
      '<style>@layer sender{.panel{background:#ffffff!important;color:#111111!important}} @scope (.scope){:scope{background:#ffffff!important;color:#222222!important}}' +
        ' .revert{background:#ffffff;color:#111111} .revert{color:revert-layer!important;background-color:revert-layer!important} .all{all:revert;background:#ffffff;color:#111111}</style>' +
        '<div class="panel" title="layered">Layered panel</div><div class="scope" title="scoped">Scoped panel</div><div class="revert" title="reverted">Reverted panel</div><div class="all" title="all">All reverted</div>',
      ['layered', 'scoped', 'reverted', 'all']
    )
    for (const value of senderColours.drawn) {
      expect(luminance(value.ground)).toBeLessThan(0.2)
      expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    }
    // Inline !important colours written through var() keep them, moved whole: a brand band stays
    // painted, a white panel is adapted (round 12).
    const varColours = await dark(
      '<div title="var-brand" style="--w:#003366;--k:#ffffff;background:var(--w) !important;color:var(--k)!important;padding:8px">Brand band</div>' +
        '<div title="var-white" style="--w:#ffffff;--k:#111111;background:var(--w)!important;color:var(--k)!important;padding:8px">White panel</div>',
      ['var-brand', 'var-white']
    )
    expect(varColours.drawn[0]!.ground).toEqual(parseColor('#003366'))
    expect(luminance(varColours.drawn[1]!.ground)).toBeLessThan(0.2)
    for (const value of varColours.drawn) expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    // And one a later longhand overrides, inline and in a sheet (round 13).
    const overriddenColours = await dark(
      '<style>.white-sheet{--w:#ffffff;--k:#111111;background:var(--w)!important;background-repeat:no-repeat!important;color:var(--k)!important;padding:8px}</style>' +
        '<div title="override-brand" style="--w:#003366;--k:#ffffff;background:var(--w)!important;background-repeat:no-repeat!important;color:var(--k)!important;padding:8px">Brand band</div>' +
        '<div title="override-white" style="--w:#ffffff;--k:#111111;background:var(--w)!important;background-repeat:no-repeat!important;color:var(--k)!important;padding:8px">White panel</div>' +
        '<div title="override-sheet" class="white-sheet">White panel from a sheet</div>',
      ['override-brand', 'override-white', 'override-sheet']
    )
    expect(overriddenColours.drawn[0]!.ground).toEqual(parseColor('#003366'))
    for (const at of [1, 2]) expect(luminance(overriddenColours.drawn[at]!.ground)).toBeLessThan(0.2)
    for (const value of overriddenColours.drawn) expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    // Inline !important colours however they are spelled (comments, escapes, any case) move to
    // the reader's layer and are adapted: no white slab, no dark text on the dark page (round 11).
    const spelledColours = await dark(
      '<div title="commented" style="background:#ffffff!important/**/;color:#111111!/**/important;padding:8px">Commented</div>' +
        '<div title="escaped" style="backgro\\75nd-color:#ffffff!important;c\\6flor:#111111 ! IMPORTANT;padding:8px">Escaped</div>' +
        '<div title="spaced" style="background-color:#ffffff ! /**/ imp\\6frtant;color:#111111!important/* x */;padding:8px">Spaced</div>',
      ['commented', 'escaped', 'spaced']
    )
    for (const value of spelledColours.drawn) {
      expect(luminance(value.ground)).toBeLessThan(0.2)
      expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    }
    // A translucent gradient over a photo is a veil the dark reader darkens: the words on it are
    // adapted against it, not kept as drawn for the photo (round 7, 2); on the bare photo they are.
    const veils =
      '<div title="veiled" style="width:600px;height:120px;background-image:linear-gradient(rgba(255,255,255,0.6),rgba(255,255,255,0.6)),url(https://cdn.test/photo.png);color:#111111">Words on a veiled photo</div>' +
      '<div title="faint" style="width:600px;height:120px;background-image:linear-gradient(rgba(255,255,255,0.1),rgba(255,255,255,0.1)),url(https://cdn.test/faint.png);color:#111111">Words under a faint veil</div>' +
      '<div title="bare" style="width:600px;height:120px;background-image:url(https://cdn.test/bare.png);color:#111111">Words on a photo</div>' +
      '<div style="width:600px;height:120px;background-image:url(https://cdn.test/panel.png)"><div title="panel" style="background:rgba(255,255,255,0.3);color:#111111">Words on a translucent panel over a photo</div></div>'
    const photos = Object.fromEntries(['photo', 'faint', 'bare', 'panel'].map((name) => [`https://cdn.test/${name}.png`, picture]))
    const veiled = await dark(veils, ['veiled', 'faint', 'bare', 'panel'], photos)
    for (const at of [0, 3]) {
      expect(luminance(veiled.drawn[at]!.color)).toBeGreaterThan(0.5)
      expect(veiled.drawn[at]!.contrast).toBeGreaterThanOrEqual(4.5)
    }
    expect(veiled.drawn[1]!.color).toEqual(parseColor('#111111'))
    expect(veiled.drawn[2]!.color).toEqual(parseColor('#111111'))
    // A large, rule-heavy mail (about 700 KB, 30,000 elements, every one marked as the reader marks
    // them) is measured within the pass's time, colours and all (round 3, 1): Chromium applies its
    // cascade, and the pass looks at a bounded number of elements for a bounded time.
    const rules = Array.from({ length: 4000 }, (_, at) => `.c${at % 300} p:nth-child(${(at % 7) + 1}) span{color:#${(at * 97).toString(16).padStart(6, '0').slice(0, 6)};background:var(--x${at},#fff)}`).join('')
    let mark = 0
    const heavy = `<!doctype html><html><head><style>body{margin:0;font:15px/1.6 sans-serif}</style></head><body data-vp="0"><style>${rules}</style>${Array.from({ length: 2000 }, (_, at) => `<div data-vp="${++mark}" class="c${at % 300}" style="color:#333333">${Array.from({ length: 7 }, () => `<p data-vp="${++mark}"><span data-vp="${++mark}">text</span></p>`).join('')}</div>`).join('')}</body></html>`
    expect(heavy.length).toBeGreaterThan(500000)
    let started = Date.now()
    const value = await page.evaluate((input) => window.volplane.measureMessage(input), { html: heavy, width: 640, dark: true, colors: true, declared: { scheme: false, media: false, mediaBackground: false } })
    expect(Date.now() - started).toBeLessThan(6000)
    expect(value.height).toBeGreaterThan(1000)
    // Past the elements a pass looks at, its colours aren't given (the reader keeps its plain
    // treatment) rather than half of them; under it they are.
    expect(value.partial).toBe(true)
    expect(value.colors).toBeNull()
    const smaller = heavy.slice(0, heavy.indexOf('<div data-vp="12001"')) + '</body></html>'
    started = Date.now()
    const within = await page.evaluate((input) => window.volplane.measureMessage(input), { html: smaller, width: 640, dark: true, colors: true, declared: { scheme: false, media: false, mediaBackground: false } })
    expect(Date.now() - started).toBeLessThan(6000)
    expect(within.partial).toBe(false)
    expect(within.colors?.groups.length).toBeGreaterThan(0)
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('a message whose style sheets nest without end never takes the window down', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-deep-css-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const reader = await readerPipeline(page)
    let gone = false
    page.on('crash', () => (gone = true))
    // Chromium's CSS parser crashes the renderer some thousands of groups deep (round 12, 1):
    // in a <style>, an SVG <style> written with character references, and one inside a <template>.
    const depth = 30000
    const r = (text: string, times = depth) => text.repeat(times)
    let chain = '--v0:1px;'
    for (let at = 1; at <= 12000; at++) chain += `--v${at}:var(--v${at - 1});`
    const bodies = [
      `<style>${r('@media all{')}p{color:red}${r('}')}</style><p>Deep sheet</p>`,
      `<svg><style>${r('@media all&#123;')}</style></svg><p>Deep SVG sheet</p>`,
      `<style>${r('a{')}color:red${r('}')}</style><p>Deep nesting</p>`,
      `<style>${r(':is(')}p${r(')')}{color:red}</style><p>Deep selector</p>`,
      // Each of these reads shallow to a count of brackets that ignores CSS's own syntax (round 13, 1).
      `<style>${r('@media all{/*}*/')}p{color:red}</style><p>Deep through comments</p>`,
      `<style>${r('a{--x:"}";')}</style><p>Deep through strings</p>`,
      `<style>${r('a{--x:\\};')}</style><p>Deep through escapes</p>`,
      `<style><!--${r('@media all{/*}*/')}--></style><p>Deep inside CDO and CDC</p>`,
      `<svg><style><![CDATA[${r('@media all{/*}*/')}]]></style></svg><p>Deep through CDATA</p>`,
      `<svg><style>${r('@media all&#123;/*&#125;*/')}</style></svg><p>Deep through character references</p>`,
      `<style>${r(':is(/*)*/')}p${r(')')}{color:red}</style><p>Deep selector through comments</p>`,
      `<style>@supports ${r('(/*)*/')}display:block${r(')')}{p{color:red}}</style><p>Deep condition through comments</p>`,
      `<div style="--v:${r('var(--a,/*)*/')}1px${r(')')};width:var(--v)"><p>Deep function through comments</p></div>`,
      `<style>div{${chain}width:var(--v12000)}</style><div><p>Deep var() chain</p></div>`
    ]
    for (const html of bodies) {
      const documents = await reader.readerDocuments(html, 'As text', false)
      expect(documents.shown).toContain('Deep')
      const pass = await page.evaluate((input) => window.volplane.measureMessage(input), { html: documents.measured, width: 640 })
      expect(pass.partial).toBe(false)
      expect((await reader.foldQuote(html, '')).folded).toBe(false)
      // And the frame lays it out and computes its styles, as the reader's does.
      const width = await page.evaluate(
        (input) =>
          new Promise<string>((resolve) => {
            const frame = document.createElement('iframe')
            frame.setAttribute('sandbox', 'allow-same-origin')
            frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:400px;visibility:hidden'
            frame.onload = () =>
              setTimeout(() => {
                const shownWidth = frame.contentWindow!.getComputedStyle(frame.contentDocument!.querySelector('p')!).width
                frame.remove()
                resolve(shownWidth)
              }, 30)
            frame.srcdoc = input
            document.body.append(frame)
          }),
        documents.shown
      )
      expect(width).toMatch(/px$/)
      expect(gone, html.slice(0, 60)).toBe(false)
      // The deep style itself was left out.
      expect(documents.shown.length).toBeLessThan(20000)
    }
    expect(gone).toBe(false)
    expect(await page.evaluate(() => document.body.childElementCount > 0)).toBe(true)
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('a message whose HTML would keep Chromium’s parser busy for minutes shows its text at once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-heavy-html-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const reader = await readerPipeline(page)
    let gone = false
    page.on('crash', () => (gone = true))
    const distinct = Array.from({ length: 3000 }, (_value, at) => `<b a=${at}>`).join('')
    const bodies = [
      // Nested deep: every tag walks the open elements (38 s for this one before).
      '<div>'.repeat(200_000),
      '<table><tr><td>'.repeat(30_000),
      // Formatting elements opened again in every block: nine million elements from 80 KB.
      `<div>${distinct}</div>${'<div>x</div>'.repeat(3000)}`,
      // Read by rules Chromium doesn't share with the counted parse, which once hid the nesting
      // from it: a <frameset> before style text deep enough to be read in a <template>, a
      // <template>'s own first tags, a <select>, an <svg> entered from a <foreignObject>.
      `<frameset>${'('.repeat(1000)}${'<div>'.repeat(200_000)}`,
      `<bgsound><col><frameset>${'('.repeat(1000)}${'<div>'.repeat(200_000)}`,
      `<template><bgsound><col>${'<div>'.repeat(200_000)}`,
      `<select>${'<div>'.repeat(200_000)}`,
      `<foreignObject><svg><g></foreignObject>${'<div>'.repeat(200_000)}`,
      // Under any count of tags or elements: each formatting element opened again costs the
      // number still open, and is written out again with its attributes (this one ended the
      // window's process).
      `<p>${distinct.slice(0, distinct.indexOf('<b a=300>'))}${'<p>x'.repeat(298)}`,
      `<p><b title="${'a'.repeat(4_000_000)}">${'<p>x'.repeat(3000)}`,
      `${'<span>'.repeat(990)}${'</h1>'.repeat(1_000_000)}`
    ]
    for (const html of bodies) {
      const started = Date.now()
      const documents = await reader.readerDocuments(`${html}<p>Never parsed</p>`, 'As text', false)
      expect((await reader.foldQuote(html, 'As text')).folded).toBe(false)
      expect(Date.now() - started, html.slice(0, 40)).toBeLessThan(5000)
      expect(documents.shown).toContain('As text')
      expect(documents.shown).not.toContain('Never parsed')
      expect(gone, html.slice(0, 40)).toBe(false)
    }
    // Ordinary mail of the same size is shown as it is written.
    const rows = '<tr><td><b>Item</b> <a href="https://example.invalid/x">link</a></td><td>2</td></tr>'.repeat(8000)
    expect((await reader.readerDocuments(`<table>${rows}</table><p>Shown whole</p>`, 'As text', false)).shown).toContain('Shown whole')
    // And with an inline <svg>, which is left out as it always was, its text with it.
    const withSvg = await reader.readerDocuments(`<table>${rows}</table><svg><title>Unseen</title><text>Unseen</text><path d="M0 0"/></svg><p>Shown whole</p>`, 'As text', false)
    expect(withSvg.shown).toContain('Shown whole')
    expect(withSvg.shown).not.toContain('Unseen')
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('mail is prepared first in a window main can stop: ordinary mail shows as written, mail that keeps Chromium busy as its text', async () => {
  test.setTimeout(120000)
  const directory = await mkdtemp(join(tmpdir(), 'volplane-probe-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const reader = await readerPipeline(page)
    let gone = false
    page.on('crash', () => (gone = true))
    const probes = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .filter((window) => window.webContents.getURL().endsWith('probe.html'))
          .map((window) => ({ pid: window.webContents.getOSProcessId(), shown: window.isVisible() }))
      )
    // Supplemental, synthetic: an ordinary large newsletter goes through the probe window and is
    // shown as written.
    const rows = '<tr><td style="padding:8px;color:#333333"><b>Item</b> <a href="https://example.invalid/x">link</a></td><td>2</td></tr>'.repeat(3000)
    const newsletter = `<table>${rows}</table><p>Shown as written</p>`
    expect(await page.evaluate((html) => window.volplane.probeBody({ html }), newsletter)).toBe('ok')
    expect((await reader.readerDocuments(newsletter, 'As text', false)).shown).toContain('Shown as written')
    const first = await probes()
    expect(first).toHaveLength(1)
    expect(first[0]!.shown).toBe(false)
    // Within every count html-cost.ts makes, yet folding its quote costs Chromium seconds a rule
    // (each "p:not(p) ~ p" walks every earlier sibling of every paragraph: about 3 s for 20,000 in
    // Playwright's Chromium on an Apple Silicon Mac, here 20 rules over 10,000).
    const slow = `<style>${'p:not(p) ~ p{display:none}'.repeat(20)}</style>${'<p>x</p>'.repeat(10000)}<p>Never prepared</p><blockquote type="cite"><p>Quoted</p></blockquote>`
    expect(parseable(slow)).not.toBeNull()
    const started = Date.now()
    const verdict = page.evaluate((html) => window.volplane.probeBody({ html }), slow)
    // The window that shows mail answers at once meanwhile.
    await page.waitForTimeout(1000)
    const delay = await page.evaluate(() => new Promise<number>((done) => { const at = performance.now(); setTimeout(() => done(performance.now() - at), 0) }))
    expect(delay).toBeLessThan(250)
    expect(await verdict).toBe('heavy')
    const took = Date.now() - started
    // Its limit at least (a new window's first run gets a second, warm one); the outer bound only
    // says it ended, with room for a slow machine.
    expect(took).toBeGreaterThanOrEqual(2400)
    expect(took).toBeLessThan(60000)
    // The reader shows it as its text, at once.
    const preparing = Date.now()
    const documents = await reader.readerDocuments(slow, 'Shown as text', false)
    expect(Date.now() - preparing).toBeLessThan(2000)
    expect(documents.shown).toContain('Shown as text')
    expect(documents.shown).not.toContain('Never prepared')
    expect((await reader.foldQuote(slow, 'Shown as text')).folded).toBe(false)
    // Its renderer was ended; the next body gets a new window and is shown as written.
    expect(await probes()).toEqual([])
    const next = newsletter.replace('Shown as written', 'The next one, shown')
    expect(await page.evaluate((html) => window.volplane.probeBody({ html }), next)).toBe('ok')
    expect((await reader.readerDocuments(next, 'As text', false)).shown).toContain('The next one, shown')
    const again = await probes()
    expect(again).toHaveLength(1)
    expect(again[0]!.pid).not.toBe(first[0]!.pid)
    expect(gone).toBe(false)
    // The probe window is no sender the bridge answers: it has none, and main refuses its frame.
    expect(await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL().endsWith('probe.html'))!
        .webContents.executeJavaScript('typeof globalThis.volplane')
    )).toBe('undefined')
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('View → Zoom and Settings → Zoom are one setting applied as the window zoom', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-zoom-runtime-'))
  const launch = () => launchWith(directory)
  let app = await launch()
  try {
    let page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const zoom = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.isVisible() && window.isFocusable())!
          .webContents.getZoomFactor()
      )
    const menu = (label: string) =>
      app.evaluate(({ Menu }, name) => {
        const view = Menu.getApplicationMenu()!.items.find((item) => item.label === 'View')!
        const item = view.submenu!.items.find((entry) => entry.label === name && entry.visible)!
        if (item.enabled) item.click()
        return item.enabled
      }, label)
    await page.evaluate(() => {
      ;(window as unknown as { seen: number[] }).seen = []
      window.volplane.onSettings((value) =>
        (window as unknown as { seen: number[] }).seen.push(value.textScale)
      )
    })
    expect(await zoom()).toBe(1)
    expect(await menu('Zoom Out')).toBe(false)
    expect(await menu('Zoom In')).toBe(true)
    await expect.poll(zoom).toBe(1.25)
    const saved = await page.evaluate(() => window.volplane.settings({}))
    expect(saved.textScale).toBe(125)
    await page.evaluate((value) => window.volplane.saveSettings({ ...value, textScale: 200 }), saved)
    await expect.poll(zoom).toBe(2)
    expect(await menu('Zoom In')).toBe(false)
    expect(
      await page.evaluate(() => (window as unknown as { seen: number[] }).seen)
    ).toEqual([125, 200])
    // Text keeps its base size; the zoom factor scales everything, icons included.
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('14px')
    // Message bodies are measured in CSS pixels, unaffected by the window's zoom.
    const line =
      '<!doctype html><html><head><style>body{margin:0;padding:4px 0 8px;font:15px/1.6 sans-serif}</style></head><body>One line</body></html>'
    expect(
      (await page.evaluate((html) => window.volplane.measureMessage({ html, width: 600 }), line)).height
    ).toBe(36)
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    await expect.poll(zoom).toBe(2)
    expect(await menu('Actual Size')).toBe(true)
    await expect.poll(zoom).toBe(1)
  } finally {
    await app.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('closing the last window leaves Volplane running, and the Dock icon opens it again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-keep-running-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    // Volplane's own windows; the window that keeps it running takes no focus (frame.ts).
    const visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((value) => value.isVisible() && value.isFocusable()).length)
    const closed = page.waitForEvent('close')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((value) => value.isVisible() && value.isFocusable())!.close())
    await closed
    await expect.poll(visible).toBe(0)
    // Still running well past the moment macOS would end a windowless app, and a Dock click
    // (activate) opens a working window again.
    await new Promise((resolve) => setTimeout(resolve, 4000))
    expect(await app.evaluate(({ app }) => app.isReady())).toBe(true)
    const reopened = app.waitForEvent('window', (value) => value.url().includes('index.html'))
    await app.evaluate(({ app }) => app.emit('activate'))
    const next = await reopened
    await next.waitForFunction(() => !!window.volplane)
    expect((await next.evaluate(() => window.volplane.settings({}))).textScale).toBeGreaterThan(0)
    // Window → Volplane opens it too, from the menu bar that stays with the window closed.
    expect(
      await app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()?.items.find((item) => item.label === 'Window')?.submenu?.items.some((item) => item.label === 'Volplane')
      )
    ).toBe(true)
    // SIGTERM closes every window, the invisible one too, and Volplane quits.
    const exited = new Promise((resolve) => app.process().once('exit', resolve))
    app.process().kill('SIGTERM')
    await exited
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('live cached reader routes native shortcuts through the isolated frame boundary', async () => {
  const directory = process.env.VOLPLANE_LIVE_USER_DATA
  const id = process.env.VOLPLANE_LIVE_THREAD_ID
  test.skip(!directory || !id, 'Requires an existing private real mailbox cache and thread ID.')
  const app = await launchWith(directory!)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => !!window.volplane)
    const row = page.locator(`[data-thread="${id}"]`)
    await row.waitFor()
    const focusBody = async () => {
      if (!(await page.locator('.reader').count())) await row.click()
      await page.locator('iframe.mail-body').first().waitFor()
      // A message's frame, not the reader's empty anchor (Reader.tsx, FrameAnchor), which has no name.
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame() && !!candidate.name())!
      await frame.waitForFunction(() => !!document.body?.innerText.trim())
      await frame.locator('body').click({ position: { x: 40, y: 30 } })
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME')
    }
    // sendInputEvent also dispatches DOM keys to the parent BODY; suppress that so
    // only the native hook -> preload -> registry chain can satisfy this test.
    await page.evaluate(() => {
      window.addEventListener(
        'keydown',
        (event) => {
          if (event.target === document.body) event.stopImmediatePropagation()
        },
        true
      )
    })
    const press = (
      keyCode: string,
      modifiers: NonNullable<Electron.KeyboardInputEvent['modifiers']> = []
    ) =>
      app.evaluate(
        ({ BrowserWindow }, input) => {
          const contents = BrowserWindow.getAllWindows().find((window) => window.isVisible() && window.isFocusable())!.webContents
          contents.sendInputEvent({ type: 'keyDown', ...input })
          contents.sendInputEvent({ type: 'keyUp', ...input })
        },
        { keyCode, modifiers }
      )
    // Native reader keys are only honoured for the focused window.
    await app.evaluate(({ app, BrowserWindow }) => {
      app.focus({ steal: true })
      BrowserWindow.getAllWindows().find((window) => window.isVisible() && window.isFocusable())!.focus()
    })
    await focusBody()
    await press('K', ['meta', 'alt'])
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await press('Escape', ['isautorepeat'])
    await expect(page.locator('.reader')).toHaveCount(1)
    // An IME composition Escape must leave the reader untouched.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((window) => window.isVisible() && window.isFocusable())!.webContents.emit(
        'before-input-event',
        {
          preventDefault: () => {
            throw new Error('Composition was consumed')
          }
        },
        { type: 'keyDown', key: 'Escape', isComposing: true, isAutoRepeat: false }
      )
    })
    await expect(page.locator('.reader')).toHaveCount(1)
    await focusBody()
    await press('Escape')
    await expect(page.locator('.reader')).toHaveCount(0)
    await expect(row).toBeFocused()
    await focusBody()
    await press('K', ['meta'])
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await expect(page.locator('[cmdk-input]')).toBeFocused()
    // Escape dismisses the modal without also executing Back.
    await press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.reader')).toHaveCount(1)
    await expect
      .poll(async () => (await page.evaluate(() => window.volplane.snapshot({}))).status.sync, { timeout: 30000 })
      .toBe('idle')
    await focusBody()
    const before = (await page.evaluate(() => window.volplane.snapshot({}))).status.lastSync
    await app.evaluate(() => {
      const instrumented = globalThis as typeof globalThis & { __readerHistoryReads: number }
      instrumented.__readerHistoryReads = 0
      const original = globalThis.fetch
      globalThis.fetch = async (...args) => {
        const result = await original(...args)
        const url = new URL(String(args[0]))
        if (url.hostname === 'gmail.googleapis.com' && url.pathname.endsWith('/history'))
          instrumented.__readerHistoryReads++
        return result
      }
    })
    await press('R', ['meta'])
    await expect
      .poll(() =>
        app.evaluate(
          () =>
            (
              globalThis as typeof globalThis & {
                __readerHistoryReads: number
              }
            ).__readerHistoryReads
        )
      )
      .toBe(1)
    await expect
      .poll(async () => (await page.evaluate(() => window.volplane.snapshot({}))).status.lastSync)
      .not.toBe(before)
    await expect(page.locator('.reader')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('personal Google setup limits file access and discards an abandoned import', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-client-boundary-'))
  const app = await launchWith(directory)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: /Set up a Google Cloud project|Use your own Google Cloud project/ }).click()
    const setup = page.getByRole('dialog')
    await expect(setup.getByRole('button', { name: 'Open Google Cloud' })).toBeFocused()
    // A renderer cannot give the bridge a path of its choosing or turn a script-created file into one.
    await expect(page.evaluate(() => window.volplane.importGoogleClient(new File(['{}'], 'client.json')))).rejects.toThrow()
    await expect(page.evaluate(() => window.volplane.importGoogleClient({ path: 'client.json' } as unknown as File))).rejects.toThrow()
    // Supplemental boundary input only. Never authorize with it or open the browser.
    const path = join(directory, 'client.json')
    await writeFile(path, JSON.stringify({ web: { client_secret: 'isolated-invalid' } }))
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.type = 'file'
      input.id = 'drop-source'
      document.body.append(input)
    })
    const drop = async () => {
      await page.locator('#drop-source').setInputFiles(path)
      await page.evaluate(() => {
        const transfer = new DataTransfer()
        transfer.items.add(document.querySelector<HTMLInputElement>('#drop-source')!.files![0]!)
        document.querySelector('.google-drop')!.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }))
      })
    }
    await drop()
    await expect(setup.getByRole('alert')).toContainText('Desktop app')
    await expect(setup.getByRole('alert')).not.toContainText('isolated-invalid')
    await writeFile(path, JSON.stringify({ installed: {
      client_id: 'isolated.apps.googleusercontent.com', client_secret: 'isolated-test',
      project_id: 'test-project', token_uri: 'https://example.invalid'
    } }))
    await drop()
    await expect(setup.getByRole('button', { name: 'Open Gmail API' })).toBeFocused()
    await expect(setup).not.toContainText('isolated-test')
    await expect(setup).not.toContainText('example.invalid')
    await page.keyboard.press('Escape')
    await expect(setup).toHaveCount(0)
    expect((await page.evaluate(() => window.volplane.accounts({}))).accounts).toEqual([])
    const result = await page.evaluate(() =>
      window.volplane.importGoogleClient(document.querySelector<HTMLInputElement>('#drop-source')!.files![0]!))
    expect(Object.keys(result!).sort()).toEqual(['handle', 'project'])
    await page.evaluate(handle => window.volplane.forgetGoogleClient({ handle }), result!.handle)
    await expect(page.evaluate(clientHandle =>
      window.volplane.connectAccount({ provider: 'gmail', clientHandle }), result!.handle)).rejects.toThrow('Choose your Google JSON file again')
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})
