import { expect } from '@playwright/test'
import { test } from '../fixtures/signald'

test('permanent room proof uses the authenticated device key, not an untrusted hello field', async ({
  page,
  signald,
}) => {
  await page.goto('/mark.svg')
  const session = await page.evaluateHandle(async (server) => {
    const rtcUrl = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtcUrl)
    const rtcIdentityUrl = '/src/rtc/rtcIdentity.ts'
    const { deviceKey, nonce }: typeof import('../../src/rtc/rtcIdentity') = await import(rtcIdentityUrl)
    const ctx = new AudioContext()
    const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
    const key = await deviceKey()
    const token = nonce()
    let issued = 0,
      verified = 0
    const hostId = 'H'.repeat(32),
      guestId = 'G'.repeat(32)
    const verify = async (device: string, proof: string) => {
      if (proof !== token || device !== key || verified) throw Error()
      verified++
      return { userId: guestId, muted: true }
    }
    const opts = { server, allowLocal: true, lan: '', stun: [], track }
    const admission = {
      userId: guestId,
      hostId,
      invite: '',
      proof: async () => {
        issued++
        return token
      },
      verify,
    }
    const host = new Room(
      { name: 'host', avatar: '' },
      { ...opts, admission: { ...admission, userId: hostId } },
      () => {},
      () => {},
      () => {},
    )
    const stranger = new Room(
      { name: 'unverified', avatar: '' },
      opts,
      () => {},
      () => {},
      () => {},
    )
    const guest = new Room(
      { name: 'guest', avatar: '' },
      { ...opts, admission },
      () => {},
      () => {},
      () => {},
    )
    const replay = new Room(
      { name: 'replay', avatar: '' },
      { ...opts, admission },
      () => {},
      () => {},
      () => {},
    )
    host.create('group', 6)
    return {
      host,
      guest,
      stranger,
      replay,
      counts: () => [issued, verified],
      join: async (r: 'guest' | 'stranger' | 'replay') => {
        admission.invite = server + '#' + host.state.code
        return { guest, stranger, replay }[r].join(admission.invite)
      },
      muted: () => [
        host['links'].get(guest.state.me)?.remoteTrack.enabled,
        guest.state.members.find((m) => m.id === guest.state.me)?.silenced,
      ],
      silenced: (silence: boolean) => host.moderate(guestId, silence ? 'mute' : 'unmute'),
      kick: () => host.moderate(guestId, 'kick'),
      close: async () => {
        for (const room of [stranger, replay, guest, host]) await room.leave(true)
        await ctx.close()
      },
    }
  }, signald.url)
  try {
    await expect.poll(() => session.evaluate((s) => !!s.host.state.code)).toBe(true)
    expect(
      await session.evaluate((s) =>
        s.host.offer().then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false)
    await session.evaluate((s) => s.join('stranger'))
    await expect.poll(() => session.evaluate((s) => s.stranger.state.phase)).toBe('closed')
    expect(await session.evaluate((s) => s.host.state.members.length)).toBe(1)
    await session.evaluate((s) => s.join('guest'))
    await expect.poll(() => session.evaluate((s) => s.guest.state.phase)).toBe('connected')
    expect(await session.evaluate((s) => s.counts())).toEqual([1, 1])
    await session.evaluate((s) => {
      s.guest.setRoom('ignored', 2)
      s.host.setRoom('ignored', 1)
    })
    expect(await session.evaluate((s) => [s.host.state.name, s.guest.state.max])).toEqual(['group', 6])
    await session.evaluate((s) => s.host.setRoom('new group', 5))
    await expect
      .poll(() => session.evaluate((s) => [s.guest.state.name, s.guest.state.max]))
      .toEqual(['new group', 5])
    await expect.poll(() => session.evaluate((s) => s.muted())).toEqual([false, true])
    await session.evaluate((s) => s.silenced(false))
    await expect.poll(() => session.evaluate((s) => s.muted())).toEqual([true, false])
    await session.evaluate((s) => s.join('replay'))
    await expect.poll(() => session.evaluate((s) => s.replay.state.phase)).toBe('closed')
    expect(await session.evaluate((s) => s.host.state.members.length)).toBe(2)
    await session.evaluate((s) => s.kick())
    await expect.poll(() => session.evaluate((s) => s.guest.state.phase)).toBe('closed')
    expect(await session.evaluate((s) => s.host.state.members.length)).toBe(1)
  } finally {
    await session.evaluate((s) => s.close())
  }
})

test('chat image re-encoding and recall stay bound to authenticated sender', async ({ page }) => {
  await page.route('**/image-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>test</title>' }),
  )
  await page.goto('/image-test')
  const session = await page.evaluateHandle(async () => {
    const rtcUrl = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtcUrl)
    const chatImageUrl = '/src/chat/chatImage.ts'
    const { validImage }: typeof import('../../src/chat/chatImage') = await import(chatImageUrl)
    const ctx = new AudioContext()
    const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
    const [host, guest] = ['h', 'g'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { track, allowLocal: true, stun: [], server: '', lan: '' },
          () => {},
          () => {},
          () => {},
        ),
    )
    host.create('friends', 3)
    await guest.join(await host.offer())
    await host.accept(guest.state.answer)
    return {
      host,
      guest,
      async sample() {
        const canvas = document.createElement('canvas')
        canvas.width = 1600
        canvas.height = 800
        const context = canvas.getContext('2d')!
        context.fillStyle = 'orange'
        context.fillRect(0, 0, 1600, 800)
        const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'))
        await host.sendImage(new File([blob], 'photo.png', { type: 'image/png' }))
        const msg = host.state.messages.at(-1)!
        const altered = atob(msg.image!.split(',')[1]).replace(
          /\xff\xc0\x00\x11\x08../s,
          '\xff\xc0\x00\x11\x08\xff\xff',
        )
        return {
          id: msg.id,
          size: msg.image!.length,
          valid: validImage(msg.image),
          invalid: [
            validImage('https://example.test'),
            validImage('data:image/svg+xml;base64,QQ=='),
            validImage('data:image/jpeg;base64,' + btoa(altered)),
          ],
        }
      },
      close: async () => {
        await Promise.all([host.leave(true), guest.leave(true)])
        await ctx.close()
      },
    }
  })
  try {
    await expect.poll(() => session.evaluate((s) => s.guest.state.phase)).toBe('connected')
    const sample = await session.evaluate((s) => s.sample())
    expect(sample).toMatchObject({ valid: true, invalid: [false, false, false] })
    expect(sample.size).toBeLessThanOrEqual(34000)
    const id = sample.id
    await expect
      .poll(() => session.evaluate((s, id) => !!s.guest.state.messages.find((m) => m.id === id)?.image, id))
      .toBe(true)
    await session.evaluate(({ host, guest }, id) => {
      guest.recall(id)
      guest['links'].get(host.state.me)!.send({ type: 'recall', from: host.state.me, id })
      guest.send('after forgery')
    }, id)
    await expect.poll(() => session.evaluate((s) => s.host.state.messages.at(-1)?.text)).toBe('after forgery')
    expect(
      await session.evaluate((s, id) => !!s.host.state.messages.find((m) => m.id === id)?.image, id),
    ).toBe(true)
    await session.evaluate((s, id) => s.host.recall(id), id)
    await expect
      .poll(() => session.evaluate((s, id) => s.guest.state.messages.find((m) => m.id === id)?.recalled, id))
      .toBe(true)
    expect(
      await session.evaluate((s, id) => !!s.guest.state.messages.find((m) => m.id === id)?.image, id),
    ).toBe(false)
  } finally {
    await session.evaluate((s) => s.close())
  }
})
