// Step receipts for the personal plan. Usage (from the repository root):
//   node --experimental-strip-types docs/implementation/tools/receipt.ts status
//   node --experimental-strip-types docs/implementation/tools/receipt.ts seal <step>
//   node --experimental-strip-types docs/implementation/tools/receipt.ts check <step>
//   node --experimental-strip-types docs/implementation/tools/receipt.ts fingerprint
// `seal` reads step_XX/receipt.draft.json, hashes every referenced evidence file and writes an
// immutable step_XX/receipt.json. `check` re-validates a sealed receipt against the manifest.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, lstatSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'

type Manifest = {
  steps: { number: number; final_acceptance?: unknown; criteria: { id: string; kinds: string[] }[] }[]
  features: { id: string; step: number }[]
}
type Row = { id: string; status: 'passed'; evidence: string[]; notes: string }
type Draft = {
  step: number
  source: { head: string; fingerprint: string; build?: string }
  criteria: Row[]
  features: Row[]
  implementer: string
  reviewer: { id: string; verdict: 'pass'; report: string }
  findings: { severity: 'P0' | 'P1' | 'P2' | 'P3'; summary: string; resolved: boolean }[]
  cleanup: string
}
type Receipt = Draft & { sealed_at: string; hashes: Record<string, string> }

const root = resolve(
  process.env.VOLPLANE_IMPLEMENTATION_EVIDENCE ??
    join(homedir(), 'Library/Application Support/Glide-Personal-Implementation')
)
const manifest = JSON.parse(
  readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')
) as Manifest
const stepDir = (step: number) => join(root, `step_${String(step).padStart(2, '0')}`)
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

function expected(step: number) {
  const entry = manifest.steps.find((value) => value.number === step)
  if (!entry) throw new Error(`Unknown step ${step}.`)
  const features =
    entry.final_acceptance
      ? manifest.features.map((feature) => feature.id)
      : manifest.features.filter((feature) => feature.step === step).map((feature) => feature.id)
  return { criteria: entry.criteria.map((criterion) => criterion.id), features }
}

function evidencePath(step: number, name: string) {
  const path = resolve(stepDir(step), name)
  const inside = relative(stepDir(step), path)
  if (isAbsolute(name) || inside.startsWith('..')) throw new Error(`${name}: outside step folder.`)
  const info = lstatSync(path)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${name}: not a regular file.`)
  if ((info.mode & 0o077) !== 0) throw new Error(`${name}: must be owner-only.`)
  return path
}

function validate(value: Draft) {
  const problems: string[] = []
  const want = expected(value.step)
  const ids = (rows: Row[]) => rows.map((row) => row.id).sort().join(',')
  if (ids(value.criteria) !== [...want.criteria].sort().join(','))
    problems.push(`criteria must be exactly ${want.criteria.join(', ')}`)
  if (ids(value.features) !== [...want.features].sort().join(','))
    problems.push(`features must be exactly ${want.features.join(', ') || '(none)'}`)
  for (const row of [...value.criteria, ...value.features]) {
    if (row.status !== 'passed') problems.push(`${row.id}: status ${row.status}`)
    if (!row.evidence?.length) problems.push(`${row.id}: no evidence`)
    if (!row.notes?.trim()) problems.push(`${row.id}: no observed-result notes`)
  }
  if (!value.implementer || !value.reviewer?.id || value.implementer === value.reviewer.id)
    problems.push('implementer and reviewer must be distinct')
  if (value.reviewer?.verdict !== 'pass') problems.push('reviewer verdict is not pass')
  for (const finding of value.findings ?? [])
    if (finding.severity !== 'P3' && !finding.resolved)
      problems.push(`unresolved ${finding.severity}: ${finding.summary}`)
  if (!value.cleanup?.trim()) problems.push('cleanup not recorded')
  if (!/^[0-9a-f]{40}$/.test(value.source?.head ?? '') || !value.source?.fingerprint)
    problems.push('source head/fingerprint missing')
  return problems
}

function files(value: Draft) {
  return [
    ...new Set([
      ...value.criteria.flatMap((row) => row.evidence),
      ...value.features.flatMap((row) => row.evidence),
      value.reviewer.report
    ])
  ]
}

// The build inputs a receipt claims: every file under src/ plus the package manifest and lockfile.
function fingerprint() {
  const repo = resolve(new URL('../../..', import.meta.url).pathname)
  const walk = (dir: string): string[] =>
    readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
    )
  const hash = createHash('sha256')
  for (const name of [...walk('src'), 'package.json', 'package-lock.json'].sort())
    hash.update(`${name}\0`).update(readFileSync(join(repo, name))).update('\0')
  return hash.digest('hex')
}

const [command, argument] = process.argv.slice(2)
if (command === 'fingerprint') console.log(fingerprint())
else if (command === 'status') {
  for (const step of manifest.steps) {
    const path = join(stepDir(step.number), 'receipt.json')
    if (!existsSync(path)) {
      console.log(`${step.number}\tpending`)
      continue
    }
    const receipt = JSON.parse(readFileSync(path, 'utf8'))
    const kind = 'hashes' in receipt ? 'accepted' : 'accepted (legacy gate)'
    console.log(`${step.number}\t${kind}\t${receipt.sealed_at ?? receipt.accepted_at}`)
  }
} else if (command === 'seal' || command === 'check') {
  const step = Number(argument)
  const target = join(stepDir(step), 'receipt.json')
  if (command === 'seal' && existsSync(target)) throw new Error(`${target} already exists.`)
  const value = JSON.parse(
    readFileSync(join(stepDir(step), command === 'seal' ? 'receipt.draft.json' : 'receipt.json'), 'utf8')
  ) as Receipt
  if (value.step !== step) throw new Error('Receipt step does not match.')
  const problems = validate(value)
  const hashes: Record<string, string> = {}
  for (const name of files(value)) {
    try {
      hashes[name] = sha256(evidencePath(step, name))
      if (command === 'check' && value.hashes?.[name] !== hashes[name])
        problems.push(`${name}: hash changed`)
    } catch (error) {
      problems.push((error as Error).message)
    }
  }
  if (problems.length) {
    console.error(problems.map((problem) => `- ${problem}`).join('\n'))
    process.exit(1)
  }
  if (command === 'seal') {
    const sealed: Receipt = { ...value, sealed_at: new Date().toISOString(), hashes }
    writeFileSync(target, JSON.stringify(sealed, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    console.log(`Sealed ${target}`)
  } else console.log(`Step ${step} receipt valid (${Object.keys(hashes).length} evidence files).`)
} else {
  console.error('Usage: receipt.ts status | fingerprint | seal <step> | check <step>')
  process.exit(2)
}
