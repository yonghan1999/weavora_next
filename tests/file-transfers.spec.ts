import { expect, test, type Page } from '@playwright/test'
import type { FileTransfer } from '../src/fileTransfers'

// Exercise Chromium's real origin-private file system without a native save dialog.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
  })
})

async function cachedFiles(page: Page) {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('weavora-incoming')
    const names = []
    for await (const name of dir.keys()) names.push(name)
    return names.sort()
  })
}

async function peers(page: Page) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(async () => {
    const path = '/src/fileTransfers.ts'
    const { FileTransfers }: typeof import('../src/fileTransfers') = await import(path)
    function peer(id: string) {
      const files: FileTransfer[] = []
      const owner = new FileTransfers((updates) => files.splice(0, files.length, ...updates))
      const pc = new RTCPeerConnection()
      const channel = pc.createDataChannel('file', { negotiated: true, id: 8 })
      const ready = new Promise<void>((resolve) => (channel.onopen = () => resolve()))
      const sizes: number[] = []
      const offsets: number[] = []
      channel.addEventListener('message', ({ data }) => {
        if (data instanceof ArrayBuffer) {
          sizes.push(data.byteLength)
          offsets.push(Number(new DataView(data).getBigUint64(22)))
        }
      })
      owner.attach(id, channel)
      async function describe(remote?: RTCSessionDescriptionInit) {
        if (remote) await pc.setRemoteDescription(remote)
        const done = new Promise<void>(
          (resolve) =>
            (pc.onicegatheringstatechange = () => {
              if (pc.iceGatheringState === 'complete') resolve()
            }),
        )
        await pc.setLocalDescription()
        await done
        return pc.localDescription!
      }
      return { owner, files, channel, pc, sizes, offsets, describe, ready }
    }
    const a = peer('B'),
      b = peer('A')
    await a.pc.setRemoteDescription(await b.describe(await a.describe()))
    await Promise.all([a.ready, b.ready])
    const payload = Uint8Array.from({ length: 300_005 }, (_, i) => i % 233)
    return { a, b, payload }
  })
}

test('files travel only after confirmation in small reliable frames, including a simultaneous empty file back', async ({
  page,
}) => {
  const p = await peers(page)
  await p.evaluate(({ a, b, payload }) => {
    a.owner.send('B', new File([payload], '存档.zip'))
    b.owner.send('A', new File([], 'empty.txt'))
  })
  await expect.poll(() => p.evaluate(({ a, b }) => [a.files.length, b.files.length])).toEqual([2, 2])
  expect(
    await p.evaluate(({ a, b }) => [a.files, b.files].map((files) => files.map((f) => [f.status, f.bytes]))),
  ).toEqual([
    [
      ['pending', 0],
      ['pending', 0],
    ],
    [
      ['pending', 0],
      ['pending', 0],
    ],
  ])
  await p.evaluate(({ a }) => a.owner.accept(a.files[1].id))
  await expect.poll(() => p.evaluate(({ b }) => b.files[0].status)).toBe('complete')
  expect(await p.evaluate(({ a, b }) => [a.files[1].blob?.size, b.sizes.length, b.files[1].status])).toEqual([
    0,
    0,
    'pending',
  ])
  await p.evaluate(({ b }) => b.owner.accept(b.files[1].id))
  await expect.poll(() => p.evaluate(({ a }) => a.files[0].status)).toBe('complete')
  // Startup cleanup in another window must leave completed files available for saving.
  await page.evaluate(async () => {
    const path = '/src/fileStorage.ts'
    const { cleanFileCache }: typeof import('../src/fileStorage') = await import(path)
    await cleanFileCache()
  })
  expect(await cachedFiles(page)).toEqual(
    await p.evaluate(({ a, b }) => [a.files[1].id, b.files[1].id].sort()),
  )
  expect(
    await p.evaluate(async ({ b, payload }) => {
      const file = b.files[1]
      const data = new Uint8Array(await file.blob!.arrayBuffer())
      return [
        file.name,
        file.status,
        file.peer,
        file.size,
        file.bytes,
        data.every((byte, i) => payload[i] === byte),
        data.length,
        Math.max(...b.sizes),
      ]
    }),
  ).toEqual(['存档.zip', 'complete', 'A', 300005, 300005, true, 300005, 16384])
  const chunkSize = 16384 - 30
  expect(await p.evaluate(({ b }) => b.offsets)).toEqual(
    Array.from({ length: Math.ceil(300005 / chunkSize) }, (_, i) => i * chunkSize),
  )
  await p.evaluate(({ a, b }) => {
    b.owner.dismiss(b.files[1].id)
    a.owner.close()
  })
  expect(await p.evaluate(({ a, b }) => [a.files.length, b.files.length])).toEqual([0, 1])
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('reject, cancel, and a physical disconnect terminate pending work without a download', async ({
  page,
}) => {
  const p = await peers(page)
  for (const [i, outcome] of (['rejected', 'cancelled', 'failed'] as const).entries()) {
    await p.evaluate(({ a, payload }) => a.owner.send('B', new File(Array(12).fill(payload), 'demo.bin')))
    await expect.poll(() => p.evaluate(({ b }, i) => b.files[i]?.status, i)).toBe('pending')
    if (outcome === 'rejected') await p.evaluate(({ b }, i) => b.owner.reject(b.files[i].id), i)
    else {
      await p.evaluate(({ b }, i) => b.owner.accept(b.files[i].id), i)
      await expect.poll(() => p.evaluate(({ b }, i) => b.files[i].bytes, i)).toBeGreaterThan(0)
      if (outcome === 'cancelled') await p.evaluate(({ b }, i) => b.owner.cancel(b.files[i].id), i)
      else await p.evaluate(({ a }) => a.channel.close())
    }
    await expect
      .poll(() =>
        p.evaluate(({ a, b }, i) => [a.files[i]?.status, b.files[i]?.status, !!b.files[i]?.blob], i),
      )
      .toEqual([outcome, outcome, false])
  }
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

async function fixture(page: Page) {
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 5000)
  await page.goto('/mark.svg')
  return page.evaluateHandle(async () => {
    const path = '/src/fileTransfers.ts'
    const { FileTransfers }: typeof import('../src/fileTransfers') = await import(path)
    const files: FileTransfer[] = []
    const owner = new FileTransfers((updates) => files.splice(0, files.length, ...updates))
    function attach(peer: string) {
      const messages: string[] = []
      const channel = {
        readyState: 'open',
        bufferedAmount: 0,
        send: (data: string) => messages.push(data),
      } as unknown as RTCDataChannel
      owner.attach(peer, channel)
      const receive = channel.onmessage!.bind(channel)
      const packet = (data: object) => receive(new MessageEvent('message', { data: JSON.stringify(data) }))
      const chunk = (id: string, offset: number, size: number) => {
        const frame = new Uint8Array(30 + size)
        frame.set(new TextEncoder().encode(id))
        new DataView(frame.buffer).setBigUint64(22, BigInt(offset))
        receive(new MessageEvent('message', { data: frame.buffer }))
      }
      return { messages, channel, packet, chunk }
    }
    const b = attach('B'),
      c = attach('C')
    const offer = { type: 'offer', id: 'x'.repeat(22), name: 'file.bin', size: 8 }
    return { owner, files, b, c, attach, offer }
  })
}

test('unsafe Windows filenames, invalid sizes and data sent before consent are refused', async ({ page }) => {
  const p = await fixture(page)
  expect(
    await p.evaluate(async ({ owner, files, b, offer }) => {
      const bad = [
        '',
        'hello.',
        'a.txt ',
        'my:stream',
        'con.txt',
        'CON .hidden',
        'NUL',
        'LPT².txt',
        'com9',
        'a/b',
        '..\\b',
        'x\u202egnp.exe',
        'a\0b',
        'z'.repeat(256),
      ]
      let rejected = 0
      for (const name of bad) {
        b.packet({ ...offer, name })
        try {
          owner.send('B', new File([], name))
        } catch {
          rejected++
        }
      }
      for (const size of [-1, 0.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) b.packet({ ...offer, size })
      const before = files.length
      b.packet(offer)
      b.chunk(offer.id, 0, 8)
      await owner.accept(files[0].id)
      return [before, rejected === bad.length, files[0].status, files[0].bytes, !!files[0].blob]
    }),
  ).toEqual([0, true, 'failed', 0, false])
})

test('incomplete, oversized, misordered or corrupted data cannot produce a saved blob', async ({ page }) => {
  const p = await fixture(page)
  await p.evaluate(async ({ b, owner, files, offer }) => {
    for (const [index, [offset, length]] of [
      [0, 0],
      [0, 9],
      [4, 8],
      [2 ** 32, 8], // A truncated 32-bit offset would look like the expected zero.
      [0, 8],
    ].entries()) {
      const id = String(index).repeat(22)
      b.packet({ ...offer, id })
      await owner.accept(files[index].id)
      if (length) b.chunk(id, offset, length)
      // Invalid offsets and lengths must fail on their own, before an end packet.
      if (!length || (length === offer.size && !offset))
        b.packet({ type: 'end', id, sum: btoa('\0'.repeat(32)) })
    }
  })
  await expect
    .poll(() => p.evaluate(({ files }) => files.map((f) => [f.status, !!f.blob])))
    .toEqual(Array(5).fill(['failed', false]))
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('a peer ignoring the disk write window cannot enqueue unbounded frames', async ({ page }) => {
  const p = await fixture(page)
  const result = await p.evaluate(async ({ owner, b, offer, files }) => {
    const chunkSize = 16384 - 30
    b.packet({ ...offer, size: 17 * chunkSize })
    await owner.accept(files[0].id)
    // A synchronous burst gives the receiver no opportunity to flush to disk.
    for (let i = 0; i < 16; i++) b.chunk(offer.id, i * chunkSize, chunkSize)
    const before = files[0].status
    b.chunk(offer.id, 16 * chunkSize, chunkSize)
    return [before, files[0].status, files[0].bytes, !!files[0].blob]
  })
  expect(result).toEqual(['transferring', 'failed', 0, false])
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('wire IDs, approvals and stale peers are scoped independently', async ({ page }) => {
  const p = await fixture(page)
  expect(
    await p.evaluate(async ({ owner, files, b, c, offer, attach }) => {
      b.packet(offer)
      c.packet(offer)
      await Promise.all(files.map((file) => owner.accept(file.id)))
      c.packet({ type: 'cancel', id: offer.id })
      const after = [files[0].status, files[1].status]
      attach('B')
      b.packet({ ...offer, id: 'z'.repeat(22) })
      owner.send('B', new File([], offer.name))
      return [files[0].id !== files[1].id, ...after, files.map((f) => f.status)]
    }),
  ).toEqual([true, 'transferring', 'cancelled', ['failed', 'cancelled', 'pending']])
  await expect(p.evaluate(({ owner, offer }) => owner.send('C', new File([], offer.name)))).rejects.toThrow(
    '请等待上一个文件发送完成',
  )
  await page.clock.fastForward(121000)
  expect(await p.evaluate(({ files }) => files[2].error)).toContain('超时')
})

test('parallel offers above 4 GiB preserve their sizes and reject wrapped offsets independently', async ({
  page,
}) => {
  const p = await fixture(page)
  const size = 2 ** 32 + 1_000_017
  const state = await p.evaluate(async ({ owner, files, offer, b, c }, size) => {
    b.packet({ ...offer, size })
    c.packet({ ...offer, size: size + 1 })
    await Promise.all(files.map((file) => owner.accept(file.id)))
    // Only the metadata is sent. No large buffer is needed for this handshake.
    const file = new File([], 'archive.zip')
    Object.defineProperty(file, 'size', { value: size })
    owner.send('B', file)
    return {
      received: files.filter((f) => f.direction === 'receive').map((f) => [f.status, f.size]),
      sent: b.messages
        .map((m) => JSON.parse(m))
        .filter((m) => m.type === 'offer')
        .map((m) => m.size),
    }
  }, size)
  expect(state).toEqual({
    received: [
      ['transferring', size],
      ['transferring', size + 1],
    ],
    sent: [size],
  })
  await page.clock.fastForward(250)
  await p.evaluate(({ b, c, offer }) => {
    b.chunk(offer.id, 0, 16384 - 30)
    c.chunk(offer.id, 0, 16384 - 30)
  })
  await expect
    .poll(() => p.evaluate(({ files }) => files.slice(0, 2).map((f) => f.bytes)))
    .toEqual([16384 - 30, 16384 - 30])
  // In range for the declared file, but 4 GiB ahead of the first stream's next offset.
  await p.evaluate(({ b, offer }) => b.chunk(offer.id, 2 ** 32 + 16384 - 30, 16384 - 30))
  await expect
    .poll(() => p.evaluate(({ files }) => files.slice(0, 2).map((f) => f.status)))
    .toEqual(['failed', 'transferring'])
  await p.evaluate(({ owner }) => owner.close())
})

test('sender does not enqueue file data on a congested link or accept instructions from a third party', async ({
  page,
}) => {
  const p = await fixture(page)
  await p.evaluate(({ b, c, owner, offer }) => {
    owner.send('B', new File(['demo'], offer.name))
    const { id } = JSON.parse(b.messages[0])
    c.packet({ type: 'accept', id })
    c.packet({ type: 'cancel', id })
  })
  expect(await p.evaluate(({ files }) => files[0].status)).toBe('pending')
  await p.evaluate(({ b }) => {
    Object.assign(b.channel, { bufferedAmount: 80 * 1024 })
    const { id } = JSON.parse(b.messages[0])
    b.packet({ type: 'accept', id })
    b.packet({ type: 'ack', id })
  })
  await page.clock.fastForward(1000)
  expect(await p.evaluate(({ files, b }) => [files[0].status, b.messages.length])).toEqual([
    'transferring',
    1,
  ])
  await page.clock.fastForward(46000)
  expect(await p.evaluate(({ files }) => [files[0].status, files[0].bytes])).toEqual(['failed', 0])
})

test('a burst of offers is bounded and closing the room cancels pending approvals permanently', async ({
  page,
}) => {
  const p = await fixture(page)
  const result = await p.evaluate(({ owner, files, b, c, offer }) => {
    for (let i = 0; i < 100; i++) {
      const id = String(i).padStart(22, '0')
      b.packet({ ...offer, id })
      b.packet({ type: 'cancel', id })
    }
    const total = files.length
    c.packet(offer)
    const pending = files.at(-1)?.status
    owner.close()
    b.packet(offer)
    c.packet(offer)
    return [total, pending, JSON.parse(c.messages[0]).type, files.length]
  })
  expect(result).toEqual([8, 'pending', 'cancel', 0])
})

test('a valid WebRTC transfer crosses the 4 GiB boundary without wrapping the file position', async ({
  page,
}) => {
  const p = await peers(page)
  const chunk = 16384 - 30
  const start = (Math.floor(2 ** 32 / chunk) - 4) * chunk
  await p.evaluate(({ a, payload }, start) => {
    // Simulate a prefix without allocating it. Both endpoints skip the same
    // whole blocks and hash the remaining real payload from the same seed.
    const source = new File([payload], 'large.dat')
    const slice = source.slice.bind(source)
    Object.defineProperty(source, 'size', { value: start + payload.length })
    source.slice = (from = 0, to = source.size) => slice(from - start, to - start)
    a.owner.send('B', source)
  }, start)
  await expect.poll(() => p.evaluate(({ b }) => b.files[0]?.status)).toBe('pending')
  await p.evaluate(async ({ a, b }, start) => {
    for (const side of [a, b]) {
      const job = side.owner['jobs'].get(side.files[0].id)!
      job.info.bytes = job.cursor = start
    }
    await b.owner.accept(b.files[0].id)
  }, start)
  await expect.poll(() => p.evaluate(({ a }) => a.files[0].status)).toBe('complete')
  const result = await p.evaluate(async ({ b, payload }) => {
    const data = new Uint8Array(await b.files[0].blob!.arrayBuffer())
    return {
      offsets: b.offsets,
      bytes: b.files[0].bytes,
      valid: data.length === payload.length && data.every((byte, i) => payload[i] === byte),
    }
  })
  expect(result).toEqual({
    offsets: Array.from({ length: Math.ceil(300005 / chunk) }, (_, i) => start + i * chunk),
    bytes: start + 300005,
    valid: true,
  })
})
