import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { expect, test, type Page } from '@playwright/test'
import { candidateSummary } from '../../src/network/stun'

test('candidate summary compares mapped ports for a single public IPv4 address only', () => {
  const mapped = (ip: string, port: number) =>
    'a=candidate:1 1 udp 123 ' + ip + ' ' + port + ' typ srflx raddr 0.0.0.0 rport 0'
  const hidden = [
    'a=candidate:2 1 udp 123 device.local 9001 typ host',
    'a=candidate:3 1 tcp 123 8.8.8.8 9 typ host tcptype active',
    mapped('192.168.0.1', 9002),
    mapped('100.64.0.1', 9003),
    mapped('100.64.0.1', 9004),
    mapped('8.8.8.8', 0),
  ].join('\r\n')
  expect(candidateSummary(hidden)).toEqual({ families: [], multiplePorts: false })
  const both = [
    hidden,
    mapped('2400:3200::1', 9005),
    mapped('2400:3200::1', 9006),
    'a=candidate:4 1 udp 123 8.8.8.8 9007 typ host',
    mapped('8.8.8.8', 9008),
    mapped('8.8.8.8', 9008),
    mapped('1.1.1.1', 9009),
  ].join('\n')
  expect(candidateSummary(both)).toEqual({ families: ['IPv4', 'IPv6'], multiplePorts: false })
  expect(candidateSummary(both + '\n' + mapped('8.8.8.8', 9010))).toEqual({
    families: ['IPv4', 'IPv6'],
    multiplePorts: true,
  })
})

// Return a single RFC 8489 XOR-MAPPED-ADDRESS for loopback Binding requests.
// The supplied address is fixture data only. Offers with synthetic mappings
// are never applied as remote descriptions, so no checks target those IPs.
async function responder(mapped: number | null, delayMs = 0) {
  const server = createSocket('udp4')
  const cookie = 0x2112a442
  const ports = new Set<number>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  server.on('message', (message, sender) => {
    if (
      sender.address !== '127.0.0.1' ||
      message.length < 20 ||
      message.readUInt16BE(0) !== 0x0001 ||
      message.readUInt16BE(2) !== message.length - 20 ||
      message.readUInt32BE(4) !== cookie
    )
      return
    ports.add(sender.port)
    if (mapped === null) return
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x0101, 0)
    reply.writeUInt16BE(12, 2)
    message.copy(reply, 4, 4, 20) // cookie and transaction ID
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(8, 22)
    reply.writeUInt8(1, 25) // IPv4
    reply.writeUInt16BE(sender.port ^ (cookie >>> 16), 26)
    reply.writeUInt32BE((mapped ^ cookie) >>> 0, 28)
    const send = () => server.send(reply, sender.port, sender.address)
    if (!delayMs) return send()
    const timer = setTimeout(() => {
      timers.delete(timer)
      send()
    }, delayMs)
    timers.add(timer)
  })
  server.bind(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'stun:127.0.0.1:' + server.address().port,
    ports,
    close: () => {
      for (const timer of timers) clearTimeout(timer)
      server.close()
    },
  }
}

for (const mapping of [
  { name: 'public IPv4', ip: 0x08080808, status: 'ok', addresses: ['8.8.8.8'] },
  { name: 'CGNAT', ip: 0x64400001, status: 'private', addresses: [] },
]) {
  test(
    'WebRTC obtains and classifies a ' + mapping.name + ' mapping via local UDP STUN',
    async ({ page }) => {
      const server = await responder(mapping.ip)
      try {
        await page.goto('/mark.svg')
        const [result] = await page.evaluate(async (url) => {
          const { diagnose }: typeof import('../../src/network/stun') = await import('/src/network/stun.ts')
          return diagnose([url])
        }, server.url)
        expect(server.ports.size).toBeGreaterThan(0)
        expect(result.url).toBe(server.url)
        expect(result.status).toBe(mapping.status)
        expect(result.addresses).toEqual(mapping.addresses)
        if (mapping.status === 'ok') expect(result.ms).toEqual(expect.any(Number))
      } finally {
        server.close()
      }
    },
  )
}

async function signedOffer(page: Page, stun: string[]) {
  await page.goto('/mark.svg')
  return page.evaluate(async (stun) => {
    const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
    const { verify }: typeof import('../../src/rtc/rtcIdentity') = await import('/src/rtc/rtcIdentity.ts')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const host = new Room(
      { name: 'Host', avatar: '' },
      { stun, server: '', lan: '', track },
      () => {},
      () => {},
      () => {},
    )
    try {
      host.create('STUN', 2)
      const start = performance.now()
      const { sdp } = await verify(await host.offer())
      const mapped = sdp.match(/^a=candidate:\S+ \d+ udp \d+ ([\d.]+) (\d+) typ srflx\b/im)
      return {
        status: host.state.inviteStatus,
        sdp,
        address: mapped?.[1],
        port: Number(mapped?.[2]),
        elapsed: performance.now() - start,
      }
    } finally {
      host.leave()
      await audio.close()
    }
  }, stun)
}

test('a signed manual offer carries the ICE socket’s own mapped UDP endpoint', async ({ page }) => {
  const server = await responder(0x08080808)
  try {
    const offer = await signedOffer(page, [server.url])
    expect(offer).toMatchObject({ status: 'public', address: '8.8.8.8' })
    expect(server.ports.has(offer.port)).toBe(true)
  } finally {
    server.close()
  }
})

test('a silent STUN endpoint does not hide a working mapping in the same offer', async ({ page }) => {
  const silent = await responder(null)
  const working = await responder(0x08080808)
  try {
    const offer = await signedOffer(page, [silent.url, working.url])
    expect(silent.ports.size).toBeGreaterThan(0)
    expect(working.ports.has(offer.port)).toBe(true)
    expect(offer).toMatchObject({ status: 'public', address: '8.8.8.8' })
    // A usable mapping should finish the offer well before the full timeout.
    expect(offer.elapsed).toBeLessThan(5500)
  } finally {
    silent.close()
    working.close()
  }
})

test('a mapping arriving after the old 5.5 s cutoff is included before signing', async ({ page }) => {
  const server = await responder(0x08080808, 6100)
  try {
    const offer = await signedOffer(page, [server.url])
    expect(offer.elapsed).toBeGreaterThan(5500)
    expect(offer).toMatchObject({ status: 'public', address: '8.8.8.8' })
    expect(server.ports.has(offer.port)).toBe(true)
  } finally {
    server.close()
  }
})

test('a CGNAT-only STUN mapping is diagnosed locally and excluded from the signed invitation', async ({
  page,
}) => {
  const server = await responder(0x64400001)
  try {
    const offer = await signedOffer(page, [server.url])
    expect(server.ports.size).toBeGreaterThan(0)
    expect(offer.status).toBe('private')
    expect(offer.address).toBeUndefined()
    expect(offer.sdp).not.toMatch(/a=candidate:|100\.64\.0\.1|\.local\b/)
  } finally {
    server.close()
  }
})

test('changing STUN invalidates pending invitations and allows a new offer in the same room', async ({
  page,
}) => {
  const server = await responder(0x08080808)
  try {
    await page.goto('/mark.svg')
    const result = await page.evaluate(async (url) => {
      const { Room }: typeof import('../../src/rtc/rtc') = await import('/src/rtc/rtc.ts')
      const { verify }: typeof import('../../src/rtc/rtcIdentity') = await import('/src/rtc/rtcIdentity.ts')
      const audio = new AudioContext()
      const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
      const room = (name: string) =>
        new Room(
          { name, avatar: '' },
          { allowLocal: true, stun: [], server: '', lan: '', track },
          () => {},
          () => {},
          () => {},
        )
      const host = room('Host'),
        guest = room('Guest'),
        fresh = room('Fresh')
      try {
        host.create('STUN', 2)
        await guest.join(await host.offer())
        const oldAnswer = guest.state.answer
        const initial = host.state.inviteStatus
        host.setStun([url])
        const invalidated = !host.state.invite && !host.state.expires
        guest.leave()

        const replacement = await host.offer()
        const staleRejected = await host.accept(oldAnswer).then(
          () => false,
          () => true,
        )
        const updated = host.state.inviteStatus
        host.setStun([url])
        const retained = host.state.invite === replacement
        const { sdp } = await verify(replacement)
        const mapped = sdp.match(/^a=candidate:\S+ \d+ udp \d+ 8\.8\.8\.8 (\d+) typ srflx\b/im)

        // Only exchange local candidates when connecting two actual peers.
        host.setStun([])
        const revokedAgain = !host.state.invite && !host.state.expires
        await fresh.join(await host.offer())
        await host.accept(fresh.state.answer)
        for (let i = 0; i < 100 && fresh.state.phase !== 'connected'; i++)
          await new Promise((resolve) => setTimeout(resolve, 30))
        return {
          initial,
          invalidated,
          staleRejected,
          updated,
          retained,
          port: Number(mapped?.[1]),
          revokedAgain,
          connected: fresh.state.phase === 'connected' && fresh.state.host === host.state.me,
        }
      } finally {
        host.leave()
        guest.leave()
        fresh.leave()
        await audio.close()
      }
    }, server.url)
    expect(result).toMatchObject({
      initial: 'off',
      invalidated: true,
      staleRejected: true,
      updated: 'public',
      retained: true,
      revokedAgain: true,
      connected: true,
    })
    expect(server.ports.has(result.port)).toBe(true)
  } finally {
    server.close()
  }
})
