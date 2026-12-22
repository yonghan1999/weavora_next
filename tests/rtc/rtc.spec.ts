import { expect } from '@playwright/test'
import { test } from '../fixtures/signald'

test.beforeEach(async ({ page }) => {
  await page.route('**/room-tests', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Room</title>' }),
  )
  await page.goto('/room-tests')
})

test('signed invitation rejects tamper, replay and expiry, and persists device ID', async ({ page }) => {
  const before = await page.evaluate(async () => {
    const { deviceId, verify, sign, nonce, mailbox }: typeof import('../../src/rtc/rtcIdentity') =
      await import('/src/rtc/rtcIdentity.ts')
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const options = {
      allowLocal: true,
      stun: [],
      server: '',
      lan: '',
      track: new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0],
    }
    const room = (name: string) =>
      new Room(
        { name, avatar: '' },
        options,
        () => {},
        () => {},
        () => {},
      )
    const host = room('织界')
    host.create('房间', 4)
    const guest = room('好友')
    const offer = await host.offer()
    const changed = offer.slice(0, 210) + (offer[210] === 'a' ? 'b' : 'a') + offer.slice(211)
    const modified = await verify(changed).then(
      () => true,
      () => false,
    )
    const expired = await sign({ ...(await verify(offer)), expires: Date.now() - 1000 })
    const old = await verify(expired).then(
      () => true,
      () => false,
    )
    await guest.join(offer)
    host.revoke()
    await host.offer()
    const replay = await host.accept(guest.state.answer).then(
      () => true,
      () => false,
    )
    const [one, two] = await Promise.all([mailbox(nonce()), mailbox(nonce())])
    const ciphertext = await one.seal(offer)
    const wrongRoom = await two.open(ciphertext).then(
      () => true,
      () => false,
    )
    const roundtrip = (await one.open(ciphertext)) === offer
    guest.leave()
    host.leave()
    return { modified, old, replay, wrongRoom, roundtrip, identity: await deviceId() }
  })
  expect(before).toEqual({
    modified: false,
    old: false,
    replay: false,
    wrongRoom: false,
    roundtrip: true,
    identity: expect.stringMatching(/^[\w-]{22}$/),
  })
  await page.reload()
  expect(await page.evaluate(async () => (await import('/src/rtc/rtcIdentity.ts')).deviceId())).toBe(
    before.identity,
  )
})

test('manual SDP admission, password, full mesh, IP datagrams, eviction and cleanup', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const options = { allowLocal: true, stun: [], server: '', lan: '', track }
    const roster = new Set<string>()
    const packets: string[] = []
    const [host, a, b, c] = ['房主', '甲', '乙', '丙'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          options,
          () => {},
          (id, track) => (track ? roster.add(name + id) : roster.delete(name + id)),
          (id, bytes) => packets.push(name + ':' + id + ':' + bytes.length),
        ),
    )
    const all = [host, a, b, c]
    const wait = async (cond: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (cond()) return
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      throw Error(
        JSON.stringify(
          all.map(({ state: s }) => [
            s.phase,
            s.progress,
            s.error,
            s.members.map((m) => [m.name, m.status]),
            s.messages.map((m) => m.text),
          ]),
        ),
      )
    }
    host.create('织界测试', 3, '房间密码')
    const join = async (guest: InstanceType<typeof Room>, password: string) => {
      await guest.join(await host.offer(), password)
      await host.accept(guest.state.answer)
    }
    await join(c, 'wrong')
    await wait(() => c.state.phase === 'closed')
    const rejected = [c.state.error, host.state.members.length, roster.size]
    await join(a, '房间密码')
    await wait(() => a.state.phase === 'connected')
    await join(b, '房间密码')
    await wait(() => roster.size === 6)
    const addresses = b.state.members.map((m) => m.ip)
    const full = await host.offer().then(
      () => false,
      () => true,
    )
    a.send('你好 🎮')
    await wait(() =>
      [host, b].every((r) => r.state.messages.some((m) => m.from === a.state.me && m.text === '你好 🎮')),
    )
    a.flags({ game: true })
    b.flags({ game: true })
    await wait(() => [a, b].every((r) => r.state.members.filter((m) => m.game).length === 2))
    const sender = a.state.me
    a.game(b.state.me, new Uint8Array(100))
    await wait(() => packets.length === 1)
    host.kick(a.state.me)
    // Both guest instances use the same browser device key.
    await wait(
      () => a.state.phase === 'closed' && b.state.phase === 'closed' && host.state.members.length === 1,
    )
    const kicked = [a.state.error, a.state.messages.length, roster.size]
    host.leave()
    await wait(() => b.state.phase === 'closed')
    await audio.close()
    return { rejected, unique: new Set(addresses).size, full, packets, sender, kicked, tracks: roster.size }
  })
  expect(result.rejected).toEqual([expect.stringContaining('密码'), 1, 0])
  expect(result.unique).toBe(3)
  expect(result.full).toBe(true)
  expect(result.packets).toEqual(['乙:' + result.sender + ':100'])
  expect(result.kicked).toEqual([expect.stringContaining('移出'), 0, 0])
  expect(result.tracks).toBe(0)
})

test('the room engine rejects credentials without an explicit node before opening a socket', async ({
  page,
}) => {
  const sockets: string[] = []
  await page.routeWebSocket(/^wss:/, (socket) => {
    sockets.push(socket.url())
  })
  const rejected = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const code = 'abcdefghijklmnopqrstuv'
    const failures = []
    for (const text of [code, '#' + code, 'host.example.org:1234#' + code]) {
      const guest = new Room(
        { name: '访客', avatar: '' },
        { server: 'wss://configured.example.org/ws', stun: [], lan: '', track },
        () => {},
        () => {},
        () => {},
      )
      await guest.join(text).catch(() => {})
      failures.push(guest.state.phase === 'closed' && guest.state.error.includes('完整邀请'))
      guest.leave()
    }
    await audio.close()
    return failures
  })
  expect(rejected).toEqual([true, true, true])
  expect(sockets).toEqual([])
})

test('full invitations, reconnecting only the lost host leg and chat after signald exits', async ({
  page,
  signald,
}) => {
  await page.goto('/mark.svg')
  test.setTimeout(90_000)
  await page.exposeFunction('stopSignal', signald.stop)
  const result = await page.evaluate(async (server) => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const [host, a, b] = ['Host', 'A', 'B'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { allowLocal: true, stun: [], server, lan: server, track },
          () => {},
          () => {},
          () => {},
        ),
    )
    const wait = async (cond: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (cond()) return
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      throw Error(
        JSON.stringify(
          [host, a, b].map(({ state: s }) => [
            s.phase,
            s.progress,
            s.error,
            s.members.map((m) => [m.name, m.status]),
          ]),
        ),
      )
    }
    host.create('Signal test', 4, 'test')
    await wait(() => !!host.state.code && !!host.state.lanCode)
    const first = host.state.code
    await Promise.all([
      a.join(server + '#' + first, 'test'),
      b.join(server + '#' + host.state.lanCode, 'test'),
    ])
    const complete = () =>
      [host, a, b].every(
        (r) =>
          r.state.phase === 'connected' &&
          r.state.host === host.state.me &&
          r.state.members.length === 3 &&
          r.state.members.every(
            (m) =>
              m.status === 'connected' &&
              (m.id === r.state.me || r['links'].get(m.id)?.control.readyState === 'open'),
          ),
      )
    await wait(complete)
    const ip = a.state.members.find((m) => m.id === a.state.me)!.ip
    host.revoke()
    await wait(() => !!host.state.code && host.state.code !== first)
    host.send('new code')
    await wait(() => a.state.messages.some((m) => m.text === 'new code'))
    // Drop the control channel; require a new encrypted WebRTC connection.
    const old = a['links'].get(host.state.me)!
    const aToB = a['links'].get(b.state.me)!
    const bToA = b['links'].get(a.state.me)!
    old.control.close()
    await wait(() => complete() && a['links'].get(host.state.me) !== old)
    const recovered = a.state.members.find((m) => m.id === a.state.me)!.ip === ip
    const uninterrupted = a['links'].get(b.state.me) === aToB && b['links'].get(a.state.me) === bToA
    await (window as unknown as { stopSignal: () => Promise<void> }).stopSignal()
    await wait(() => !host.state.code && !host.state.lanCode)
    a.send('peer to peer')
    await wait(() => [host, b].every((r) => r.state.messages.some((m) => m.text === 'peer to peer')))
    const connected = complete()
    await host.leave()
    await audio.close()
    return { recovered, connected, uninterrupted }
  }, signald.url)
  expect(result).toEqual({ recovered: true, connected: true, uninterrupted: true })
})

test('anonymous seats isolate live tabs and survive a lost bye without accepting late departures', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const make = () =>
      new Room(
        { name: 'Guest', avatar: '' },
        { allowLocal: true, stun: [], server: '', lan: '', track },
        () => {},
        () => {},
        () => {},
      )
    const host = make()
    host.create('Test', 4, 'password')
    const join = async (password = 'password') => {
      const guest = make()
      await guest.join(await host.offer(), password)
      await host.accept(guest.state.answer)
      for (let i = 0; i < 150 && guest.state.phase === 'waiting'; i++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      return guest
    }
    const first = await join()
    const second = await join()
    const before = host.state.members.map((m) => m.ip)
    const old = host['links'].get(first.state.me)!
    const oldId = first.state.me
    const secondId = second.state.me
    const local = first['links'].get(host.state.me)!
    Object.defineProperty(local.control, 'bufferedAmount', { value: 600000 })
    const start = performance.now()
    await first.leave()
    const elapsed = performance.now() - start
    const wrong = await join('wrong')
    const retained = host.state.members.some((m) => m.id === oldId)
    const back = await join()
    host['receive'](old, { type: 'bye' })
    const after = host.state.members.map((m) => m.ip)
    const ids = host.state.members.slice(1).map((m) => m.id)
    const recovered = ids[0] === back.state.me && ids[0] !== oldId && ids[1] === secondId
    await Promise.all([back.leave(), second.leave()])
    const cleared = !Object.keys(localStorage).some((k) => k.startsWith('weavora.guest/'))
    await host.leave()
    await audio.close()
    return { before, after, recovered, retained, elapsed, denied: wrong.state.phase, cleared }
  })
  expect(result.before).toHaveLength(3)
  expect(result.after).toEqual(result.before)
  expect(result.elapsed).toBeLessThan(2000)
  expect(result).toMatchObject({ recovered: true, retained: true, denied: 'closed', cleared: true })
})

test('a lone manual guest stays in the room without acquiring host permissions after transport loss', async ({
  page,
}) => {
  const state = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const [host, guest] = ['Host', 'A'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { allowLocal: true, stun: [], server: '', lan: '', track },
          () => {},
          () => {},
          () => {},
        ),
    )
    host.create('Test', 2)
    await guest.join(await host.offer())
    await host.accept(guest.state.answer)
    const connected = () => guest.state.phase === 'connected'
    for (let i = 0; !connected() && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 30))
    const me = guest.state.me
    const ip = guest.state.members.find((m) => m.id === me)!.ip
    host['links'].get(me)!.control.close()
    for (let i = 0; guest.state.host && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 30))
    const canInvite = await guest.offer().then(
      () => true,
      () => false,
    )
    const result = {
      phase: guest.state.phase,
      host: guest.state.host,
      name: guest.state.name,
      canInvite,
      alone:
        guest.state.members.length === 1 &&
        guest.state.members[0].id === me &&
        guest.state.members[0].ip === ip,
      links: guest['links'].size,
    }
    await guest.leave()
    await host.leave()
    await audio.close()
    return { ...result, afterLeave: guest.state.phase }
  })
  expect(state).toEqual({
    phase: 'connected',
    host: '',
    name: 'Test',
    canInvite: false,
    alone: true,
    links: 0,
    afterLeave: 'closed',
  })
})

test('authoritative control frames survive a chat burst and reject stale IP reassignment', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const [host, guest] = ['Host', 'A'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { allowLocal: true, stun: [], server: '', lan: '', track },
          () => {},
          () => {},
          () => {},
        ),
    )
    host.create('Test', 3)
    await guest.join(await host.offer())
    await host.accept(guest.state.answer)
    for (let i = 0; guest.state.phase !== 'connected' && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 30))
    const source = host as unknown as {
      list(): { ip: string }[]
      links: Map<string, { control: RTCDataChannel }>
    }
    const list = source.list()
    const control = source.links.get(guest.state.me)!.control
    for (let n = 0; n < 80; n++) host.send(String(n))
    list[1].ip = list[1].ip.replace(/\.2$/, '.3')
    control.send(JSON.stringify({ type: 'roster', list }))
    for (let i = 0; guest.state.phase !== 'closed' && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 30))
    const result = guest.state
    host.leave()
    await audio.close()
    return result
  })
  expect(result.phase).toEqual('closed')
  expect(result.members).toHaveLength(0)
  expect(result.error).toContain('房间信息无效')
})
