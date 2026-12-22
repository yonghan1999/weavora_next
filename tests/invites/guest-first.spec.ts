import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/signald'

function localNetwork() {
  // Use public aliases in the signed envelopes only. Native WebRTC can
  // receive only the original host candidates from this test context.
  const connections: RTCPeerConnection[] = []
  let applied = 0
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) {
      if (config?.iceServers?.length) throw Error('Unexpected external STUN')
      super(config)
      connections.push(this)
    }
    get localDescription() {
      const native = super.localDescription
      if (!native) return null
      const sdp = native.sdp.replace(/^a=candidate:.*$/gm, (line) => {
        const fields = line.split(/\s+/)
        if (fields[2].toLowerCase() !== 'udp' || fields[7] !== 'host') return line
        fields[4] = '8.8.8.8'
        const alias = fields.join(' ')
        localStorage.setItem('candidate:' + alias, line)
        return alias
      })
      return new RTCSessionDescription({ type: native.type, sdp })
    }
    async setRemoteDescription(description: RTCSessionDescriptionInit) {
      applied++
      const sdp = description.sdp!.replace(/^a=candidate:.*$/gm, (line) => {
        const original = localStorage.getItem('candidate:' + line)
        if (!original) throw Error('Unknown candidate')
        return original
      })
      await super.setRemoteDescription({ type: description.type, sdp })
    }
    async addIceCandidate() {
      throw Error('The test accepts only signed descriptions')
    }
  }

  return { applied: () => applied, connections }
}

test('manual internet invitation supports a guest offer and reopening the confirmation dialog', async ({
  page: host,
  context,
}) => {
  const guest = await context.newPage()
  const requests: string[] = []
  await guest.route('https://center.example.org/**', (route) => {
    requests.push(route.request().url())
    return route.abort()
  })
  await host.routeWebSocket('wss://center.example.org/**', () => {})
  await guest.routeWebSocket('wss://center.example.org/**', (ws) => {
    requests.push(ws.url())
  })
  const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
  for (const [page, name] of [
    [host, '风间'],
    [guest, '星野'],
  ] as const) {
    await page.addInitScript((settings) => localStorage.setItem('weavora', JSON.stringify(settings)), {
      name,
      stun: '',
      signalMode: page === host ? 'off' : 'auto',
      center: 'wss://center.example.org/ws',
    })
    await page.goto('/')
    await signIntoLobby(page, name)
    await expect(page.getByText('房间大厅')).toBeVisible()
    await page.evaluate(localNetwork)
  }
  await button(host, '创建房间').click()
  await host.getByLabel('房间名称').fill('周末联机')
  await button(host, '创建并进入').click()
  await button(host, '邀请队友').click()
  await button(host, '手动交换').click()
  const invite = await host.getByLabel('邀请', { exact: true }).inputValue()
  await guest.getByPlaceholder('粘贴完整邀请').fill(invite)
  await button(guest, '加入').click()
  const toggle = guest.getByRole('switch', { name: '由我发起连接' })
  await expect(toggle).not.toBeChecked()
  await toggle.check()
  await button(guest, '确认加入').click()
  const request = await guest.getByLabel('连接请求', { exact: true }).inputValue()
  await host.getByPlaceholder('在这里粘贴应答').fill(request)
  await button(host, '确认连接').click()
  const response = await host.getByLabel('确认码', { exact: true }).inputValue()
  await button(host, '关闭弹窗').click()
  await button(host, '邀请队友').click()
  await expect(host.getByLabel('确认码', { exact: true })).toHaveValue(response)
  await guest.getByPlaceholder('在这里粘贴房主确认码').fill(response)
  await button(guest, '确认连接').click()
  await expect(guest.getByText('欢迎来到 周末联机')).toBeVisible({ timeout: 10000 })
  await expect(host.locator('dialog')).toHaveCount(0)
  await expect(host.locator('.roster')).toContainText('星野')
  // Taking over a manually joined room must not publish it through the
  // guest's preferred public service or leave an unusable auto-invite tab.
  await button(host, '离开房间').click()
  await button(host, '确认离开').click()
  await button(guest, '邀请队友').click({ timeout: 15_000 })
  await expect(button(guest, '自动邀请')).toHaveCount(0)
  await expect(guest.getByLabel('邀请', { exact: true })).toHaveValue(/^WV1\./, { timeout: 12_000 })
  expect(requests).toEqual([])
})

async function setup(page: Page) {
  await page.goto('/mark.svg')
  const transport = await page.evaluateHandle(localNetwork)
  return page.evaluateHandle(async ({ applied, connections }) => {
    const rtc = '/src/rtc/rtc.ts'
    const identity = '/src/rtc/rtcIdentity.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc)
    const { verify, sign, nonce }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const room = (name: string, allowLocal = false) =>
      new Room(
        { name, avatar: '' },
        { stun: [], lan: '', server: '', track, allowLocal },
        () => {},
        () => {},
        () => {},
      )
    const host = room('Host')
    const guest = room('Guest')
    host.create('Test', 2, '房主口令')
    async function request(password = '房主口令') {
      await guest.join(await host.offer(), password, true)
      if (!guest.state.guestRequest) throw Error('Missing signed guest request')
      return guest.state.guestRequest
    }
    return {
      host,
      guest,
      room,
      request,
      verify,
      sign,
      nonce,
      applied,
      cleared: () =>
        !guest.state.guestRequest &&
        !host.state.hostResponse &&
        connections.every((pc) => pc.connectionState === 'closed'),
    }
  }, transport)
}

test('guest-first admission still checks the password and discards denied links', async ({ page }) => {
  const peers = await setup(page)
  const envelopes = await peers.evaluate(async ({ host, guest, request, verify }) => {
    const packet = await request('错误口令')
    const offer = await verify(packet)
    await host.accept(packet)
    const response = host.state.hostResponse!
    const answer = await verify(response)
    await guest.accept(response)
    return {
      guestOffer:
        offer.type === 'offer' && offer.mode === 'manual' && offer.to === host.state.me && !!offer.confirmBy,
      hostAnswer: answer.type === 'answer' && answer.mode === 'manual' && answer.from === host.state.me,
      leaked: JSON.stringify([offer, answer]).includes('口令'),
    }
  })
  expect(envelopes).toEqual({ guestOffer: true, hostAnswer: true, leaked: false })
  await expect.poll(() => peers.evaluate(({ guest }) => guest.state.phase)).toBe('closed')
  expect(await peers.evaluate(({ guest }) => guest.state.error)).toContain('密码')
  expect(await peers.evaluate(({ host }) => host.state.members.length)).toBe(1)
  await expect.poll(() => peers.evaluate((p) => p.cleared())).toBe(true)
})

test('a response signed by another device cannot impersonate the invited host', async ({ page, browser }) => {
  const peers = await setup(page)
  const response = await peers.evaluate(async ({ host, request }) => {
    await host.accept(await request())
    return host.state.hostResponse!
  })
  // Another context has its own IndexedDB identity. Keep every other field,
  // including the original host ID, the ICE credentials and the fingerprint.
  const other = await browser.newPage()
  try {
    await other.goto('/mark.svg')
    const forged = await other.evaluate(async (packet) => {
      const identity = '/src/rtc/rtcIdentity.ts'
      const { verify, sign }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
      const { key, ...body } = await verify(packet)
      const fake = await sign(body)
      if ((await verify(fake)).key === key) throw Error('Expected a different signing key')
      return fake
    }, response)
    const before = await peers.evaluate((p) => p.applied())
    await expect(peers.evaluate(({ guest }, packet) => guest.accept(packet), forged)).rejects.toThrow(/邀请/)
    expect(await peers.evaluate((p) => p.applied())).toBe(before)
    expect(await peers.evaluate(({ host }) => host.state.members.length)).toBe(1)
  } finally {
    await other.close()
  }
})

test('a revoked guest request cannot consume the replacement invitation', async ({ page }) => {
  const peers = await setup(page)
  const stale = await peers.evaluate(async ({ host, request }) => {
    const packet = await request()
    host.revoke()
    await host.offer()
    return packet
  })
  const replacement = await peers.evaluate(({ host }) => host.state.invite)
  await expect(peers.evaluate(({ host }, packet) => host.accept(packet), stale)).rejects.toThrow(/邀请/)
  expect(
    await peers.evaluate(
      ({ host }, invite) => !!invite && host.state.invite === invite && !host.state.hostResponse,
      replacement,
    ),
  ).toBe(true)
})

test('replayed guest requests and expired host responses never install a new remote description', async ({
  page,
}) => {
  await page.clock.install()
  const peers = await setup(page)
  const exchange = await peers.evaluate(async ({ host, request, verify }) => {
    const packet = await request()
    await host.accept(packet)
    const response = host.state.hostResponse!
    return { packet, response, expires: (await verify(response)).expires }
  })
  const before = await peers.evaluate((p) => p.applied())
  await expect(peers.evaluate(({ host }, packet) => host.accept(packet), exchange.packet)).rejects.toThrow(
    /邀请/,
  )
  await page.clock.setFixedTime(new Date(exchange.expires + 1))
  await expect(
    peers.evaluate(({ guest }, packet) => guest.accept(packet), exchange.response),
  ).rejects.toThrow(/过期/)
  expect(await peers.evaluate((p) => p.applied())).toBe(before)
  expect(
    await peers.evaluate(({ host, guest, cleared }) => {
      host.revoke()
      guest.leave()
      return cleared()
    }),
  ).toBe(true)
})

test('an expired guest request cannot consume the still-valid host invitation', async ({ page }) => {
  await page.clock.install()
  const peers = await setup(page)
  const packet = await peers.evaluate((p) => p.request())
  await page.clock.fastForward(91_000)
  await expect(peers.evaluate(({ host }, data) => host.accept(data), packet)).rejects.toThrow(/过期/)
  expect(
    await peers.evaluate(({ host }) => !!host.state.invite && host.state.hostResponse === undefined),
  ).toBe(true)
})

test('an unanswered confirmation expires and releases both pending transports', async ({ page }) => {
  await page.clock.install()
  const peers = await setup(page)
  const packet = await peers.evaluate((p) => p.request())
  await page.clock.fastForward(30_000)
  await peers.evaluate(({ host }, data) => host.accept(data), packet)
  expect(
    await peers.evaluate(
      ({ host, guest }) =>
        !!host.state.hostResponse &&
        !!guest.state.guestRequest &&
        host.state.answerDeadline === guest.state.answerDeadline,
    ),
  ).toBe(true)
  await page.clock.fastForward(61_000)
  expect(await peers.evaluate(({ guest }) => guest.state.phase)).toBe('closed')
  expect(await peers.evaluate(({ host }) => host.state.phase)).toBe('connected')
  expect(await peers.evaluate((p) => p.cleared())).toBe(true)
})

test('signed manual invitations require the current network mode and an explicit transport', async ({
  page,
}) => {
  const peers = await setup(page)
  const result = await peers.evaluate(async ({ host, room, verify, sign, applied }) => {
    const { key, ...offer } = await verify(await host.offer())
    const lan = room('Local', true)
    lan.create('Local', 2)
    const local = await lan.offer()
    const disabled = async (invite: string, allowLocal = false, reverse = false) => {
      const peer = room('Other', allowLocal)
      await peer.join(invite, '', reverse).catch(() => {})
      return !peer.state.guestRequest && !peer.state.answer && peer.state.phase === 'closed'
    }
    const without = (field: keyof typeof offer) => {
      const partial: Partial<typeof offer> = { ...offer }
      delete partial[field]
      return sign(partial as typeof offer)
    }
    return {
      mode: offer.mode,
      local: offer.local,
      ipv6: offer.ipv6,
      missingMode: await disabled(await without('mode')),
      missingScope: await disabled(await without('local'), false, true),
      missingTransport: await disabled(await without('ipv6')),
      lanReverse: await disabled(local, true, true),
      wanInLan: await disabled(host.state.invite, true),
      lanInWan: await disabled(local),
      applied: applied(),
    }
  })
  expect(result).toEqual({
    mode: 'manual',
    local: false,
    ipv6: null,
    missingMode: true,
    missingScope: true,
    missingTransport: true,
    lanReverse: true,
    wanInLan: true,
    lanInWan: true,
    applied: 0,
  })
})

test('misdirected or incomplete requests leave the manual invitation usable', async ({ page }) => {
  const peers = await setup(page)
  const result = await peers.evaluate(async ({ host, request, verify, sign, applied }) => {
    const packet = await request()
    const { key, confirmBy, ...body } = await verify(packet)
    for (const invalid of [
      await sign(body),
      await sign({ ...body, mode: 'mesh' }),
      await sign({ ...body, confirmBy, to: body.from }),
      await sign({ ...body, confirmBy, round: 1 }),
    ]) {
      await host.accept(invalid).catch(() => {})
      if (!host.state.invite || applied()) return false
    }
    await host.accept(packet)
    return !!host.state.hostResponse
  })
  expect(result).toBe(true)
})

test('automatic WAN answers require a signed round and retries bind the previous call', async ({ page }) => {
  const peers = await setup(page)
  const result = await peers.evaluate(async ({ host, guest, verify, sign, nonce }) => {
    await guest.join(await host.offer())
    const { key, ...answer } = await verify(guest.state.answer)
    const accepts = async (changes: Partial<typeof answer>) => {
      const packet = await sign({ ...answer, mode: 'signal', ...changes })
      return verify(packet).then(
        () => true,
        () => false,
      )
    }
    return {
      missing: await accepts({}),
      first: await accepts({ round: 1 }),
      unbound: await accepts({ round: 2 }),
      reused: await accepts({ round: 2, previous: answer.call }),
      retry: await accepts({ round: 2, previous: answer.call, call: nonce() }),
    }
  })
  expect(result).toEqual({ missing: false, first: true, unbound: false, reused: false, retry: true })
})

test('automatic invitations stop before ICE retries for full rooms and removed devices', async ({
  page,
  signald,
}) => {
  await page.goto('/mark.svg')
  const network = await page.evaluateHandle(localNetwork)
  const result = await page.evaluate(
    async ({ signal, network }) => {
      const rtc = '/src/rtc/rtc.ts'
      const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc)
      const server = 'wss://join.example/ws'
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL) {
          if (String(url) !== server) throw Error('Unexpected signaling endpoint')
          super(signal)
        }
      }
      const audio = new AudioContext()
      const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
      const [host, member, full, banned] = ['Host', 'Member', 'Full', 'Banned'].map(
        (name) =>
          new Room(
            { name, avatar: '' },
            { stun: [], lan: '', server, track },
            () => {},
            () => {},
            () => {},
          ),
      )
      const wait = async (ok: () => boolean) => {
        for (let i = 0; i < 200; i++) {
          if (ok()) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        throw Error('Admission did not finish promptly')
      }
      host.create('Games', 2)
      await wait(() => !!host.state.code)
      const first = host.state.code
      await member.join(server + '#' + first)
      await wait(() => member.state.phase === 'connected')
      const before = network.connections.length
      await full.join(server + '#' + first)
      await wait(() => full.state.phase === 'closed')
      host.kick(member.state.me)
      await wait(() => !!host.state.code && host.state.code !== first)
      // The next client has the same persisted browser device key as Member.
      await banned.join(server + '#' + host.state.code)
      await wait(() => banned.state.phase === 'closed')
      host.leave()
      await audio.close()
      return [full.state.error, banned.state.error, network.connections.length - before]
    },
    { signal: signald.url, network },
  )
  expect(result).toEqual(['房间人数已满', '你已被房主移出房间', 4])
})
