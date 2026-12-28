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
import { localDay, noDeliveries, type Parcel } from '../src/shared/deliveries'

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
      aiCard: 'dismissed',
      notifications: false,
      badge: false
    })
    for (const id of ['one', 'two']) {
      const email = id + '@example.invalid'
      repo.setAccount({ id, email, name: 'Synthetic' })
      const messages = [
        'Blue bowl ordered',
        'Blue bowl shipped',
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
        date: now - (5 - i + Number(id === 'two')) * 60000,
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
      const bowl = parcel('Blue bowl', [0, 1], localDay(now))
      const possible = parcel('Other mail', [4]).sources
      const checked = (target: Parcel, verdict: string) => {
        const check = deliveryCheck({ ...target, possible }, [], messages, now)!
        return applyDeliveryCheck(check, JSON.stringify({ verdict }))
      }
      const parcels: Parcel[] =
        id === 'one'
          ? [bowl]
          : [
              checked(bowl, 'unsure'),
              { ...parcel('Reading lamp', [3], localDay(now, 1)), status: 'ordered' },
              parcel('Desk mat', [4]),
              checked(parcel('Studio parcel', [2], localDay(now)), 'arrived')
            ]
      repo.saveDeliverySettings(id, { ...noDeliveries, enabled: true, since: now - 86400000 })
      repo.saveDeliveryBatch(id, parcels, messages, 0)
    }
  } finally {
    repo.close()
  }
}

for (const theme of ['light', 'dark'] as const)
  test('On the way in the Inbox, All inboxes, the palette and Settings in ' + theme, async () => {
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
      const unsure = page.getByRole('button', { name: /Did this arrive.*Blue bowl/ })
      const dialog = page.getByRole('dialog', { name: 'On the way' })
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
      await expect(expected).toBeVisible()
      await expect(page.locator('.waiting-line')).toHaveCount(1)
      await capture(theme + '-inbox')
      await expected.focus()
      await page.keyboard.press('Enter')
      await expect(dialog).toBeVisible()
      await expect(dialog.locator('.parcel-open')).toBeFocused()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await expect(dialog.getByRole('button', { name: /Undo receipt/ })).toBeFocused()
      await expect(dialog.getByText('Nothing on the way')).toBeVisible()
      await capture(theme + '-undo')
      await page.keyboard.press('z')
      await expect(dialog.locator('.parcel-open')).toBeFocused()

      await dialog.getByRole('button', { name: /Already got it/ }).click()
      await expect(dialog.getByRole('button', { name: /Undo receipt/ })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(expected).toHaveCount(0)
      await page.keyboard.press(key + '+k')
      await page.keyboard.type('On the way')
      await page.keyboard.press('Enter')
      await expect(dialog.getByText('Nothing on the way')).toBeVisible()
      await capture(theme + '-empty')
      await page.keyboard.press('Escape')

      await page.keyboard.press(key + '+2')
      await expect(unsure).toBeVisible()
      await expect(page.getByRole('button', { name: /Waiting on you/ })).toBeVisible()
      await capture(theme + '-both')
      await unsure.click()
      await expect(dialog.locator('.parcel-open')).toHaveCount(4)
      await expect(dialog.getByText('Probably arrived')).toBeVisible()
      await page.keyboard.press('j')
      await expect(dialog.getByRole('button', { name: /Reading lamp.*Ordered/ })).toBeFocused()
      await page.keyboard.press('ArrowUp')
      await expect(dialog.locator('.parcel-open').first()).toBeFocused()
      await capture(theme + '-list')
      await dialog.getByRole('button', { name: '2 messages for Blue bowl' }).click()
      await capture(theme + '-sources')
      await dialog.getByRole('button', { name: /Blue bowl ordered/ }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.locator('.reader')).toContainText('Blue bowl ordered')
      await page.keyboard.press('Escape')
      await page.keyboard.press(key + '+1')
      const selected = () =>
        page.evaluate(async () => (await window.volplane.accounts({})).selectedAccountId)
      await expect.poll(selected).toBe('one')
      await page.keyboard.press('g')
      await page.keyboard.press('a')
      await expect(unsure).toBeVisible()
      await expect.poll(selected).toBe('one')
      await unsure.click()
      await expect(dialog.getByText('two@example.invalid').first()).toBeVisible()
      await capture(theme + '-all')
      await dialog.locator('.parcel-open').first().press('Enter')
      await expect(page.locator('.reader')).toContainText('Blue bowl shipped')
      await expect.poll(selected).toBe('two')
      await page.keyboard.press('Escape')
      await page.keyboard.press(key + '+2')
      await expect(unsure).toBeVisible()
      await page.keyboard.press(key + '+,')
      await page
        .getByRole('navigation', { name: 'Settings sections' })
        .getByRole('button', { name: 'AI', exact: true })
        .click()
      const setting = page.getByRole('switch', { name: 'Track deliveries' })
      await expect(setting).toBeChecked()
      await setting.focus()
      await capture(theme + '-settings')
      await page.keyboard.press('Space')
      await expect(setting).not.toBeChecked()
      await expect(setting).toBeEnabled()
      await expect
        .poll(() => page.evaluate(() => window.volplane.aiDeliveries({ all: false })))
        .toEqual([])
      await setting.press('Space')
      await expect(setting).toBeChecked()
      await page.keyboard.press('Escape')
      await expect(unsure).toBeVisible()
    } finally {
      await app.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
