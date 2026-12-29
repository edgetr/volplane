import { expect, test } from '@playwright/test'
import type { Editor } from '@tiptap/react'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { launch, openTestCache } from './desktop-profile'
import { copiedTasks, labels } from './sayzen-fixture'

const sample = copiedTasks(...labels)
const single = copiedTasks(labels[0])
const unmarked = (pair: typeof sample) => ({
  ...pair,
  'text/html': pair['text/html'].replace(/ class="sz-open-tasks-v1-\d+"/, '')
})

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
      const placeholder = 'Replace this'
      const selectLine = key === 'Meta' ? 'Meta+Shift+ArrowLeft' : 'Shift+Home'
      // Chromium can move its selection before ProseMirror sees selectionchange.
      // A synthetic paste has no intervening keydown to flush the editor's view.
      const expectRange = async (kind: 'selected' | 'end') => {
        const offsets = [kind === 'selected' ? 0 : placeholder.length, placeholder.length]
        await expect
          .poll(() =>
            body.evaluate((node) => {
              const { view } = (node as HTMLElement & { editor: Editor }).editor
              const line = node.querySelectorAll(':scope > p')[1]!
              const start = view.posAtDOM(line, 0)
              const selection = window.getSelection()
              if (!selection?.rangeCount) return null
              const range = selection.getRangeAt(0)
              const { from, to } = view.state.selection
              return {
                text: line.textContent,
                native: [
                  view.posAtDOM(range.startContainer, range.startOffset) - start,
                  view.posAtDOM(range.endContainer, range.endOffset) - start
                ],
                editor: [from - start, to - start]
              }
            })
          )
          .toEqual({ text: placeholder, native: offsets, editor: offsets })
      }
      const capture = async (name: string) => {
        if (folder)
          await page.screenshot({ path: join(folder, name + '.png'), animations: 'disabled' })
      }
      const paste = (pair: typeof sample, target = body) =>
        target.evaluate((editor, value) => {
          const clipboardData = new DataTransfer()
          for (const [type, data] of Object.entries(value)) clipboardData.setData(type, data)
          const event = new ClipboardEvent('paste', {
            clipboardData,
            bubbles: true,
            cancelable: true
          })
          editor.dispatchEvent(event)
          if (!editor.classList.contains('compose-editor') && event.defaultPrevented)
            throw new Error('Unexpected paste interception outside the editor')
          return {
            txt: clipboardData.getData('text/plain'),
            html: clipboardData.getData('text/html')
          }
        }, pair)
      const savePair = async (name: string, payload: Awaited<ReturnType<typeof paste>>) => {
        if (!folder) return
        for (const [type, value] of Object.entries(payload))
          await writeFile(join(folder, name + '.' + type), value)
      }
      await page.getByText('Design review', { exact: true }).first().click()
      for (const mode of ['reply', 'compose']) {
        await page.keyboard.press(mode === 'reply' ? 'r' : 'c')
        await expect(body).toContainText('Thanks,')
        if (mode === 'compose') {
          // Synthetic events have no default insertion. Header inputs must
          // still get their native paste and leave the body alone.
          const initial = await body.innerHTML()
          for (const name of ['To', 'Subject'])
            await paste(sample, page.getByLabel(name, { exact: true }))
          expect(await body.innerHTML()).toBe(initial)
          await page.getByLabel('Subject', { exact: true }).fill('Design review follow-ups')
          await page.keyboard.press('Tab')
        }
        await expect(body).toBeFocused()
        await page.keyboard.type('Here are the next steps.')
        await page.keyboard.press('Enter')
        await page.keyboard.type(placeholder)
        await page.keyboard.press(selectLine)
        await expectRange('selected')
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
        await savePair('sample', payload)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        await expect.poll(async () => (await current())?.fields.html).toBe(original.fields.html)
        await expectRange('selected')
        await page.keyboard.down(key)
        await page.keyboard.down('Shift')
        await paste(sample)
        await page.keyboard.up('Shift')
        await page.keyboard.up(key)
        const literal = (await body.locator(':scope > p').allTextContents()).slice(1, 4)
        expect(literal).toEqual(labels)
        await expect(body.locator('ul')).toHaveCount(0)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        // Collapse the restored selection right before the signature. A block
        // paste here actually starts beyond the paragraph's closing boundary.
        await expectRange('selected')
        await page.keyboard.press('ArrowRight')
        await expectRange('end')
        await paste(sample)
        await expect(body).toContainText(placeholder)
        await page.keyboard.type(' today')
        await expect(body.locator('li').last()).toHaveText(labels[2] + ' today')
        await expect.poll(async () => (await current())?.fields.html).toContain('v2 today</p></li>')
        await page.keyboard.press(key + '+z')
        await expect(body.locator('ul > li')).toHaveText(labels)
        await page.keyboard.press(key + '+z')
        await expect.poll(() => body.innerHTML()).toBe(before)
        if (mode === 'compose') {
          await expectRange('end')
          await savePair('single', await paste(single))
          await expect(body.locator('ul > li')).toHaveText([labels[0]])
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          await expectRange('end')
          await savePair('baseline-single', await paste(unmarked(single)))
          await expect(body.locator('ul')).toHaveCount(0)
          await expect(body).toContainText(placeholder + labels[0])
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          await expectRange('end')
          await savePair('baseline-sample', await paste(unmarked(sample)))
          await expect(body).toContainText(labels[2])
          // The normal rich paste merges the open first item into the
          // current paragraph and leaves the two remaining bullets.
          await expect(body).toContainText('Replace this' + labels[0])
          await expect(body.locator('ul > li')).toHaveText(labels.slice(1))
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          // The same ordinary paste over a selected paragraph replaces it
          // with all three items. Check this separately from the end caret.
          await expectRange('end')
          await page.keyboard.press(selectLine)
          await expectRange('selected')
          await paste(unmarked(sample))
          await expect(body.locator('ul > li')).toHaveText(labels)
          expect(await body.textContent()).toBe(
            'Here are the next steps.' + labels.join('') + 'Thanks,Alex'
          )
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          await expectRange('selected')
          await page.keyboard.press('ArrowRight')
          await expectRange('end')
          const rich = { 'text/html': '<p><b>Formatted</b></p>', 'text/plain': 'Formatted' }
          await page.keyboard.down(key)
          await page.keyboard.down('Shift')
          await paste(rich)
          await page.keyboard.up('Shift')
          await page.keyboard.up(key)
          await expect(body).toContainText('Formatted')
          await expect(body.locator('strong')).toHaveCount(0)
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          await paste(rich)
          await expect(body.locator('strong')).toHaveText('Formatted')
          await page.keyboard.press(key + '+z')
          await expect.poll(() => body.innerHTML()).toBe(before)
          // Marked HTML in a drop still goes through ordinary rich paste.
          await body.evaluate((editor, value) => {
            const dataTransfer = new DataTransfer()
            for (const [type, data] of Object.entries(value)) dataTransfer.setData(type, data)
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
          }, single)
          await expect(body).toContainText(labels[0])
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
