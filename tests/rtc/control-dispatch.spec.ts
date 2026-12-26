import { expect, test, type Page } from '@playwright/test'
import type { Link } from '../../src/rtc/rtcLink'

async function controls(page: Page, saved = false) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(async (saved) => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const me = 'm'.repeat(22),
      host = 'h'.repeat(22),
      member = 'g'.repeat(22)
    const room = new Room(
      { name: 'Local', avatar: '' },
      {
        lan: '',
        server: '',
        stun: [],
        track: new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0],
        admission: saved
          ? {
              userId: 'self',
              hostId: 'owner',
              invite: '',
              proof: async () => '',
              verify: async () => {
                throw Error('not used')
              },
            }
          : undefined,
      },
      () => {},
      () => {},
      () => {},
    )
    room.state.me = me
    room.state.host = host
    room.state.phase = 'connected'
    room.state.members = [me, host, member].map((id) => ({ ...room['me'], id, status: 'connected', ip: '' }))
    function link(id: string, selected = true) {
      const value = room['link'](id)
      if (selected && !room['connections'].register(value)) throw Error('occupied')
      value.active = true
      return value
    }
    const owner = link(host),
      peer = link(member),
      stale = link(host, false)
    const trace: string[] = []
    room['handoff'] = () => {
      trace.push('handoff')
    }
    room['trace'].clock = () => {
      trace.push('clock')
    }
    function send(link: Link, packet: object | string) {
      const data = typeof packet === 'string' ? packet : JSON.stringify(packet)
      link.onMessage!(new MessageEvent('message', { data }))
    }
    return {
      room,
      owner,
      peer,
      stale,
      send,
      trace,
      relay: (source: string, packet: Record<string, unknown>) => room['relay']['o'].control(source, packet),
    }
  }, saved)
}

test('host controls reject impostors and clock samples require the selected active link', async ({
  page,
}) => {
  const app = await controls(page)
  const result = await app.evaluate(({ room, owner, stale, peer, trace, send }) => {
    const key = 'k'.repeat(87)
    function exercise(link: Link) {
      send(link, { type: 'hostBans', keys: [key] })
      send(link, { type: 'handoff' })
      send(link, { type: 'tracePing' })
      return { banned: room['banned'].has(key), trace: [...trace] }
    }
    const old = exercise(stale)
    owner.active = false
    const pending = exercise(owner)
    owner.active = true
    send(peer, { type: 'hostBans', keys: [key], from: owner.peer })
    send(peer, { type: 'handoff', from: owner.peer })
    const forged = { banned: room['banned'].has(key), trace: [...trace] }
    const active = exercise(owner)
    send(peer, { type: 'tracePong' })
    return { old, pending, forged, active, afterPeerClock: trace }
  })
  const ignored = { banned: false, trace: [] }
  expect(result).toEqual({
    old: ignored,
    pending: ignored,
    forged: ignored,
    active: { banned: true, trace: ['handoff', 'clock'] },
    afterPeerClock: ['handoff', 'clock', 'clock'],
  })
})

test('saved rooms ignore temporary handoff and relayed control remains limited to authenticated members', async ({
  page,
}) => {
  const app = await controls(page, true)
  const result = await app.evaluate(({ room, owner, peer, send, relay, trace }) => {
    const host = owner.peer
    send(owner, { type: 'handoff' })
    relay(host, { type: 'hostBans', keys: ['k'.repeat(87)] })
    relay(host, { type: 'bye', kicked: true })
    relay('unknown', { type: 'chat', text: 'unknown' })
    peer.active = false
    send(peer, { type: 'chat', text: 'not admitted' })
    peer.active = true
    relay(peer.peer, { type: 'chat', from: host, text: 'via peer' })
    send(peer, { type: 'chat', from: host, text: 'direct' })
    return {
      trace,
      phase: room.state.phase,
      banned: room['banned'].size,
      messages: room.state.messages.map((m) => [m.from === peer.peer, m.text]),
    }
  })
  expect(result).toEqual({
    trace: [],
    phase: 'connected',
    banned: 0,
    messages: [
      [true, 'via peer'],
      [true, 'direct'],
    ],
  })
})

test('malformed control fails only its link, removes an active guest on a host, or closes on host error', async ({
  page,
}) => {
  const app = await controls(page)
  const result = await app.evaluate(({ room, owner, peer, send, trace }) => {
    room['failed'] = (link) => {
      if (link === peer) trace.push('failed')
    }
    room['remove'] = (id) => {
      if (id === peer.peer) trace.push('removed')
    }
    send(peer, '{')
    room.state.host = room.state.me
    peer.active = false
    send(peer, 'null')
    peer.active = true
    send(peer, '{')
    room.state.host = owner.peer
    send(owner, { type: 'hostBans', keys: ['bad'] })
    return { trace, phase: room.state.phase, error: room.state.error }
  })
  expect(result.trace).toEqual(['failed', 'failed', 'removed'])
  expect(result.phase).toBe('closed')
  expect(result.error).toContain('房间信息无效')
})
