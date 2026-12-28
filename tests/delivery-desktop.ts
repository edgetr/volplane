// Supplemental synthetic cache, no Gmail grant. Only the model catalogue is simulated
// so the Settings switch can also be turned back on. No live AI inference.
import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { applyDeliveryCheck, deliveryCheck } from '../src/main/ai/deliveries'
import { MailRepository } from '../src/data/repository'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { localDay, type Parcel } from '../src/shared/deliveries'

const launch = (directory: string) => {
  const env = { ...process.env, VOLPLANE_USER_DATA: directory } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VOLPLANE_TEST_CACHE_DIRECTORY
  delete env.VOLPLANE_GOOGLE_CLIENT
  return electron.launch({
    ...(process.env.VOLPLANE_EXECUTABLE
      ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args: ['--use-mock-keychain'] }
      : { args: [resolve('out/main/index.js'), '--use-mock-keychain'] }),
    env
  })
}

async function seed(directory: string) {
  // Let Windows initialize DPAPI in this empty profile. Chromium's encryption
  // key can be profile-specific, so seed the same disposable cache it created.
  let key: Buffer | undefined
  if (process.platform === 'win32') {
    const app = await launch(directory)
    try {
      await app.firstWindow()
      const bytes = await readFile(join(directory, 'mail-key.encrypted'))
      const value = await app.evaluate(
        ({ safeStorage }, data) => safeStorage.decryptString(Buffer.from(data)),
        Array.from(bytes)
      )
      key = Buffer.from(JSON.parse(value).key, 'hex')
    } finally {
      await app.close()
    }
  }
  const repo = new MailRepository(join(directory, 'mail.sqlite3'), key)
  const now = Date.now()
  try {
    repo.saveSetting('settings', {
      ...DEFAULT_SETTINGS,
      theme: 'light',
      welcome: 'done',
      aiCard: 'show',
      notifications: false,
      badge: false
    })
    for (const [index, id] of ['one', 'two', 'three'].entries()) {
      const email = id + '@example.invalid'
      repo.setAccount({ id, email, name: 'Synthetic' })
      const messages = [
        'Blue bowl ordered',
        id === 'two'
          ? 'Reading lamp dispatched'
          : id === 'three'
            ? 'Desk mat dispatched'
            : 'Blue bowl shipped',
        'Parcel dispatched',
        'Lamp ordered',
        'Desk mat shipped'
      ].map((subject, i) => ({
        id: id + i,
        threadId: id + i,
        subject,
        from: 'dispatch@example.invalid',
        to: email,
        labels: i === 1 ? ['INBOX', 'CATEGORY_UPDATES'] : [],
        date: now - (5 - i + index * 10) * 60000,
        html: '',
        attachments: [],
        text: subject
      }))
      if (id === 'two')
        messages.push({
          ...messages[0]!,
          id: 'question',
          threadId: 'question',
          subject: 'Lunch tomorrow?',
          text: 'Are you free tomorrow?',
          from: 'Studio <studio@example.invalid>',
          labels: ['INBOX']
        })
      repo.commit(
        id,
        messages.map((m) => ({ id: m.threadId, messages: [m] })),
        [],
        repo.state(id)
      )
      const parcel = (name: string, sources: number[], due?: string): Parcel => ({
        name,
        id: randomUUID(),
        status: 'shipped',
        due,
        possible: [],
        sources: sources.map((i) => ({
          id: messages[i]!.id,
          threadId: messages[i]!.threadId,
          date: messages[i]!.date
        }))
      })
      const today = localDay(now)
      const unsure = (target: Parcel) => {
        const possible = parcel('Other mail', [4]).sources
        const check = deliveryCheck({ ...target, possible }, [], messages, now)!
        return applyDeliveryCheck(check, '{"arrived":[{}]}')
      }
      const parcels: Parcel[] =
        id === 'one'
          ? [
              parcel('Blue bowl', [0, 1], today),
              parcel('Books', [2], localDay(now, 1)),
              parcel('Paper', [3], localDay(now, -1)),
              parcel('Clips', [4])
            ]
          : id === 'two'
            ? [unsure(parcel('Reading lamp', [1], today))]
            : [
                parcel(
                  'Handwoven cotton blanket with a geometric border in soft blue and pale grey for a double bed with matching cushions',
                  [0],
                  today
                ),
                { ...parcel('Desk mat', [1], today), status: 'out_for_delivery' },
                parcel('Tray', [2], today),
                unsure(parcel('Glass pitcher', [3], today))
              ]
      repo.editWorkflow(id, repo.workflow(id).revision, (state) => {
        state.autoOrganize = state.topicOrganize = state.noiseSorting = true
      })
      repo.saveDeliveryBatch(id, parcels, messages, 0)
    }
  } finally {
    repo.close()
  }
}

for (const theme of ['light', 'dark'] as const)
  test('Inbox deliveries, All inboxes, Undo and sorting in ' + theme, async () => {
    test.slow()
    const directory = await mkdtemp(join(tmpdir(), 'volplane-parcel-desktop-'))
    await seed(directory)
    const app = await launch(directory)
    try {
      const page = await app.firstWindow()
      await page.waitForFunction(() => !!window.volplane)
      const main = await app.browserWindow(page)
      await main.evaluate((win) => win.setSize(900, 660))
      const key = process.platform === 'darwin' ? 'Meta' : 'Control'
      const capture = async (name: string) => {
        const folder = process.env.VOLPLANE_DELIVERY_CAPTURES
        if (!folder) return
        await page.screenshot({ path: join(folder, name + '.png'), animations: 'disabled' })
      }
      const expected = page.getByRole('button', { name: /Expected today.*Blue bowl/ })
      const unsure = page.getByRole('button', { name: /Did this arrive.*Reading lamp/ })
      const lines = page.locator('.parcel-line')
      const receive = page.getByRole('button', { name: 'Already got it, Blue bowl' })
      const undo = page.locator('.toast').getByRole('button', { name: /Undo/ })
      // Only the synthetic account below uses this isolated process. Never put its
      // generated test input on the network.
      await app.evaluate(() => {
        globalThis.fetch = async (url) => {
          if (!String(url).endsWith('/models')) throw new Error('Offline fixture')
          return Response.json({ data: [{ id: 'gpt-5-mini' }] })
        }
      })
      await page.evaluate(() =>
        window.volplane.aiSetKey({ provider: 'openai', key: 'sk-' + 'x'.repeat(30) })
      )
      await page.evaluate(
        async (theme) =>
          window.volplane.saveSettings({ ...(await window.volplane.settings({})), theme }),
        theme
      )
      await page.keyboard.press(key + '+1')
      // A cold launch can paint a wide reader before the resize. Go to the Inbox
      // explicitly in either layout, then use the line from the narrow list.
      await page
        .getByRole('navigation', { name: 'Mailbox' })
        .getByRole('button', { name: 'Inbox', exact: true })
        .click()
      const offer = page.getByRole('region', { name: 'Delivery checks' })
      await expect(offer).toContainText('one@example.invalid')
      await expect(lines).toHaveCount(0)
      await capture(theme + '-offer')
      await offer.getByRole('button', { name: 'Include deliveries' }).press('Enter')
      await expect(offer).toHaveCount(0)
      await expect(expected).toBeVisible()
      await expect(page.getByRole('region', { name: 'Set up AI' })).toHaveCount(0)
      await expect(lines).toHaveCount(1)
      await capture(theme + '-one')
      await expected.focus()
      await page.keyboard.press('Tab')
      await expect(receive).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(undo).toBeFocused()
      await expect(lines).toHaveCount(0)
      await capture(theme + '-toast')
      await page.keyboard.press('z')
      await expect(expected).toBeVisible()
      await receive.click()
      await expect(lines).toHaveCount(0)
      await undo.click()
      await expected.press('Enter')
      await expect(page.locator('.reader')).toContainText('Blue bowl shipped')
      await page.keyboard.press('Escape')

      // The cursor is in account one. All inboxes offers the other account by name.
      await page.keyboard.press('g')
      await page.keyboard.press('a')
      await expect(offer).toContainText('two@example.invalid')
      await expect(unsure).toHaveCount(0)
      await offer.getByRole('button', { name: 'Keep sorting only' }).click()
      await expect(offer).toHaveCount(0)
      await page.keyboard.press(key + '+2')
      await expect.poll(() => page.evaluate(async () =>
        (await window.volplane.workflow({ accountId: 'two' })).state.deliveryConsent
      )).toBe(false)
      await expect(offer).toHaveCount(0)
      await expect(unsure).toHaveCount(0)
      await page.keyboard.press(key + '+,')
      await page.getByRole('navigation', { name: 'Settings sections' })
        .getByRole('button', { name: 'AI', exact: true }).click()
      await expect(page.getByRole('switch', { name: /^Sort my inbox/ })).toBeChecked()
      await capture(theme + '-declined')
      const include = page.getByRole('button', { name: 'Include deliveries' })
      await include.click()
      await expect(include).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(unsure).toBeVisible()
      await expect(page.getByRole('button', { name: /Waiting on you/ })).toBeVisible()
      await capture(theme + '-both')
      await page.keyboard.press(key + '+3')
      await expect(offer).toContainText('three@example.invalid')
      await main.evaluate((win) => win.setSize(1300, 760))
      await expect(page.locator('.workspace.split')).toBeVisible()
      await capture(theme + '-narrow')
      await offer.getByRole('button', { name: 'Include deliveries' }).click()
      await main.evaluate((win) => win.setSize(900, 660))
      await expect(lines).toHaveCount(3)
      expect(await page.getByRole('button', { name: /Waiting on you/ }).count()).toBe(0)
      await expect(lines.first()).toContainText('Did this arrive?')
      await expect(lines.nth(1)).toContainText('Handwoven')
      await expect(lines.last()).toContainText('Out for delivery')
      await capture(theme + '-three')
      await main.evaluate((win) => win.setSize(1300, 760))
      await expect(page.locator('.workspace.split')).toBeVisible()
      const long = lines.nth(1)
      await expect(
        long.getByRole('button', { name: /Already got it.*matching cushions/ })
      ).toBeVisible()
      expect(
        await long
          .locator('.waiting-names')
          .evaluate((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
      ).toBe(true)
      expect(await long.evaluate((el) => el.clientWidth >= el.scrollWidth)).toBe(true)
      await expect(page.locator('.reader')).toContainText('Desk mat dispatched')
      await capture(theme + '-long')
      await page.keyboard.press(key + '+1')
      const selected = () =>
        page.evaluate(async () => (await window.volplane.accounts({})).selectedAccountId)
      await expect.poll(selected).toBe('one')
      await expect(expected).toBeVisible()
      await page.keyboard.press('g')
      await page.keyboard.press('a')
      await expect(unsure).toBeVisible()
      await expect(lines).toHaveCount(3)
      await expect(lines.nth(1)).toContainText('Did this arrive?')
      await expect.poll(selected).toBe('one')
      await expect(page.getByRole('button', { name: /Waiting on you/ })).toBeVisible()
      await capture(theme + '-all')
      await unsure.click()
      await expect(page.locator('.reader')).toContainText('Reading lamp dispatched')
      await expect.poll(selected).toBe('two')
      await page.keyboard.press('Escape')
      await page.keyboard.press(key + '+2')
      await expect(unsure).toBeVisible()
      await page.keyboard.press(key + '+,')
      await page
        .getByRole('navigation', { name: 'Settings sections' })
        .getByRole('button', { name: 'AI', exact: true })
        .click()
      const setting = page.getByRole('switch', { name: /^Sort my inbox/ })
      await expect(setting).toBeChecked()
      await setting.press('Space')
      await expect(setting).not.toBeChecked()
      await expect(setting).toBeEnabled()
      await expect
        .poll(() => page.evaluate(() => window.volplane.aiDeliveries({ all: false })))
        .toEqual({ rows: [], offer: null })
      await expect(setting).toHaveAccessibleDescription(/last 14 days/)
      await capture(theme + '-off')
      await setting.press('Space')
      await expect(setting).toBeChecked()
      await page.keyboard.press('Escape')
      await expect(unsure).toBeVisible()
    } finally {
      await app.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
