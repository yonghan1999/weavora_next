import { expect, type Page } from '@playwright/test'
import { testPassword } from './clubServer'
import { testTurnUrl } from './turnConfig'

type Fixture = { attach(page: Page): Promise<void>; code(email: string): Promise<string> }
export const realTurn = !!(process.env.WEAVORA_TEST_TURN_SECRET && process.env.WEAVORA_TEST_TURN_PORT)
const center = 'wss://join.example.org/ws'

// Exercise the same account, lease and RTC objects as the application. Registration
// mail, signaling, and any optional coturn instance all stay on loopback.
export async function player(
  club: Fixture,
  page: Page,
  name: string,
  action: 'register' | 'login' = 'register',
) {
  const email = name.toLowerCase() + '@example.test'
  await club.attach(page)
  await page.goto('/mark.svg')
  if (action === 'register')
    await page.evaluate(
      async ({ email, center }) => {
        const accountUrl = '/src/account/account.ts'
        const { loginCode }: typeof import('../../src/account/account') = await import(accountUrl)
        await loginCode(center, email, 'register')
      },
      { email, center },
    )
  return page.evaluateHandle(
    async ({ email, code, name, center, turnUrl, password }) => {
      const accountUrl = '/src/account/account.ts'
      const { login }: typeof import('../../src/account/account') = await import(accountUrl)
      const roomLeaseUrl = '/src/rooms/roomLease.ts'
      const { RoomLease }: typeof import('../../src/rooms/roomLease') = await import(roomLeaseUrl)
      const rtcUrl = '/src/rtc/rtc.ts'
      const { Room }: typeof import('../../src/rtc/rtc') = await import(rtcUrl)
      const rtcTransportUrl = '/src/rtc/rtcTransport.ts'
      const { withoutCandidates }: typeof import('../../src/rtc/rtcTransport') = await import(rtcTransportUrl)
      const client = await login(
        center,
        email,
        code ? { action: 'register', code, name, password } : { action: 'login', password },
      )
      const ctx = new AudioContext()
      const destination = ctx.createMediaStreamDestination()
      const track = destination.stream.getAudioTracks()[0]
      const { candidateForTest } = window as unknown as {
        candidateForTest(alias: string, native: string): Promise<string>
      }
      // Extend the fixture's host aliasing to coturn's 127.0.0.1 candidates.
      // Its setRemoteDescription restores each original before native ICE.
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(c: RTCConfiguration = {}) {
          for (const server of c.iceServers ?? [])
            for (const url of [server.urls].flat()) {
              if (!turnUrl || url !== turnUrl) throw Error('Tests require local TURN')
            }
          super(c)
        }
        get localDescription(): RTCSessionDescription | null {
          const description = super.localDescription
          if (!description) return null
          const sdp = description.sdp.replace(/^a=candidate:.* typ relay.*$/gm, (line) => {
            const fields = line.split(' ')
            if (fields[4] !== '127.0.0.1') throw Error('Unexpected relay')
            fields[4] = '9.9.9.9'
            const alias = fields.join(' ').replace(/\s+(?:raddr|rport)\s+\S+/g, '')
            void candidateForTest(alias, line)
            return alias
          })
          return new RTCSessionDescription({ type: description.type, sdp })
        }
      }
      return {
        client,
        async enter(roomId: string, block: 'none' | 'all' | 'mesh' = 'none') {
          const lease = await RoomLease.acquire(client, roomId, new AbortController().signal)
          const events = { reconnect: false, removed: false, turn: 0, block, received: [] as number[] }
          const config = lease.network()
          const room = new Room(
            { name, avatar: '' },
            {
              ...config,
              server: center,
              lan: '',
              track,
              stun: [],
              turn: async () => {
                events.turn++
                return config.turn!()
              },
            },
            () => lease.changed(),
            () => {},
            (_id, packet) => events.received.push(packet[0]),
          )
          const link = room['link'].bind(room)
          room['link'] = (peer, servers) => {
            const fresh = link(peer, servers)
            const describe = fresh.describe.bind(fresh)
            fresh.describe = async (...args) => {
              const sdp = await describe(...args)
              if (fresh.turn || events.block === 'none' || (events.block === 'mesh' && !fresh.mesh))
                return sdp
              fresh.localCandidates = { families: [], multiplePorts: false }
              return withoutCandidates(sdp)
            }
            return fresh
          }
          lease.attach(room, {
            updated() {},
            reconnect() {
              events.reconnect = true
            },
            removed() {
              events.removed = true
            },
          })
          if (lease.host) room.create(lease.details.room.name, lease.details.room.max)
          else await room.join(lease.invite)
          return {
            room,
            lease,
            events,
            async tone() {
              const source = ctx.createOscillator()
              const gain = ctx.createGain()
              gain.gain.value = 0.03
              source.connect(gain).connect(destination)
              source.start()
              await ctx.resume()
              room.flags({ muted: false })
              const [link] = room['links'].values()
              const playout = new Audio()
              playout.muted = true
              const stream = new MediaStream([link.remoteTrack])
              playout.srcObject = stream
              await playout.play()
              const analyser = ctx.createAnalyser()
              ctx.createMediaStreamSource(stream).connect(analyser)
              return () => {
                const samples = new Float32Array(analyser.fftSize)
                analyser.getFloatTimeDomainData(samples)
                return !playout.paused && samples.some((n) => Math.abs(n) > 0.001)
              }
            },
            async close(graceful = false) {
              await lease.close(graceful)
              await room.leave(true)
            },
          }
        },
      }
    },
    {
      email,
      name,
      center,
      password: testPassword,
      code: action === 'register' ? await club.code(email) : undefined,
      turnUrl: realTurn ? testTurnUrl(Number(process.env.WEAVORA_TEST_TURN_PORT)) : '',
    },
  )
}
export type Player = Awaited<ReturnType<typeof player>>
export async function setup(owner: Player, ...others: Player[]) {
  const { roomId, invite } = await owner.evaluate(
    async ({ client }, max) => {
      const { room } = await client.call<{ room: { id: string } }>('rooms/create', { name: 'Live', max })
      const { invite } = await client.call<{ invite: string }>('rooms/invite', { roomId: room.id })
      return { roomId: room.id, invite }
    },
    Math.max(6, others.length + 1),
  )
  for (const other of others) {
    const userId = await other.evaluate(async ({ client }, invite) => {
      await client.call('rooms/join', { invite })
      return client.user.id
    }, invite)
    await owner.evaluate(({ client }, p) => client.call('rooms/approve', p), { roomId, userId })
  }
  return roomId
}
export async function enter(player: Player, roomId: string, block: 'none' | 'all' | 'mesh' = 'none') {
  const session = await player.evaluateHandle((p, { roomId, block }) => p.enter(roomId, block), {
    roomId,
    block,
  })
  await expect
    .poll(
      () =>
        session.evaluate(({ room, lease }) => ({
          phase: room.state.phase,
          ready: lease.host ? !!lease['lastEntry'] : !!room.state.host && room.state.members.length > 1,
          error: room.state.error,
          warning: lease.warning,
        })),
      { timeout: 20000 },
    )
    .toMatchObject({ phase: 'connected', ready: true, error: '', warning: '' })
  return session
}
