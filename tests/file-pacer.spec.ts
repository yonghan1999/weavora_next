import { test, expect } from '@playwright/test'
import { FilePacer } from '../src/filePacer'

const KiB = 1024
const MiB = KiB * KiB
const chunk = 16 * KiB - 30
const windowSize = 16 * chunk

test('an idle direct upload accelerates only after disk writes, then yields immediately to a call or TURN', () => {
  const pacer = new FilePacer(windowSize)
  let rate = pacer.rate(0, 0, 0, false, false)
  expect(rate).toBe(MiB)
  let ack = 0
  for (let second = 1; second <= 7; second++) {
    ack += rate
    rate = pacer.rate(second * 1000, ack, 5 * chunk, false, false)
  }
  expect(rate).toBe(8 * MiB)
  expect(pacer.rate(7001, ack, chunk, true, false)).toBe(512 * KiB)
  expect(pacer.rate(7002, ack, chunk, false, false)).toBe(512 * KiB)
  expect(pacer.rate(7003, ack, chunk, false, true)).toBe(128 * KiB)
  expect(pacer.rate(7004, ack, chunk, true, true)).toBe(64 * KiB)
  for (let second = 8; second <= 16; second++) {
    // Slow server channels may only acknowledge once per second.
    ack += 4 * chunk
    expect(pacer.rate(second * 1000, ack, chunk, true, true)).toBe(64 * KiB)
  }
})

test('a delayed receiver limits direct traffic and a pause carries no speed credit', () => {
  const p = new FilePacer(windowSize)
  expect(p.rate(0, 0, 0, false, false)).toBe(MiB)
  expect(p.rate(1000, 0, 12 * chunk, false, false)).toBeLessThan(MiB)
  p.blocked(1020, false)
  const slow = p.rate(1021, 0, 12 * chunk, false, false)
  expect(slow).toBeLessThan(0.8 * MiB)
  for (let t = 1040; t < 1300; t += 20) p.blocked(t, false)
  expect(p.rate(1300, 0, 0, false, false)).toBe(slow)
  for (let second = 2; second <= 9; second++) {
    p.rate(second * 1000, second * 8 * MiB, 0, false, false)
  }
  expect(p.rate(9001, 72 * MiB, 0, false, false)).toBeGreaterThan(MiB)
  p.blocked(9002, true)
  expect(p.rate(27000, 72 * MiB, 0, false, false)).toBe(MiB)
  expect(p.rate(35000, 80 * MiB, 0, false, false)).toBe(MiB)
})
