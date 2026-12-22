import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'

test('compare-traces aligns direct checks using the common call and outputs only validated counters', ({}, info) => {
  const files = ['a.json', 'b.json'].map((f) => info.outputPath(f))
  const compare = () =>
    spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/compare-traces.mjs', ...files], {
      encoding: 'utf8',
    })
  const trace = 'abc123'.repeat(4)
  const report = (path: number) => ({
    v: 1,
    paths: [{ path, trace }],
    events: [
      { path, ms: 5, event: 'ice.sent', v4: 2, v6: 0 },
      { path, ms: 7, event: 'untrusted' },
    ],
  })
  writeFileSync(
    files[0],
    JSON.stringify({
      ...report(4),
      checks: [
        { ms: 9, path: 4, family: 4, pairs: 1, requestsSent: 8, responsesReceived: 0, address: 'untrusted' },
        { ms: 9, path: 5, family: 4, pairs: 666 },
      ],
    }),
  )
  writeFileSync(
    files[1],
    JSON.stringify({
      ...report(12),
      checks: [{ ms: 10, path: 12, family: 4, pairs: 1, requestsReceived: 7, responsesSent: 'untrusted' }],
    }),
  )
  const result = compare()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('ice.sent v4=2 v6=0')
  expect(result.stdout).toContain('1\tA\t9\t4\t1\t?\t?\t?\t8\t?\t?\t0')
  expect(result.stdout).toContain('1\tB\t10\t4\t1\t?\t?\t?\t?\t7\t?\t?')
  expect(result.stdout).not.toMatch(/abc123|untrusted|666/)
  writeFileSync(files[1], JSON.stringify(report(12)))
  expect(compare().status).toBe(0)
  writeFileSync(files[1], JSON.stringify({ ...report(12), checks: Array(193).fill({}) }))
  expect(compare().status).toBe(1)
})
