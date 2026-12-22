import { expect, test } from '@playwright/test'
import type { Link } from '../../src/rtc/rtcLink'

test('the previous host chooses a single reachable successor, even under channel pressure', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const cases = await page.evaluate(async () => {
    const path = '/src/rooms/hostTransfer.ts'
    const { HostTransfer }: typeof import('../../src/rooms/hostTransfer') = await import(path)
    const outcomes = []
    for (const rejection of ['hostBans', 'handoff', 'none']) {
      const handoffs: string[] = []
      const bans: string[] = []
      const players = ['B', 'C', 'D'].map((peer) => ({
        link: {
          peer,
          send(packet: Record<string, unknown>) {
            if (
              peer === 'B' &&
              packet.type === rejection &&
              (packet.type === 'hostBans' || packet.host === 'B')
            )
              return false
            if (packet.type === 'handoff') handoffs.push(peer + '->' + packet.host)
            if (packet.type === 'hostBans') bans.push(peer)
            return true
          },
        } as Link,
      }))
      const transfer = new HostTransfer(() => players, new Set(['key']), false)
      transfer.start(true)
      await transfer.finished
      outcomes.push({ handoffs, bans })
    }
    return outcomes
  })
  expect(cases).toEqual([
    { handoffs: ['C->C', 'B->C', 'D->C'], bans: ['C'] },
    { handoffs: ['C->C', 'B->C', 'D->C'], bans: ['B', 'C'] },
    { handoffs: ['B->B', 'C->B', 'D->B'], bans: ['B'] },
  ])
})

test('a one-sided path report cannot win and a lost acknowledgement cannot trigger a second election', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rooms/hostTransfer.ts'
    const { HostTransfer }: typeof import('../../src/rooms/hostTransfer') = await import(path)
    let token = ''
    const hosts: string[] = []
    const players = ['B', 'C', 'D'].map((peer) => ({
      link: {
        peer,
        send(packet: Record<string, unknown>) {
          if (packet.type === 'survey') token = String(packet.token)
          if (packet.type === 'handoff') hosts.push(String(packet.host))
          return true
        },
      } as Link,
    }))
    const transfer = new HostTransfer(() => players, new Set(), false)
    transfer.start(false)
    transfer.receive('B', { type: 'directPeers', token, paths: ['C', 'D'] })
    transfer.receive('C', { type: 'directPeers', token, paths: ['B', 'D'] })
    transfer.receive('D', { type: 'directPeers', token, paths: ['C'] })
    transfer.receive('B', { type: 'acceptedHost', token })
    transfer.receive('C', { type: 'acceptedHost', token: 'stale' })
    transfer.receive('D', { type: 'directPeers', token, paths: ['B', 'C'] })
    await transfer.finished
    return hosts
  })
  expect(result).toEqual(['C', 'C', 'C'])
})

test('a promoted host above .9 keeps the subnet and reuses the vacated .1 at full capacity', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const context = new AudioContext()
    const track = context.createMediaStreamDestination().stream.getAudioTracks()[0]
    const create = () =>
      new Room(
        { name: 'test', avatar: '' },
        { allowLocal: true, server: '', lan: '', stun: [], track },
        () => {},
        () => {},
        () => {},
      )
    const host = create(),
      guest = create()
    host.create('full', 12)
    const self = host.state.members[0]
    const members = [12, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => {
      const id = n === 12 ? self.id : String(n).padStart(22, '0')
      if (n !== 12) host['keys'].set(id, 'A'.repeat(87))
      return { ...self, id, ip: '10.7.9.' + n }
    })
    host.state = { ...host.state, members }
    await guest.join(await host.offer())
    await host.accept(guest.state.answer)
    for (let i = 0; i < 120 && guest.state.phase === 'waiting'; i++)
      await new Promise((resolve) => setTimeout(resolve, 25))
    const outcome = [
      guest.state.phase,
      guest.state.members.length,
      guest.state.members[0]?.ip,
      guest.state.members.find((m) => m.id === guest.state.me)?.ip,
    ]
    await guest.leave()
    await host.leave(true)
    await context.close()
    return outcome
  })
  expect(result).toEqual(['connected', 12, '10.7.9.12', '10.7.9.1'])
})
