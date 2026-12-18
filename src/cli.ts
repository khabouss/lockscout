#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { parseLockfile, diffLockfiles, type Lockfile } from './lockfile.js'
import { checkChanges } from './registry.js'
import { formatMarkdown, formatText } from './report.js'

const HELP = `lockscout: what a package-lock.json change actually brings in

Usage
  lockscout [base] [head] [options]

  base, head   A git ref (main, origin/main, HEAD~1) or a lockfile path.
               Default: HEAD against the lockfile on disk, i.e. what you
               are about to commit.

Options
  --lockfile <path>        Lockfile to read from git refs (default: package-lock.json)
  --min-age <days>         Flag versions published more recently (default: 3)
  --new-package-days <n>   Flag added packages younger than this (default: 30)
  --offline                Use only the lockfile, no registry requests
  --registry <url>         Registry to check (default: $npm_config_registry or npmjs)
  --all                    List every change, not just flagged and added ones
  --json                   Print findings as JSON
  --markdown <file>        Also write a Markdown report
  --fail-on <when>         warn (default) | never
  -h, --help               Show this help

Exit code 1 when something is flagged (unless --fail-on never), 2 on errors.
In GitHub Actions the report is also added to the job summary.

Examples
  lockscout                       # before committing an npm update
  lockscout origin/main           # in CI, on a pull request
  lockscout old.json new.json     # two files`

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function load(target: string | undefined, lockfile: string): Promise<{ lock: Lockfile; label: string }> {
  if (target === undefined) return { lock: parseLockfile(await readFile(lockfile, 'utf8'), lockfile), label: 'working tree' }
  if (await isFile(target)) return { lock: parseLockfile(await readFile(target, 'utf8'), target), label: target }
  let text: string
  try {
    text = execFileSync('git', ['show', `${target}:./${lockfile.replace(/^\.\//, '')}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    const stderr = String((err as { stderr?: string }).stderr ?? '')
    // The lockfile didn't exist yet at that ref: everything is "added".
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return { lock: { packages: new Map() }, label: target }
    throw new Error(`can't read ${lockfile} at "${target}": ${stderr.trim() || (err as Error).message}`)
  }
  return { lock: parseLockfile(text, `${target}:${lockfile}`), label: target }
}

async function main(): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        lockfile: { type: 'string', default: 'package-lock.json' },
        'min-age': { type: 'string', default: '3' },
        'new-package-days': { type: 'string', default: '30' },
        offline: { type: 'boolean', default: false },
        registry: { type: 'string' },
        all: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        markdown: { type: 'string' },
        'fail-on': { type: 'string', default: 'warn' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${HELP}`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    console.log(HELP)
    return 0
  }
  if (positionals.length > 2) {
    console.error(`Expected at most two arguments (base, head), got ${positionals.length}.`)
    return 2
  }
  const minAgeDays = Number(values['min-age'])
  const newPackageDays = Number(values['new-package-days'])
  if (!(minAgeDays >= 0) || !(newPackageDays >= 0)) {
    console.error('--min-age and --new-package-days take a number of days.')
    return 2
  }
  if (!['warn', 'never'].includes(values['fail-on']!)) {
    console.error(`--fail-on must be warn or never (got "${values['fail-on']}")`)
    return 2
  }

  const lockfile = values.lockfile!
  const [baseArg = 'HEAD', headArg] = positionals
  const base = await load(baseArg, lockfile)
  const head = await load(headArg, lockfile)
  const changes = diffLockfiles(base.lock, head.lock)
  const findings = await checkChanges(changes, {
    minAgeDays,
    newPackageDays,
    offline: values.offline,
    registry: values.registry ?? process.env.npm_config_registry,
  })

  const title = `${base.label} → ${head.label}`
  if (values.json) {
    console.log(JSON.stringify(findings.map((f) => ({ name: f.change.name, kind: f.change.kind, from: f.change.from.map((i) => i.version), to: f.change.to.map((i) => i.version), bump: f.bump, flags: f.flags })), null, 2))
  } else {
    console.log(formatText(findings, { title, all: values.all }))
    if (values.offline) console.log('\n  Offline: only install scripts and sources were checked, from the lockfile.')
  }
  const markdown = formatMarkdown(findings, { title })
  if (values.markdown) await writeFile(values.markdown, markdown)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)

  const flagged = findings.some((f) => f.flags.some((fl) => fl.severity === 'warn'))
  return flagged && values['fail-on'] === 'warn' ? 1 : 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (err) => {
    console.error(`lockscout: ${(err as Error).message}`)
    process.exitCode = 2
  },
)
