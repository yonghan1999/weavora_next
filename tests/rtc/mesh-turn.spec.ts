import { expect } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { enter, player, realTurn, setup } from '../fixtures/clubPlayers'
import type { Description } from '../../src/rtc/rtcIdentity'

test('signed TURN purposes are limited to mesh offers and cannot displace recovering ICE', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const { nonce, sign, verify }: typeof import('../../src/rtc/rtcIdentity') =
      await import('/src/rtc/rtcIdentity.ts')
    const [from, to, other] = [nonce(), nonce(), nonce()].sort()
    const offer: Description = {
      from,
      to,
      call: nonce(),
      room: nonce(),
      expires: Date.now() + 60_000,
      mode: 'mesh',
      type: 'offer',
      local: false,
      ipv6: null,
      turn: true,
      sdp: 'a=fingerprint:sha-256 AA\r\na=candidate:1 1 udp 123 9.9.9.9 3456 typ relay\r\n',
    }
    const sharing: Description = { ...offer, turnPurpose: 'sharing' }
    const accepted = await Promise.all(
      [
        sharing,
        { ...offer, turnPurpose: 'degraded' },
        { ...offer, turnPurpose: 'other' },
        { ...sharing, turn: undefined },
        { ...sharing, type: 'answer' },
        { ...sharing, mode: 'signal', round: 3, previous: nonce() },
      ].map(async (packet) =>
        verify(await sign(packet as Description)).then(
          () => true,
          () => false,
        ),
      ),
    )
    let loads = 0
    let release!: () => void
    let started!: () => void
    const requested = new Promise<void>((resolve) => (started = resolve))
    const credentials = new Promise<void>((resolve) => (release = resolve))
    const room = new Room(
      { name: 'Bob', avatar: '' },
      {
        server: '',
        lan: '',
        stun: [],
        track: new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0],
        turn: async () => {
          loads++
          started()
          await credentials
          return [{ urls: 'turn:127.0.0.1', username: 'test', credential: 'test' }]
        },
      },
      () => {},
      () => {},
      () => {},
    )
    const text = await sign(offer)
    room['room'] = offer.room
    room['keys'].set(from, (await verify(text)).key)
    room.state.phase = 'connected'
    room.state.me = to
    room.state.host = nonce()
    room.state.members = [from, other].map((id) => ({ ...room['me'], id, ip: '', status: 'connected' }))
    const prior = room['link'](from)
    prior.mesh = true
    if (!room['connections'].register(prior)) throw Error('duplicate fixture link')

    // A signed sharing request alone is insufficient without an active route.
    await room['mesh'](from, await sign(sharing))
    // The same socket can connect and then fail before DTLS finishes.
    // A historical success must not indefinitely block a fresh direct try.
    let ice: RTCIceConnectionState = 'connected'
    Object.defineProperty(prior.pc, 'iceConnectionState', { get: () => ice })
    prior.iceConnected = true
    await room['mesh'](from, text)
    ice = 'failed'
    const stale = !!room['meshProgress'](prior)
    prior.iceConnected = false
    room['relay'].negotiating = () => true
    await room['mesh'](from, text)
    room['relay'].negotiating = () => false
    room['relay'].using = () => true
    await room['mesh'](from, text)
    // A helper may depart just before a background retry wakes up. An old
    // deadline must still leave one reporting interval for an alternate.
    const now = Date.now()
    room['directMisses'].add(other)
    room['nextTurn'].set(other, now - 1)
    room['relayChanged'](other, false)
    const waitsForHelper = room['nextTurn'].get(other)! >= now + 3000
    room['relay'].using = (id) => id === other
    const before = loads
    // While credentials are in flight, an inbound direct link opens and an
    // outbound one reaches connected ICE. Neither can be replaced by TURN.
    const outgoing = room['link'](other)
    outgoing.mesh = true
    room['keys'].set(other, room['keys'].get(from)!)
    if (!room['connections'].register(outgoing)) throw Error('duplicate fixture link')
    room['shareRequests'].set(other, Promise.resolve())
    const pending = room['mesh'](from, text)
    await requested
    const requesting = room['dial'](other, 'sharing')
    prior.active = true
    Object.defineProperty(outgoing.pc, 'iceConnectionState', { value: 'completed' })
    outgoing.iceConnected = true
    release()
    await Promise.all([pending, requesting])
    const preserved = [prior, outgoing].every((link) => room['links'].get(link.peer) === link && !link.closed)
    room['close']('')
    return { accepted, before, loads, preserved, waitsForHelper, stale }
  })
  expect(result).toEqual({
    accepted: [true, true, false, false, false, false],
    before: 0,
    loads: 2,
    preserved: true,
    waitsForHelper: true,
    stale: false,
  })
})

test('sharing retries direct ICE over a working teammate route and retires only idle TURN', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(60000)
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  const [owner, left, right] = await Promise.all([
    player(club, page, 'Alice'),
    player(club, second, 'Bob'),
    player(club, third, 'Carol'),
  ])
  const roomId = await setup(owner, left, right)
  const a = await enter(owner, roomId)
  const b = await enter(left, roomId, 'mesh')
  const c = await enter(right, roomId, 'mesh')
  const [bid, cid] = await Promise.all([b, c].map((p) => p.evaluate(({ room }) => room.state.me)))
  const [offerer, answerer, low, high] = bid < cid ? ([b, c, bid, cid] as const) : ([c, b, cid, bid] as const)
  const routes = () =>
    Promise.all(
      [offerer, answerer].map((p, index) =>
        p.evaluate(
          ({ room, events }, id) => [room['relay'].using(id), room.canShare(id), events.turn],
          index ? low : high,
        ),
      ),
    )
  await expect.poll(routes, { timeout: 20000 }).toEqual([
    [true, false, 0],
    [true, false, 0],
  ])
  if (realTurn) {
    await answerer.evaluate(({ room }, id) => room.ensureSharing(id), low)
    await expect.poll(routes).toEqual([
      [true, true, 1],
      [true, true, 1],
    ])
    const retire = () =>
      offerer.evaluate(({ room }, id) => {
        const link = room['links'].get(id)!
        room['idleTurnSince'].set(link, Date.now() - 20_000)
        return room['retireMeshTurn'](link)
      }, high)
    // Keep a real pending file decision and an unanswered screen offer alive
    // past the idle cutoff. The offerer is on opposite sides of each request.
    await offerer.evaluate(({ room }, id) => room.files.send(id, new File(['payload'], 'pending.txt')), high)
    await expect
      .poll(() => answerer.evaluate(({ room }) => room.state.transfers?.[0]?.status))
      .toBe('pending')
    expect(await retire()).toBe(false)
    await answerer.evaluate(({ room }) => room.files.reject(room.state.transfers![0].id))
    await expect
      .poll(() => offerer.evaluate(({ room }) => room.state.transfers?.[0]?.status))
      .toBe('rejected')
    await answerer.evaluate(async ({ room }, id) => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas') as HTMLCanvasElement
        return canvas.captureStream(5)
      }
      await room.screens.start([id])
    }, low)
    await expect.poll(() => offerer.evaluate(({ room }) => room.state.screen?.available)).toContain(high)
    expect(await retire()).toBe(false)
    await answerer.evaluate(({ room }) => room.screens.stop())
    await expect.poll(() => offerer.evaluate(({ room }) => room.state.screen?.available)).toEqual([])
    await offerer.evaluate(({ room }, id) => {
      room['idleTurnSince'].set(room['links'].get(id)!, Date.now() - 20_000)
    }, high)
    await expect.poll(routes, { timeout: 9000 }).toEqual([
      [true, false, 1],
      [true, false, 1],
    ])
  }
  // No online event. A request from the answerer should refresh previously
  // empty mappings on the offerer, without another credentials request.
  for (const p of [offerer, answerer])
    await p.evaluate(({ events }) => {
      events.block = 'none'
    })
  await answerer.evaluate(({ room }, id) => room.ensureSharing(id), low)
  const direct = [false, true, realTurn ? 1 : 0]
  await expect.poll(routes).toEqual([direct, direct])
  for (const session of [c, b, a]) await session.evaluate((s) => s.close())
  await Promise.all([second.close(), third.close()])
})

test('roster updates cannot displace a pending saved-room TURN request with a duplicate direct offer', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const { nonce } = await import('/src/rtc/rtcIdentity.ts')
    const [me, peer, host] = [nonce(), nonce(), nonce()].sort()
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    let release!: () => void
    const pending = new Promise<void>((resolve) => (release = resolve))
    const noop = () => {}
    let requests = 0
    const room = new Room(
      { name: 'Peer', avatar: '' },
      {
        stun: [],
        server: '',
        lan: '',
        track,
        turn: async () => {
          requests++
          await pending
          return [{ urls: 'turn:127.0.0.1', username: 'fixture', credential: 'fixture' }]
        },
      },
      noop,
      noop,
      noop,
    )
    room.state.phase = 'connected'
    room.state.me = me
    room.state.host = host
    room.state.members = [{ ...room['me'], id: peer, ip: '', status: 'reconnecting' }]
    room['keys'].set(peer, 'key')
    room['directMisses'].add(peer)
    const offers: boolean[] = []
    room['description'] = async (_, link) => {
      offers.push(link.turn)
      return 'test'
    }
    room['sendMesh'] = () => true
    const first = room['dial'](peer)
    room['resumeMesh']()
    room['resumeMesh']()
    release()
    await first
    const result = { requests, offers, grants: room['meshGrants'].size, links: room['links'].size }
    room['close']('')
    track.stop()
    await audio.close()
    return result
  })
  expect(result).toEqual({ requests: 1, offers: [true], grants: 0, links: 1 })
})
