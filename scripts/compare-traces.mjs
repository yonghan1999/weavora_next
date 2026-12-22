// Node 24. Read only local, bounded reports; do not echo any user-controlled strings.
import { readFileSync, statSync } from 'node:fs'
import { events } from '../src/network/connectionTrace.ts'

const valid = (n) => Number.isSafeInteger(n) && n >= 0 && n < 86400000
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : '?')
const columns = [
  'pairs',
  'succeeded',
  'selected',
  'prflx',
  'requestsSent',
  'requestsReceived',
  'responsesSent',
  'responsesReceived',
]
function load(file) {
  if (!file || !statSync(file).isFile() || statSync(file).size > 256 * 1024) throw Error()
  const r = JSON.parse(readFileSync(file, 'utf8'))
  if (
    r?.v !== 1 ||
    !Array.isArray(r.paths) ||
    r.paths.length > 128 ||
    !Array.isArray(r.events) ||
    r.events.length > 512 ||
    (r.checks !== undefined && (!Array.isArray(r.checks) || r.checks.length > 64 * 3))
  )
    throw Error()
  const paths = new Map()
  const numbers = new Set()
  for (const p of r.paths) {
    if (
      typeof p?.trace !== 'string' ||
      !/^[a-f0-9]{24}$/.test(p.trace) ||
      !valid(p.path) ||
      numbers.has(p.path) ||
      paths.has(p.trace)
    )
      throw Error()
    paths.set(p.trace, p.path)
    numbers.add(p.path)
  }
  const checks = (r.checks ?? []).filter((c) => valid(c?.ms) && valid(c.path) && [0, 4, 6].includes(c.family))
  return { paths, checks, events: r.events.filter((e) => valid(e?.ms) && events.includes(e.event)) }
}
function sample(report, id, sign) {
  const point = report.events.find((e) => e.path === id && e.event === 'clock.sample')
  if (
    !point ||
    !valid(point.uncertaintyMs) ||
    point.uncertaintyMs > 2501 ||
    !valid(point.offsetPlusMs) ||
    !valid(point.offsetMinusMs)
  )
    return
  return { offset: sign * (point.offsetPlusMs - point.offsetMinusMs), uncertainty: point.uncertaintyMs }
}
try {
  const a = load(process.argv[2]),
    b = load(process.argv[3])
  const matches = [...a.paths]
    .filter(([token]) => b.paths.has(token))
    .map(([token, id]) => [id, b.paths.get(token)])
  if (!matches.length) throw Error()
  const best = matches
    .flatMap(([x, y]) => [sample(a, x, 1), sample(b, y, -1)])
    .filter(Boolean)
    .sort((x, y) => x.uncertainty - y.uncertainty)[0]
  const rows = []
  for (const [side, report] of [a, b].entries())
    for (const event of report.events) {
      const path = matches.findIndex((pair) => pair[side] === event.path)
      if (event.path !== undefined && path < 0) continue
      const ms = event.ms - (side && best ? best.offset : 0)
      const addresses =
        valid(event.v4) || valid(event.v6) ? ` v4=${count(event.v4)} v6=${count(event.v6)}` : ''
      rows.push({ ms, path: path < 0 ? '-' : path + 1, side, event: event.event + addresses })
    }
  console.log(
    best
      ? `B - A: ${best.offset} ms (+/- ${best.uncertainty} ms)`
      : 'Unsynchronized: local times only. Do not infer event order across endpoints.',
  )
  console.log('ms\tpath\tA\tB')
  for (const row of rows.sort((a, b) => a.ms - b.ms))
    console.log([row.ms, row.path, row.side ? '' : row.event, row.side ? row.event : ''].join('\t'))
  // Keep missing counters distinct from zero. A matching trace, not a
  // locally assigned path number, joins the two sides of each ICE attempt.
  if (a.checks.length || b.checks.length) {
    console.log(['path', 'side', 'ms', 'family', ...columns].join('\t'))
    for (const [index, pair] of matches.entries())
      for (const [side, report] of [a, b].entries())
        for (const c of report.checks) {
          if (c.path !== pair[side]) continue
          const ms = c.ms - (side && best ? best.offset : 0)
          console.log(
            [index + 1, side ? 'B' : 'A', ms, c.family || '?', ...columns.map((k) => count(c[k]))].join('\t'),
          )
        }
  }
} catch {
  console.error('Expected two bounded v1 reports with at least one common path.')
  process.exitCode = 1
}
