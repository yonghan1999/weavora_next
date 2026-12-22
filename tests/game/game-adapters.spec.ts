import { expect, test } from '@playwright/test'
import type { Member, RoomState } from '../../src/contract'
import type { GameAdapter } from '../../src/game/adapters/adapter'
import { GameCoordinator } from '../../src/game/adapters/coordinator'
import { war3 } from '../../src/game/adapters/war3'
import { war3Query } from '../../src/game/adapters/war3/protocol'

function member(n: number): Member {
  return {
    id: 'p' + n,
    name: '',
    avatar: '',
    ip: '10.10.10.' + n,
    status: 'connected',
    muted: true,
    deaf: false,
    game: true,
  }
}

function setup(count: number, adapters?: GameAdapter[]) {
  let now = 0
  const members = Array.from({ length: count }, (_, i) => member(i + 1))
  const state = { me: 'p1', phase: 'connected', members } as RoomState
  const sent: string[] = []
  const room = { state, game: (id: string) => sent.push(id) }
  const link = new GameCoordinator(room, members[0].ip, adapters, () => now)
  return {
    link,
    state,
    members,
    sent,
    advance(ms: number, game = 'war3') {
      now += ms
      link.activity(game, true)
    },
  }
}

test('a full room shares a send budget and rotates peers even when background timers stall', () => {
  const { link, members, advance, sent } = setup(12)
  try {
    advance(0)
    for (let n = 0; n < 10; n++) {
      advance(249)
      expect(sent).toHaveLength(n + 1)
      advance(1)
    }
    const ids = members.slice(1).map((m) => m.id)
    expect(sent).toEqual(ids)
    // Only the two-second native heartbeats run while in the tray.
    advance(2000)
    expect(sent).toHaveLength(15)
    advance(2000)
    advance(2000)
    expect(sent.slice(11, 22)).toEqual(ids)
    const previous = sent.length
    advance(90_000)
    expect(sent).toHaveLength(previous + 4)
  } finally {
    link.close()
  }
})

test('only local game evidence activates assistance, with a grace period and version checks', () => {
  const {
    link,
    members: [local, peer],
    sent,
    advance,
  } = setup(2)
  const query = war3Query(local.ip, peer.ip)!
  const other = query.slice()
  other[36] = 26
  try {
    link.received(peer.id, peer.ip, query)
    link.outgoing(query.subarray(0, 43))
    link.activity('unregistered', true)
    expect(sent).toEqual([])
    link.outgoing(other)
    advance(2000) // UDP activity alone cannot override a known version mismatch.
    expect(sent).toEqual([])
    link.outgoing(query)
    advance(999)
    expect(sent).toEqual([])
    link.outgoing(query)
    advance(1)
    expect(sent).toEqual([peer.id])
    link.outgoing(other)
    advance(10_000)
    expect(sent).toEqual([peer.id])
    link.activity('war3', false)
    advance(2000)
    expect(sent).toEqual([peer.id, peer.id])
    link.outgoing(other)
    advance(16_000) // No off signal when the previous executable went undetected.
    expect(sent).toHaveLength(3)
  } finally {
    link.close()
  }
})

test('matching unicast and broadcast announcements postpone only their own host query', () => {
  const target = member(1).ip
  const peer = member(2)
  for (const destination of [
    [10, 10, 10, 1],
    [10, 10, 10, 255],
    [255, 255, 255, 255],
    [10, 10, 11, 255],
  ]) {
    const adapter = war3.connect(target, peer, 0)!
    const bytes = new Uint8Array(74)
    bytes.set(war3Query(peer.ip, target)!)
    bytes.set(destination, 16)
    bytes[3] = bytes.length
    bytes[25] = bytes.length - 20
    bytes[29] = 0x30
    bytes[30] = bytes.length - 28
    adapter.received!(bytes, 0)
    if (destination[2] === 11) expect(adapter.poll!(1000)).toBeDefined()
    else {
      adapter.localActivity!(500)
      expect(adapter.poll!(7999)).toBeUndefined()
      expect(adapter.poll!(8000)).toBeDefined()
    }
  }
})

test('a game without discovery follows member lifetimes and cleans up separately from other adapters', () => {
  const events: string[] = []
  const passive: GameAdapter = {
    id: 'passive',
    connect(_, { id, ip }) {
      events.push('open ' + ip)
      return {
        received: () => events.push('received ' + id),
        close: () => events.push('close ' + ip),
      }
    },
  }
  const broken: GameAdapter = {
    id: 'broken',
    connect() {
      throw Error('unsupported')
    },
  }
  const {
    link,
    state,
    members: [me, peer],
    sent,
    advance,
  } = setup(2, [passive, broken, war3])
  try {
    const old = peer.ip
    peer.game = false
    advance(0, 'passive')
    expect(events).toEqual([])
    peer.game = true
    advance(1000, 'broken')
    link.received(peer.id, old, new Uint8Array())
    peer.ip = member(3).ip
    advance(1000, 'passive')
    link.received(peer.id, old, new Uint8Array())
    peer.status = 'reconnecting'
    advance(1000, 'passive')
    expect(events).toEqual([
      'open ' + old,
      'received p2',
      'close ' + old,
      'open ' + peer.ip,
      'close ' + peer.ip,
    ])
    expect(sent).toEqual([])
    peer.status = 'connected'
    advance(1000)
    expect(sent).toEqual(['p2'])
    me.game = false
    advance(9000)
    me.game = true
    me.ip = member(4).ip
    advance(9000)
    expect(sent).toEqual(['p2'])
    me.ip = member(1).ip
    advance(1000)
    expect(sent).toEqual(['p2', 'p2'])
    state.phase = 'closed'
    advance(1000)
    expect(events.at(-1)).toBe('close ' + peer.ip)
    state.phase = 'connected'
    advance(10_000)
    expect(sent).toHaveLength(2)
  } finally {
    link.close()
  }
})

test('packet-only activity expires, and unrelated traffic cannot keep it alive', () => {
  const idle: GameAdapter = { id: 'idle', connect: () => ({}) }
  const {
    link,
    members: [me, peer],
    sent,
    advance,
  } = setup(2, [idle, war3])
  try {
    link.outgoing(war3Query(me.ip, peer.ip)!)
    advance(1500, 'idle')
    expect(sent).toHaveLength(1)
    link.outgoing(new Uint8Array(44))
    advance(15_000, 'idle')
    expect(sent).toHaveLength(1)
    link.close()
    advance(1000)
    expect(sent).toHaveLength(1)
  } finally {
    link.close()
  }
})
