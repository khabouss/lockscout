// Reads package-lock.json (lockfileVersion 2 and 3) and works out which
// packages an update added, removed, or moved to another version.

export interface Installed {
  name: string
  version: string
  /** Where npm fetches it from. Missing for links and bundled deps. */
  resolved?: string
  /** npm sets this when the package runs preinstall/install/postinstall (or builds with node-gyp). */
  hasInstallScript: boolean
  dev: boolean
}

export interface Lockfile {
  /** name -> every installed copy, one per distinct version. */
  packages: Map<string, Installed[]>
}

export type ChangeKind = 'added' | 'removed' | 'changed'

export interface PackageChange {
  name: string
  kind: ChangeKind
  /** Versions before and after, sorted. Empty for added/removed respectively. */
  from: Installed[]
  to: Installed[]
}

function nameFromPath(path: string): string {
  const i = path.lastIndexOf('node_modules/')
  return path.slice(i + 'node_modules/'.length)
}

export function parseLockfile(text: string, source = 'package-lock.json'): Lockfile {
  let json: any
  try {
    json = JSON.parse(text)
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${(err as Error).message}`)
  }
  if (!json || typeof json.packages !== 'object') {
    const v = json?.lockfileVersion
    throw new Error(
      v === 1
        ? `${source} uses lockfileVersion 1 (npm 6). Run any npm 7+ install once to upgrade it.`
        : `${source} has no "packages" section; only npm's package-lock.json (v2/v3) is supported`,
    )
  }
  const packages = new Map<string, Installed[]>()
  for (const [path, entry] of Object.entries<any>(json.packages)) {
    // "" is the project itself; links point at workspace folders, not installs.
    if (!path.includes('node_modules/') || entry.link || typeof entry.version !== 'string') continue
    const name = entry.name ?? nameFromPath(path)
    const copies = packages.get(name) ?? []
    if (!copies.some((c) => c.version === entry.version)) {
      copies.push({ name, version: entry.version, resolved: entry.resolved, hasInstallScript: Boolean(entry.hasInstallScript), dev: Boolean(entry.dev) })
    } else if (!entry.dev) {
      // The same version installed twice counts as production if either copy is.
      copies.find((c) => c.version === entry.version)!.dev = false
    }
    packages.set(name, copies)
  }
  for (const copies of packages.values()) copies.sort((a, b) => compareVersions(a.version, b.version))
  return { packages }
}

// Enough semver ordering for sorting and labeling, not for range matching.
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.split('+')[0].split(/-(.*)/s)
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  return x.pre < y.pre ? -1 : 1
}

export type Bump = 'major' | 'minor' | 'patch' | 'prerelease' | 'downgrade' | 'other'

export function bumpOf(from: string, to: string): Bump {
  const cmp = compareVersions(from, to)
  if (cmp > 0) return 'downgrade'
  if (cmp === 0) return 'other'
  const [a, b] = [from, to].map((v) => v.split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0))
  // Below 1.0, a minor bump is allowed to break things, like a major.
  if (a[0] !== b[0] || (a[0] === 0 && a[1] !== b[1])) return 'major'
  if (a[1] !== b[1]) return 'minor'
  if (a[2] !== b[2]) return 'patch'
  return 'prerelease'
}

export function diffLockfiles(before: Lockfile, after: Lockfile): PackageChange[] {
  const names = new Set([...before.packages.keys(), ...after.packages.keys()])
  const changes: PackageChange[] = []
  for (const name of names) {
    const from = before.packages.get(name) ?? []
    const to = after.packages.get(name) ?? []
    const key = (list: Installed[]) => list.map((i) => i.version).join(',')
    if (key(from) === key(to)) continue
    changes.push({ name, kind: from.length === 0 ? 'added' : to.length === 0 ? 'removed' : 'changed', from, to })
  }
  return changes.sort((a, b) => a.name.localeCompare(b.name))
}
