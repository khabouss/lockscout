import type { Finding } from './registry.js'

function versions(f: Finding): string {
  const { change } = f
  const list = (l: typeof change.from) => l.map((i) => i.version).join(', ')
  if (change.kind === 'added') return `added ${list(change.to)}`
  if (change.kind === 'removed') return `removed ${list(change.from)}`
  return `${list(change.from)} → ${list(change.to)}`
}

function hasWarning(f: Finding) {
  return f.flags.some((fl) => fl.severity === 'warn')
}

function order(findings: Finding[]) {
  const rank = (f: Finding) => (hasWarning(f) ? 0 : f.change.kind === 'added' ? 1 : f.change.kind === 'changed' ? 2 : 3)
  return [...findings].sort((a, b) => rank(a) - rank(b) || a.change.name.localeCompare(b.change.name))
}

export function summary(findings: Finding[]): string {
  const count = (k: string) => findings.filter((f) => f.change.kind === k).length
  const warned = findings.filter(hasWarning).length
  const parts = [`${count('changed')} changed`, `${count('added')} added`, `${count('removed')} removed`]
  return `${parts.join(', ')} · ${warned === 0 ? 'nothing flagged' : `${warned} flagged`}`
}

/** Terminal report: flagged packages first, each with its reasons. */
export function formatText(findings: Finding[], { title, all = false }: { title: string; all?: boolean }): string {
  const lines = [`lockscout ${title} · ${summary(findings)}`]
  const shown = order(findings).filter((f) => all || hasWarning(f) || f.change.kind === 'added')
  const rows: Array<{ name: string; f: Finding; notes: string[] }> = []
  for (const f of shown) {
    const notes = f.flags.map((fl) => fl.message)
    if (f.change.kind === 'changed' && f.bump && !f.flags.some((fl) => fl.code === 'major' || fl.code === 'downgrade')) notes.unshift(f.bump)
    // Platform packages (@esbuild/linux-x64, @esbuild/darwin-arm64, …) move
    // together: one line for a scope whose unflagged members changed alike.
    const scope = f.change.name.startsWith('@') ? f.change.name.split('/')[0] : null
    const last = rows[rows.length - 1]
    if (scope && last && !hasWarning(f) && last.name.startsWith(`${scope}/`) && versions(last.f) === versions(f) && last.notes.join() === notes.join()) {
      last.name = `${scope}/* (${(Number(/\((\d+)\)$/.exec(last.name)?.[1]) || 1) + 1})`
      continue
    }
    rows.push({ name: f.change.name, f, notes })
  }
  if (rows.length) lines.push('')
  const width = Math.min(Math.max(...rows.map((r) => r.name.length), 4), 40)
  for (const { name, f, notes } of rows) {
    const mark = hasWarning(f) ? '⚠' : ' '
    lines.push(`  ${mark} ${name.padEnd(width)}  ${versions(f)}${notes.length ? `  · ${notes.join(' · ')}` : ''}`)
  }
  const hidden = findings.length - shown.length
  if (hidden > 0) lines.push('', `  ${hidden} other change${hidden === 1 ? '' : 's'} with nothing to flag (--all lists them)`)
  return lines.join('\n')
}

function cell(text: string) {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

/** Markdown for a PR comment or a GitHub job summary. */
export function formatMarkdown(findings: Finding[], { title }: { title: string }): string {
  const flagged = order(findings).filter(hasWarning)
  const lines = [`### lockscout ${cell(title)}`, '', summary(findings), '']
  if (flagged.length) {
    lines.push("| Package | Change | Why it's flagged |", '| --- | --- | --- |')
    for (const f of flagged) {
      const why = f.flags.filter((fl) => fl.severity === 'warn').map((fl) => cell(fl.message)).join('<br>')
      lines.push(`| \`${cell(f.change.name)}\` | ${cell(versions(f))} | ${why} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
