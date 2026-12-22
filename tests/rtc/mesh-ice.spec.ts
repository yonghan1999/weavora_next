import { expect, test } from '@playwright/test'

test('signed port hints are bounded and restricted to direct online rounds', async ({ page }) => {
  await page.goto('/mark.svg')
  const accepted = await page.evaluate(async () => {
    const identity = '/src/rtc/rtcIdentity.ts'
    const { nonce, sign, verify }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
    const offer: import('../../src/rtc/rtcIdentity').Description = {
      from: nonce(),
      to: '',
      room: nonce(),
      call: nonce(),
      salt: nonce(),
      expires: Date.now() + 60000,
      sdp: 'v=0\r\na=fingerprint:sha-256 AB\r\n',
      local: false,
      type: 'offer',
      mode: 'signal',
      ipv6: null,
      round: 1,
    }
    const retry = { previous: nonce(), to: nonce(), salt: undefined, noDiscovery: true }
    return Promise.all(
      [
        { warmPeers: 10, noDiscovery: true },
        { ...retry, round: 2 },
        { warmPeers: 0 },
        { warmPeers: 1.5 },
        { warmPeers: 11 },
        { ...retry, round: 2, warmPeers: 1 },
        { ...retry, round: 3 },
        { noDiscovery: false },
        { noDiscovery: true, local: true, round: undefined },
        { type: 'answer', salt: undefined, to: nonce(), warmPeers: 1 },
      ].map(async (fields) => {
        const packet = await sign({ ...offer, ...fields } as typeof offer)
        return verify(packet).then(
          () => true,
          () => false,
        )
      }),
    )
  })
  expect(accepted).toEqual([true, true, false, false, false, false, false, false, false, false])
})

test('signed mesh mappings arriving before the answer are applied once and bound to the peer call', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const identity = '/src/rtc/rtcIdentity.ts'
    const late = '/src/rtc/rtcCandidates.ts'
    const { deviceKey, nonce, signIce, verifyIce }: typeof import('../../src/rtc/rtcIdentity') = await import(
      identity
    )
    const { CandidateUpdates }: typeof import('../../src/rtc/rtcCandidates') = await import(late)
    const d: import('../../src/rtc/rtcIdentity').Verified = {
      from: nonce(),
      to: nonce(),
      room: nonce(),
      call: nonce(),
      key: await deviceKey(),
      expires: Date.now() + 60000,
      sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      local: false,
      type: 'answer',
      mode: 'mesh',
      ipv6: null,
    }
    const line = 'a=candidate:1 1 udp 1685921535 8.8.8.8 40000 typ srflx'
    const packet = await signIce(d, d.key, JSON.stringify([[0, line]]))
    const rejected = await Promise.all(
      [
        { to: nonce() },
        { room: nonce() },
        { call: nonce() },
        { turn: true as const },
        { local: true },
        { mode: 'manual' as const },
        { mode: 'signal' as const, round: 1 as const },
        { round: 1 as const },
      ].map((change) =>
        verifyIce({ ...d, ...change }, packet).then(
          () => false,
          () => true,
        ),
      ),
    )
    const calls: RTCIceCandidateInit[] = []
    let notify!: () => void
    const applied = new Promise<void>((resolve) => {
      notify = resolve
    })
    const pc = Object.assign(new EventTarget(), {
      remoteDescription: d,
      addIceCandidate: async (candidate: RTCIceCandidateInit) => {
        calls.push(candidate)
        notify()
      },
    })
    const updates = new CandidateUpdates({ pc } as unknown as import('../../src/rtc/rtcLink').Link, d)
    await updates.receive(packet)
    const early = calls.length
    updates.verified(d)
    await applied
    await updates.receive(packet.replace('40000', '41000'))
    await updates.receive(packet)
    updates.stop()
    return { early, calls, rejected: rejected.every(Boolean) }
  })
  expect(result).toEqual({
    early: 0,
    rejected: true,
    calls: [{ sdpMLineIndex: 0, candidate: 'candidate:1 1 udp 1685921535 8.8.8.8 40000 typ srflx' }],
  })
})

test('only opted-in direct internet mesh links use incremental gathering', async ({ page }) => {
  await page.goto('/mark.svg')
  const flags = await page.evaluate(async () => {
    const linkPath = '/src/rtc/rtcLink.ts'
    const transportPath = '/src/rtc/rtcTransport.ts'
    const { Link }: typeof import('../../src/rtc/rtcLink') = await import(linkPath)
    const { Transport }: typeof import('../../src/rtc/rtcTransport') = await import(transportPath)
    const original = Transport.prototype.describe
    const flags: boolean[] = []
    Transport.prototype.describe = async (...args) => {
      flags.push(!!args[4])
      return ''
    }
    try {
      for (const [mesh, fastMesh, internet, turn] of [
        [true, true, true, false],
        [true, false, true, false],
        [false, true, true, false],
        [true, true, false, false],
        [true, true, true, true],
      ] as const) {
        const link = new Link(
          [],
          internet,
          turn ? [{ urls: 'turn:127.0.0.1', username: 'test', credential: 'test' }] : [],
        )
        link.mesh = mesh
        link.fastMesh = fastMesh
        try {
          await link.describe()
        } finally {
          link.close()
        }
      }
    } finally {
      Transport.prototype.describe = original
    }
    return flags
  })
  expect(flags).toEqual([true, false, false, false, false])
})
