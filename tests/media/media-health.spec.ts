import { expect, test } from '@playwright/test'
import { VoiceHealth, NativeVoiceStats, watchVoice } from '../../src/media/voiceHealth'
import { UplinkBudget } from '../../src/network/uplinkBudget'

test('voice windows ignore silence and stale time, protect quickly and recover one level per clean interval', () => {
  const state = new VoiceHealth()
  expect(state.update({ now: 0, active: false, loss: 1, failed: true }).level).toBe(1)
  expect(state.update({ now: 1, active: true, loss: 0.02 }).level).toBe(1)
  expect(state.update({ now: 1, active: true, loss: 0.1 }).level).toBe(1)
  expect(state.update({ now: 2, active: true, loss: 0.02 }).level).toBe(2)
  state.update({ now: 3, active: true, loss: 0.08 })
  expect(state.update({ now: 4, active: true, loss: 0.04 })).toMatchObject({
    level: 3,
    prepareBackup: true,
    sampleMs: 250,
  })
  expect(
    state.update({ now: 5, active: true, gapMs: 120, corroborated: true, backupReady: true }),
  ).toMatchObject({ level: 4, switchToBackup: true, redundancy: false })
  expect(state.update({ now: 6, active: true, sharedCongestion: true }).level).toBe(5)
  expect(state.update({ now: 5006, active: false, loss: 0 }).level).toBe(5)
  expect(state.update({ now: 5010, active: true, loss: 0 }).level).toBe(5)
  expect(state.update({ now: 10009, active: true, loss: 0 }).level).toBe(5)
  expect(state.update({ now: 10010, active: true, loss: 0 }).level).toBe(4)
  expect(state.update({ now: 15010, active: true, loss: 0 }).level).toBe(3)
})

test('an isolated playout step and rounding noise do not indefinitely pause background work', () => {
  const state = new VoiceHealth()
  let now = 0
  const read = (queueMs: number) =>
    state.update({ now: (now += 500), active: true, loss: 0, concealmentRate: 0.001, queueMs }).level
  for (const q of [5, 36, 36.2, 35.9, 36.2, 36.1]) expect(read(q)).toBe(1)
  // Two small rises after settling are not a continuation of the initial step.
  for (const q of [39, 42, 42, 51]) expect(read(q)).toBe(1)
  expect(read(63)).toBe(3)
  for (let i = 0; i < 12; i++) read(60 + (i % 2) * 0.01)
  expect(state.level).toBe(2)
})

test('inbound statistics count only advancing, non-concealed samples from the same source and generation', () => {
  const stats = new NativeVoiceStats(),
    events: string[] = []
  const track = { enabled: true, muted: false, id: 'test' } as MediaStreamTrack
  const off = watchVoice(track, (e) => events.push(e))
  const row = (n: number) => ({
    timestamp: n,
    ssrc: 10,
    packetsReceived: n * 9,
    packetsLost: n,
    totalSamplesReceived: 100 * n,
    concealedSamples: n * 5,
    jitterBufferDelay: 0.5 * n,
    jitterBufferEmittedCount: 100 * n,
  })
  const opt = { track, generation: 1 }
  expect(stats.sample(row(1), opt)).toBeUndefined()
  expect(stats.sample(row(2), opt)).toMatchObject({
    progress: true,
    loss: 0.1,
    concealmentRate: 0.05,
    jitterBufferMs: 5,
  })
  expect(stats.sample(row(2), opt)).toBeUndefined()
  expect(stats.sample({ ...row(3), ssrc: 12 }, opt)).toBeUndefined()
  expect(stats.sample({ ...row(4), ssrc: 12 }, { ...opt, generation: 2 })).toBeUndefined()
  expect(stats.sample(row(5), opt)).toBeUndefined()
  expect(stats.sample({ ...row(6), concealedSamples: 125 }, opt)?.progress).toBe(false)
  expect(events).toEqual(['progress'])
  off()
})

test('one aggregate uplink budget reserves real-time capacity first and restores gradually; shadow has no side effects', () => {
  const budget = new UplinkBudget('active'),
    shadow = new UplinkBudget('shadow')
  const sample = {
    members: [],
    links: [],
    voicePeers: 3,
    screen: 900_000,
    limitBps: 150_000,
    gameBps: 90_000,
  }
  expect(shadow.update(10, sample).file.paused).toBeUndefined()
  expect(shadow.shadow.deficitBps).toBeGreaterThan(0)
  expect(budget.update(10, sample)).toMatchObject({
    level: 5,
    file: { paused: true },
    imageBytes: 0,
    allowHelpers: false,
    screenBps: 0,
    voiceBps: 16_000,
  })
  const ok = { ...sample, limitBps: 5_000_000, gameBps: 0 }
  expect(budget.update(4009, ok).level).toBe(5)
  for (const i of [1, 2, 3, 4]) expect(budget.update(10 + i * 4000, ok).level).toBe(5 - i)
  expect(budget.current.file.paused).toBe(false)
  expect(budget.current.allowHelpers).toBe(true)
  expect(budget.update(17000, { ...ok, gamePressure: 88 }).file.paused).toBe(true)
})

test('a burst of voice polls rotates across peers and shares in-flight reports with the regular poll', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const room = new Room(
      { name: 'A', avatar: '' },
      { track, stun: [], allowLocal: true, server: '', lan: '' },
      noop,
      noop,
      noop,
    )
    const calls: string[] = []
    const links = Array.from({ length: 7 }, (_, i) => {
      const id = String(i)
      const link = room['link'](id)
      // Exercise the scheduler without negotiating seven unrelated transports.
      Object.defineProperty(link, 'remoteTrack', { value: track })
      link.active = true
      link.stats = async () => {
        calls.push(id)
        return { ping: 24, loss: 0, path: 'direct' as const, family: undefined, jitter: 0 }
      }
      if (!room['connections'].register(link)) throw Error('duplicate fixture link')
      room['tracks'].set(id, link.remoteTrack)
      room['voiceWarm'].set(link, 3500)
      room.state.members.push({ ...room['me'], name: id, id, ip: '', status: 'connected', muted: false })
      return link
    })
    const ticks: number[] = []
    for (let now = 0; now < 1000; now += 250) {
      room['monitorVoice'](now)
      if (!now) await room['sampleLink'](links[0])
      await Promise.all(links.map((link) => room['sampling'].get(link)?.pending))
      ticks.push(calls.length)
    }
    const ping = room.state.members[0].ping
    room.leave()
    await audio.close()
    return { ticks, ping, distinct: new Set(calls.slice(0, 7)).size }
  })
  expect(result).toEqual({ ticks: [2, 4, 6, 8], ping: 24, distinct: 7 })
})
