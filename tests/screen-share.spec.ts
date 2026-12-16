import { expect, test, type Browser, type Page } from '@playwright/test'

async function player(page: Page, name: string) {
  await page.route('**/screen-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Screen</title>' }),
  )
  await page.goto('/screen-test')
  const client = await page.evaluateHandle(async (name) => {
    const path = '/src/rtc.ts'
    const { Room }: typeof import('../src/rtc') = await import(path)
    const audio = new AudioContext()
    const tone = audio.createOscillator()
    const mic = audio.createMediaStreamDestination()
    tone.connect(mic)
    tone.start()
    const room = new Room(
      { name, avatar: '' },
      { allowLocal: true, stun: [], server: '', lan: '', track: mic.stream.getAudioTracks()[0] },
      () => {},
      () => {},
      () => {},
    )
    if (name === 'A') room.create('Sharing', 4)

    // Replace only the OS picker. Use a real capture track and RTC codecs.
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    const ctx = canvas.getContext('2d')!
    const picker = {
      mode: 'allow',
      reverse: false,
      release: () => {},
      tracks: [] as MediaStreamTrack[],
      audio: [] as unknown[],
      video: undefined as DisplayMediaStreamOptions['video'],
    }
    let frame = 0
    window.setInterval(() => {
      ctx.fillStyle = picker.reverse ? 'black' : 'white'
      ctx.fillRect(0, 0, 320, 180)
      ctx.fillStyle = picker.reverse ? 'white' : 'black'
      ctx.fillRect(160, 0, 160, 180)
      ctx.fillRect((frame++ * 7) % 160, 0, 30, 20)
    }, 70)
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      picker.audio.push(options?.audio)
      picker.video = options?.video
      if (picker.mode === 'deny') throw new DOMException('Cancelled', 'NotAllowedError')
      if (picker.mode === 'defer')
        await new Promise<void>((resolve) => {
          picker.release = resolve
        })
      const stream = canvas.captureStream(30)
      picker.tracks.push(stream.getVideoTracks()[0])
      return stream
    }
    return {
      picker,
      room,
      pc: (peer: string) => room['links'].get(peer)!.pc,
      sending: (peer: string) =>
        room['links']
          .get(peer)!
          .pc.getSenders()
          .some((s) => s.track?.kind === 'video'),
    }
  }, name)
  return { client, id: await client.evaluate(({ room }) => room.state.me) }
}

type Player = Awaited<ReturnType<typeof player>>

async function join(a: Player, b: Player) {
  const offer = await a.client.evaluate(({ room }) => room.offer())
  const answer = await b.client.evaluate(async ({ room }, code) => {
    await room.join(code)
    return room.state.answer
  }, offer)
  await a.client.evaluate(({ room }, code) => room.accept(code), answer)
  await expect.poll(() => b.client.evaluate(({ room }) => room.state.phase)).toBe('connected')
}

async function setup(browser: Browser, page: Page, count: number, run: (players: Player[]) => Promise<void>) {
  const guests = await Promise.all(Array.from({ length: count - 1 }, () => browser.newPage()))
  try {
    const players = await Promise.all([page, ...guests].map((p, i) => player(p, 'ABCD'[i])))
    for (const guest of players.slice(1)) await join(players[0], guest)
    await Promise.all(
      players.map(({ client }) =>
        expect
          .poll(() =>
            client.evaluate(
              ({ room }) =>
                [...room['links'].values()].filter((l) => l.active && l.screen.readyState === 'open').length,
            ),
          )
          .toBe(count - 1),
      ),
    )
    await run(players)
  } finally {
    await Promise.all(guests.map((p) => p.close()))
  }
}

async function watch(viewer: Player, sender: Player) {
  await expect
    .poll(() => viewer.client.evaluate(({ room }) => room.state.screen?.available))
    .toEqual([sender.id])
  await viewer.client.evaluate(({ room }, peer) => room.screens.watch(peer), sender.id)
  await expect
    .poll(() =>
      sender.client.evaluate(({ room }, peer) => room.state.screen?.viewers.includes(peer), viewer.id),
    )
    .toBe(true)
}

async function noAccess(viewer: Player, sender: Player) {
  expect(
    await viewer.client.evaluate(({ room }, peer) => {
      try {
        room.screens.watch(peer)
      } catch {
        /* The presenter did not invite us. */
      }
      return [room.state.screen?.available ?? [], !!room.state.screen?.watching]
    }, sender.id),
  ).toEqual([[], false])
  expect(await sender.client.evaluate(({ sending }, peer) => sending(peer), viewer.id)).toBe(false)
}

async function encoding(sender: Player, viewer: Player, fps: number, bitrate: number) {
  await expect
    .poll(() =>
      sender.client.evaluate(({ room }, peer) => {
        const sender = room['links'].get(peer)!.video.sender
        const params = sender.getParameters().encodings[0]
        return sender.track && [params.maxFramerate, params.maxBitrate]
      }, viewer.id),
    )
    .toEqual([fps, bitrate])
}

test('1080p30 honors the shared upload cap and live changes keep the same source and viewers', async ({
  browser,
  page,
}) => {
  await setup(browser, page, 4, async ([a, b, c, d]) => {
    await a.client.evaluate(({ room }, ids) => room.screens.start(ids, '1080p30'), [b.id, c.id, d.id])
    expect(await a.client.evaluate(({ picker }) => picker.video)).toMatchObject({
      width: { max: 1920 },
      height: { max: 1080 },
      frameRate: { max: 30 },
    })
    await watch(b, a)
    await encoding(a, b, 30, 4_000_000)
    await a.client.evaluate(({ room }) => room.screens.setQuality('480p15'))
    await encoding(a, b, 15, 666_666)
    await watch(c, a)
    await encoding(a, c, 15, 666_666)
    await a.client.evaluate(({ room }) => room.screens.setQuality('720p30'))
    for (const viewer of [b, c]) await encoding(a, viewer, 30, 2_666_666)
    expect(
      await a.client.evaluate(
        ({ room, picker, sending }, peer) => [
          room.state.screen?.quality,
          room.state.screen?.adjusting,
          room.state.screen?.viewers,
          picker.tracks.length,
          picker.tracks[0] === room.state.screen?.local,
          sending(peer),
        ],
        d.id,
      ),
    ).toEqual(['720p30', false, [b.id, c.id], 1, true, false])
    await a.client.evaluate(({ room }) => room.screens.stop())
  })
})

test('a late capture resize keeps 480p within bounds and preserves the voice ceiling', async ({
  browser,
  page,
}) => {
  await setup(browser, page, 2, async ([a, b]) => {
    await a.client.evaluate(({ room }, id) => room.screens.start([id], '1080p30'), b.id)
    await watch(b, a)
    await encoding(a, b, 30, 6_000_000)
    // Chromium can report the requested size until the next captured frame.
    const resize = (width: number, height: number) =>
      a.client.evaluate(
        ({ picker }, size) => {
          picker.tracks[0].getSettings = () => size
        },
        { width, height },
      )
    const settings = () =>
      a.client.evaluate(({ room, pc }, id) => {
        const video = room['links'].get(id)!.video.sender
        const audio = pc(id)
          .getSenders()
          .find((s) => s.track?.kind === 'audio')!
        return [
          video.getParameters().encodings[0].scaleResolutionDownBy,
          audio.getParameters().encodings[0].maxBitrate,
        ]
      }, b.id)
    await resize(854, 480)
    await a.client.evaluate(({ room }) => room.screens.setQuality('480p15'))
    await encoding(a, b, 15, 800_000)
    expect(await settings()).toEqual([1, 256000])
    await resize(1280, 720)
    await expect.poll(settings).toEqual([1.5, 256000])
    await resize(854, 480)
    await expect.poll(settings).toEqual([1, 256000])
  })
})

test('only selected direct viewers can opt in, decode changing frames and opt out independently of audio', async ({
  browser,
  page,
}) => {
  await setup(browser, page, 3, async ([a, b, c]) => {
    const probe = await b.client.evaluateHandle(({ room, pc }, peer) => {
      const original = pc(peer)
      const sound = original.getReceivers().find((r) => r.track.kind === 'audio')!.track
      const video = document.createElement('video')
      video.muted = true
      video.autoplay = true
      document.body.append(video)
      const sample = document.createElement('canvas')
      sample.width = 2
      sample.height = 1
      const ctx = sample.getContext('2d', { willReadFrequently: true })!
      return {
        async audio() {
          if (pc(peer) !== original || sound.readyState !== 'live') return 0
          const stats = await original.getStats()
          return (
            [...stats.values()].find((row) => row.type === 'inbound-rtp' && row.kind === 'audio')
              ?.packetsReceived ?? 0
          )
        },
        show() {
          video.srcObject = new MediaStream([room.state.screen!.watching!.track])
        },
        contrast() {
          if (video.readyState < 2) return 0
          ctx.drawImage(video, 0, 0, 2, 1)
          const pixels = ctx.getImageData(0, 0, 2, 1).data
          return pixels[0] - pixels[4]
        },
      }
    }, a.id)
    await expect.poll(() => probe.evaluate((p) => p.audio())).toBeGreaterThan(0)
    await a.client.evaluate(({ room }, peer) => room.screens.start([peer]), b.id)
    await expect.poll(() => b.client.evaluate(({ room }) => room.state.screen?.available)).toEqual([a.id])
    expect(
      await a.client.evaluate(
        ({ picker, room, sending }, id) => [picker.audio, room.state.screen?.audience, sending(id)],
        b.id,
      ),
    ).toEqual([[false], [b.id], false])
    await noAccess(c, a)
    // Even with a copy of B's offer, C is outside the presenter's selected audience.
    const token = await b.client.evaluate(({ room }, peer) => room.screens['peers'].get(peer)!.offer, a.id)
    expect(token).toBeTruthy()
    await c.client.evaluate(
      ({ room }, { peer, token }) => room['links'].get(peer)!.screen.send('watch ' + token),
      { peer: a.id, token },
    )
    await watch(b, a)
    expect(await a.client.evaluate(({ picker }) => picker.video)).toMatchObject({
      width: { max: 1280 },
      height: { max: 720 },
      frameRate: { max: 15 },
    })
    await encoding(a, b, 15, 1_500_000)
    await probe.evaluate((p) => p.show())
    await expect.poll(() => probe.evaluate((p) => p.contrast()), { timeout: 10000 }).toBeGreaterThan(150)
    const late = await browser.newPage()
    try {
      const d = await player(late, 'D')
      await join(a, d)
      await a.client.evaluate(({ picker }) => {
        picker.reverse = true
      })
      await expect.poll(() => probe.evaluate((p) => p.contrast())).toBeLessThan(-150)
      await noAccess(c, a)
      await noAccess(d, a)
      expect(await a.client.evaluate(({ room }) => room.state.screen?.viewers)).toEqual([b.id])
      const count = await probe.evaluate((p) => p.audio())
      await b.client.evaluate(({ room }) => room.screens.unwatch())
      await expect
        .poll(() =>
          a.client.evaluate(({ room, sending }, id) => [room.state.screen?.viewers, sending(id)], b.id),
        )
        .toEqual([[], false])
      await watch(b, a)
      await a.client.evaluate(({ room }) => room.screens.stop())
      expect(await a.client.evaluate(({ picker }) => picker.tracks[0].readyState)).toBe('ended')
      await expect
        .poll(() =>
          b.client.evaluate(({ room }) => [
            !!room.state.screen?.watching,
            room.state.screen?.available ?? [],
          ]),
        )
        .toEqual([false, []])
      await expect.poll(() => probe.evaluate((p) => p.audio())).toBeGreaterThan(count)
    } finally {
      await late.close()
    }
  })
})

test('host handoff keeps an authorized stream, system stop and leaving end capture', async ({
  browser,
  page,
}) => {
  await setup(browser, page, 3, async ([a, b, c]) => {
    await b.client.evaluate(({ room }, ids) => room.screens.start(ids), [a.id, c.id])
    await watch(a, b)
    await watch(c, b)
    await a.client.evaluate(({ room }) => room.leave())
    await expect.poll(() => b.client.evaluate(({ room }) => room.state.screen?.viewers)).toEqual([c.id])
    await expect
      .poll(() => c.client.evaluate(({ room }) => [room.state.host, room.state.screen?.watching?.peer]))
      .toEqual([b.id, b.id])
    await b.client.evaluate(({ picker }) => {
      // MediaStreamTrack.stop() alone does not fire the browser's ended event.
      const track = picker.tracks[0]
      track.stop()
      track.dispatchEvent(new Event('ended'))
    })
    await expect
      .poll(() =>
        c.client.evaluate(({ room }) => [!!room.state.screen?.watching, room.state.screen?.available ?? []]),
      )
      .toEqual([false, []])
    await b.client.evaluate(({ room }, peer) => room.screens.start([peer]), c.id)
    await watch(c, b)
    expect(
      await b.client.evaluate(({ room, picker }) => {
        void room.leave()
        return picker.tracks.map((t) => t.readyState)
      }),
    ).toEqual(['ended', 'ended'])
    await expect
      .poll(() => c.client.evaluate(({ room }) => [room.state.host, !!room.state.screen?.watching]))
      .toEqual([c.id, false])
  })
})

test('picker denial and late completion after leaving never publish capture', async ({ browser, page }) => {
  await setup(browser, page, 2, async ([a, b]) => {
    await expect(
      a.client.evaluate(({ room, picker }, peer) => {
        picker.mode = 'deny'
        return room.screens.start([peer])
      }, b.id),
    ).rejects.toThrow()
    expect(
      await a.client.evaluate(
        ({ room, picker, sending }, peer) => [
          !!room.state.screen?.picking,
          !!room.state.screen?.local,
          picker.tracks.length,
          sending(peer),
        ],
        b.id,
      ),
    ).toEqual([false, false, 0, false])
    const states = await a.client.evaluate(async ({ room, picker }, peer) => {
      picker.mode = 'defer'
      const pending = room.screens.start([peer]).catch(() => {})
      const picking = room.state.screen?.picking
      await room.leave()
      picker.release()
      await pending
      return [picking, room.state.phase, picker.tracks.map((t) => t.readyState)]
    }, b.id)
    expect(states).toEqual([true, 'closed', ['ended']])
    expect(await b.client.evaluate(({ room }) => room.state.screen?.available ?? [])).toEqual([])
  })
})
