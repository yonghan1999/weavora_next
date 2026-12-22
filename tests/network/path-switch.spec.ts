import { test, expect } from '@playwright/test'
import { PathSwitch, type SwitchFrame } from '../../src/network/pathSwitch'

function pair(drop: (frame: SwitchFrame, from: number) => boolean = () => false) {
  let now = 0,
    serial = 0
  const activated = [0, 0],
    measured: number[][] = [[], []],
    stopped: string[][] = [[], []]
  const pending: { packet: SwitchFrame; from: number }[] = []
  const endpoints = [0, 1].map(
    (from) =>
      new PathSwitch({
        call: 'next',
        prior: 'old',
        coordinator: !from,
        now: () => now,
        nonce: () => String(++serial).padStart(22, '0'),
        send(packet) {
          if (!drop(packet, from)) pending.push({ packet, from })
        },
        activate(rtt) {
          measured[from].push(rtt)
          activated[from]++
        },
        stop(reason) {
          stopped[from].push(reason)
        },
      }),
  )
  return {
    activated,
    measured,
    stopped,
    endpoints,
    run(ms: number, game = false, ready = true) {
      for (const end = now + ms; now < end; now += 10) {
        for (const endpoint of endpoints) endpoint.tick(game, ready, 20)
        for (const { packet, from } of pending.splice(0)) endpoints[1 - from].receive({ ...packet }, true)
      }
    },
  }
}

test('a missed ready, commit, ack or confirmation retries the same transaction once per endpoint', () => {
  for (const lost of ['challenge', 'echo', 'ready', 'commit', 'ack', 'confirm', 'confirmed', 'drain']) {
    let used = false
    const p = pair(({ action }) => action === lost && !used && (used = true))
    p.run(9000)
    expect(used).toBe(true)
    expect(p.activated, lost).toEqual([1, 1])
    expect(p.measured, lost).toEqual([[10], [10]])
    expect(p.stopped, lost).toEqual([['drain'], ['drain']])
  }
})
test('a partition, a missing game proof or a stale transaction never promotes an unvalidated pair', () => {
  const p = pair()
  p.endpoints[1].receive({ type: 'switch', call: 'other', prior: 'old', action: 'commit' }, true)
  p.endpoints[0].receive({ type: 'switch', call: 'next', prior: 'stale', action: 'ack' }, true)
  p.run(11_000, true, false)
  expect(p.activated).toEqual([0, 0])
  expect(p.measured).toEqual([[], []])
  expect(p.stopped).toEqual([['abort'], ['abort']])
  const q = pair(({ action }) => action === 'ack')
  q.run(11_000)
  expect(q.activated).toEqual([0, 1])
  expect(q.stopped).toEqual([['rollback'], ['rollback']])
  for (const action of ['confirm', 'confirmed']) {
    const lost = pair((packet) => packet.action === action)
    lost.run(11000)
    expect(lost.stopped).toEqual([['rollback'], ['rollback']])
  }
})
