import { test, expect } from '@playwright/test'
import { FilePacer, chunkSize as chunk } from '../../src/files/filePacer'

const KiB = 1024
const MiB = KiB * KiB
const windowSize = 64 * chunk
const idle = { active: false, congested: false, ping: 25 }
const call = { ...idle, active: true }

test('a healthy direct upload accelerates, yields to a call and cautiously reclaims spare bandwidth', () => {
  const p = new FilePacer(windowSize)
  let rate = p.rate(0, 0, 0, idle, false)
  expect(rate).toBe(MiB)
  let written = 0
  for (let second = 1; second <= 10; second++) {
    written += rate
    rate = p.rate(second * 1000, written, 5 * chunk, idle, false)
  }
  expect(rate).toBe(32 * MiB)
  rate = p.rate(10001, written, chunk, call, false)
  expect(rate).toBe(512 * KiB)
  for (let second = 1; second <= 20; second++) {
    written += rate
    const next = p.rate(10001 + second * 1000, written, 5 * chunk, call, false)
    expect(next).toBeLessThanOrEqual(rate * 1.25)
    rate = next
  }
  expect(rate).toBe(8 * MiB)
  expect(p.rate(30002, written, chunk, idle, false)).toBe(rate)
})

for (const pressure of [
  { ...call, congested: true },
  { ...call, ping: 95 },
]) {
  test(`a call gets immediate protection and a recovery cooldown on ${pressure.congested ? 'queue pressure' : 'RTT inflation'}`, () => {
    const p = new FilePacer(windowSize)
    p.rate(-100, 0, 0, idle, false)
    p.rate(0, 0, 0, call, false)
    expect(p.rate(1000, MiB / 2, chunk, call, false)).toBeGreaterThan(MiB / 2)
    expect(p.rate(1001, MiB / 2, chunk, pressure, false)).toBe(MiB / 2)
    expect(p.rate(1002, MiB / 2, chunk, call, false)).toBe(MiB / 2)
    expect(p.rate(2002, MiB, chunk, call, false)).toBe(MiB / 2)
    expect(p.rate(3002, MiB * 1.5, chunk, call, false)).toBeGreaterThan(MiB / 2)
  })
}

test('TURN retains its cost cap even with perfect acknowledgements and backs off for realtime traffic', () => {
  const p = new FilePacer(windowSize)
  p.rate(0, 0, 0, idle, false)
  expect(p.rate(1000, MiB, chunk, idle, true)).toBe(128 * KiB)
  expect(p.rate(2000, MiB + 8 * chunk, chunk, idle, true)).toBe(128 * KiB)
  for (let second = 2; second <= 12; second++) {
    // Slow server channels may only acknowledge once per second.
    expect(p.rate(second * 1000, MiB + second * 4 * chunk, chunk, call, true)).toBe(64 * KiB)
  }
  expect(p.rate(12001, MiB + 48 * chunk, chunk, call, false)).toBe(64 * KiB)
})

test('the acknowledgement window scales with delay and delivery but remains bounded', () => {
  const p = new FilePacer(windowSize)
  const initial = p.window(idle)
  expect(initial).toBeGreaterThanOrEqual(8 * chunk)
  expect(p.window(call)).toBeLessThan(initial)
  expect(p.window({ ...idle, ping: 100 })).toBeGreaterThan(initial)
  let rate = p.rate(0, 0, 0, idle, false)
  let written = 0
  for (let second = 1; second <= 10; second++) {
    written += rate
    rate = p.rate(second * 1000, written, chunk, idle, false)
  }
  expect(p.window(idle)).toBeGreaterThan(initial)
  expect(p.window({ ...idle, ping: 500 })).toBeLessThanOrEqual(windowSize)
  expect(new FilePacer(8 * chunk).window(idle)).toBe(8 * chunk)
})

test('a delayed receiver limits direct traffic and a pause carries no speed credit', () => {
  const p = new FilePacer(windowSize)
  expect(p.rate(0, 0, 0, idle, false)).toBe(MiB)
  expect(p.rate(1000, 0, chunk, idle, false)).toBeLessThan(MiB)
  p.blocked(1020, false)
  const slow = p.rate(1021, 0, chunk, idle, false)
  expect(slow).toBeLessThan(0.8 * MiB)
  for (let t = 1040; t < 1300; t += 20) p.blocked(t, false)
  expect(p.rate(1300, 0, 0, idle, false)).toBe(slow)
  for (let second = 2; second <= 9; second++) {
    p.rate(second * 1000, second * 8 * MiB, 0, idle, false)
  }
  expect(p.rate(9001, 72 * MiB, 0, idle, false)).toBeGreaterThan(MiB)
  p.blocked(9002, true)
  expect(p.rate(27000, 72 * MiB, 0, idle, false)).toBe(MiB)
  expect(p.rate(35000, 80 * MiB, 0, idle, false)).toBe(MiB)
})

test('a sustained change of route eventually replaces the old RTT baseline', () => {
  const p = new FilePacer(windowSize)
  const longer = { ...call, ping: 95 }
  p.rate(0, 0, 0, call, false)
  let written = 0
  let rate = MiB / 2
  for (let second = 1; second <= 45; second++) {
    written += rate
    rate = p.rate(second * 1000, written, chunk, longer, false)
    if (second <= 20) expect(rate).toBeLessThanOrEqual(MiB / 2)
  }
  expect(rate).toBeGreaterThan(MiB / 2)
})

test('a slow uplink starts cautiously and yields on delayed write ACKs before the next ICE sample', () => {
  const p = new FilePacer(windowSize)
  const initial = p.rate(0, 0, 2 * chunk, call, false)
  expect(initial).toBe(128 * KiB)
  p.acknowledged(85, 2 * chunk)
  expect(p.window(call)).toBeGreaterThanOrEqual(2 * chunk)
  p.rate(250, 2 * chunk, 2 * chunk, call, false)
  p.acknowledged(385, 4 * chunk)
  const reduced = p.rate(390, 4 * chunk, chunk, call, false)
  expect(reduced).toBeLessThan(initial)
  p.rate(500, 4 * chunk, 2 * chunk, call, false)
  p.blocked(550, true)
  p.acknowledged(6000, 6 * chunk)
  expect(p.rate(6010, 6 * chunk, chunk, call, false)).toBe(reduced)
})
