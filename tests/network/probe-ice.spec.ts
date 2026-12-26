import { test, expect } from '@playwright/test'
import type { Description } from '../../src/rtc/rtcIdentity'

test('a probe signature binds the authenticated carrier, gathering state and direct call', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { nonce, sign, verify, signIce, verifyIce } = await import('/src/rtc/rtcIdentity.ts')
    const offer: Description = {
      from: nonce(),
      to: nonce(),
      room: nonce(),
      call: nonce(),
      probeFor: nonce(),
      icePending: true,
      expires: Date.now() + 60000,
      mode: 'mesh',
      type: 'offer',
      local: false,
      sdp: 'v=0\r\na=fingerprint:sha-256 AB\r\n',
      ipv6: null,
    }
    const remote = await verify(await sign(offer))
    const update = await signIce(offer, remote.key, '[]')
    const accepted = async (p: Promise<unknown>) =>
      p.then(
        () => true,
        () => false,
      )
    return {
      descriptions: await Promise.all(
        [
          { probeFor: undefined },
          { probeFor: offer.call },
          { probeFor: 'bad' },
          { local: true },
          { mode: 'manual' },
          { icePending: false },
          { sdp: offer.sdp + 'a=end-of-candidates\r\n' },
          { mode: 'signal', round: 2, previous: nonce() },
        ].map(async (fields) => accepted(verify(await sign({ ...offer, ...fields } as Description)))),
      ),
      updates: await Promise.all(
        [
          {},
          { probeFor: nonce() },
          { probeFor: undefined, icePending: undefined },
          { icePending: undefined },
          { call: nonce() },
        ].map((fields) => accepted(verifyIce({ ...remote, ...fields }, update))),
      ),
    }
  })
  expect(result.descriptions).not.toContain(true)
  expect(result.updates).toEqual([true, false, false, false, false])
})

test('a peer with STUN disabled accepts late addresses only for its own active relay and epoch', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const { Transport } = await import('/src/rtc/rtcTransport.ts')
    const { nonce, deviceKey, sign, verify, signIce } = await import('/src/rtc/rtcIdentity.ts')
    const [from, to] = [nonce(), nonce()].sort()
    const key = await deviceKey()
    const room = new Room(
      { name: 'test', avatar: '' },
      {
        server: '',
        lan: '',
        stun: [],
        track: new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0],
      },
      () => {},
      () => {},
      () => {},
    )
    room.state.phase = 'connected'
    room.state.me = to
    room.state.host = from
    room.state.members = [{ ...room['me'], id: from, ip: '', status: 'connected' }]
    room['keys'].set(from, key)
    const prior = room['link'](from, [{ urls: 'turn:127.0.0.1', username: 'test', credential: 'test' }])
    prior.active = true
    prior.key = key
    if (!room['connections'].register(prior)) throw Error('duplicate fixture link')
    const sent: string[] = []
    prior.send = (message) => {
      sent.push((message as { text: string }).text)
      return true
    }
    const sdp = 'v=0\r\na=fingerprint:sha-256 AB\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
    const offer: Description = {
      from,
      to,
      room: room['room'],
      call: nonce(),
      expires: Date.now() + 60000,
      probeFor: prior.call,
      icePending: true,
      mode: 'mesh',
      type: 'offer',
      local: false,
      ipv6: null,
      sdp,
    }
    const original = Transport.prototype.describe
    const applied: number[] = []
    Transport.prototype.describe = async function (_, __, ___, discover, incremental) {
      if (discover || incremental) throw Error('STUN disabled')
      Object.defineProperty(this.pc, 'remoteDescription', { value: { sdp } })
      this.pc.addIceCandidate = async (candidate) => {
        applied.push(Number(candidate?.candidate?.split(' ')[5]))
      }
      return sdp
    }
    try {
      const receive = (text: string) => room['receiveProbe'](prior, text)
      const packet = (d: Description, port: number) =>
        signIce(d, key, JSON.stringify([[0, 'a=candidate:1 1 udp 123 8.8.8.8 ' + port + ' typ srflx']]))
      await receive(await sign({ ...offer, probeFor: nonce() }))
      // Two finished empty descriptions must not strand the answerer in
      // an accepted upgrade. Only a new, still-gathering offer may proceed.
      await receive(await sign({ ...offer, call: nonce(), icePending: undefined }))
      const finishedEmpty = room['upgrades'].size === 0 && sent.length === 0
      room['probes'].forget(from)
      await receive(await sign(offer))
      const answer = await verify(sent[0])
      const valid = await packet(offer, 40101)
      await receive(await packet({ ...offer, probeFor: nonce() }, 40102))
      await receive(await packet({ ...offer, call: nonce() }, 40103))
      prior.active = false
      await receive(await packet(offer, 40104))
      prior.active = true
      await receive(valid)
      await receive(valid)
      room['meshEpoch']++
      await receive(await packet(offer, 40105))
      return {
        finishedEmpty,
        applied,
        replies: sent.length,
        bound: answer.probeFor === prior.call,
        pending: !!answer.icePending,
      }
    } finally {
      Transport.prototype.describe = original
      room['close']('')
    }
  })
  expect(result).toEqual({ finishedEmpty: true, applied: [40101], replies: 1, bound: true, pending: false })
})

test('a delayed TURN offer cannot make a peer request its own rate-limited retry', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.goto('/mark.svg')
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
  const peer = await page.evaluateHandle(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const { nonce, deviceKey } = await import('/src/rtc/rtcIdentity.ts')
    const [from, to] = [nonce(), nonce()].sort()
    const key = await deviceKey()
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const room = new Room(
      { name: 'Peer', avatar: '' },
      { server: '', lan: '', stun: [], track },
      () => {},
      () => {},
      () => {},
    )
    room.state.phase = 'connected'
    room.state.me = to
    room.state.host = from
    room.state.members = [{ ...room['me'], id: from, ip: '', status: 'connected' }]
    room['keys'].set(from, key)
    const carrier = room['link'](from, [{ urls: 'turn:127.0.0.1', username: 'test', credential: 'test' }])
    carrier.active = true
    carrier.key = key
    if (!room['connections'].register(carrier)) throw Error('duplicate fixture link')
    const start = Date.now()
    // The original offer took 1050 ms to arrive. At the usual network
    // refresh (600 ms later), the sender can probe but we cannot answer yet.
    const budget = room['probes']
    budget.take(from, start, 0)
    const requests: { ms: number; accepted: boolean }[] = []
    carrier.send = (message) => {
      if ('type' in message && message.type === 'retryDirect')
        requests.push({ ms: Date.now() - start, accepted: budget.take(from, Date.now(), 0) })
      return true
    }
    const change = (type: string) => room['networkChanged'](new Event(type))
    change('online')
    return {
      requests,
      change,
      close: async () => {
        room['close']('')
        track.stop()
        await audio.close()
      },
    }
  })
  try {
    await page.clock.runFor(1499)
    expect(await peer.evaluate((p) => p.requests)).toEqual([])
    await page.clock.runFor(1)
    expect(await peer.evaluate((p) => p.requests)).toEqual([{ ms: 1500, accepted: true }])
    // A queued request for the old network must expire on the next outage.
    await peer.evaluate((p) => p.change('online'))
    await page.clock.runFor(700)
    await peer.evaluate((p) => p.change('offline'))
    await page.clock.runFor(1500)
    expect(await peer.evaluate((p) => p.requests)).toHaveLength(1)
  } finally {
    await peer.evaluate((p) => p.close())
  }
})
