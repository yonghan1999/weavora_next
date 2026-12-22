import { expect, test, type Page } from '@playwright/test'

// Distinct browser contexts give all three recipients different non-exportable
// device keys. No mock transport or application-level bypass of the channels.
async function endpoint(page: Page) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(async () => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    const module = '/src/files/fileTransfers.ts',
      identity = '/src/rtc/rtcIdentity.ts'
    const { FileTransfers }: typeof import('../../src/files/fileTransfers') = await import(module)
    const { nonce, deviceKey }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
    const me = nonce(),
      key = await deviceKey()
    const files: import('../../src/files/fileTransfers').FileTransfer[] = []
    const context = { room: 'local-test', epoch: 1, me, direct: (_id: string) => true, spare: true }
    const transfers = new FileTransfers(
      (rows) => files.splice(0, files.length, ...rows),
      undefined,
      () => context,
    )
    const peers = new Map<string, RTCPeerConnection>()
    const channels = new Map<string, RTCDataChannel>()
    const options = { badBlock: -1, tamper: false, revoked: false, direct: true, frames: 0, bytes: 0 }
    context.direct = () => options.direct
    async function connect(id: string, publicKey: string, remote?: RTCSessionDescriptionInit) {
      const pc = new RTCPeerConnection()
      peers.set(id, pc)
      const channel = pc.createDataChannel('file', { negotiated: true, id: 8 })
      channels.set(id, channel)
      const send = channel.send.bind(channel)
      channel.send = ((data: string | Uint8Array<ArrayBuffer>) => {
        if (typeof data === 'string') {
          if (options.tamper && data.includes('assistGrant')) {
            const packet = JSON.parse(data),
              body = JSON.parse(packet.body)
            body.sum = 'A'.repeat(43) + '='
            packet.body = JSON.stringify(body)
            data = JSON.stringify(packet)
          }
          return send(data)
        }
        if (!data[0]) {
          options.frames++
          if (options.badBlock === data[23]) data[28] ^= 1
          if (options.revoked) context.epoch++
        } else options.bytes += data.length - 30
        return send(data)
      }) as RTCDataChannel['send']
      transfers.attach(id, channel, false, publicKey)
      if (remote) await pc.setRemoteDescription(remote)
      const ready = new Promise<void>((resolve) => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') resolve()
        }
      })
      await pc.setLocalDescription()
      await ready
      return pc.localDescription!.toJSON() as RTCSessionDescriptionInit
    }
    return { files, me, key, transfers, peers, channels, connect, options }
  })
}

type Endpoint = Awaited<ReturnType<typeof endpoint>>
async function connect(a: Endpoint, b: Endpoint) {
  const [left, right] = await Promise.all([a, b].map((h) => h.evaluate(({ me, key }) => ({ me, key }))))
  const offer = await a.evaluate((s, r) => s.connect(r.me, r.key), right)
  const answer = await b.evaluate((s, { left, offer }) => s.connect(left.me, left.key, offer), {
    left,
    offer,
  })
  await a.evaluate((s, { right, answer }) => s.peers.get(right.me)!.setRemoteDescription(answer), {
    right,
    answer,
  })
}

test('explicit signed three-device file assistance, invalid blocks, revoked routes and declined consent', async ({
  browser,
  page,
}) => {
  test.setTimeout(55_000)
  const seedPage = await browser.newPage(),
    targetPage = await browser.newPage()
  try {
    const [source, seed, target] = await Promise.all([page, seedPage, targetPage].map(endpoint))
    for (const [a, b] of [
      [source, seed],
      [source, target],
      [seed, target],
    ]) {
      await connect(a, b)
    }
    const ids = await Promise.all([seed, target].map((h) => h.evaluate((s) => s.me)))
    for (const h of [source, seed, target])
      await expect
        .poll(() => h.evaluate((s) => [...s.channels.values()].every((c) => c.readyState === 'open')))
        .toBe(true)
    const length = 262144 * 2 + 271
    for (const mode of ['success', 'bad', 'revoked', 'signature', 'declined', 'no-direct', 'revoke']) {
      await seed.evaluate(({ options }, mode) => {
        options.frames = 0
        options.badBlock = mode === 'bad' ? 1 : -1
        options.revoked = mode === 'revoked'
        options.direct = mode !== 'no-direct'
      }, mode)
      await source.evaluate(
        ({ transfers, options }, { ids, length, mode }) => {
          options.bytes = 0
          options.tamper = mode === 'signature'
          const file = new File([Uint8Array.from({ length }, (_, i) => i % 239)], 'test.bin')
          transfers.sendGroup(ids, file)
        },
        { ids, length, mode },
      )
      await expect.poll(() => seed.evaluate((s) => s.files.at(-1)?.status)).toBe('pending')
      expect(await target.evaluate((s) => s.files.length)).toBe(0)
      await seed.evaluate((s) => s.transfers.accept(s.files[0].id, true))
      await expect.poll(() => target.evaluate((s) => s.files.at(-1)?.status)).toBe('pending')
      if (mode === 'revoke') await seed.evaluate((s) => s.transfers.revoke(s.files[0].id))
      await target.evaluate((s, allow) => s.transfers.accept(s.files[0].id, allow), mode !== 'declined')
      await expect
        .poll(() => source.evaluate((s) => s.files.map((f) => [f.status, f.error])), {
          timeout: 12500,
          message: mode,
        })
        .toEqual([
          ['complete', undefined],
          ['complete', undefined],
        ])
      const assisted = mode === 'success' ? length : mode === 'bad' ? 262144 : 0
      expect(
        await target.evaluate(async (s) => {
          const file = s.files[0],
            data = new Uint8Array(await file.blob!.arrayBuffer())
          return [file.status, file.assistedBytes ?? 0, data.length, data.every((v, i) => v === i % 239)]
        }),
        mode,
      ).toEqual(['complete', assisted, length, true])
      expect(await source.evaluate((s) => s.options.bytes), mode).toBe(length * 2 - assisted)
      if (['signature', 'declined', 'no-direct', 'revoke'].includes(mode))
        expect(await seed.evaluate((s) => s.options.frames), mode).toBe(0)
      if (mode === 'revoked') expect(await seed.evaluate((s) => s.options.frames)).toBe(1)
      for (const h of [source, seed, target])
        await h.evaluate((s) => {
          for (const f of [...s.files]) s.transfers.dismiss(f.id)
        })
    }
  } finally {
    await seedPage.close()
    await targetPage.close()
  }
})

test('seven consenting recipients use three disjoint grants and one direct tail with no duplicate payload', async ({
  browser,
  page,
}) => {
  test.setTimeout(60000)
  const pages: Page[] = []
  try {
    const source = await endpoint(page),
      peers: Endpoint[] = []
    for (let i = 0; i < 7; i++) {
      const guest = await browser.newPage()
      pages.push(guest)
      const peer = await endpoint(guest)
      peers.push(peer)
      await connect(source, peer)
      if (i % 2) await connect(peers[i - 1], peer)
    }
    const ids = await Promise.all(peers.map((p) => p.evaluate((s) => s.me)))
    const size = 262144 + 233
    await expect
      .poll(() => source.evaluate((s) => [...s.channels.values()].every((c) => c.readyState === 'open')))
      .toBe(true)
    await source.evaluate(
      ({ transfers }, { ids, size }) => {
        transfers.sendGroup(ids, new File([new Uint8Array(size).fill(73)], 'save.bin'))
      },
      { ids, size },
    )
    for (const p of peers) {
      await expect.poll(() => p.evaluate((s) => s.files[0]?.status)).toBe('pending')
      await p.evaluate((s) => s.transfers.accept(s.files[0].id, true))
    }
    await expect
      .poll(() => source.evaluate((s) => s.files.filter((f) => f.status === 'complete').length))
      .toBe(7)
    let helped = 0
    for (const p of peers) {
      const r = await p.evaluate(async (s) => {
        const b = new Uint8Array(await s.files[0].blob!.arrayBuffer())
        return { size: b.length, valid: b.every((n) => n === 73), assisted: s.files[0].assistedBytes ?? 0 }
      })
      expect(r).toMatchObject({ size, valid: true })
      helped += r.assisted
    }
    expect(helped).toBe(size * 3)
    expect(await source.evaluate((s) => s.options.bytes)).toBe(size * 4)
  } finally {
    await Promise.all(pages.map((p) => p.close()))
  }
})
