import { expect, test } from '@playwright/test'
import type { Member, RoomState } from '../../src/contract'
import type { GameAdapter } from '../../src/game/adapters/adapter'
import { gameAdapters } from '../../src/game/adapters/registry'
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
    elapse(ms: number) {
      now += ms
    },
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
    link.received(peer, query)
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
    link.received({ ...peer, ip: old }, new Uint8Array())
    peer.ip = member(3).ip
    advance(1000, 'passive')
    link.received({ ...peer, ip: old }, new Uint8Array())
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

function lanFrame(peer: Member, local: Member, kind: 'announce' | 'close', counter = 1) {
  const packet = new Uint8Array(kind === 'announce' ? 74 : 36)
  const view = new DataView(packet.buffer)
  packet.set(war3Query(peer.ip, local.ip)!.subarray(0, packet.length))
  view.setUint16(2, packet.length)
  view.setUint16(24, packet.length - 20)
  packet[29] = kind === 'announce' ? 0x30 : 0x33
  view.setUint16(30, packet.length - 28, true)
  view.setUint32(kind === 'announce' ? 40 : 32, counter, true)
  return packet
}

test('periodic native searches cannot continually push a due unicast query past a tray wake-up', () => {
  const peer = member(2)
  const adapter = war3.connect(member(1).ip, peer, 0)!
  adapter.localActivity!(0)
  expect(adapter.poll!(999)).toBeUndefined()
  for (let now = 3000; now <= 15_000; now += 3000) {
    // A delayed timer and a new native broadcast are processed together.
    adapter.localActivity!(now)
    expect(adapter.poll!(now)).toBeDefined()
    expect(adapter.poll!(now + 1)).toBeUndefined()
  }
})

test('ongoing broadcasts cannot suppress directed discovery forever when the LAN list stays empty', () => {
  const local = member(1),
    peer = member(2)
  const adapter = war3.connect(local.ip, peer, 0)!
  const broadcast = lanFrame(peer, local, 'announce')
  broadcast.fill(255, 16, 20)
  expect(adapter.poll!(0)).toBeDefined()
  for (let now = 1000; now < 9000; now += 1000) {
    adapter.received!(broadcast, now)
    expect(adapter.poll!(now)).toBeUndefined()
  }
  expect(adapter.poll!(9000)).toBeDefined()
})

test('discovery evidence is local, peer-specific, temporary and cleared by a matching lobby close', () => {
  const {
    link,
    members: [local, peer, other],
    advance,
    elapse,
    sent,
  } = setup(3)
  const update = lanFrame(peer, local, 'announce')
  try {
    link.received(peer, update)
    expect(link.discovery(peer.id)).toBe('idle')
    const search = war3Query(local.ip, peer.ip)!
    search[36] = 26
    link.outgoing(search)
    advance(2000)
    expect(link.discovery(peer.id)).toBe('incompatible')
    elapse(13_000)
    expect(link.discovery(peer.id)).toBe('idle')
    advance(0)
    expect(link.discovery(peer.id)).toBe('searching')
    expect(link.discovery(other.id)).toBe('idle')
    // A mismatched version, another player's source or a truncated frame
    // does not count, even if the packet reached the desktop bridge.
    const incompatible = update.slice()
    incompatible[36] = 26
    link.received(peer, incompatible)
    link.received(peer, lanFrame(other, local, 'announce'))
    link.received(peer, update.subarray(0, 73))
    expect(link.discovery(peer.id)).toBe('searching')
    link.received(peer, update)
    expect(link.discovery(peer.id)).toBe('announcement')
    expect(link.discovery(other.id)).toBe('idle')
    advance(3000)
    expect(sent).toEqual([peer.id, other.id])
    link.received(peer, lanFrame(peer, local, 'close'))
    expect(link.discovery(peer.id)).toBe('searching')
    advance(250)
    expect(sent).toEqual([peer.id, other.id, peer.id])
    // Recreated room with the same host. A delayed close for its previous
    // lobby must not clear this announcement.
    link.received(peer, lanFrame(peer, local, 'announce', 2))
    link.received(peer, lanFrame(peer, local, 'close', 1))
    elapse(7999)
    expect(link.discovery(peer.id)).toBe('announcement')
    elapse(1)
    expect(link.discovery(peer.id)).toBe('searching')
    elapse(7000)
    expect(link.discovery(peer.id)).toBe('idle')
    link.close()
    expect(link.discovery(peer.id)).toBe('idle')
  } finally {
    link.close()
  }
})

test('a new route, reconnect or reused address cannot inherit an old announcement or its quiet period', () => {
  const {
    link,
    members: [local, peer],
    state,
    advance,
    sent,
  } = setup(2)
  const update = lanFrame(peer, local, 'announce')
  try {
    peer.path = 'turn'
    advance(0)
    link.received(peer, update)
    expect(link.discovery(peer.id)).toBe('announcement')
    peer.path = 'direct'
    expect(link.discovery(peer.id)).toBe('idle')
    advance(2999)
    expect(sent).toEqual([peer.id])
    advance(1)
    expect(sent).toEqual([peer.id, peer.id])
    expect(link.discovery(peer.id)).toBe('searching')
    link.received(peer, update)
    // A stats sample is not a path switch.
    peer.path = 'nat'
    advance(500)
    expect(link.discovery(peer.id)).toBe('announcement')
    peer.path = 'relay'
    peer.via = 'p3'
    advance(2500)
    expect(link.discovery(peer.id)).toBe('searching')
    link.received(peer, update)
    peer.via = 'p4'
    expect(link.discovery(peer.id)).toBe('idle')
    advance(3000)
    expect(sent).toHaveLength(4)
    link.received(peer, update)
    peer.status = 'reconnecting'
    advance(250)
    expect(link.discovery(peer.id)).toBe('idle')
    peer.status = 'connected'
    advance(250)
    expect(link.discovery(peer.id)).toBe('searching')
    link.received(peer, update)
    peer.game = false
    expect(link.discovery(peer.id)).toBe('idle')
    const replacement = { ...member(3), ip: peer.ip }
    state.members = [local, replacement]
    advance(250)
    expect(link.discovery(peer.id)).toBe('idle')
    expect(link.discovery(replacement.id)).toBe('searching')
    expect(sent.at(-1)).toBe(replacement.id)
    state.phase = 'closed'
    expect(link.discovery(replacement.id)).toBe('idle')
  } finally {
    link.close()
  }
})

test('a native heartbeat after a suspended timer cannot revive expired packet-only observations', () => {
  const {
    link,
    members: [local, peer],
    advance,
    elapse,
  } = setup(2)
  try {
    link.outgoing(war3Query(local.ip, peer.ip)!)
    elapse(14_000)
    link.received(peer, lanFrame(peer, local, 'announce'))
    expect(link.discovery(peer.id)).toBe('announcement')
    elapse(1000)
    expect(link.discovery(peer.id)).toBe('idle')
    advance(0)
    expect(link.discovery(peer.id)).toBe('searching')
    link.activity('war3', false)
    expect(link.discovery(peer.id)).toBe('idle')
  } finally {
    link.close()
  }
})

test('eight-player discovery stays fair within the shared budget over 30 simulated minutes', () => {
  for (const background of [false, true]) {
    const { link, members, elapse, advance, sent } = setup(8)
    const query = war3Query(members[0].ip, members[1].ip)!
    const step = background ? 3000 : 250
    let burst = 0
    try {
      for (let now = 0; now < 30 * 60_000; now += step) {
        const previous = sent.length
        if (now) elapse(step)
        // In the delayed case only the incoming native search wakes this
        // scheduler. No intervening ticks, endpoint hints or announcements.
        if (now % 1000 === 0) link.outgoing(query)
        else advance(0)
        burst = Math.max(burst, sent.length - previous)
      }
      const counts = members.slice(1).map((m) => sent.filter((id) => id === m.id).length)
      expect(burst).toBe(background ? 4 : 1)
      expect(sent).toHaveLength(background ? 599 * 4 : 600 * 7)
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1)
      expect(Math.min(...counts)).toBe(background ? 342 : 600)
      link.close()
      const count = sent.length
      advance(60_000)
      link.outgoing(query)
      expect(sent).toHaveLength(count)
    } finally {
      link.close()
    }
  }
})

test('an additional active game rule uses the existing registry, peer consent and route generation', () => {
  const events: string[] = []
  const demo: GameAdapter = {
    id: 'demo',
    identifyLocal: (packet) => (packet[0] === 7 ? 'active' : undefined),
    connect(_, { id }) {
      events.push('open ' + id)
      let found = false
      return {
        poll: () => (found ? undefined : Uint8Array.of(8)),
        received(packet) {
          if (packet[0] === 9) found = true
        },
        discovery: () => (found ? 'announcement' : 'searching'),
        routeChanged() {
          found = false
          events.push('reset ' + id)
        },
        close: () => events.push('close ' + id),
      }
    },
  }
  const {
    link,
    members: [, peer, other],
    sent,
    elapse,
  } = setup(3, [...gameAdapters, demo])
  try {
    other.game = false
    link.received(peer, Uint8Array.of(9))
    link.outgoing(Uint8Array.of(0))
    expect(events).toEqual([])
    link.outgoing(Uint8Array.of(7))
    expect(sent).toEqual([peer.id])
    expect(events).toEqual(['open p2'])
    expect(link.discovery(other.id, 'demo')).toBe('idle')
    link.received(peer, Uint8Array.of(9))
    expect(link.discovery(peer.id, 'demo')).toBe('announcement')
    expect(link.discovery(peer.id, 'war3')).toBe('idle')
    peer.gameGeneration = (peer.gameGeneration ?? 0) + 1
    expect(link.discovery(peer.id, 'demo')).toBe('idle')
    elapse(250)
    link.outgoing(Uint8Array.of(7))
    expect(link.discovery(peer.id, 'demo')).toBe('searching')
    expect(sent).toEqual([peer.id, peer.id])
    other.game = true
    peer.game = false
    elapse(250)
    link.outgoing(Uint8Array.of(7))
    expect(sent).toEqual([peer.id, peer.id, other.id])
    link.activity('demo', false)
    expect(events).toEqual(['open p2', 'reset p2', 'close p2', 'open p3', 'close p3'])
    expect(link.discovery(other.id, 'demo')).toBe('idle')
    expect(gameAdapters.map((adapter) => adapter.id)).not.toContain('demo')
  } finally {
    link.close()
  }
})
