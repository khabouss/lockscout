import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLockfile, diffLockfiles, bumpOf, compareVersions, checkChanges, formatText, formatMarkdown } from '../dist/index.js'

const NOW = Date.parse('2026-12-18T12:00:00Z')
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString()

function lock(pkgs) {
  const packages = { '': { name: 'app' } }
  for (const [path, entry] of Object.entries(pkgs)) {
    packages[path] = { resolved: `https://registry.npmjs.org/x/-/x-${entry.version}.tgz`, ...entry }
  }
  return parseLockfile(JSON.stringify({ lockfileVersion: 3, packages }))
}

// A tiny fake registry: name -> { created, versions: { v: { time, ...meta } } }
function registry(db) {
  return async (url) => {
    const name = decodeURIComponent(url.split('/').slice(3).join('/'))
    const pkg = db[name]
    if (!pkg) return new Response('{}', { status: 404 })
    const time = { created: pkg.created ?? daysAgo(1000) }
    const versions = {}
    for (const [v, { time: t, ...meta }] of Object.entries(pkg.versions)) {
      time[v] = t ?? daysAgo(100)
      versions[v] = meta
    }
    return Response.json({ time, versions })
  }
}

const ci = { _npmUser: { name: 'GitHub Actions', trustedPublisher: { id: 'github' } }, dist: { attestations: { url: 'x' } } }

async function run(before, after, db, options = {}) {
  return checkChanges(diffLockfiles(lock(before), lock(after)), { fetch: registry(db), now: NOW, ...options })
}
const codes = (finding) => finding.flags.map((f) => f.code).sort()

test('parses names from nested paths and skips the project, links and duplicates', () => {
  const l = parseLockfile(JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'app' },
      'node_modules/a': { version: '1.0.0', dev: true },
      'node_modules/b/node_modules/a': { version: '2.0.0' },
      'node_modules/c/node_modules/a': { version: '2.0.0', dev: true },
      'node_modules/@s/p': { version: '0.1.0', hasInstallScript: true },
      'node_modules/ws': { resolved: 'packages/ws', link: true },
    },
  }))
  assert.deepEqual([...l.packages.keys()].sort(), ['@s/p', 'a'])
  assert.deepEqual(l.packages.get('a').map((i) => [i.version, i.dev]), [['1.0.0', true], ['2.0.0', false]])
  assert.equal(l.packages.get('@s/p')[0].hasInstallScript, true)
})

test('lockfile v1 gets a clear error', () => {
  assert.throws(() => parseLockfile('{"lockfileVersion":1,"dependencies":{}}'), /lockfileVersion 1/)
})

test('diff: added, removed, changed; identical lockfiles give nothing', () => {
  const a = lock({ 'node_modules/x': { version: '1.0.0' }, 'node_modules/gone': { version: '1.0.0' } })
  const b = lock({ 'node_modules/x': { version: '1.1.0' }, 'node_modules/new': { version: '1.0.0' } })
  assert.deepEqual(diffLockfiles(a, b).map((c) => [c.name, c.kind]), [['gone', 'removed'], ['new', 'added'], ['x', 'changed']])
  assert.deepEqual(diffLockfiles(a, a), [])
})

test('versions: ordering and bumps', () => {
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0)
  assert.ok(compareVersions('2.0.0-beta.1', '2.0.0') < 0)
  assert.equal(bumpOf('1.2.3', '2.0.0'), 'major')
  assert.equal(bumpOf('0.25.0', '0.28.2'), 'major')
  assert.equal(bumpOf('1.2.3', '1.3.0'), 'minor')
  assert.equal(bumpOf('1.2.3', '1.2.4'), 'patch')
  assert.equal(bumpOf('1.2.3', '1.2.2'), 'downgrade')
})

test('a routine patch from the same CI publisher is not flagged', async () => {
  const [f] = await run({ 'node_modules/x': { version: '1.0.0' } }, { 'node_modules/x': { version: '1.0.1' } }, { x: { versions: { '1.0.0': ci, '1.0.1': ci } } })
  assert.deepEqual(codes(f), [])
  assert.equal(f.bump, 'patch')
})

test('an upgrade that loses provenance and switches from CI to a person', async () => {
  const [f] = await run(
    { 'node_modules/axios': { version: '1.0.0' } },
    { 'node_modules/axios': { version: '1.0.1' } },
    { axios: { versions: { '1.0.0': ci, '1.0.1': { _npmUser: { name: 'someone' }, time: daysAgo(0.02) } } } },
  )
  assert.deepEqual(codes(f), ['provenance-lost', 'publisher-changed', 'young-version'])
  assert.ok(f.flags.every((fl) => fl.severity === 'warn'))
  assert.match(f.flags.find((fl) => fl.code === 'young-version').message, /1\.0\.1 published less than an hour ago/)
})

test('maintainers taking turns is info, not a warning', async () => {
  const [f] = await run({ 'node_modules/x': { version: '1.0.0' } }, { 'node_modules/x': { version: '1.0.1' } }, {
    x: { versions: { '1.0.0': { _npmUser: { name: 'alice' } }, '1.0.1': { _npmUser: { name: 'bob' } } } },
  })
  assert.deepEqual(f.flags.map((fl) => [fl.code, fl.severity]), [['publisher-changed', 'info']])
})

test('install scripts: flagged when new, not when the package always had one', async () => {
  const db = {
    esbuild: { versions: { '0.1.0': { scripts: { postinstall: 'node install.js' } }, '0.2.0': { scripts: { postinstall: 'node install.js' } } } },
    evil: { versions: { '1.0.0': {}, '1.0.1': { scripts: { preinstall: 'node setup.js', test: 'x' } } } },
    native: { versions: { '2.0.0': { gypfile: true } } },
  }
  const findings = await run(
    { 'node_modules/esbuild': { version: '0.1.0', hasInstallScript: true }, 'node_modules/evil': { version: '1.0.0' } },
    { 'node_modules/esbuild': { version: '0.2.0', hasInstallScript: true }, 'node_modules/evil': { version: '1.0.1', hasInstallScript: true }, 'node_modules/native': { version: '2.0.0', hasInstallScript: true } },
    db,
  )
  const by = Object.fromEntries(findings.map((f) => [f.change.name, f]))
  assert.ok(!codes(by.esbuild).includes('install-script'))
  assert.match(by.evil.flags.find((fl) => fl.code === 'install-script').message, /1\.0\.1 adds an install script, "preinstall: node setup\.js" \(1\.0\.0 had none\)/)
  assert.match(by.native.flags.find((fl) => fl.code === 'install-script').message, /install: node-gyp rebuild/)
})

test('brand-new packages, deprecated versions, missing packages, non-registry sources', async () => {
  const findings = await run(
    {},
    {
      'node_modules/fresh': { version: '1.0.0' },
      'node_modules/old': { version: '1.0.0' },
      'node_modules/ghost': { version: '1.0.0' },
      'node_modules/gitdep': { version: '1.0.0', resolved: 'git+ssh://git@github.com/x/y.git#abc' },
    },
    {
      fresh: { created: daysAgo(2), versions: { '1.0.0': { time: daysAgo(2) } } },
      old: { versions: { '1.0.0': { deprecated: 'use new-thing' } } },
      gitdep: { versions: { '1.0.0': {} } },
    },
  )
  const by = Object.fromEntries(findings.map((f) => [f.change.name, codes(f)]))
  assert.deepEqual(by, { fresh: ['new-package', 'young-version'], ghost: ['not-found'], gitdep: ['non-registry-source'], old: ['deprecated'] })
})

test('a registry error is a warning, not a crash', async () => {
  const findings = await checkChanges(diffLockfiles(lock({}), lock({ 'node_modules/x': { version: '1.0.0' } })), {
    fetch: async () => new Response('down', { status: 503 }),
  })
  assert.match(findings[0].flags[0].message, /couldn't check the registry: .* answered 503/)
})

test('offline uses the lockfile only', async () => {
  let called = false
  const findings = await checkChanges(diffLockfiles(lock({}), lock({ 'node_modules/x': { version: '1.0.0', hasInstallScript: true } })), {
    offline: true,
    fetch: async () => { called = true },
  })
  assert.equal(called, false)
  assert.deepEqual(codes(findings[0]), ['install-script'])
})

test('reports: flagged first, scope groups, markdown table', async () => {
  const before = { 'node_modules/@p/a': { version: '1.0.0' }, 'node_modules/@p/b': { version: '1.0.0' }, 'node_modules/z': { version: '1.0.0' } }
  const after = { 'node_modules/@p/a': { version: '1.1.0' }, 'node_modules/@p/b': { version: '1.1.0' }, 'node_modules/z': { version: '1.0.1' } }
  const db = { '@p/a': { versions: { '1.0.0': {}, '1.1.0': {} } }, '@p/b': { versions: { '1.0.0': {}, '1.1.0': {} } }, z: { versions: { '1.0.0': {}, '1.0.1': { time: daysAgo(1) } } } }
  const findings = await run(before, after, db)
  const text = formatText(findings, { title: 'a → b', all: true })
  assert.match(text, /3 changed, 0 added, 0 removed · 1 flagged/)
  assert.match(text, /⚠ z +1\.0\.0 → 1\.0\.1 +· patch · 1\.0\.1 published 24 h ago\n +@p\/\* \(2\) +1\.0\.0 → 1\.1\.0 +· minor/)
  assert.match(formatText(findings, { title: 'a → b' }), /2 other changes with nothing to flag/)
  assert.match(formatMarkdown(findings, { title: 'a → b' }), /\| `z` \| 1\.0\.0 → 1\.0\.1 \| 1\.0\.1 published 24 h ago \|/)
})
