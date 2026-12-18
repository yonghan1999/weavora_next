import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
const ids = JSON.parse(readFileSync(new URL('../tests/turn-cases.json', import.meta.url)))
if (!ids.length || new Set(ids).size !== ids.length) throw Error('Empty or duplicate TURN case IDs')
if (process.argv[2] === '--grep') {
  const titles = ids.map((id) => id.slice(id.indexOf(':') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  console.log(`(?:${titles.join('|')})$`)
} else {
  const report = JSON.parse(readFileSync(process.argv[2]))
  const specs = (suites) => suites.flatMap((s) => [...s.specs, ...specs(s.suites ?? [])])
  const left = new Set(ids)
  for (const s of specs(report.suites)) {
    const id = basename(s.file) + ':' + s.title
    if (
      !left.delete(id) ||
      !s.ok ||
      !s.tests.length ||
      s.tests.some(
        (t) =>
          t.expectedStatus !== 'passed' ||
          t.status !== 'expected' ||
          t.results.length !== 1 ||
          t.results[0].status !== 'passed',
      )
    )
      throw Error('Unexpected, skipped, repeated or failed TURN case: ' + id)
  }
  if (left.size || report.errors.length) throw Error('Incomplete TURN run: ' + [...left].join(', '))
  console.log(`Verified ${ids.length} unique TURN cases`)
}
