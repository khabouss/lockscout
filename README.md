# lockscout

**See what a dependency update really brings in, before it runs.**

A Dependabot PR says "bump axios from 1.12.0 to 1.22.0". The
`package-lock.json` diff underneath is 400 lines nobody reads, and that's
where supply-chain attacks hide: a new transitive dependency, an install
script that wasn't there before, a version published an hour ago from a
stolen account. lockscout reads that diff for you:

![lockscout run on a real dependency update: one package flagged for its install script, new packages listed, routine updates counted](https://raw.githubusercontent.com/khabouss/lockscout/main/docs/demo.gif)

Here's the same output as text:

```
$ npx lockscout
lockscout HEAD → working tree · 28 changed, 8 added, 4 removed · 1 flagged

  ⚠ bcrypt                      added 6.0.0  · runs "install: node-gyp-build" at install
    @esbuild/openharmony-arm64  added 0.28.2
    agent-base                  added 6.0.2
    debug                       added 4.4.3
    https-proxy-agent           added 5.0.1
    ms                          added 2.1.3
    node-addon-api              added 8.9.2
    node-gyp-build              added 4.8.4

  32 other changes with nothing to flag (--all lists them)
```

That's real output, from upgrading axios, esbuild and React and adding bcrypt
in a test project. It took 1.4 s.

```bash
npx lockscout                  # before you commit an npm update
npx lockscout origin/main      # in CI, on a pull request
```

## What it flags

| Flag | Why it matters |
| --- | --- |
| **New install script** | A version starts running `preinstall`/`install`/`postinstall` (or a node-gyp build), or an added package has one. This is the most common way malicious packages run code. Packages that always had one, like esbuild, aren't flagged. |
| **Very new version** | Published less than 3 days ago (`--min-age`). Malicious releases are often caught and pulled within hours or days, so a short wait avoids many of them. |
| **Brand-new package** | An added dependency first published less than 30 days ago (`--new-package-days`). |
| **Provenance lost** | The previous version had a signed provenance record showing which repo and CI run built it. The new one doesn't. |
| **CI → person** | The previous version came from trusted publishing in CI, but the new one came from someone's personal account. That's how stolen tokens get used. Ordinary maintainers taking turns isn't flagged. |
| **Deprecated** | The new version is deprecated, with the author's message. |
| **Not from the registry** | It resolves to a git URL or a tarball instead of the registry. |
| **Not found** | The package isn't on the registry: unpublished, private, or a typo. |

It also lists every **added** package, since those deserve a look anyway.
The other changes are counted, and `--all` lists them, with major bumps and
whole scopes like `@esbuild/*` collapsed into one line.

## In CI

```yaml
on: pull_request
jobs:
  lockscout:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npx lockscout@0 origin/${{ github.base_ref }}
```

It exits 1 when anything is flagged, so the check fails and someone looks.
The report also goes into the job summary as a table. If you only want the
report, use `--fail-on never`, and `--markdown file.md` writes the table to
a file for a PR comment.

## Is this for you? An honest list

**Good fit:** npm projects with a committed `package-lock.json`, especially
ones that take automated dependency PRs.

**Not a fit, or not yet:**

- **It doesn't read code.** lockscout flags the *signals* that tend to come
  with attacks. It doesn't analyze what a package does. A malicious release
  with no install script, from the usual CI publisher, published a week
  ago, will pass. Tools like Socket inspect package contents and do far
  more. This is a free, zero-dependency first look.
- **It will flag legitimate updates.** A real release published yesterday is
  "very new". That's the point of a cooldown: you wait or you check. If it
  gets noisy, lower `--min-age`.
- **Install-script checks don't cover code that runs when you import a
  package.** npm 12 no longer runs install scripts by default, and newer
  attacks put their payload in the code you import instead.
- **npm lockfiles only** (`package-lock.json` v2/v3, npm 7 and later). No
  pnpm, Yarn or Bun yet.
- **One registry request per changed package.** That's public metadata, no
  token needed. `--offline` skips the requests and checks only install
  scripts and sources, from the lockfile itself. For a private registry,
  `--registry` or `npm_config_registry` points it elsewhere, but private
  registries that need auth aren't supported yet.
- **Version 0.x:** flags and options may change.

## Options

```
lockscout [base] [head]    git refs or lockfile paths (default: HEAD vs. the file on disk)
  --lockfile <path>        lockfile to read from git refs (default: package-lock.json)
  --min-age <days>         flag versions newer than this (default: 3)
  --new-package-days <n>   flag added packages younger than this (default: 30)
  --offline                lockfile only, no registry requests
  --registry <url>         registry to check
  --all                    list every change
  --json                   machine-readable findings
  --markdown <file>        also write a Markdown report
  --fail-on warn|never     exit 1 on flags (default: warn)
```

## From code

```js
import { parseLockfile, diffLockfiles, checkChanges } from 'lockscout'

const changes = diffLockfiles(parseLockfile(before), parseLockfile(after))
for (const f of await checkChanges(changes, { minAgeDays: 7 })) {
  if (f.flags.some((flag) => flag.severity === 'warn')) console.log(f.change.name, f.flags)
}
```

## License

MIT
