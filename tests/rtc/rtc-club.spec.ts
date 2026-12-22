import { createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { expect } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { turnTransport } from '../fixtures/turnConfig'
import { enter, player, setup, realTurn, type Player } from '../fixtures/clubPlayers'

test('authenticated peers recover from a rotated entry and a new coordinator has no owner powers', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(70000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId)
  const b = await enter(guest, roomId)
  const guestId = await b.evaluate(({ room }) => room.state.me)
  // Losing signaling alone should hide the entrance while preserving live
  // calls. Republishing the very same code on recovery must still work.
  const restore = await a.evaluateHandle(async ({ room, lease }) => {
    const { code } = room.state
    room['update']({ code: '' })
    await lease.refresh()
    return () => room['update']({ code })
  })
  const available = () =>
    guest.evaluate(async ({ client }, roomId) => (await client.details(roomId)).room.online, roomId)
  expect(await available()).toBe(false)
  await restore.evaluate((f) => f())
  await expect.poll(available).toBe(true)
  await a.evaluate(({ room }, id) => {
    const link = room['links'].get(id)!
    const send = link.send.bind(link)
    // The peer missed the new code during an outage.
    link.send = (p) => (p as { type: string }).type === 'refresh' || send(p)
    room.revoke()
  }, guestId)
  await expect
    .poll(() =>
      a.evaluate(
        ({ room, lease }) => !!room.state.code && lease['lastEntry'].endsWith('#' + room.state.code),
      ),
    )
    .toBe(true)
  await b.evaluate(async ({ room, lease }) => {
    room['failed'](room['links'].get(room.state.host)!)
    await lease.refresh()
  })
  await expect
    .poll(
      () =>
        b.evaluate(
          ({ room, lease }) =>
            !!room.state.host &&
            room['route']?.code !== lease.invite.split('#')[1] &&
            room.state.members.length === 2,
        ),
      { timeout: 14000 },
    )
    .toBe(true)
  await a.evaluate((a) => a.close())
  await b.evaluate(({ lease }) => lease.refresh())
  await expect.poll(() => b.evaluate(({ events }) => events.reconnect)).toBe(true)
  await b.evaluate((b) => b.close())
  const replacement = await enter(guest, roomId)
  expect(await replacement.evaluate(({ lease }) => [lease.host, lease.manager])).toEqual([true, false])
  const restored = await enter(owner, roomId)
  expect(await restored.evaluate(({ lease }) => [lease.host, lease.manager])).toEqual([false, true])
  await restored.evaluate((s) => s.close())
  await replacement.evaluate((s) => s.close())
  await other.close()
})

type Session = Awaited<ReturnType<typeof enter>>
async function shareAndPlay(sender: Session, receiver: Session) {
  const [a, b] = await Promise.all(
    [sender, receiver].map((p) =>
      p.evaluate(({ room }) => {
        room.flags({ game: true })
        return room.state.me
      }),
    ),
  )
  await sender.evaluate(({ room }, peer) => room.ensureSharing(peer), b)
  await expect.poll(() => receiver.evaluate(({ room }, peer) => room.canShare(peer), a)).toBe(true)
  await sender.evaluate(async ({ room }, peer) => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas') as HTMLCanvasElement
      canvas.width = 640
      canvas.height = 360
      const drawing = canvas.getContext('2d')!
      const stream = canvas.captureStream(10)
      const timer = setInterval(() => {
        drawing.fillStyle = 'hsl(' + (Date.now() % 360) + ' 100% 50%)'
        drawing.fillRect(0, 0, 640, 360)
        if (!stream.active) clearInterval(timer)
      }, 100)
      return stream
    }
    await room.screens.start([peer])
  }, b)
  await expect.poll(() => receiver.evaluate(({ room }) => room.state.screen?.available)).toContain(a)
  const video = await receiver.evaluateHandle(({ room }, peer) => {
    room.screens.watch(peer)
    const video = document.createElementNS('http://www.w3.org/1999/xhtml', 'video') as HTMLVideoElement
    video.muted = true
    video.autoplay = true
    video.srcObject = new MediaStream([room.state.screen!.watching!.track])
    room.files.send(peer, new File(['test'.repeat(8193)], 'sample.bin'))
    return video
  }, a)
  await expect.poll(() => sender.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('pending')
  await sender.evaluate(({ room }) => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    return room.files.accept(room.state.transfers![0].id)
  })
  await expect
    .poll(async () => {
      await sender.evaluate(({ room }, peer) => room.game(peer, new Uint8Array(96).fill(7)), b)
      return receiver.evaluate(({ events }) => events.received.includes(7))
    })
    .toBe(true)
  await expect
    .poll(() =>
      sender.evaluate(
        async ({ room }) => (await room.state.transfers?.[0]?.blob?.text()) === 'test'.repeat(8193),
      ),
    )
    .toBe(true)
  await expect.poll(() => video.evaluate((v) => v.videoWidth), { timeout: 10000 }).toBeGreaterThan(0)
  await sender.evaluate(({ room }) => room.screens.stop())
}

test('center-issued coturn credentials carry games, files and video only when direct checks fail', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn, 'Opt in with a local coturn shared secret and port')
  test.setTimeout(70000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId, 'all')
  const b = await enter(guest, roomId, 'all')
  for (const peer of [a, b])
    expect(
      await peer.evaluate(({ room, events }) => [
        events.turn,
        Array.from(room['links'].values()).some((l) => l.turn && l.active),
      ]),
    ).toEqual([1, true])
  // Read the selected pair from native stats on both sides. A gathered
  // TCP/TLS candidate alone does not prove that it actually carried data.
  const listeners = await Promise.all([a, b].map((peer) => peer.evaluateHandle((p) => p.tone())))
  for (const listener of listeners) await expect.poll(() => listener.evaluate((heard) => heard())).toBe(true)
  for (const peer of [a, b]) {
    await expect
      .poll(() =>
        peer.evaluate(async ({ room }) => {
          const [link] = room['links'].values()
          const stats = await link.pc.getStats()
          const transport = [...stats.values()].find(
            (r) => r.type === 'transport' && r.selectedCandidatePairId,
          )
          const pair = transport && stats.get(transport.selectedCandidatePairId)
          const local = pair && stats.get(pair.localCandidateId)
          const remote = pair && stats.get(pair.remoteCandidateId)
          return [pair?.state, local?.candidateType, remote?.candidateType, local?.relayProtocol]
        }),
      )
      .toEqual(['succeeded', 'relay', 'relay', turnTransport])
  }
  await a.evaluate(({ room }) => room.send('ready'))
  await expect
    .poll(() => b.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'ready')))
    .toBe(true)
  await shareAndPlay(a, b)
  for (const peer of [a, b])
    await peer.evaluate(({ events }) => {
      events.block = 'none'
      window.dispatchEvent(new Event('online'))
    })
  for (const peer of [a, b])
    await expect
      .poll(
        () =>
          peer.evaluate(({ room }) => Array.from(room['links'].values()).some((l) => l.active && !l.turn)),
        { timeout: 13000 },
      )
      .toBe(true)
  await b.evaluate((s) => s.close())
  await a.evaluate((s) => s.close())
  await other.close()
})

test('two guests keep game traffic on their teammate while sharing over a separate channel', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(75000)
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
  const routes = () =>
    Promise.all(
      [b, c].map((p, i) =>
        p.evaluate(
          ({ room, events }, id) => ({
            relay: room['relay'].using(id),
            active: room.canShare(id),
            turn: events.turn,
            path: room.state.members.find((m) => m.id === id)?.path,
          }),
          i ? bid : cid,
        ),
      ),
    )
  const before = { relay: true, active: false, turn: 0, path: 'relay' }
  await expect.poll(routes, { timeout: 26000 }).toEqual([before, before])
  // Initiate on the responder, which must request a parallel connection
  // from the offerer without sacrificing the working encrypted route.
  const [sender, receiver] = bid > cid ? [b, c] : [c, b]
  if (realTurn) {
    await shareAndPlay(sender, receiver)
    const dual = { ...before, active: true, turn: 1 }
    await expect.poll(routes).toEqual([dual, dual])
  } else {
    await expect(
      sender.evaluate(({ room }, id) => room.ensureSharing(id), bid > cid ? cid : bid),
    ).rejects.toThrow(/共享线路/)
    for (const route of await routes())
      expect(route).toMatchObject({ relay: true, active: false, path: 'relay' })
  }
  // Only the responder notices the network change. Its authenticated
  // retry request should still wake the peer responsible for dialing.
  for (const peer of [b, c])
    await peer.evaluate(({ events }) => {
      events.block = 'none'
    })
  await sender.evaluate(() => {
    window.dispatchEvent(new Event('online'))
  })
  await expect
    .poll(async () => (await routes()).map((r) => r.active && !r.relay), { timeout: 18000 })
    .toEqual([true, true])
  for (const session of [c, b, a]) await session.evaluate((s) => s.close())
  await Promise.all([second.close(), third.close()])
})

test('a planned departure preserves the guest-to-guest socket, transfer, game IP and room history', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(70000)
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  const [owner, left, right] = await Promise.all([
    player(club, page, 'Alice'),
    player(club, second, 'Bob'),
    player(club, third, 'Carol'),
  ])
  const roomId = await setup(owner, left, right)
  const a = await enter(owner, roomId)
  const b = await enter(left, roomId)
  const c = await enter(right, roomId)
  const [bid, cid] = await Promise.all(
    [b, c].map((p) =>
      p.evaluate(({ room }) => {
        room.flags({ game: true, muted: false })
        return room.state.me
      }),
    ),
  )
  await expect.poll(() => b.evaluate(({ room }, id) => room.canShare(id), cid)).toBe(true)
  const check = await b.evaluateHandle(({ room, lease, events }, id) => {
    const link = room['links'].get(id)!
    const pc = link.pc
    const ip = room.state.members.find((m) => m.id === id)!.ip
    const self = room.state.members.find((m) => m.id === room.state.me)!.ip
    const epoch = lease.claim.epoch
    room.send('before')
    room.files.send(id, new File(['already pending'], 'save.bin'))
    return () => ({
      switched: lease.claim.epoch !== epoch,
      connected: room['links'].get(id)?.pc === pc && pc.connectionState === 'connected',
      local: room.state.members.find((m) => m.id === room.state.me)?.ip === self,
      remote: room.state.members.find((m) => m.id === id)?.ip === ip,
      retained: room.state.messages.some((m) => m.text === 'before'),
      sameMic: !room.state.members.find((m) => m.id === room.state.me)?.muted,
      reconnect: events.reconnect,
      manager: lease.manager,
    })
  }, cid)
  await expect.poll(() => c.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('pending')
  await a.evaluate((s) => s.close(true))
  await expect
    .poll(() => check.evaluate((read) => read()), { timeout: 12000 })
    .toEqual({
      switched: true,
      connected: true,
      local: true,
      remote: true,
      retained: true,
      sameMic: true,
      reconnect: false,
      manager: false,
    })
  await expect
    .poll(async () =>
      Promise.all(
        [b, c].map((s) =>
          s.evaluate(({ room, lease, events }) => [
            room.state.members.length,
            room.state.host === room.state.me,
            lease.host,
            lease.manager,
            events.reconnect,
          ]),
        ),
      ),
    )
    .toEqual([
      [2, true, true, false, false],
      [2, false, false, false, false],
    ])
  await c.evaluate(({ room }) => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    return room.files.accept(room.state.transfers![0].id)
  })
  await expect
    .poll(() => c.evaluate(({ room }) => room.state.transfers?.[0]?.blob?.text()))
    .toBe('already pending')
  await expect
    .poll(async () => {
      await c.evaluate(({ room }, id) => room.game(id, new Uint8Array(96).fill(27)), bid)
      return b.evaluate(({ events }) => events.received.includes(27))
    })
    .toBe(true)
  const back = await enter(owner, roomId)
  expect(
    await back.evaluate(({ room, lease }) => [lease.host, lease.manager, room.state.members.length]),
  ).toEqual([false, true, 3])
  await back.evaluate((s) => s.close())
  await c.evaluate((s) => s.close())
  await b.evaluate((s) => s.close())
  await Promise.all([second.close(), third.close()])
})

test('an isolated guest mesh falls back to the server when no teammate can assist', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn, 'Opt in with a local coturn shared secret and port')
  test.setTimeout(65000)
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  const [owner, left, right] = await Promise.all([
    player(club, page, 'Alice'),
    player(club, second, 'Bob'),
    player(club, third, 'Carol'),
  ])
  const roomId = await setup(owner, left, right)
  const a = await enter(owner, roomId, 'all')
  const b = await enter(left, roomId, 'all')
  const c = await enter(right, roomId, 'all')
  await expect
    .poll(
      () =>
        b.evaluate(({ room }) => Array.from(room['links'].values()).filter((l) => l.turn && l.active).length),
      { timeout: 24000 },
    )
    .toBe(2)
  await shareAndPlay(b, c)
  for (const session of [c, b, a]) await session.evaluate((s) => s.close())
  await Promise.all([second.close(), third.close()])
})

test('a center restart preserves live chat during the outage and requires fresh device admission afterwards', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(60000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId)
  const b = await enter(guest, roomId)
  await club.restart(async () => {
    for (const peer of [a, b]) {
      await peer.evaluate(({ lease }) => lease.refresh())
      expect(
        await peer.evaluate(({ lease, room, events }) => [
          !!lease.warning,
          room.state.phase,
          events.reconnect,
          events.removed,
        ]),
      ).toEqual([true, 'connected', false, false])
    }
    await b.evaluate(({ room }) => room.send('offline'))
    await expect.poll(() => a.evaluate(({ room }) => room.state.messages.at(-1)?.text)).toBe('offline')
  })
  for (const peer of [a, b]) {
    await peer.evaluate(({ lease }) => lease.refresh())
    await expect.poll(() => peer.evaluate(({ events }) => events.reconnect)).toBe(true)
    await peer.evaluate((s) => s.close())
  }
  // The application re-enters by durable room ID. No new link is exchanged.
  const next = await enter(guest, roomId)
  const old = await enter(owner, roomId)
  expect(await next.evaluate(({ lease }) => [lease.host, lease.manager])).toEqual([true, false])
  expect(await old.evaluate(({ lease }) => [lease.host, lease.manager])).toEqual([false, true])
  await old.evaluate((s) => s.close())
  await next.evaluate((s) => s.close())
  await other.close()
})

test('after an abrupt browser exit two candidates can only obtain one successor lease', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(104000)
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  const [owner, left, right] = await Promise.all([
    player(club, page, 'Alice'),
    player(club, second, 'Bob'),
    player(club, third, 'Carol'),
  ])
  const roomId = await setup(owner, left, right)
  const a = await enter(owner, roomId)
  const b = await enter(left, roomId)
  const c = await enter(right, roomId)
  const [bid, cid] = await Promise.all([b, c].map((s) => s.evaluate(({ room }) => room.state.me)))
  const previous = await a.evaluate(({ lease }) => lease.claim.epoch)
  await expect.poll(() => b.evaluate(({ room }, id) => room.canShare(id), cid)).toBe(true)
  const same = await b.evaluateHandle(({ room }, id) => {
    const pc = room['links'].get(id)?.pc
    return () => pc === room['links'].get(id)?.pc && pc?.connectionState === 'connected'
  }, cid)
  // Skip both Room.leave and RoomLease.close. The center's real 60-second
  // lease, not the browser clock, gates all failover attempts.
  await page.close()
  const status = () =>
    Promise.all(
      [b, c].map((s) =>
        s.evaluate(({ room, lease, events }) => ({
          epoch: lease.claim.epoch,
          host: room.state.host,
          coordinator: lease.host,
          manager: lease.manager,
          reconnect: events.reconnect,
          removed: events.removed,
          online: lease.host ? !!lease['lastEntry'] : true,
        })),
      ),
    )
  await expect.poll(async () => (await status()).map((s) => s.host), { timeout: 30000 }).toEqual(['', ''])
  expect((await status()).map((s) => s.epoch)).toEqual([previous, previous])
  await c.evaluate(({ room }) => room.send('still here'))
  await expect
    .poll(() => b.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'still here')))
    .toBe(true)
  await expect
    .poll(async () => (await status()).map((s) => s.epoch), { timeout: 76000, intervals: [1000, 2000] })
    .toEqual([previous + 1, previous + 1])
  const final = await status()
  expect(final.filter((s) => s.coordinator)).toHaveLength(1)
  const host = final[0].coordinator ? bid : cid
  await expect
    .poll(async () =>
      (await status()).map(({ host, manager, reconnect, removed, online }) => [
        host,
        manager,
        reconnect,
        removed,
        online,
      ]),
    )
    .toEqual([
      [host, false, false, false, true],
      [host, false, false, false, true],
    ])
  expect(await same.evaluate((read) => read())).toBe(true)
  await b.evaluate(({ room }) => room.send('after timeout'))
  await expect
    .poll(() => c.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'after timeout')))
    .toBe(true)
  await c.evaluate((s) => s.close())
  await b.evaluate((s) => s.close())
  await Promise.all([second.close(), third.close()])
})

for (const stage of ['rooms/renew', 'rooms/get']) {
  test(
    'delayed ' + stage + ' cannot evict a newly approved player; concurrent refreshes coalesce',
    async ({ club, page, browser }) => {
      test.setTimeout(50000)
      const other = await browser.newPage()
      const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
      const roomId = await setup(owner)
      const a = await enter(owner, roomId)
      const { invite } = await owner.evaluate(
        ({ client }, roomId) => client.call<{ invite: string }>('rooms/invite', { roomId }),
        roomId,
      )
      const userId = await guest.evaluate(async ({ client }, invite) => {
        await client.call('rooms/join', { invite })
        return client.user.id
      }, invite)
      const delay = () =>
        a.evaluateHandle(async ({ lease }, stage) => {
          const client = lease['client']
          const request = client.call.bind(client)
          let ready!: () => void
          let release!: () => void
          const received = new Promise<void>((resolve) => {
            ready = resolve
          })
          const gate = new Promise<void>((resolve) => {
            release = resolve
          })
          let reads = 0
          client.call = async <T>(path: string, body?: object) => {
            const response = await request<T>(path, body)
            if (path === stage && ++reads === 1) {
              ready()
              await gate
            }
            return response
          }
          const complete = lease.refresh()
          await received
          return async (queue: boolean) => {
            const extra = queue ? [lease.refresh(), lease.refresh(), lease.refresh()] : []
            release()
            await Promise.all([complete, ...extra])
            client.call = request
            return reads
          }
        }, stage)
      const old = await delay()
      await owner.evaluate(({ client }, body) => client.call('rooms/approve', body), { roomId, userId })
      const b = await enter(guest, roomId)
      expect(await old.evaluate((f) => f(false))).toBe(1)
      expect(await a.evaluate(({ room }) => room.state.members.length)).toBe(2)
      const concurrent = await delay()
      await owner.evaluate(({ client }, body) => client.call('rooms/mute', body), {
        roomId,
        userId,
        muted: true,
      })
      expect(await concurrent.evaluate((f) => f(true))).toBe(2)
      await expect
        .poll(() =>
          b.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)?.silenced),
        )
        .toBe(true)
      await b.evaluate((s) => s.close())
      await a.evaluate((s) => s.close())
      await other.close()
    },
  )
}

test('a working TURN allocation survives credential expiry and reconnects using a fresh grant', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn || process.env.WEAVORA_TEST_TURN_REFRESH !== '1', 'Run with tests/with-coturn.mjs')
  test.setTimeout(95000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  // Shorten only the first grant in this isolated test, after the center
  // actually authenticates each request. The shared secret stays in Node.
  for (const [client, p] of [
    [owner, page],
    [guest, other],
  ] as const) {
    await p.exposeFunction('shortGrant', () => {
      const timestamp = Math.floor(Date.now() / 1000) + 12
      const username = timestamp + ':rtc-test'
      const credential = createHmac('sha1', process.env.WEAVORA_TEST_TURN_SECRET!)
        .update(username)
        .digest('base64')
      return { username, credential, expiresAt: timestamp * 1000 }
    })
    await client.evaluate(({ client }) => {
      const { shortGrant } = window as unknown as {
        shortGrant: () => Promise<{ username: string; credential: string; expiresAt: number }>
      }
      const request = client.call.bind(client)
      let first = true
      client.call = async <T>(path: string, body?: object) => {
        const response = await request<T>(path, body)
        if (first && path === 'account/turn') {
          first = false
          const grant = await shortGrant()
          const data = response as { iceServers: RTCIceServer[]; expiresAt: number }
          data.expiresAt = grant.expiresAt
          Object.assign(data.iceServers[0], { username: grant.username, credential: grant.credential })
        }
        return response
      }
    })
  }
  const a = await enter(owner, roomId, 'all')
  const b = await enter(guest, roomId, 'all')
  const active = await b.evaluateHandle(({ room, lease, events }) => {
    const id = room.state.host
    const pc = room['links'].get(id)!.pc
    const expires = lease['credentials']!.expiresAt
    return () => ({
      same: room['links'].get(id)?.pc === pc,
      expired: Date.now() > expires,
      fresh: (lease['credentials']?.expiresAt ?? 0) > Date.now() + 60000,
      requests: events.turn,
      linked: room['links'].get(id)?.active && room['links'].get(id)?.turn,
    })
  })
  // Real wall time exceeds both the grant's 12 s and coturn's 30 s maximum
  // allocation lifetime. Advancing the browser clock would not test either.
  await wait(34000)
  expect(await active.evaluate((read) => read())).toEqual({
    same: true,
    expired: true,
    fresh: false,
    requests: 1,
    linked: true,
  })
  await a.evaluate(({ room }) => room.send('after expiry'))
  await expect
    .poll(() => b.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'after expiry')))
    .toBe(true)
  await b.evaluate(({ room }) => room['failed'](room['links'].get(room.state.host)!))
  await expect
    .poll(() => active.evaluate((read) => read()), { timeout: 22000 })
    .toEqual({ same: false, expired: true, fresh: true, requests: 2, linked: true })
  await b.evaluate(({ room }) => room.send('new grant'))
  await expect
    .poll(() => a.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'new grant')))
    .toBe(true)
  await b.evaluate((s) => s.close())
  await a.evaluate((s) => s.close())
  await other.close()
})

test('a live screen with muted system sound migrates off TURN only for the same approved viewer', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn, 'Opt in with a local coturn shared secret and port')
  test.setTimeout(70000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId, 'all')
  const b = await enter(guest, roomId, 'all')
  const sender = await a.evaluate(({ room }) => room.state.me)
  const receiver = await b.evaluate(({ room }) => room.state.me)
  const source = await a.evaluateHandle(async ({ room }, id) => {
    const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas') as HTMLCanvasElement
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')!
    const audio = new AudioContext()
    const oscillator = audio.createOscillator()
    const gain = audio.createGain()
    gain.gain.value = 0.03
    const destination = audio.createMediaStreamDestination()
    oscillator.connect(gain).connect(destination)
    oscillator.start()
    await audio.resume()
    const stream = canvas.captureStream(15)
    stream.addTrack(destination.stream.getAudioTracks()[0])
    const timer = window.setInterval(() => {
      ctx.fillStyle = 'hsl(' + (Date.now() % 360) + ' 100% 50%)'
      ctx.fillRect(0, 0, 1280, 720)
      if (!stream.active) clearInterval(timer)
    }, 60)
    let picks = 0
    navigator.mediaDevices.getDisplayMedia = async () => {
      picks++
      return stream
    }
    await room.screens.start([id], '720p30', true)
    const selected = room.state.screen!.local
    return () => [picks, selected === room.state.screen?.local, selected?.readyState, stream.active]
  }, receiver)
  await expect.poll(() => b.evaluate(({ room }) => room.state.screen?.available)).toContain(sender)
  const frames = await b.evaluateHandle(({ room }, id) => {
    room.screens.watch(id)
    room.screens.muteSound(true)
    const video = document.createElementNS('http://www.w3.org/1999/xhtml', 'video') as HTMLVideoElement
    video.muted = true
    video.autoplay = true
    const initial = room.state.screen!.watching!.track
    let current: MediaStreamTrack | undefined
    return () => {
      const watching = room.state.screen?.watching
      if (!watching) return []
      if (current !== watching.track) {
        current = watching.track
        video.srcObject = new MediaStream([current])
        return []
      }
      const [link] = room['links'].values()
      const maxHeight = link.turn ? 480 : 720
      return [
        current !== initial,
        current === link.video.receiver.track,
        video.readyState >= 2 &&
          video.videoWidth > 0 &&
          video.videoHeight > 0 &&
          video.videoHeight <= maxHeight,
        watching.audio,
        watching.muted,
        watching.peer,
      ]
    }
  }, sender)
  const visible = () => frames.evaluate((stats) => stats())
  // WebRTC can reduce decoded resolution below the configured ceiling.
  // Check actual playout on each new receiver and the sender limits separately.
  const limits = () =>
    a.evaluate(({ room }) => {
      const [link] = room['links'].values()
      const { maxBitrate, maxFramerate, scaleResolutionDownBy } =
        link.video.sender.getParameters().encodings[0]
      return [maxBitrate, maxFramerate, scaleResolutionDownBy]
    })
  await expect.poll(visible, { timeout: 10000 }).toEqual([false, true, true, true, true, sender])
  expect(await limits()).toEqual([600000, 15, 1.5])
  const moves = await Promise.all(
    [a, b].map((session) =>
      session.evaluateHandle(({ room, events }, viewer) => {
        const [prior] = room['links'].values()
        let holdUntil = 0
        let boundAt = 0
        // Delay only the viewer's first eligible drain, beyond a 500 ms grace period.
        if (viewer) {
          const blocked = room['upgradeBlocked'].bind(room)
          room['upgradeBlocked'] = (id) => {
            const busy = blocked(id)
            if (busy || id !== prior.peer || !room['switches'].get(id)?.draining) return busy
            holdUntil ||= Date.now() + 650
            return Date.now() < holdUntil
          }
        }
        const enable = room['enable'].bind(room)
        room['enable'] = (...args) => {
          enable(...args)
          if (args[0].active && !args[0].turn) boundAt ||= Date.now()
        }
        events.block = 'none'
        return () => ({ holdUntil, boundAt, closed: prior.pc.connectionState === 'closed' })
      }, session === b),
    ),
  )
  for (const session of [a, b]) await session.evaluate(() => window.dispatchEvent(new Event('online')))
  for (const session of [a, b]) {
    await expect
      .poll(
        () =>
          session.evaluate(({ room }) => Array.from(room['links'].values()).some((l) => l.active && !l.turn)),
        { timeout: 13000 },
      )
      .toBe(true)
  }
  const readMoves = () => Promise.all(moves.map((move) => move.evaluate((read) => read())))
  const [publisher, viewer] = await readMoves()
  expect(publisher.boundAt).toBeGreaterThan(0)
  expect(publisher.boundAt).toBeLessThan(viewer.holdUntil)
  expect(viewer.boundAt).toBeGreaterThanOrEqual(viewer.holdUntil)
  await expect.poll(async () => (await readMoves()).every((m) => m.closed)).toBe(true)
  await expect.poll(visible, { timeout: 10000 }).toEqual([true, true, true, true, true, sender])
  expect(await limits()).toEqual([3000000, 30, 1])
  expect(await source.evaluate((stats) => stats())).toEqual([1, true, 'live', true])
  expect(await a.evaluate(({ room }) => room.state.screen!.viewers)).toEqual([receiver])
  await b.evaluate(({ room }) => room.screens.muteSound(false))
  await a.evaluate(({ room }) => room.screens.stopSound())
  await expect.poll(visible).toEqual([true, true, true, false, false, sender])
  await b.evaluate(({ room }) => room.screens.unwatch())
  await expect.poll(() => a.evaluate(({ room }) => room.state.screen?.viewers)).toEqual([])
  await a.evaluate(({ room }) => room.screens.stop())
  await expect.poll(() => b.evaluate(({ room }) => room.state.screen?.available)).toEqual([])
  expect(await source.evaluate((stats) => stats())).toEqual([1, false, 'ended', false])
  await b.evaluate((s) => s.close())
  await a.evaluate((s) => s.close())
  await other.close()
})

test('a peer network change replaces a stranded direct offer without dropping TURN', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn, 'Opt in with a local coturn shared secret and port')
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId, 'all')
  const b = await enter(guest, roomId, 'all')
  const [offerer, answerer] =
    (await a.evaluate(({ room }) => room.state.me)) < (await b.evaluate(({ room }) => room.state.me))
      ? [a, b]
      : [b, a]

  // Both ends lack candidates. Wait for the answerer to reject the probe
  // while the offerer still waits for an answer that will never arrive.
  await expect
    .poll(
      () =>
        answerer.evaluate(({ room }) => room['probes']['recent'].length > 0 && room['upgrades'].size === 0),
      { timeout: 10000 },
    )
    .toBe(true)
  const old = await offerer.evaluateHandle(({ room }) => [...room['upgrades'].values()][0])
  expect(await old.evaluate((l) => [l.pc.signalingState, l.localCandidates.families.length])).toEqual([
    'have-local-offer',
    0,
  ])
  for (const session of [a, b])
    await session.evaluate(({ events }) => {
      events.block = 'none'
    })
  // Only the peer notices the change. Its retry request travels over TURN.
  await answerer.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => old.evaluate((l) => l.closed), { timeout: 3000 }).toBe(true)
  for (const session of [a, b]) {
    expect(
      await session.evaluate(({ room }) => [...room['links'].values()].some((l) => l.active && l.turn)),
    ).toBe(true)
  }
  await expect
    .poll(
      () =>
        Promise.all(
          [a, b].map((session) =>
            session.evaluate(({ room }) => [...room['links'].values()].some((l) => l.active && !l.turn)),
          ),
        ),
      { timeout: 13000 },
    )
    .toEqual([true, true])
  await b.evaluate((s) => s.close())
  await a.evaluate((s) => s.close())
  await other.close()
})

test('an approved download migrates off TURN to the same authenticated device while the file is in flight', async ({
  club,
  page,
  browser,
}) => {
  test.skip(!realTurn, 'Opt in with a local coturn shared secret and port')
  test.setTimeout(70000)
  const other = await browser.newPage()
  const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
  const roomId = await setup(owner, guest)
  const a = await enter(owner, roomId, 'all')
  const b = await enter(guest, roomId, 'all')
  const target = await b.evaluate(({ room }) => room.state.me)
  const bytes = 3 * 1024 * 1024 + 37
  await a.evaluate(
    ({ room }, { target, bytes }) => {
      const file = new File([Uint8Array.from({ length: bytes }, (_, i) => i % 211)], 'migrate.bin')
      room.files.send(target, file)
    },
    { target, bytes },
  )
  await expect.poll(() => b.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('pending')
  expect(await a.evaluate(({ room }, id) => room['upgradeBlocked'](id), target)).toBe(true)
  await b.evaluate(({ room }) => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    return room.files.accept(room.state.transfers![0].id)
  })
  await expect
    .poll(() => b.evaluate(({ room }) => room.state.transfers?.[0]?.bytes ?? 0))
    .toBeGreaterThan(128 * 1024)
  const before = await b.evaluate(({ room }) => room.state.transfers![0].id)
  for (const session of [a, b]) {
    expect(
      await session.evaluate(({ room }) =>
        Array.from(room['links'].values()).some((l) => l.active && l.turn),
      ),
    ).toBe(true)
    await session.evaluate(({ events }) => {
      events.block = 'none'
    })
  }
  for (const session of [a, b]) await session.evaluate(() => window.dispatchEvent(new Event('online')))
  for (const session of [a, b]) {
    await expect
      .poll(
        () =>
          session.evaluate(({ room }) => Array.from(room['links'].values()).some((l) => l.active && !l.turn)),
        { timeout: 13000 },
      )
      .toBe(true)
  }
  await expect
    .poll(() => b.evaluate(({ room }) => room.state.transfers?.[0]?.status), { timeout: 11000 })
    .toBe('complete')
  expect(
    await b.evaluate(async ({ room }) => {
      const incoming = room.state.transfers![0]
      const file = new Uint8Array(await incoming.blob!.arrayBuffer())
      return [incoming.id, file.length, file.every((v, i) => v === i % 211), room.state.transfers?.length]
    }),
  ).toEqual([before, bytes, true, 1])
  await expect.poll(() => a.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('complete')
  await b.evaluate((s) => s.close())
  await a.evaluate((s) => s.close())
  await other.close()
})

// Opt-in because a full room creates 132 RTCPeerConnections in 12 browser
// contexts. Running it next to audio timing tests can distort their results.
if (process.env.WEAVORA_TEST_CAPACITY === '1')
  test('a full 12-player room admits every pair and retains all guest links after handoff', async ({
    club,
    page,
    browser,
  }) => {
    test.setTimeout(180000)
    const errors: string[] = []
    const pages = [page]
    const people: Player[] = []
    const sessions: Session[] = []
    const start = Date.now()
    try {
      for (let i = 1; i < 12; i++) pages.push(await browser.newPage())
      for (const tab of pages) tab.on('pageerror', (e) => errors.push(e.name))
      for (let i = 0; i < 12; i += 3)
        people.push(
          ...(await Promise.all(
            pages.slice(i, i + 3).map((tab, j) => player(club, tab, 'Player' + (i + j + 1))),
          )),
        )
      const roomId = await setup(people[0], ...people.slice(1))
      for (const actor of people) sessions.push(await enter(actor, roomId))
      const inspect = () =>
        Promise.all(
          sessions.map((s) =>
            s.evaluate(({ room, lease, events }) => ({
              people: room.state.members.filter((m) => m.status === 'connected').length,
              direct: Array.from(room['links'].values()).filter(
                (l) => l.active && !l.turn && l.game.readyState === 'open',
              ).length,
              host: lease.host,
              warning: !!lease.warning,
              removed: events.removed,
              reconnect: events.reconnect,
              backup: events.turn,
              ip: room.state.members.find((m) => m.id === room.state.me)?.ip,
            })),
          ),
        )
      await expect
        .poll(async () => (await inspect()).map((r) => r.direct), { timeout: 50000 })
        .toEqual(Array(12).fill(11))
      const before = await inspect()
      expect(new Set(before.map((p) => p.ip)).size).toBe(12)
      expect(
        before.every((p) => p.people === 12 && !p.removed && !p.reconnect && !p.warning && !p.backup),
      ).toBe(true)
      const paired = Date.now()
      await Promise.all(
        sessions.map((s, index) =>
          s.evaluate(({ room }, n) => {
            room.flags({ game: true })
            room.send('Ready ' + n)
          }, index),
        ),
      )
      await expect
        .poll(
          async () =>
            Promise.all(
              sessions.map((s) =>
                s.evaluate(({ room }) => [
                  room.state.members.filter((m) => m.game).length,
                  new Set(room.state.messages.filter((m) => m.text.startsWith('Ready ')).map((m) => m.from))
                    .size,
                ]),
              ),
            ),
          { timeout: 15000 },
        )
        .toEqual(Array(12).fill([12, 12]))
      await expect
        .poll(
          async () => {
            await Promise.all(
              sessions.map((s, index) =>
                s.evaluate(({ room }, n) => {
                  for (const m of room.state.members)
                    if (m.id !== room.state.me) room.game(m.id, new Uint8Array(128).fill(n))
                }, index + 1),
              ),
            )
            return Promise.all(sessions.map((s) => s.evaluate(({ events }) => new Set(events.received).size)))
          },
          { timeout: 15000 },
        )
        .toEqual(Array(12).fill(11))
      const oldLinks = await Promise.all(
        sessions.slice(1).map((s) => s.evaluateHandle(({ room }) => new Map(room['links']))),
      )
      const departed = sessions.shift()!
      await departed.evaluate((s) => s.close(true))
      await expect
        .poll(
          async () => {
            const all = await inspect()
            return [
              all.filter((p) => p.host).length,
              all.every(
                (p) => p.people === 11 && p.direct === 10 && !p.reconnect && !p.removed && !p.warning,
              ),
            ]
          },
          { timeout: 30000 },
        )
        .toEqual([1, true])
      expect((await inspect()).map((p) => p.ip)).toEqual(before.slice(1).map((p) => p.ip))
      const kept = await Promise.all(
        sessions.map((s, i) =>
          s.evaluate(
            ({ room }, old) =>
              Array.from(room['links'].values()).filter((l) => l.active && old.get(l.peer) === l).length,
            oldLinks[i],
          ),
        ),
      )
      expect(kept).toEqual(Array(11).fill(10))
      expect(errors).toEqual([])
      console.log('Room at capacity', {
        players: 12,
        pairs: 66,
        setupMs: paired - start,
        gameDirections: 132,
        retainedPairs: 55,
      })
    } finally {
      await Promise.allSettled(sessions.map((s) => s.evaluate((p) => p.close())))
      await Promise.allSettled(pages.slice(1).map((p) => p.close()))
    }
  })

test('revoking one login drops its direct and teammate routes but keeps another device of the same player', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(70000)
  const [oldPage, third, newPage] = await Promise.all([
    browser.newPage(),
    browser.newPage(),
    browser.newPage(),
  ])
  try {
    const [owner, oldPlayer, peer] = await Promise.all([
      player(club, page, 'Alice'),
      player(club, oldPage, 'Bob'),
      player(club, third, 'Carol'),
    ])
    const current = await player(club, newPage, await changeLoginMailbox(oldPlayer, club.code), 'login')
    const roomId = await setup(owner, oldPlayer, peer)
    const a = await enter(owner, roomId)
    const b = await enter(oldPlayer, roomId, 'mesh')
    const c = await enter(peer, roomId, 'mesh')
    const d = await enter(current, roomId)
    const [bid, cid, did] = await Promise.all([b, c, d].map((s) => s.evaluate(({ room }) => room.state.me)))
    await expect
      .poll(() => c.evaluate(({ room }, id) => room['relay'].using(id), bid), { timeout: 26000 })
      .toBe(true)
    await Promise.all([a, b, c].map((s) => s.evaluate(({ room }) => room.flags({ game: true }))))
    await expect
      .poll(() => b.evaluate(({ room }, id) => !!room.state.members.find((m) => m.id === id)?.game, cid))
      .toBe(true)
    await b.evaluate(({ room }, id) => {
      room.send('before revocation')
      room.game(id, new Uint8Array(32).fill(8))
    }, cid)
    await expect
      .poll(() =>
        c.evaluate(
          ({ room, events }) =>
            events.received.includes(8) && room.state.messages.some((m) => m.text === 'before revocation'),
        ),
      )
      .toBe(true)

    const capture = await a.evaluateHandle(async ({ room }, id) => {
      const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas') as HTMLCanvasElement
      navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(5)
      await room.screens.start([id])
      room.files.send(id, new File(['not yet accepted'], 'pending.txt'))
      return room.state.screen!.local!
    }, bid)
    await expect.poll(() => b.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('pending')
    await expect.poll(() => b.evaluate(({ room }) => room.state.screen?.available.length)).toBe(1)
    await b.evaluate(({ room }) => room.screens.watch(room.state.host))
    await expect.poll(() => a.evaluate(({ room }) => room.state.screen?.viewers)).toContain(bid)

    // The revoked device cannot check its own authorization. The other
    // clients must enforce the server result without waiting for it to exit.
    await oldPage.route('https://join.example.org/v1/**', (route) => route.abort('connectionrefused'))
    await revokeOtherLogin(current)
    await b.evaluate(({ lease }) => lease.refresh())
    await a.evaluate(({ lease }) => lease.refresh())
    await expect.poll(() => b.evaluate(({ room }) => room.state.phase)).toBe('closed')
    expect(await capture.evaluate((track) => track.readyState)).toBe('ended')
    expect(await a.evaluate(({ room }) => room.state.transfers?.[0]?.status)).toBe('failed')
    for (const s of [a, c]) {
      await expect
        .poll(() =>
          s.evaluate(
            ({ room }, { bid, did }) => ({
              stale:
                room.state.members.some((m) => m.id === bid) ||
                room['relay'].using(bid) ||
                room['links'].has(bid) ||
                room['tracks'].has(bid),
              retained: room.state.members.some((m) => m.id === did),
            }),
            { bid, did },
          ),
        )
        .toEqual({ stale: false, retained: true })
    }
    await d.evaluate(({ room }) => room.send('current device still in room'))
    await expect
      .poll(() =>
        a.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'current device still in room')),
      )
      .toBe(true)
    // Losing the coordinator's own login invalidates this epoch. Other
    // authorized members must request a fresh connection, not follow it.
    await owner.evaluate(({ client }) => client.call('account/logout'))
    await Promise.all([a, c, d].map((s) => s.evaluate(({ lease }) => lease.refresh())))
    expect(await a.evaluate(({ events }) => events.removed)).toBe(true)
    for (const s of [c, d]) expect(await s.evaluate(({ events }) => events.reconnect)).toBe(true)
    for (const s of [d, c, b, a]) await s.evaluate((s) => s.close())
  } finally {
    await Promise.all([oldPage, third, newPage].map((p) => p.close()))
  }
})

test('after handoff a returning owner enforces mute and ban even while the new coordinator cannot reach the center', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(70000)
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [owner, left, right] = await Promise.all([
      player(club, page, 'Alice'),
      player(club, second, 'Bob'),
      player(club, third, 'Carol'),
    ])
    const roomId = await setup(owner, left, right)
    const a = await enter(owner, roomId)
    const b = await enter(left, roomId)
    const c = await enter(right, roomId)
    const bid = await b.evaluate(({ room }) => room.state.me)
    await expect
      .poll(() => c.evaluate(({ room }, id) => room.canShare(id), bid), { timeout: 15000 })
      .toBe(true)
    await a.evaluate((s) => s.close(true))
    await Promise.all([b, c].map((s) => s.evaluate(({ lease }) => lease.refresh())))
    await expect
      .poll(() => Promise.all([b, c].map((s) => s.evaluate(({ lease }) => lease.claim.epoch))), {
        timeout: 15000,
      })
      .toEqual([2, 2])
    const [host, guest] = (await b.evaluate(({ lease }) => lease.host)) ? [b, c] : [c, b]
    const own = await enter(owner, roomId)
    const { id, userId } = await guest.evaluate(({ room, lease }) => ({
      id: room.state.me,
      userId: lease.userId,
    }))
    const admitted = () => own.evaluate(({ room }, id) => room.canShare(id), id)
    await expect.poll(admitted, { timeout: 15000 }).toBe(true)
    // A fresh proof may reuse the exact peer ID and device. Apply a
    // previous, incomplete roster after the new admission reaches both ends.
    const delayed = await Promise.all(
      [host, own].map((s) =>
        s.evaluateHandle(({ room, lease }, id) => {
          const apply = room.membershipSnapshot()
          const stamp = room['admissions'].get(id)
          const stale = lease.details.members.filter(
            (m) => m.id !== room.state.members.find((m) => m.id === id)?.accountId,
          )
          return {
            changed: () => !!room['admissions'].get(id) && room['admissions'].get(id) !== stamp,
            release: () => apply(stale),
          }
        }, id),
      ),
    )
    await guest.evaluate(async ({ room, lease }) => {
      room['failed'](room['links'].get(room.state.host)!)
      await lease.refresh()
    })
    for (const snapshot of delayed) {
      await expect.poll(() => snapshot.evaluate((h) => h.changed()), { timeout: 15000 }).toBe(true)
      await snapshot.evaluate((h) => h.release())
    }
    expect(await admitted()).toBe(true)
    const offline = async (route: import('@playwright/test').Route) => route.abort('connectionrefused')
    for (const p of [second, third]) await p.route('https://join.example.org/v1/**', offline)
    const moderate = async (action: string) => {
      await owner.evaluate(
        ({ client }, { action, roomId, userId }) =>
          client.call('rooms/' + action, { roomId, userId, muted: true }),
        { action, roomId, userId },
      )
      await own.evaluate(({ lease }) => lease.refresh())
      // Simulate a delayed heartbeat from a coordinator with a stale roster.
      await host.evaluate(({ room }) => room['syncRoster']())
    }
    await moderate('mute')
    await host.evaluate(({ room }) => room.send('roster sent'))
    await expect
      .poll(() => own.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'roster sent')))
      .toBe(true)
    expect(await own.evaluate(({ room }, id) => room['tracks'].get(id)?.enabled, id)).toBe(false)
    await guest.evaluate(({ room }) => room.send('muted message'))
    await moderate('ban')
    await host.evaluate(({ room }) => room.send('stale roster sent'))
    await expect
      .poll(() => own.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'stale roster sent')))
      .toBe(true)
    expect(await admitted()).toBe(false)
    expect(
      await own.evaluate(
        ({ room }, id) => [
          room.state.members.some((m) => m.id === id),
          room.state.messages.some((m) => m.text === 'muted message'),
        ],
        id,
      ),
    ).toEqual([false, false])
    for (const p of [second, third]) await p.unroute('https://join.example.org/v1/**', offline)
    await host.evaluate(({ lease }) => lease.refresh())
    await expect
      .poll(() => host.evaluate(({ room }, id) => room.state.members.some((m) => m.id === id), id))
      .toBe(false)
    for (const s of [own, guest, host]) await s.evaluate((s) => s.close())
  } finally {
    await Promise.all([second.close(), third.close()])
  }
})

async function changeLoginMailbox(
  oldPlayer: Player,
  code: (email: string, purpose?: string) => Promise<string>,
) {
  // A new login uses the same password at the new email address.
  // The original session survives this mailbox change.
  const email = 'bob@example.test'
  const next = 'river@example.test'
  await oldPlayer.evaluate(async ({ client }, next) => {
    await client.code('change', client.user.email)
    await client.code('new', next)
  }, next)
  await oldPlayer.evaluate(({ client }, body) => client.call('account/email', body), {
    email: next,
    oldCode: await code(email, 'change'),
    newCode: await code(next, 'new'),
  })
  return 'River'
}
async function revokeOtherLogin(current: Player) {
  await current.evaluate(async ({ client }) => {
    const { sessions } = await client.call<{ sessions: { id: string; current: boolean }[] }>(
      'account/sessions',
    )
    await client.call('account/revoke', { id: sessions.find((s) => !s.current)!.id })
  })
}

for (const delayed of [false, true]) {
  test(
    'same signing key in a new tab supersedes a revoked ' + (delayed ? 'pending' : 'connected') + ' login',
    async ({ club, page, browser }) => {
      const context = await browser.newContext()
      try {
        const oldPage = await context.newPage()
        const [owner, oldPlayer] = await Promise.all([
          player(club, page, 'Alice'),
          player(club, oldPage, 'Bob'),
        ])
        const next = await changeLoginMailbox(oldPlayer, club.code)
        const current = await player(club, await context.newPage(), next, 'login')
        const roomId = await setup(owner, oldPlayer)
        const a = await enter(owner, roomId)
        const gate = await a.evaluateHandle(({ lease }, delayed) => {
          const client = lease['client']
          const request = client.call.bind(client)
          let release!: () => void
          let waiting = false
          const held = new Promise<void>((r) => {
            release = r
          })
          client.call = async <T>(path: string, body?: object) => {
            const answer = await request<T>(path, body)
            if (delayed && path === 'rooms/verify' && !waiting) {
              waiting = true
              await held
            }
            return answer
          }
          return {
            waiting: () => waiting,
            release: () => {
              client.call = request
              release()
            },
          }
        }, delayed)
        const old = await oldPlayer.evaluateHandle((p, id) => p.enter(id), roomId)
        if (delayed) await expect.poll(() => gate.evaluate((g) => g.waiting())).toBe(true)
        else await expect.poll(() => old.evaluate(({ room }) => room.state.phase)).toBe('connected')
        await oldPage.route('https://join.example.org/v1/**', (route) => route.abort('connectionrefused'))
        await revokeOtherLogin(current)
        // Before the next heartbeat both tabs still use the same durable key.
        const fresh = await enter(current, roomId)
        await gate.evaluate((g) => g.release())
        await a.evaluate(({ lease }) => lease.refresh())
        await expect.poll(() => old.evaluate(({ room }) => room.state.phase)).toBe('closed')
        expect(await a.evaluate(({ room }) => room.state.members.length)).toBe(2)
        await fresh.evaluate(({ room }) => room.send('new tab'))
        await expect
          .poll(() => a.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'new tab')))
          .toBe(true)
        for (const s of [old, fresh, a]) await s.evaluate((p) => p.close())
      } finally {
        await context.close()
      }
    },
  )
}
