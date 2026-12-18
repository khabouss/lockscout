// Looks up what the lockfile alone can't tell: when a version was published,
// by whom, whether it carries provenance, and whether the package is new.
// One request per changed package, using the registry's full metadata.

import type { Installed, PackageChange } from './lockfile.js'
import { bumpOf, compareVersions, type Bump } from './lockfile.js'

export type Severity = 'warn' | 'info'

export interface Flag {
  code:
    | 'install-script'
    | 'young-version'
    | 'new-package'
    | 'provenance-lost'
    | 'publisher-changed'
    | 'deprecated'
    | 'non-registry-source'
    | 'not-found'
    | 'major'
    | 'downgrade'
  severity: Severity
  message: string
}

export interface Finding {
  change: PackageChange
  /** The version compared against, for changed packages: the highest one before. */
  previous?: string
  /** The newest installed version after the change (for added/changed). */
  current?: string
  bump?: Bump
  flags: Flag[]
}

export interface CheckOptions {
  /** Versions newer than this many days get flagged. Default 3. */
  minAgeDays?: number
  /** Packages first published less than this many days ago get flagged. Default 30. */
  newPackageDays?: number
  registry?: string
  /** Skip the registry and use only what the lockfile says. */
  offline?: boolean
  fetch?: typeof fetch
  now?: number
  concurrency?: number
}

interface VersionMeta {
  _npmUser?: { name?: string; trustedPublisher?: unknown }
  dist?: { attestations?: unknown }
  scripts?: Record<string, string>
  gypfile?: boolean
  deprecated?: string
}

interface Packument {
  time?: Record<string, string>
  versions?: Record<string, VersionMeta>
}

const DAY = 86_400_000
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall']

function ago(ms: number): string {
  const hours = ms / 3_600_000
  if (hours < 1) return 'less than an hour ago'
  if (hours < 48) return `${Math.round(hours)} h ago`
  return `${Math.round(hours / 24)} days ago`
}

// What would run at install, as `postinstall: node install.js`.
function runsAtInstall(meta: VersionMeta | undefined): string[] {
  if (!meta) return []
  const scripts = INSTALL_SCRIPTS.filter((s) => meta.scripts?.[s]).map((s) => {
    const command = meta.scripts![s]
    return `${s}: ${command.length > 60 ? `${command.slice(0, 60)}…` : command}`
  })
  if (meta.gypfile && !meta.scripts?.install) scripts.push('install: node-gyp rebuild')
  return scripts
}

function publisher(meta: VersionMeta | undefined): string | undefined {
  if (!meta?._npmUser) return undefined
  return meta._npmUser.trustedPublisher ? 'trusted publishing (CI)' : meta._npmUser.name
}

function fromRegistry(resolved: string | undefined, registry: string): boolean {
  // Workspaces and bundled deps have no `resolved`; that's fine.
  if (!resolved) return true
  try {
    const url = new URL(resolved)
    return url.host === new URL(registry).host || url.host === 'registry.npmjs.org' || url.host === 'registry.yarnpkg.com'
  } catch {
    return false
  }
}

async function getPackument(name: string, registry: string, fetchImpl: typeof fetch): Promise<Packument | null> {
  const url = `${registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}`
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return (await res.json()) as Packument
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i])
      }
    }),
  )
  return out
}

function newest(list: Installed[]): Installed | undefined {
  return list[list.length - 1]
}

export async function checkChanges(changes: PackageChange[], options: CheckOptions = {}): Promise<Finding[]> {
  const { minAgeDays = 3, newPackageDays = 30, offline = false, concurrency = 8 } = options
  const registry = options.registry ?? 'https://registry.npmjs.org'
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? Date.now()

  return pool(changes, concurrency, async (change) => {
    const before = newest(change.from)
    const after = newest(change.to)
    const finding: Finding = { change, previous: before?.version, current: after?.version, flags: [] }
    if (change.kind === 'removed' || !after) return finding

    // Every version that is new in this change, not just the newest one.
    const known = new Set(change.from.map((i) => i.version))
    const fresh = change.to.filter((i) => !known.has(i.version))

    if (change.kind === 'changed' && before) {
      finding.bump = bumpOf(before.version, after.version)
      if (finding.bump === 'major') finding.flags.push({ code: 'major', severity: 'info', message: 'major version' })
      if (finding.bump === 'downgrade') finding.flags.push({ code: 'downgrade', severity: 'info', message: 'downgraded' })
    }

    for (const i of fresh) {
      if (!fromRegistry(i.resolved, registry)) {
        finding.flags.push({ code: 'non-registry-source', severity: 'warn', message: `${i.version} comes from ${i.resolved}, not the registry` })
      }
    }

    // What the lockfile knows, which is all we have offline.
    const hadScript = change.from.some((i) => i.hasInstallScript)
    const scripted = fresh.filter((i) => i.hasInstallScript)

    let packument: Packument | null | undefined
    if (!offline) {
      try {
        packument = await getPackument(change.name, registry, fetchImpl)
      } catch (err) {
        finding.flags.push({ code: 'not-found', severity: 'warn', message: `couldn't check the registry: ${(err as Error).message}` })
      }
      if (packument === null) finding.flags.push({ code: 'not-found', severity: 'warn', message: 'not on the registry (unpublished, private, or a typo?)' })
    }

    if (!packument) {
      if (scripted.length && !hadScript) {
        finding.flags.push({ code: 'install-script', severity: 'warn', message: `runs a script at install (${scripted.map((i) => i.version).join(', ')})` })
      }
      return finding
    }

    const versions = packument.versions ?? {}
    const prevMeta = before ? versions[before.version] : undefined

    // Install scripts: new ones only. A package that always had one (esbuild) isn't news.
    const prevScripts = change.kind === 'changed' ? runsAtInstall(prevMeta) : []
    const prevHadScript = hadScript || prevScripts.length > 0
    for (const i of fresh) {
      const scripts = runsAtInstall(versions[i.version])
      if ((scripts.length || i.hasInstallScript) && !prevHadScript) {
        const what = scripts.length ? scripts.map((x) => `"${x}"`).join(', ') : 'a script'
        finding.flags.push({
          code: 'install-script',
          severity: 'warn',
          message: change.kind === 'added' ? `runs ${what} at install` : `${i.version} adds an install script, ${what} (${before?.version} had none)`,
        })
        break
      }
    }

    for (const i of fresh) {
      const published = packument.time?.[i.version]
      if (published && now - Date.parse(published) < minAgeDays * DAY) {
        finding.flags.push({ code: 'young-version', severity: 'warn', message: `${i.version} published ${ago(now - Date.parse(published))}` })
      }
      const meta = versions[i.version]
      if (meta?.deprecated) finding.flags.push({ code: 'deprecated', severity: 'warn', message: `${i.version} is deprecated: ${meta.deprecated}` })
    }

    const created = packument.time?.created
    if (change.kind === 'added' && created && now - Date.parse(created) < newPackageDays * DAY) {
      finding.flags.push({ code: 'new-package', severity: 'warn', message: `package first published ${ago(now - Date.parse(created))}` })
    }

    if (change.kind === 'changed' && before && prevMeta && compareVersions(after.version, before.version) > 0) {
      const nextMeta = versions[after.version]
      if (prevMeta.dist?.attestations && nextMeta && !nextMeta.dist?.attestations) {
        finding.flags.push({ code: 'provenance-lost', severity: 'warn', message: `${before.version} had provenance, ${after.version} doesn't` })
      }
      const was = publisher(prevMeta)
      const now_ = publisher(nextMeta)
      // Maintainers take turns publishing all the time, and moving to CI is
      // good news. A release that stops coming from CI and comes from a
      // person's account instead is rarer, and how stolen tokens get used.
      if (was && now_ && was !== now_ && now_ !== 'trusted publishing (CI)') {
        const fromCiToPerson = was === 'trusted publishing (CI)'
        finding.flags.push({ code: 'publisher-changed', severity: fromCiToPerson ? 'warn' : 'info', message: `published by ${now_}, ${before.version} by ${was}` })
      }
    }
    return finding
  })
}
