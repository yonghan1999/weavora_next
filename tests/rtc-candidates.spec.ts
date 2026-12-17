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
      const path = '/src/rtcIdentity.ts'
      const { deviceKey }: typeof import('../src/rtcIdentity') = await import(path)
      return deviceKey()
    })
    const signed = await page.evaluate(async (recipient) => {
      const path = '/src/rtcIdentity.ts'
      const { deviceKey, signIce, nonce, verifyIce }: typeof import('../src/rtcIdentity') = await import(path)
      const d: import('../src/rtcIdentity').Verified = {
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
          [
            [0, line],
            [0, 'invalid'],
          ],
          [[]],
          {},
          Array(13).fill(address[0]),
        ].map(sign),
      )
      rejected.push(valid.replace('40000', '40001'))
      return { d, line, valid, newer, rejected, wrongDevice }
    }, recipient)
    expect(signed.wrongDevice).toBe(false)
    expect(signed.d.key).not.toEqual(recipient)
    const result = await other.evaluate(async ({ d, valid, rejected, newer }) => {
      const identity = '/src/rtcIdentity.ts'
      const late = '/src/rtcCandidates.ts'
      const { verifyIce, nonce, deviceKey }: typeof import('../src/rtcIdentity') = await import(identity)
      const { CandidateUpdates }: typeof import('../src/rtcCandidates') = await import(late)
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
      const link = { pc } as unknown as import('../src/rtcLink').Link
      const updates = new CandidateUpdates(link, d)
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
      return { mismatched: mismatched.filter(Boolean).length, invalid, deferred, calls }
    }, signed)
    expect(result).toEqual({
      mismatched: 0,
      invalid: 0,
      deferred: 0,
      calls: [40000, 40000, 40001].map((port) => ({
        sdpMLineIndex: 0,
        candidate: signed.line.slice(2).replace('40000', String(port)),
      })),
    })
  } finally {
    await other.close()
  }
})

async function reporting(page: Page, gathering = false) {
  await page.goto('/mark.svg')
  await page.clock.install()
  return page.evaluateHandle(async (gathering) => {
    const identity = '/src/rtcIdentity.ts'
    const late = '/src/rtcCandidates.ts'
    const { deviceKey, nonce, verifyIce }: typeof import('../src/rtcIdentity') = await import(identity)
    const { CandidateUpdates }: typeof import('../src/rtcCandidates') = await import(late)
    const line = 'a=candidate:1 1 udp 1685921535 8.8.8.8 40000 typ srflx'
    const d: import('../src/rtcIdentity').Verified = {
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
    const pc = Object.assign(new EventTarget(), {
      iceGatheringState: gathering ? 'gathering' : 'complete',
      localDescription: { sdp: d.sdp },
    })
    const updates = new CandidateUpdates({ pc } as unknown as import('../src/rtcLink').Link, d)
    updates.sent(async (packet) => {
      reports.push(await verifyIce(d, packet))
    })
    const add = (value: string) => {
      pc.localDescription.sdp += value + '\r\n'
      pc.dispatchEvent(new Event('icecandidate'))
    }
    add(line.replace('8.8.8.8', '10.0.0.1'))
    add(line.replace('srflx', 'relay'))
    return {
      reports,
      verified: () => updates.verified(d),
      more: (number: number) => add(line.replace('40000', String(number)) + ' raddr 10.0.0.1 rport 1000'),
      ipv6: () => add(line.replace('8.8.8.8', '2400:3200::1')),
      complete: () => {
        pc.iceGatheringState = 'complete'
        pc.dispatchEvent(new Event('icegatheringstatechange'))
      },
      close: () => updates.stop(),
    }
  }, gathering)
}

test('only new public mappings are signed and reporting is bounded even on a flapping connection', async ({
  page,
}) => {
  const state = await reporting(page)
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
  await state.evaluate((s) => s.close())
})

test('the second mapping is sent while gathering and only late IPv6 can trigger a third batch', async ({
  page,
}) => {
  const state = await reporting(page, true)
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
    const state = await reporting(page, true)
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
