import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI = resolve('dist/cli.js')
const lockText = (pkgs) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app' }, ...pkgs } }, null, 2)
const run = (cwd, ...args) => spawnSync(process.execPath, [CLI, '--offline', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: join(cwd, 'summary.md') } })

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'lockscout-'))
  const git = (...a) => execFileSync('git', a, { cwd: dir })
  git('init', '-q')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'package-lock.json'), lockText({ 'node_modules/a': { version: '1.0.0' } }))
  git('add', '.')
  git('commit', '-qm', 'base')
  return { dir, git }
}

test('HEAD against the working tree, with job summary', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'package-lock.json'), lockText({ 'node_modules/a': { version: '1.0.1' }, 'node_modules/b': { version: '1.0.0', hasInstallScript: true } }))
  const r = run(dir)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stdout, /HEAD → working tree · 1 changed, 1 added, 0 removed · 1 flagged/)
  assert.match(r.stdout, /⚠ b +added 1\.0\.0 +· runs a script at install/)
  assert.match(readFileSync(join(dir, 'summary.md'), 'utf8'), /\| `b` \|/)
  assert.equal(run(dir, '--fail-on', 'never').status, 0)
})

test('two refs, a ref without the lockfile, and two files', () => {
  const { dir, git } = repo()
  writeFileSync(join(dir, 'package-lock.json'), lockText({ 'node_modules/a': { version: '2.0.0' } }))
  git('commit', '-qam', 'bump')
  assert.match(run(dir, 'HEAD~1', 'HEAD').stdout, /1 changed, 0 added, 0 removed · nothing flagged/)

  const emptyTree = git('hash-object', '-t', 'tree', '/dev/null').toString().trim()
  const empty = git('commit-tree', emptyTree, '-m', 'empty').toString().trim()
  assert.match(run(dir, empty, 'HEAD').stdout, /0 changed, 1 added/)

  writeFileSync(join(dir, 'old.json'), lockText({}))
  const r = run(dir, 'old.json', 'package-lock.json', '--json')
  assert.deepEqual(JSON.parse(r.stdout).map((f) => [f.name, f.kind]), [['a', 'added']])
})

test('errors exit 2 with a message', () => {
  const { dir } = repo()
  const r = run(dir, 'no-such-ref')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /can't read package-lock\.json at "no-such-ref"/)
  assert.equal(run(dir, '--min-age', 'soon').status, 2)
})
