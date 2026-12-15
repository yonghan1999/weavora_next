import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { expect, test } from '@playwright/test'

// Return a single RFC 8489 XOR-MAPPED-ADDRESS for loopback Binding requests.
// The supplied address is fixture data only. No remote description is set,
// so the browser never sends connectivity checks to that address.
async function responder(mapped: number) {
  const server = createSocket('udp4')
  const cookie = 0x2112a442
  const ports = new Set<number>()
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
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x0101, 0)
    reply.writeUInt16BE(12, 2)
    message.copy(reply, 4, 4, 20) // cookie and transaction ID
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(8, 22)
    reply.writeUInt8(1, 25) // IPv4
    reply.writeUInt16BE(sender.port ^ (cookie >>> 16), 26)
    reply.writeUInt32BE((mapped ^ cookie) >>> 0, 28)
    server.send(reply, sender.port, sender.address)
  })
  server.bind(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'stun:127.0.0.1:' + server.address().port,
    ports,
    close: () => server.close(),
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
          const { diagnose }: typeof import('../src/stun') = await import('/src/stun.ts')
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

test('a signed manual offer carries the ICE socket’s own mapped UDP endpoint', async ({ page }) => {
  const server = await responder(0x08080808)
  try {
    await page.goto('/mark.svg')
    const port = await page.evaluate(async (url) => {
      const { Room }: typeof import('../src/rtc') = await import('/src/rtc.ts')
      const { verify }: typeof import('../src/rtcIdentity') = await import('/src/rtcIdentity.ts')
      const audio = new AudioContext()
      const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
      const host = new Room(
        { name: 'Host', avatar: '' },
        { stun: [url], server: '', lan: '', track },
        () => {},
        () => {},
        () => {},
      )
      try {
        host.create('STUN', 2)
        const { sdp } = await verify(await host.offer())
        if (!host.state.publicCandidate) throw Error('Public mapping was not surfaced in the invitation')
        const mapped = sdp.match(/^a=candidate:\S+ \d+ udp \d+ 8\.8\.8\.8 (\d+) typ srflx\b/im)
        return Number(mapped?.[1])
      } finally {
        host.leave()
        await audio.close()
      }
    }, server.url)
    expect(server.ports.has(port)).toBe(true)
  } finally {
    server.close()
  }
})
