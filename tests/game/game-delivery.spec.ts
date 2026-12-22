import { test, expect } from '@playwright/test'
import { GameDelivery, gameHeader } from '../../src/game/gameDelivery'

test('game sequence is shared by routes; challenge, ack and replay never reach the adapter', () => {
  let now = 1000
  const counts: string[] = [],
    sent: Uint8Array[] = [],
    received: number[] = []
  const delivery = () =>
    new GameDelivery(
      (_, event) => counts.push(event),
      (_, data) => received.push(data.length),
      () => now,
    )
  const a = delivery(),
    b = delivery(),
    direct = {},
    turn = {}
  const echo = (bytes: Uint8Array) => sent.push(bytes)
  const packet = new Uint8Array(1500).fill(23)
  a.send('b', turn, packet, echo)
  a.send('b', direct, packet, echo)
  const [first, second] = sent.splice(0)
  expect(first.length).toBe(gameHeader + 1500)
  b.receive('a', direct, second, echo, false)
  b.receive('a', direct, second, echo)
  b.receive('a', turn, first, echo)
  b.receive('a', turn, second, echo)
  const [ack] = sent.splice(0)
  a.receive('b', turn, ack, echo)
  a.receive('b', direct, ack, echo)
  a.receive('b', direct, ack, echo)
  expect(counts.filter((c) => c === 'ackReceived')).toHaveLength(1)
  expect(counts).toContain('duplicate')
  expect(counts).toContain('unauthorized')
  const toA = (p: Uint8Array) => a.receive('b', direct, p, toB, false)
  const toB = (p: Uint8Array) => b.receive('a', direct, p, toA, false)
  expect(a.validate('b', direct, toB)).toBe(false)
  expect(b.validate('a', direct, toA)).toBe(true)
  expect(a.validate('b', direct, toB)).toBe(true)
  now += 2000
  expect(a.validate('b', direct, echo)).toBe(false)
  b.receive('a', direct, new Uint8Array(1500), echo)
  a.send('b', direct, new Uint8Array(1501), echo)
  expect(counts).toContain('invalid')
  expect(counts).toContain('length')
  expect(received).toEqual([1500, 1500])
})
