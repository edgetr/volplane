// @vitest-environment node
// Supplemental, synthetic drafts. A draft a service pushes to the windows goes through the probe
// gate (src/main/draft-html.ts) in accounts.ts, each draft's changes in the order they came, however
// long each one's probe takes.
import { expect, it, vi } from 'vitest'
import type { DraftView } from '../src/shared/drafts'

const state = vi.hoisted(() => ({ pushes: [] as ((draft: unknown) => void)[], gates: new Map<number, () => void>() }))
vi.mock('../src/main/service', () => ({
  MailService: class {
    constructor(_repo: unknown, _store: unknown, _auth: unknown, _changed: unknown, draftChanged: (draft: unknown) => void) {
      state.pushes.push(draftChanged)
    }
  }
}))
// Each version's probe waits for the check to let it through; its HTML comes back marked as passed.
vi.mock('../src/main/draft-html', () => ({
  passedDraft: async (draft: DraftView) => {
    await new Promise<void>((resolve) => state.gates.set(draft.version, resolve))
    return { ...draft, fields: { ...draft.fields, html: `passed ${draft.fields.html}` } }
  }
}))
const { Accounts } = await import('../src/main/accounts')

const draft = (id: string, version: number) => ({ id, accountId: 'account', version, fields: { html: `v${version}` } }) as unknown as DraftView

it('hands the windows each draft change passed and in order, whichever probe finishes first', async () => {
  const shown: string[] = []
  const accounts = new Accounts({} as never, '/isolated', {} as never, {} as never, async () => {}, () => {}, (value: DraftView) => void shown.push(`${value.id} ${value.fields.html}`))
  ;(accounts as unknown as { bind(id: string, connection: unknown): unknown }).bind('account', {})
  const push = state.pushes[0]!
  push(draft('a', 1))
  push(draft('a', 2))
  push(draft('b', 3))
  await vi.waitFor(() => expect(state.gates.has(3)).toBe(true))
  // Another draft isn't held behind this one; the second version of `a` waits for the first.
  expect(state.gates.has(2)).toBe(false)
  state.gates.get(3)!()
  await vi.waitFor(() => expect(shown).toEqual(['b passed v3']))
  state.gates.get(1)!()
  await vi.waitFor(() => expect(state.gates.has(2)).toBe(true))
  state.gates.get(2)!()
  await vi.waitFor(() => expect(shown).toEqual(['b passed v3', 'a passed v1', 'a passed v2']))
})
