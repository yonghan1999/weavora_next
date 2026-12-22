import { setTimeout as delay } from 'node:timers/promises'
import { expect } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { enter, player, setup } from '../fixtures/clubPlayers'

// Opt in to real time. A fake clock would bypass the center's renewal,
// temporary-login idle deadline and the browser's native media statistics.
const minutes = Number(process.env.WEAVORA_TEST_SESSION_MINUTES || 0)
if (!Number.isInteger(minutes) || minutes < 0 || minutes > 180)
  throw Error('WEAVORA_TEST_SESSION_MINUTES must be an integer from 0 to 180')

if (minutes)
  test('an active saved room keeps a temporary login and both original media paths alive', async ({
    club,
    browser,
    page,
  }) => {
    const duration = minutes * 60_000
    test.setTimeout(duration + 70_000)
    const other = await browser.newPage()
    const [owner, guest] = await Promise.all([player(club, page, 'River'), player(club, other, 'Sky')])
    const id = await setup(owner, guest)
    const sessions = [await enter(owner, id), await enter(guest, id)]
    const probes = await Promise.all(
      sessions.map((s) =>
        s.evaluateHandle(async (session) => {
          const { room, lease, events } = session
          const [initial] = room['links'].values()
          const epoch = lease.claim.epoch
          const mine = room.state.members.find((m) => m.id === room.state.me)!.ip
          const sound = await session.tone()
          room.flags({ game: true })
          let prior = 0
          return {
            sample: async () => {
              const current = room['links'].get(initial.peer)
              const stats = await initial.pc.getStats()
              let packets = 0
              for (const r of stats.values())
                if (r.type === 'inbound-rtp' && r.kind === 'audio') packets += r.packetsReceived ?? 0
              return {
                connected:
                  room.state.phase === 'connected' &&
                  !events.removed &&
                  !events.reconnect &&
                  !lease.warning &&
                  !room.state.error,
                same:
                  lease.claim.epoch === epoch &&
                  mine === room.state.members.find((m) => m.id === room.state.me)?.ip &&
                  initial === current &&
                  initial.pc.connectionState === 'connected' &&
                  !initial.turn,
                audio: packets > prior && sound(),
                packets,
              }
            },
            send: (seq: number) => {
              events.received.length = 0
              room.send('Round ' + seq)
            },
            game: (seq: number) => {
              room.game(initial.peer, new Uint8Array(96).fill(1 + (seq % 250)))
              return (
                events.received.includes(1 + (seq % 250)) &&
                room.state.messages.some((m) => m.text === 'Round ' + seq && m.from === initial.peer)
              )
            },
            record: (packets: number) => {
              prior = packets
            },
          }
        }),
      ),
    )
    const started = Date.now()
    let samples = 0
    let lastMinute = -1
    try {
      for (;;) {
        const elapsed = Date.now() - started
        await Promise.all(probes.map((p) => p.evaluate((m, i) => m.send(i), samples)))
        await expect
          .poll(() => Promise.all(probes.map((p) => p.evaluate((m, i) => m.game(i), samples))), {
            timeout: 5000,
          })
          .toEqual([true, true])
        const reports = await Promise.all(
          probes.map(async (p) => {
            await expect
              .poll(() => p.evaluate(async (m) => m.sample()), { timeout: 5000 })
              .toMatchObject({ connected: true, same: true, audio: true })
            const sample = await p.evaluate(async (m) => m.sample())
            await p.evaluate((m, n) => m.record(n), sample.packets)
            return sample.packets
          }),
        )
        samples++
        if (lastMinute !== Math.floor(elapsed / 60000) || elapsed >= duration) {
          lastMinute = Math.floor(elapsed / 60000)
          console.log('Active session', {
            seconds: Math.round(elapsed / 1000),
            samples,
            receivedAudioPackets: reports,
          })
        }
        if (elapsed >= duration) break
        // Leave normal application polling in charge of the actual login.
        await delay(Math.min(15_000, duration - elapsed))
      }
      for (const person of [owner, guest]) {
        expect(
          await person.evaluate(
            async ({ client }, roomId) =>
              (await client.rooms()).rooms.some((room) => room.id === roomId && room.online),
            id,
          ),
        ).toBe(true)
      }
    } finally {
      for (const s of sessions.reverse()) await s.evaluate((session) => session.close())
      await other.close()
    }
  })
