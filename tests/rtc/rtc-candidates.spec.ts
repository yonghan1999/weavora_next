import { expect, test, type Page } from '@playwright/test'

test('late addresses are bound to the signed direct socket, room and two original devices', async ({
  page,
  browser,
  baseURL,
}) => {
  const other = await browser.newPage({ baseURL })
  try {
    await Promise.all([page.goto('/mark.svg'), other.goto('/mark.svg')])
    const recipient = await other.evaluate(async () => {
      const path = '/src/rtc/rtcIdentity.ts'
      const { deviceKey }: typeof import('../../src/rtc/rtcIdentity') = await import(path)
      return deviceKey()
    })
    const signed = await page.evaluate(async (recipient) => {
      const path = '/src/rtc/rtcIdentity.ts'
      const { deviceKey, signIce, nonce, verifyIce }: typeof import('../../src/rtc/rtcIdentity') = await import(path)
      const d: import('../../src/rtc/rtcIdentity').Verified = {
        from: nonce(),
        to: nonce(),
        room: nonce(),
        call: nonce(),
        key: await deviceKey(),
        sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:initial\r\n',
        expires: Date.now() + 60000,
        round: 1,
        local: false,
        type: 'answer',
        mode: 'signal',
        ipv6: null,
      }
      const line = 'a=candidate:1 1 udp 1685921535 2400:3200::1 40000 typ srflx'
      const sign = (value: unknown) => signIce(d, recipient, JSON.stringify(value))
      const address = [[0, line]]
      const valid = await sign(address)
      const newer = await sign([...address, [0, line.replace('40000', '40001')]])
      const wrongDevice = await verifyIce(d, valid).then(
        () => true,
        () => false,
      )
      const rejected = await Promise.all(
        [
          [[0, line.replace('2400:3200::1', '192.168.0.1')]],
          [[0, line.replace('2400:3200::1', 'host.local')]],
          [[0, line.replace('2400:3200::1', '100.70.2.3')]],
          [[0, line.replace('srflx', 'relay')]],
          [[0, line.replace('udp', 'tcp')]],
          [[0, line + ' raddr 192.168.0.1 rport 10000']],
          [[0, line + '\r\na=end-of-candidates']],
          [[-1, line]],
          [[1, line]],
          [[0, line.padEnd(513, ' ')]],
          [
            [0, line],
            [0, 'invalid'],
          ],
          [[]],
          [],
          {},
          Array(13).fill(address[0]),
        ].map(sign),
      )
      rejected.push(valid.replace('40000', '40001'), await signIce(d, recipient, '{'), valid.padEnd(8193))
      return { d, line, valid, newer, rejected, wrongDevice }
    }, recipient)
    expect(signed.wrongDevice).toBe(false)
    expect(signed.d.key).not.toEqual(recipient)
    const result = await other.evaluate(async ({ d, valid, rejected, newer }) => {
      const identity = '/src/rtc/rtcIdentity.ts'
      const late = '/src/rtc/rtcCandidates.ts'
      const { verifyIce, nonce, deviceKey }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
      const { CandidateUpdates }: typeof import('../../src/rtc/rtcCandidates') = await import(late)
      const mismatched = await Promise.all(
        [
          { room: nonce() },
          { call: nonce() },
          { key: await deviceKey() },
          { round: 2 as const },
          { expires: Date.now() - 1 },
          { turn: true as const },
          { mode: 'manual' as const },
          { local: true },
          { sdp: d.sdp.replace('initial', 'retry') },
        ].map((change) =>
          verifyIce({ ...d, ...change }, valid).then(
            () => true,
            () => false,
          ),
        ),
      )
      const calls: RTCIceCandidateInit[] = []
      const pc = Object.assign(new EventTarget(), {
        remoteDescription: null as null | { sdp: string },
        addIceCandidate: async (candidate: RTCIceCandidateInit) => {
          calls.push(candidate)
        },
      })
      const link = { pc } as unknown as import('../../src/rtc/rtcLink').Link
      const events: [string, number, { v4: number; v6: number }?][] = []
      const updates = new CandidateUpdates(link, d, (...args) => events.push(args))
      updates.sent(async () => {})
      updates.verified(d)
      for (const bad of rejected) await updates.receive(bad)
      pc.remoteDescription = { sdp: d.sdp }
      pc.dispatchEvent(new Event('signalingstatechange'))
      const invalid = calls.length
      pc.remoteDescription = null
      await updates.receive(valid)
      const deferred = calls.length
      pc.remoteDescription = { sdp: d.sdp }
      pc.dispatchEvent(new Event('signalingstatechange'))
      await updates.receive(valid)
      updates.stop()
      const early = new CandidateUpdates(link, d)
      await early.receive(newer)
      await early.receive(newer)
      await early.receive(valid)
      early.verified(d)
      const until = Date.now() + 2500
      while (calls.length < 3 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))
      early.stop()
      const stopped = new CandidateUpdates(link, d)
      stopped.verified(d)
      stopped.stop()
      await stopped.receive(valid)
      return { mismatched: mismatched.filter(Boolean).length, invalid, deferred, calls, events }
    }, signed)
    expect(result).toEqual({
      mismatched: 0,
      invalid: 0,
      deferred: 0,
      events: [
        ...signed.rejected.map(() => ['ice.invalid', 1]),
        ['ice.verified', 1, { v4: 0, v6: 1 }],
        ['ice.applied', 1, { v4: 0, v6: 1 }],
      ],
      calls: [40000, 40000, 40001].map((port) => ({
        sdpMLineIndex: 0,
        candidate: signed.line.slice(2).replace('40000', String(port)),
      })),
    })
  } finally {
    await other.close()
  }
})

async function candidates(page: Page, gathering = false) {
  const time = Date.now()
  await page.clock.install({ time })
  await page.clock.pauseAt(time + 5000)
  await page.goto('/mark.svg')
  return page.evaluateHandle(async (gathering) => {
    const identity = '/src/rtc/rtcIdentity.ts'
    const late = '/src/rtc/rtcCandidates.ts'
    const { deviceKey, nonce, signIce, verifyIce }: typeof import('../../src/rtc/rtcIdentity') = await import(
      identity
    )
    const { CandidateUpdates }: typeof import('../../src/rtc/rtcCandidates') = await import(late)
    const line = 'a=candidate:1 1 udp 1685921535 8.8.8.8 40000 typ srflx'
    const d: import('../../src/rtc/rtcIdentity').Verified = {
      from: nonce(),
      to: nonce(),
      room: nonce(),
      call: nonce(),
      key: await deviceKey(),
      expires: Date.now() + 60000,
      sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' + line + '\r\n',
      round: 1,
      local: false,
      type: 'answer',
      mode: 'signal',
      ipv6: null,
    }
    const reports: string[] = []
    const events: [string, number][] = []
    const calls: { port: number; resolve: () => void; reject: (error: Error) => void }[] = []
    const pc = Object.assign(new EventTarget(), {
      iceGatheringState: gathering ? 'gathering' : 'complete',
      localDescription: { sdp: d.sdp },
      remoteDescription: { sdp: d.sdp } as { sdp: string } | null,
      signalingState: 'stable',
      addIceCandidate: ({ candidate }: RTCIceCandidateInit) =>
        new Promise<void>((resolve, reject) => {
          calls.push({ port: Number(candidate!.split(' ')[5]), resolve, reject })
        }),
    })
    const link = {
      pc,
      call: d.call,
      remoteCandidates: { families: ['IPv4'], multiplePorts: false },
      localCandidates: { families: ['IPv4'], multiplePorts: false },
    }
    const updates = new CandidateUpdates(
      link as unknown as import('../../src/rtc/rtcLink').Link,
      d,
      (stage, count) => events.push([stage, count]),
    )
    updates.sent(async (packet) => {
      reports.push(await verifyIce(d, packet))
    })
    const add = (value: string) => {
      pc.localDescription.sdp += value + '\r\n'
      pc.dispatchEvent(new Event('icecandidate'))
    }
    add(line.replace('8.8.8.8', '10.0.0.1'))
    add(line.replace('srflx', 'relay'))
    const v4 = (port: number) => line.replace('40000', String(port))
    const v6 = line.replace('8.8.8.8', '2400:3200::1')
    return {
      reports,
      events,
      calls,
      pc,
      link,
      updates,
      v4,
      v6,
      sign: (...lines: string[]) => signIce(d, d.key, JSON.stringify(lines.map((line) => [0, line]))),
      signal: () => pc.dispatchEvent(new Event('signalingstatechange')),
      snapshot: () => ({ ports: calls.map((c) => c.port), events, summary: link.remoteCandidates }),
      verified: () => updates.verified(d),
      more: (port: number) => add(v4(port) + ' raddr 10.0.0.1 rport 1000'),
      ipv6: () => add(v6),
      complete: () => {
        pc.iceGatheringState = 'complete'
        pc.dispatchEvent(new Event('icegatheringstatechange'))
      },
      close: () => updates.stop(),
    }
  }, gathering)
}

test('only successful additions extend the signed summary, even when promises settle out of order', async ({
  page,
}) => {
  const state = await candidates(page)
  const before = await state.evaluate(async (s) => {
    s.verified()
    s.pc.remoteDescription = null
    const newer = await s.sign(s.v4(40000), s.v4(40001), s.v6, s.v4(40001), s.v4(40002))
    await Promise.all([s.updates.receive(newer), s.updates.receive(newer)])
    await s.updates.receive(await s.sign(s.v4(40001)))
    return s.snapshot()
  })
  expect(before).toEqual({
    ports: [],
    events: [['ice.verified', 3]],
    summary: { families: ['IPv4'], multiplePorts: false },
  })
  const pending = await state.evaluate(async (s) => {
    s.pc.remoteDescription = s.pc.localDescription
    s.signal()
    s.signal()
    await s.updates.receive(await s.sign(s.v4(40001), s.v6))
    return s.snapshot()
  })
  expect(pending).toEqual({ ...before, ports: [40001, 40000, 40002] })
  await state.evaluate((s) => {
    s.calls[1].resolve()
    s.calls[2].reject(new DOMException('bad candidate', 'OperationError'))
  })
  expect(await state.evaluate((s) => s.snapshot())).toEqual({
    ...pending,
    events: [...before.events, ['ice.applied', 1], ['ice.rejected', 1]],
    summary: { families: ['IPv4', 'IPv6'], multiplePorts: false },
  })
  await state.evaluate(async (s) => {
    s.calls[0].resolve()
    s.signal()
    await s.updates.receive(await s.sign(s.v4(40002), s.v6, s.v4(40001)))
  })
  await page.clock.runFor(5000)
  expect(await state.evaluate((s) => s.snapshot())).toEqual({
    ...pending,
    events: [...before.events, ['ice.applied', 1], ['ice.rejected', 1], ['ice.applied', 1]],
    summary: { families: ['IPv4', 'IPv6'], multiplePorts: true },
  })
  await state.evaluate((s) => s.close())
})

test('only InvalidStateError retries once; a missing description waits for signaling again', async ({
  page,
}) => {
  const state = await candidates(page)
  await state.evaluate(async (s) => {
    s.verified()
    await s.updates.receive(await s.sign(s.v4(40001), s.v6, s.v4(40002)))
    s.calls[0].reject(new DOMException('', 'InvalidStateError'))
    s.calls[1].reject(new DOMException('', 'InvalidStateError'))
    s.calls[2].reject(new TypeError('permanent'))
  })
  await page.clock.runFor(100)
  expect(await state.evaluate((s) => s.snapshot().ports)).toEqual([40001, 40000, 40002, 40001, 40000])
  await state.evaluate(async (s) => {
    s.calls[3].reject(new DOMException('', 'InvalidStateError'))
    s.calls[4].resolve()
    s.signal()
    await s.updates.receive(await s.sign(s.v4(40001), s.v4(40002), s.v6, s.v4(40003)))
    s.pc.remoteDescription = null
    s.calls[5].reject(new DOMException('', 'InvalidStateError'))
  })
  await page.clock.runFor(1000)
  const before = await state.evaluate((s) => s.snapshot())
  expect(before.ports).toEqual([40001, 40000, 40002, 40001, 40000, 40003])
  expect(before.summary).toEqual({ families: ['IPv4', 'IPv6'], multiplePorts: false })
  expect(before.events.filter(([stage]) => stage === 'ice.rejected')).toHaveLength(5)
  await state.evaluate((s) => {
    s.pc.remoteDescription = s.pc.localDescription
    s.signal()
    s.signal()
    s.calls[6].resolve()
  })
  await page.clock.runFor(5000)
  expect(await state.evaluate((s) => s.snapshot())).toEqual({
    ports: [...before.ports, 40003],
    events: [...before.events, ['ice.applied', 1]],
    summary: { families: ['IPv4', 'IPv6'], multiplePorts: true },
  })
  await state.evaluate((s) => s.close())
})

test('concurrent signed batches share twelve slots including in-flight and failed candidates', async ({
  page,
}) => {
  const state = await candidates(page)
  await state.evaluate(async (s) => {
    s.verified()
    const packets = await Promise.all(
      [1, 9, 17].map((n) => s.sign(...Array.from({ length: 8 }, (_, i) => s.v4(40000 + n + i)))),
    )
    await Promise.all(packets.map((packet) => s.updates.receive(packet)))
    for (const call of s.calls) call.reject(new DOMException('', 'InvalidStateError'))
  })
  await page.clock.runFor(500)
  await state.evaluate(async (s) => {
    for (const call of s.calls.slice(12)) call.reject(new DOMException('', 'InvalidStateError'))
    await s.updates.receive(await s.sign(s.v6))
    s.signal()
  })
  await page.clock.runFor(5000)
  const { ports, events, summary } = await state.evaluate((s) => s.snapshot())
  expect(ports).toHaveLength(24)
  expect(new Set(ports).size).toBe(12)
  expect(ports.slice(12)).toEqual(ports.slice(0, 12))
  expect(events.filter(([stage]) => stage === 'ice.verified')).toEqual([
    ['ice.verified', 8],
    ['ice.verified', 4],
  ])
  expect(events.filter(([stage]) => stage === 'ice.rejected')).toHaveLength(24)
  expect(summary).toEqual({ families: ['IPv4'], multiplePorts: false })
  await state.evaluate((s) => s.close())
})

for (const end of ['stop', 'closed PC', 'replaced PC', 'new call']) {
  test(`late verification, adds and retries cannot update a retired attempt: ${end}`, async ({ page }) => {
    const state = await candidates(page)
    await state.evaluate(async (s, end) => {
      s.verified()
      await s.updates.receive(await s.sign(s.v4(40001), s.v6, s.v4(40002)))
      s.calls[0].reject(new DOMException('', 'InvalidStateError'))
      const pending = s.updates.receive(await s.sign(s.v4(40003)))
      s.more(40004)
      if (end === 'stop') s.close()
      if (end === 'closed PC') s.pc.signalingState = 'closed'
      if (end === 'replaced PC') s.link.pc = Object.assign(new EventTarget(), s.pc)
      if (end === 'new call') s.link.call = 'another'
      s.signal()
      s.calls[1].resolve()
      s.calls[2].reject(new DOMException('', 'InvalidStateError'))
      await pending
    }, end)
    await page.clock.runFor(5000)
    expect(await state.evaluate((s) => s.snapshot())).toEqual({
      ports: [40001, 40000, 40002],
      events: [
        ['ice.verified', 3],
        ['ice.rejected', 1],
      ],
      summary: { families: ['IPv4'], multiplePorts: false },
    })
    await state.evaluate((s) => s.close())
  })
}

test('expired descriptions cannot release queued candidates or retry a rejected add', async ({ page }) => {
  const state = await candidates(page)
  await state.evaluate(async (s) => {
    s.verified()
    await s.updates.receive(await s.sign(s.v4(40001)))
    s.pc.remoteDescription = null
    s.calls[0].reject(new DOMException('', 'InvalidStateError'))
    await s.updates.receive(await s.sign(s.v6))
  })
  await page.clock.fastForward(61000)
  const result = await state.evaluate(async (s) => {
    s.pc.remoteDescription = s.pc.localDescription
    s.signal()
    await s.updates.receive(await s.sign(s.v4(40002)))
    s.close()
    return s.snapshot()
  })
  expect(result.ports).toEqual([40001])
  expect(result.events.at(-1)).toEqual(['ice.invalid', 1])
  expect(result.summary).toEqual({ families: ['IPv4'], multiplePorts: false })
})

test('only completed sends publish a local summary, in batch order rather than completion order', async ({
  page,
}) => {
  const state = await candidates(page, true)
  const sends = await state.evaluateHandle((s) => {
    const pending: Array<(ok: boolean) => void> = []
    s.updates.sent(
      () =>
        new Promise<void>((resolve, reject) => {
          pending.push((ok) => (ok ? resolve() : reject(new Error('not sent'))))
        }),
    )
    s.verified()
    s.more(40001)
    s.more(40001)
    return pending
  })
  for (let n = 1; n <= 3; n++) {
    if (n === 2) await state.evaluate((s) => s.more(40002))
    if (n === 3) await state.evaluate((s) => s.ipv6())
    await page.clock.runFor(50)
    await expect.poll(() => sends.evaluate((pending) => pending.length)).toBe(n)
  }
  await sends.evaluate((pending) => pending[1](false))
  expect(await state.evaluate((s) => s.events)).toEqual([])
  expect(await state.evaluate((s) => s.link.localCandidates.multiplePorts)).toBe(false)
  await sends.evaluate((pending) => {
    pending[2](true)
    pending[0](true)
  })
  expect(await state.evaluate((s) => s.events)).toEqual([
    ['ice.sent', 3],
    ['ice.sent', 1],
  ])
  expect(await state.evaluate((s) => s.link.localCandidates)).toEqual({
    families: ['IPv4', 'IPv6'],
    multiplePorts: true,
  })
  await state.evaluate((s) => s.close())
})

test('only new public mappings are signed and reporting is bounded even on a flapping connection', async ({
  page,
}) => {
  const state = await candidates(page)
  await page.clock.fastForward(300)
  expect(await state.evaluate((s) => s.reports.length)).toBe(0)
  await state.evaluate((s) => s.verified())
  await page.clock.fastForward(300)
  expect(await state.evaluate((s) => s.reports.length)).toBe(0)
  for (let i = 1; i <= 4; i++) {
    await state.evaluate((s, i) => s.more(40000 + i), i)
    await page.clock.fastForward(300)
    await expect.poll(() => state.evaluate((s) => s.reports.length)).toBe(Math.min(2, i))
  }
  const reports = await state.evaluate((s) => s.reports)
  expect(reports.join('')).not.toMatch(/10\.0\.0|40000|40003|40004|raddr|rport|relay/)
  expect(reports[1]).toContain('40001')
  expect(reports[1]).toContain('40002')
  expect(await state.evaluate((s) => s.events)).toEqual([
    ['ice.sent', 1],
    ['ice.sent', 2],
  ])
  await state.evaluate((s) => s.close())
})

test('the second mapping is sent while gathering and only late IPv6 can trigger a third batch', async ({
  page,
}) => {
  const state = await candidates(page, true)
  await state.evaluate((s) => s.verified())
  for (let i = 1; i <= 3; i++) {
    await state.evaluate((s, i) => s.more(40000 + i), i)
    await page.clock.fastForward(50)
    await expect.poll(() => state.evaluate((s) => s.reports.length)).toBe(Math.min(i, 2))
  }
  await state.evaluate((s) => s.ipv6())
  await page.clock.fastForward(50)
  await expect.poll(() => state.evaluate((s) => s.reports.length)).toBe(3)
  await state.evaluate((s) => {
    s.more(40004)
    s.complete()
  })
  await page.clock.fastForward(100)
  const reports = await state.evaluate((s) => s.reports.map((r) => JSON.parse(r)))
  expect(reports).toHaveLength(3)
  expect(reports[1][1][1]).toContain('40002')
  expect(reports[2].slice(0, 2)).toEqual(reports[1])
  expect(reports[2][3][1]).toContain('2400:3200::1')
  await state.evaluate((s) => s.close())
})

for (const ipv6 of [true, false]) {
  test(`multiple STUN mappings reserve the last signed batch until ${ipv6 ? 'late IPv6' : 'gathering ends'}`, async ({
    page,
  }) => {
    const state = await candidates(page, true)
    await state.evaluate((s) => {
      s.verified()
      for (let i = 1; i <= 12; i++) s.more(40000 + i)
    })
    await page.clock.fastForward(100)
    await expect.poll(() => state.evaluate((s) => s.reports.length)).toBe(1)
    await state.evaluate((s) => s.more(40013))
    await page.clock.fastForward(5000)
    expect(await state.evaluate((s) => s.reports.length)).toBe(1)
    await state.evaluate((s, ipv6) => (ipv6 ? s.ipv6() : s.complete()), ipv6)
    await page.clock.fastForward(100)
    await expect.poll(() => state.evaluate((s) => s.reports.length)).toBe(2)
    await state.evaluate((s) => {
      s.more(40014)
      s.complete()
    })
    await page.clock.fastForward(100)
    const reports = await state.evaluate((s) => s.reports.map((r) => JSON.parse(r)))
    expect(reports).toHaveLength(2)
    expect(reports[0]).toHaveLength(11)
    expect(reports[1]).toHaveLength(12)
    expect(reports[1].slice(0, 11)).toEqual(reports[0])
    expect(reports[1][11][1]).toContain(ipv6 ? '2400:3200::1' : '40012')
    await state.evaluate((s) => s.close())
  })
}
