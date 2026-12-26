import { expect, test, type Page } from '@playwright/test'
import type { Link } from '../../src/rtc/rtcLink'

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.goto('/mark.svg')
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
})

// Real Room, Link, transfer, screen and switch state. Only the peer's I/O
// is simulated. No SDP or STUN leaves the page.
async function switching(page: Page) {
  return page.evaluateHandle(async () => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const id = 'z'.repeat(22),
      key = 'k'.repeat(87),
      token = 's'.repeat(22)
    const events: string[] = []
    let voice: MediaStreamTrack | null = null,
      wire = '',
      movedAt = 0
    const room = new Room(
      { name: 'A', avatar: '' },
      {
        server: '',
        lan: '',
        stun: [],
        track: new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0],
      },
      () => {},
      (peer, track) => {
        if (peer !== id) return
        voice = track
        events.push(track ? 'voice' : 'silence')
      },
      () => {},
    )
    room.state.phase = 'connected'
    room.state.me = 'a'.repeat(22)
    room.state.host = 'h'.repeat(22)
    room['me'].game = true
    room.state.members = [room.state.me, id].map((id) => ({
      ...room['me'],
      id,
      status: 'connected',
      ip: '',
    }))
    room['keys'].set(id, key)
    const prior = room['link'](id, [{ urls: 'turn:127.0.0.1', username: 'loop', credential: 'loop' }])
    const next = room['link'](id)
    function message(channel: RTCDataChannel, packet: object | string) {
      channel.dispatchEvent(
        new MessageEvent('message', { data: typeof packet === 'string' ? packet : JSON.stringify(packet) }),
      )
    }
    function connect(link: Link, label: string) {
      const transport = link['primary']
      transport.audio = link.pc.addTransceiver('audio')
      transport.video = link.pc.addTransceiver('video')
      transport.screenAudio = link.pc.addTransceiver('audio')
      link.key = key
      link.mesh = link.channelOpened = true
      Object.defineProperty(link.pc, 'connectionState', { value: 'connected' })
      for (const channel of [link.control, link.game, link.file, link.screen])
        Object.defineProperty(channel, 'readyState', { value: 'open' })
      link.game.send = (data: unknown) => {
        if (!(data instanceof Uint8Array)) throw Error('unexpected game frame')
        if (data[3] === 1) events.push(label + '.game')
        if (data[3] !== 3) return
        // Bidirectional game proof on this exact candidate.
        link.onGame?.(new MessageEvent('message', { data: data.slice().buffer }))
        const echo = data.slice()
        echo[3] = 4
        link.onGame?.(new MessageEvent('message', { data: echo.buffer }))
      }
      link.file.send = (data: unknown) => {
        if (typeof data !== 'string') return
        const frame = JSON.parse(data)
        if (frame.type === 'offer') wire = frame.id
        events.push(label + '.' + frame.type)
      }
      link.screen.send = (data: unknown) => {
        if (typeof data !== 'string') throw Error('unexpected screen frame')
        events.push(label + '.' + data.split(' ')[0])
      }
      link.control.send = (data: unknown) => {
        if (typeof data !== 'string') throw Error('unexpected control frame')
        const frame = JSON.parse(data)
        if (frame.type === 'pathMoved') {
          if (!frame.ack) movedAt = Date.now()
          events.push(frame.ack ? 'ack' : 'moved')
        }
        if (link !== next || frame.type !== 'switch') return
        const answer: Record<string, string> = {
          challenge: 'echo',
          ready: 'ready',
          commit: 'ack',
          confirm: 'confirmed',
        }
        const action = answer[frame.action]
        if (action) queueMicrotask(() => message(link.control, { ...frame, action }))
      }
    }
    connect(prior, 'old')
    connect(next, 'new')
    room['enable'](prior)
    const initial = room.state.members.find((m) => m.id === id)!.gameGeneration
    message(prior.screen, 'offer ' + token)
    room.screens.watch(id)
    room.files.send(id, new File(['sample'], 'sample.txt'))
    const staleFileClose = prior.file.onclose!
    const staleScreenClose = prior.screen.onclose!
    if (!room['upgrades'].propose(prior, next, room['meshEpoch'])) throw Error('candidate rejected')
    room['beginSwitch'](next)
    const moved = { type: 'pathMoved', call: next.call, prior: prior.call }
    return {
      inspect() {
        const start = events.length
        room.game(id, new Uint8Array(64))
        const sent = events.slice(start).filter((event) => event.endsWith('.game'))
        if (sent.length !== 1) throw Error('Expected exactly one game frame on this send')
        const current = room['links'].get(id)!
        return {
          owner: current === prior ? 'old' : current === next ? 'new' : 'unknown',
          game: events.at(-1),
          active: current.active,
          audio: current.remoteTrack === voice,
          watching: room.state.screen?.watching?.track === current.video.receiver.track,
          file: room.state.transfers?.[0]?.status,
          generationChanged: room.state.members.find((m) => m.id === id)!.gameGeneration !== initial,
          priorClosed: prior.closed,
          nextClosed: next.closed,
          switching: room['switches'].has(id),
          events: [...events],
        }
      },
      invalidCommit() {
        const upgrades = room['upgrades']
        const epoch = room['meshEpoch']
        const impostor = room['link'](id)
        impostor.call = prior.call
        impostor.key = key
        const result = [
          upgrades.commit(prior, next, epoch + 1),
          upgrades.commit(impostor, next, epoch),
          upgrades.commit(prior, impostor, epoch),
          upgrades.cancel(impostor),
          upgrades.get(id) === next,
        ]
        room['discard'](impostor)
        return result
      },
      handoff() {
        const previousEpoch = room['meshEpoch']
        const host = room['link'](room.state.host)
        connect(host, 'host')
        room.state.members.push({ ...room['me'], id: host.peer, ip: '', status: 'connected' })
        room['keys'].set(host.peer, host.key)
        room['enable'](host)
        message(host.control, { type: 'handoff', host: id, token })
        return [host.closed, room.state.host === id, room['meshEpoch'] === previousEpoch + 1]
      },
      accept() {
        message(prior.file, { id: wire, type: 'accept' })
        room.files.pause(room.state.transfers![0].id)
      },
      stale() {
        message(next.control, { ...moved, prior: next.call })
        message(next.control, { ...moved, call: prior.call })
        staleFileClose.call(prior.file, new Event('close'))
        staleScreenClose.call(prior.screen, new Event('close'))
        message(next.screen, 'offer ' + token)
      },
      checkpoint() {
        // The sender paused before the first chunk. A stale close must not
        // prevent a checkpoint on the new channel from reaching that job.
        const start = events.length
        message(next.file, {
          type: 'checkpoint',
          id: wire,
          bytes: 0,
          sum: btoa('\0'.repeat(32)),
          paused: false,
        })
        return { file: room.state.transfers?.[0]?.status, replies: events.slice(start) }
      },
      notice: () => message(next.control, moved),
      acknowledgement: () => message(next.control, { ...moved, ack: true }),
      untilRelease: () => movedAt + 2500 - Date.now(),
      fail: () => next.onClose!(),
      lateClose: () => prior.onClose!(),
      close: () => room.leave(true),
    }
  })
}

const live = { active: true, audio: true, watching: true }
const retained = { ...live, owner: 'old', priorClosed: false, generationChanged: false, file: 'pending' }
test('a candidate failure rolls game traffic back without unbinding the old call', async ({ page }) => {
  const app = await switching(page)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...retained, game: 'old.game' })
  await page.clock.runFor(2800)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...retained, game: 'new.game' })
  await app.evaluate((s) => s.fail())
  await page.clock.runFor(3000)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({
    ...retained,
    game: 'old.game',
    nextClosed: true,
    switching: false,
    events: ['voice', 'old.watch', 'old.offer', 'old.game', 'new.game', 'old.game'],
  })
  await app.evaluate((s) => s.close())
})

test('a host handoff cancels the old upgrade epoch but keeps the admitted successor', async ({ page }) => {
  const app = await switching(page)
  await page.clock.runFor(2800)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...retained, game: 'new.game' })
  expect(await app.evaluate((s) => s.handoff())).toEqual([true, true, true])
  await app.evaluate((s) => s.fail())
  await page.clock.runFor(3000)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({
    ...retained,
    game: 'old.game',
    nextClosed: true,
    switching: false,
  })
  await app.evaluate((s) => s.close())
})

test('failure of a committed prior transport promotes the candidate before drain', async ({ page }) => {
  const app = await switching(page)
  await app.evaluate((s) => s.accept())
  await page.clock.runFor(2800)
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({
    ...live,
    owner: 'old',
    game: 'new.game',
    file: 'paused',
  })
  await app.evaluate((s) => s.lateClose())
  expect(await app.evaluate((s) => s.inspect())).toMatchObject({
    ...live,
    owner: 'new',
    game: 'new.game',
    file: 'reconnecting',
    generationChanged: true,
    switching: false,
  })
  await app.evaluate((s) => s.close())
})

for (const finish of ['notice', 'acknowledgement', 'timeout'] as const) {
  test(
    'game commits before a pending offer moves, then the old link releases by ' + finish,
    async ({ page }) => {
      const app = await switching(page)
      await page.clock.runFor(4600)
      expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...retained, game: 'new.game' })
      expect(await app.evaluate((s) => s.invalidCommit())).toEqual([false, false, false, false, true])
      await app.evaluate((s) => s.accept())
      await page.clock.runFor(120)
      const moved = {
        ...live,
        owner: 'new',
        generationChanged: true,
        file: 'reconnecting',
        nextClosed: false,
        switching: false,
        game: 'new.game',
      }
      expect(await app.evaluate((s) => s.inspect())).toMatchObject({
        ...moved,
        priorClosed: false,
        events: [
          'voice',
          'old.watch',
          'old.offer',
          'new.game',
          'old.pause',
          'new.resync',
          'new.query',
          'new.empty',
          'voice',
          'moved',
          'new.game',
        ],
      })
      await app.evaluate((s) => s.stale())
      expect(await app.evaluate((s) => s.inspect())).toMatchObject({
        ...moved,
        priorClosed: false,
        events: expect.arrayContaining(['new.watch']),
      })
      if (finish === 'notice') await app.evaluate((s) => s.notice())
      else if (finish === 'acknowledgement') await app.evaluate((s) => s.acknowledgement())
      else {
        await page.clock.runFor(2300)
        expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...moved, priorClosed: false })
        const remaining = await app.evaluate((s) => s.untilRelease())
        expect(remaining).toBeGreaterThan(1)
        await page.clock.runFor(remaining - 1)
        expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...moved, priorClosed: false })
        await page.clock.runFor(1)
      }
      // The retired link's onClose is itself a release trigger. A late event
      // must not make a missing notice handler or missing timer look correct.
      expect(await app.evaluate((s) => s.inspect())).toMatchObject({ ...moved, priorClosed: true })
      await app.evaluate((s) => s.lateClose())
      await page.clock.runFor(2500)
      const final = await app.evaluate((s) => s.inspect())
      expect(final).toMatchObject({ ...moved, priorClosed: true })
      expect(final.events.filter((e) => e === 'ack')).toHaveLength(finish === 'notice' ? 1 : 0)
      expect(final.events).not.toContain('silence')
      expect(await app.evaluate((s) => s.checkpoint())).toEqual({ file: 'paused', replies: ['new.resume'] })
      await app.evaluate((s) => s.close())
    },
  )
}

test('negotiations overlap, but neither a second registration nor stale release takes the current slot', async ({
  page,
}) => {
  const results = await page.evaluate(async () => {
    const { PeerLinks } = await import('/src/rtc/peerLinks.ts')
    const { Link } = await import('/src/rtc/rtcLink.ts')
    const links = new PeerLinks()
    const old = new Link([])
    const next = new Link([])
    old.peer = next.peer = 'same'
    links.track(old)
    links.track(next)
    const claimed = links.register(old)
    const blocked = !links.register(next) && links.current.get('same') === old
    links.finishNegotiation(old)
    const pending = links.pending.size === 1 && links.pending.has(next)
    const moved = links.release(old) && links.register(next)
    const stale = links.release(old)
    const preserved = links.current.get('same') === next && links.pending.has(next)
    links.release(next)
    old.close()
    next.close()
    return {
      claimed,
      blocked,
      pending,
      moved,
      stale,
      preserved,
      dead: links.register(old),
      size: links.current.size + links.pending.size,
    }
  })
  expect(results).toEqual({
    claimed: true,
    blocked: true,
    pending: true,
    moved: true,
    stale: false,
    preserved: true,
    dead: false,
    size: 0,
  })
})
