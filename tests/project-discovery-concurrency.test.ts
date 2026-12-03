// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listProjects } from '../src/main/agents/projects'

const reads = vi.hoisted(() => ({ held: false, paths: [] as string[], releases: [] as (() => void)[] }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: async (path: string, flags: string | number) => {
    if (reads.held && (path.endsWith('.claude.json') || path.endsWith(join('.codex', 'config.toml')))) {
      reads.paths.push(path)
      await new Promise<void>((resolve) => reads.releases.push(resolve))
    }
    return actual.open(path, flags)
  } }
})
afterEach(() => { reads.held = false; reads.paths = []; reads.releases.splice(0).forEach((release) => release()) })

it('discovers Claude and Codex projects together and keeps their merged agent order', async () => {
  const home = await mkdtemp(join(tmpdir(), 'volplane-discovery-'))
  const project = join(home, 'Project')
  await mkdir(project)
  await mkdir(join(home, '.codex'))
  await writeFile(join(home, '.claude.json'), JSON.stringify({ projects: { [project]: {} } }))
  await writeFile(join(home, '.codex', 'config.toml'), `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`)
  reads.held = true
  const task = listProjects(home)
  try {
    await vi.waitFor(() => expect(reads.paths).toHaveLength(2), { timeout: 200, interval: 5 })
  } finally {
    reads.held = false
    reads.releases.splice(0).reverse().forEach((release) => release())
    await task
    await rm(home, { recursive: true, force: true })
  }
  expect(await task).toEqual([{ path: project, name: 'Project', agents: ['claude', 'codex'] }])
})
