import { expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { launch, openTestCache } from './desktop-profile'

const labels = ['Mira: Send the draft by Friday', 'İpek: Gözden geçir 👋', 'Confirm A & B < v2']
const sample = ['Follow-ups from Sayzen', ...labels.map((label) => '- [ ] ' + label)].join('\n')

async function seed(directory: string) {
  const repo = await openTestCache(directory)
  try {
    const id = 'studio'
    const email = 'alex@example.invalid'
    repo.saveSetting('settings', {
      ...DEFAULT_SETTINGS,
      theme: 'light',
      welcome: 'done',
      aiCard: 'dismissed',
      notifications: false,
      badge: false
    })
    repo.setAccount({ id, email, name: 'Alex' })
    const message = {
      id: 'notes',
      threadId: 'notes',
      rfcMessageId: '<notes@example.invalid>',
      subject: 'Design review',
      from: 'Mira <mira@example.invalid>',
      to: email,
      labels: ['INBOX'],
      date: Date.now(),
      html: '',
      attachments: [],
      text: 'Could you share the follow-ups from our review?'
    }
    repo.commit(id, [{ id: message.threadId, messages: [message] }], [], repo.state(id))
    repo.editWorkflow(id, repo.workflow(id).revision, (state) => {
      state.signatureId = 'signature'
      state.contents.push({
        id: 'signature',
        kind: 'signature',
        title: 'Work',
        html: '<p>Thanks,<br>Alex</p>',
        text: 'Thanks,\nAlex',
        files: [],
        updatedAt: Date.now(),
        from: email,
        newMessage: true,
        reply: true,
        forward: false
      })
    })
  } finally {
    repo.close()
  }
}

// Disposable cache and a clipboard event local to the editor. Never use the system clipboard.
test('paste Sayzen follow-ups into a message and a reply, then undo', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-paste-'))
  const folder = process.env.VOLPLANE_PASTE_CAPTURES
  try {
    await seed(directory)
    const app = await launch(directory)
    try {
      const page = await app.firstWindow()
      await (await app.browserWindow(page)).evaluate((win) => win.setSize(1180, 860))
      const key = process.platform === 'darwin' ? 'Meta' : 'Control'
      if (process.platform === 'darwin') {
        // Inspect the live Electron menu. Invoking the native role would read
        // the real clipboard, so simulate only its event in the editor below.
        const shortcut = await app.evaluate(({ Menu }) => {
          const edit = Menu.getApplicationMenu()!.items.find((item) => item.label === 'Edit')
          const item = edit?.submenu?.items.find((item) => item.accelerator === 'CmdOrCtrl+Shift+V')
          return (
            item && { role: item.role?.toLowerCase(), enabled: item.enabled, visible: item.visible }
          )
        })
        expect(shortcut).toEqual({ role: 'pasteandmatchstyle', enabled: true, visible: false })
      }
      const body = page.locator('.compose-editor')
      const capture = async (name: string) => {
        if (folder)
          await page.screenshot({ path: join(folder, name + '.png'), animations: 'disabled' })
      }
      const paste = (text: string) =>
        body.evaluate((editor, value) => {
          const clipboardData = new DataTransfer()
          clipboardData.setData('text/plain', value)
          editor.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
          )
          return clipboardData.getData('text/plain')
        }, text)
      await page.getByText('Design review', { exact: true }).first().click()
      for (const mode of ['reply', 'compose']) {
        await page.keyboard.press(mode === 'reply' ? 'r' : 'c')
        await expect(body).toContainText('Thanks,')
        if (mode === 'compose') {
          await page.getByLabel('Subject', { exact: true }).fill('Design review follow-ups')
          await page.keyboard.press('Tab')
        }
        await expect(body).toBeFocused()
        await page.keyboard.type('Here are the next steps.')
        await page.keyboard.press('Enter')
        await page.keyboard.type('Replace this')
        await page.keyboard.press(key === 'Meta' ? 'Meta+Shift+ArrowLeft' : 'Shift+Home')
        await expect
          .poll(() => page.evaluate(() => window.getSelection()?.toString()))
          .toBe('Replace this')
        const drafts = () => page.evaluate(() => window.volplane.drafts({ accountId: 'studio' }))
        const current = async () =>
          (await drafts()).find((d) => d.mode === (mode === 'compose' ? 'new' : 'reply'))
        await expect.poll(async () => (await current())?.fields.text).toContain('Replace this')
        const original = (await current())!
        const before = await body.innerHTML()
        await capture(mode + '-before')
        const payload = await paste(sample)
        await expect(body.locator('ul > li')).toHaveText(labels)
        expect(await body.textContent()).not.toMatch(/Sayzen|Replace this|\[ \]/)
        await expect(body).toBeFocused()
        expect(
          await body
            .locator('li')
            .last()
            .evaluate((item) => item.contains(window.getSelection()?.anchorNode ?? null))
        ).toBe(true)
        await expect.poll(async () => (await current())?.fields.html).toContain('<ul>')
        const saved = (await current())!
        expect(saved.fields).toEqual({
          ...original.fields,
          html: expect.any(String),
          text: expect.any(String)
        })
        expect(saved.fields.html).toContain('Thanks,')
        if (mode === 'reply') expect(saved.fields.html).toContain('Could you share')
        expect(saved.fields.text).not.toContain('Sayzen')
        await expect(page.locator('.compose-status')).toContainText('Saved on')
        await capture(mode + '-after')
        if (folder) await writeFile(join(folder, 'sample.txt'), payload)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        await expect.poll(async () => (await current())?.fields.html).toBe(original.fields.html)
        await page.keyboard.down(key)
        await page.keyboard.down('Shift')
        await paste(sample)
        await page.keyboard.up('Shift')
        await page.keyboard.up(key)
        const literal = (await body.locator(':scope > p').allTextContents()).slice(1, 5)
        expect(literal).toEqual(sample.split('\n'))
        await expect(body.locator('ul')).toHaveCount(0)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        // Collapse the restored selection right before the signature. A block
        // paste here actually starts beyond the paragraph's closing boundary.
        await page.keyboard.press('ArrowRight')
        expect(await page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(true)
        await paste(sample)
        await page.keyboard.type(' today')
        await expect(body.locator('li').last()).toHaveText(labels[2] + ' today')
        await expect.poll(async () => (await current())?.fields.html).toContain('v2 today</p></li>')
        await page.keyboard.press(key + '+z')
        await expect(body.locator('ul > li')).toHaveText(labels)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        if (mode === 'compose') {
          // Dropping the same plain text is still an ordinary drop.
          await body.evaluate((editor, value) => {
            const dataTransfer = new DataTransfer()
            dataTransfer.setData('text/plain', value)
            const { x, y } = editor.querySelector('p')!.getBoundingClientRect()
            editor.dispatchEvent(
              new DragEvent('drop', {
                dataTransfer,
                clientX: x + 2,
                clientY: y + 2,
                bubbles: true,
                cancelable: true
              })
            )
          }, sample)
          await expect(body).toContainText('Follow-ups from Sayzen')
          await expect(body.locator('ul')).toHaveCount(0)
        }
        const sends = await page.evaluate(() => window.volplane.sends({ accountId: 'studio' }))
        expect(sends).toEqual([])
        await page.keyboard.press('Escape')
        await expect(body).toHaveCount(0)
      }
    } finally {
      await app.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
