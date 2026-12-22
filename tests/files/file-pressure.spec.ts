import { expect, test } from '@playwright/test'
import type { Member } from '../../src/contract'
import { filePressure } from '../../src/files/filePressure'
import type { Link } from '../../src/rtc/rtcLink'

const peer = (overrides: Partial<Member> = {}): Member => ({
  id: 'guest',
  name: 'guest',
  avatar: '',
  ip: '',
  status: 'connected',
  muted: true,
  deaf: false,
  game: false,
  ...overrides,
})

const link = (changes: object = {}) =>
  ({
    active: true,
    closed: false,
    pc: { connectionState: 'connected' },
    game: { bufferedAmount: 0 },
    control: { bufferedAmount: 0 },
    relayQueue: 0,
    outgoingBitrate: 16000,
    ...changes,
  }) as Link

test('a healthy call or game leaves room to probe beyond the voice bitrate estimate', () => {
  const quiet = peer({ ping: 180 })
  expect(filePressure(false, 20, [quiet], [link()])).toEqual({ active: false, congested: false, ping: 20 })
  for (const activity of [{ game: true }, { muted: false }]) {
    const other = peer({ id: 'other', ping: 100, ...activity })
    expect(filePressure(false, 20, [quiet, other], [link()])).toEqual({
      active: true,
      congested: false,
      ping: 20,
    })
  }
  expect(filePressure(true, undefined, [], []).active).toBe(true)
})

test('pressure on another member protects realtime traffic without changing the file RTT', () => {
  for (const sample of [{ loss: 2 }, { jitter: 31 }, { ping: 151 }, { relayPing: 151 }]) {
    const other = peer({ id: 'other', game: true, ...sample })
    expect(filePressure(false, 8, [peer(), other], [])).toEqual({ active: true, congested: true, ping: 8 })
  }
})

test('game, control and forwarded traffic queues or disconnection trigger immediate backoff', () => {
  for (const pressure of [
    { game: { bufferedAmount: 16 * 1024 } },
    { control: { bufferedAmount: 64 * 1024 } },
    { relayQueue: 0.25 },
    { pc: { connectionState: 'disconnected' } },
  ]) {
    const links = new Set([link(), link(pressure)])
    expect(filePressure(false, 20, [], links.values()).congested).toBe(true)
  }
})

test('stale measurements and candidate links do not constrain a healthy upload', () => {
  const stale = peer({ status: 'reconnecting', muted: false, loss: 30 })
  const links = [link({ active: false, relayQueue: 1 }), link({ closed: true, relayQueue: 1 })]
  expect(filePressure(false, undefined, [stale], links)).toEqual({ active: false, congested: false })
})
