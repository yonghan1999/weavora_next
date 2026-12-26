import { expect, test, type Page } from '@playwright/test'
import type { FileTransfer } from '../../src/files/fileTransfers'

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
    const path = '/src/files/fileTransfers.ts'
    const { FileTransfers }: typeof import('../../src/files/fileTransfers') = await import(path)
    function peer(
      id: string,
      prior?: { files: FileTransfer[]; owner: InstanceType<typeof FileTransfers> },
      key?: string,
    ) {
      const files: FileTransfer[] = prior?.files ?? []
      const owner = prior?.owner ?? new FileTransfers((updates) => files.splice(0, files.length, ...updates))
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
      owner.attach(id, channel, false, key)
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
    async function connect(previousA = a, previousB = b) {
      const nextA = peer('B', previousA, 'B'.repeat(87))
      const nextB = peer('A', previousB, 'A'.repeat(87))
      await nextA.pc.setRemoteDescription(await nextB.describe(await nextA.describe()))
      await Promise.all([nextA.ready, nextB.ready])
      return { a: nextA, b: nextB }
    }
    return { a, b, payload, connect }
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
    const path = '/src/files/fileStorage.ts'
    const { cleanFileCache }: typeof import('../../src/files/fileStorage') = await import(path)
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
    const path = '/src/files/fileTransfers.ts'
    const { FileTransfers }: typeof import('../../src/files/fileTransfers') = await import(path)
    const files: FileTransfer[] = []
    const owner = new FileTransfers((updates) => files.splice(0, files.length, ...updates))
    function attach(peer: string, key?: string) {
      const messages: string[] = []
      const channel = {
        readyState: 'open',
        bufferedAmount: 0,
        send: (data: string) => messages.push(data),
      } as unknown as RTCDataChannel
      owner.attach(peer, channel, false, key)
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

test('cancelling retries only transient disk contention while holding the temporary file lock', async ({
  page,
}) => {
  const p = await fixture(page)
  const result = await p.evaluate(async ({ b, owner, files, offer }) => {
    const original = FileSystemDirectoryHandle.prototype.removeEntry
    const attempts = [0, 0, 0]
    let held = true
    try {
      FileSystemDirectoryHandle.prototype.removeEntry = async function (name, options) {
        const index = files.findIndex((f) => f.id === name)
        if (index >= 0) {
          attempts[index]++
          const locks = await navigator.locks.query()
          if (!locks.held?.some((lock) => lock.name === 'weavora-incoming/' + name)) held = false
          if (index === 2) throw new DOMException('Denied', 'NotAllowedError')
          if (index === 1 || attempts[index] === 1)
            throw new DOMException('Busy', 'NoModificationAllowedError')
        }
        return original.call(this, name, options)
      }
      for (const index of attempts.keys()) {
        b.packet({ ...offer, id: String(index).repeat(22) })
        const id = files[index].id
        await owner.accept(id)
        owner.cancel(id)
        // Wait for discard to finish without advancing the paused transfer clock.
        await navigator.locks.request('weavora-incoming/' + id, () => {})
      }
    } finally {
      FileSystemDirectoryHandle.prototype.removeEntry = original
    }
    return {
      attempts,
      held,
      remaining: files
        .slice(1)
        .map((f) => f.id)
        .sort(),
      cancelled: files.every((f) => f.status === 'cancelled' && !f.blob),
    }
  })
  expect(result.held && result.cancelled).toBe(true)
  expect(result.attempts[0]).toBeGreaterThan(1)
  expect(result.attempts.slice(1)).toEqual([4, 1])
  expect(await cachedFiles(page)).toEqual(result.remaining)
  await page.evaluate(async () => {
    const path = '/src/files/fileStorage.ts'
    const { cleanFileCache }: typeof import('../../src/files/fileStorage') = await import(path)
    await cleanFileCache()
  })
  expect(await cachedFiles(page)).toEqual([])
})

test('a peer ignoring the disk write window cannot enqueue unbounded frames', async ({ page }) => {
  const p = await fixture(page)
  const result = await p.evaluate(async ({ owner, b, offer, files }) => {
    const chunkSize = 16384 - 30
    const maxFrames = 64
    b.packet({ ...offer, size: maxFrames * chunkSize + 1 })
    await owner.accept(files[0].id)
    // A synchronous burst gives the receiver no opportunity to flush to disk.
    for (let i = 0; i < maxFrames; i++) b.chunk(offer.id, i * chunkSize, chunkSize)
    const before = files[0].status
    b.chunk(offer.id, maxFrames * chunkSize, 1)
    return [before, files[0].status, files[0].bytes, !!files[0].blob]
  })
  expect(result).toEqual(['transferring', 'failed', 0, false])
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('a paused receiver allows one in-flight window even when disk writes finish', async ({ page }) => {
  const p = await fixture(page)
  const result = await p.evaluate(async ({ owner, b, offer, files }) => {
    const chunkSize = 16384 - 30
    const maxFrames = 64
    b.packet({ ...offer, size: (maxFrames + 1) * chunkSize })
    const id = files[0].id
    await owner.accept(id)
    owner.pause(id)
    const job = owner['jobs'].get(id)!
    for (let i = 0; i < maxFrames; i++) b.chunk(offer.id, i * chunkSize, chunkSize)
    // Free the disk queue so only the cumulative pause limit can reject the next frame.
    await job.writes
    const before = files[0].status
    const written = job.info.bytes
    const acknowledged = b.messages.some((m) => JSON.parse(m).type === 'progress')
    b.chunk(offer.id, maxFrames * chunkSize, chunkSize)
    return [before, written, acknowledged, files[0].status, !!files[0].blob]
  })
  expect(result).toEqual(['paused', 64 * (16384 - 30), false, 'failed', false])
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

test('a queued selection resumes a paused transfer from the verified offset on new authenticated RTC channels', async ({
  page,
}) => {
  const p = await peers(page)
  const initial = await p.evaluateHandle(async ({ connect, payload }) => {
    const { a, b } = await connect()
    const file = new File(Array(8).fill(payload), 'reconnect.bin')
    a.owner.sendMany('B', [file, new File(['requires consent'], 'next.bin')])
    return { a, b, file, connect }
  })
  await expect
    .poll(() => initial.evaluate(({ a, b }) => [a.files.map((f) => f.status), b.files.map((f) => f.name)]))
    .toEqual([['pending', 'queued'], ['reconnect.bin']])
  await initial.evaluate(({ b }) => b.owner.accept(b.files[0].id))
  await expect.poll(() => initial.evaluate(({ b }) => b.files[0].rate ?? 0)).toBeGreaterThan(0)
  await initial.evaluate(({ b }) => b.owner.pause(b.files[0].id))
  await expect
    .poll(() => initial.evaluate(({ a, b }) => [a.files[0].status, b.files[0].status]))
    .toEqual(['paused', 'paused'])
  await initial.evaluate(({ a }) => a.pc.close())
  await expect
    .poll(() => initial.evaluate(({ a, b }) => [a.files[0].status, b.files[0].status]), { timeout: 10000 })
    .toEqual(['reconnecting', 'reconnecting'])
  const after = await initial.evaluateHandle(async ({ a, b, file, connect }) => {
    const next = await connect(a, b)
    return { ...next, file }
  })
  await expect
    .poll(() => after.evaluate(({ a, b }) => [a.files[0].status, b.files[0].status]))
    .toEqual(['paused', 'paused'])
  const offset = await after.evaluate(({ a, b }) => {
    if (a.files[0].bytes !== b.files[0].bytes || b.offsets.length) throw Error('Resume moved while paused')
    return b.files[0].bytes
  })
  expect(offset).toBeGreaterThan(0)
  await after.evaluate(({ b }) => b.owner.resume(b.files[0].id))
  await expect.poll(() => after.evaluate(({ a }) => a.files[0].status), { timeout: 12000 }).toBe('complete')
  expect(
    await after.evaluate(async ({ b, file }) => {
      const actual = new Uint8Array(await b.files[0].blob!.arrayBuffer())
      const original = new Uint8Array(await file.arrayBuffer())
      return [b.offsets[0], actual.length === original.length && actual.every((x, i) => x === original[i])]
    }),
  ).toEqual([offset, true])
  await expect.poll(() => after.evaluate(({ b }) => b.files[1]?.status)).toBe('pending')
  await after.evaluate(({ a, b }) => {
    a.owner.close()
    b.owner.close()
  })
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('resumption refuses a different authenticated key, a missing checkpoint, and a forged digest', async ({
  page,
}) => {
  const p = await fixture(page)
  const results = await p.evaluate(({ attach, files, owner }) => {
    const key = 'k'.repeat(87)
    const rows = []
    for (const mode of ['key', 'offset', 'digest']) {
      const original = attach('B', key)
      owner.send('B', new File(['test'], 'scope.bin'))
      const { id } = JSON.parse(original.messages[0])
      Object.assign(original.channel, { bufferedAmount: 90000 })
      original.packet({ type: 'accept', id })
      owner.detach('B')
      const was = files.at(-1)!.status
      const reconnect = attach('B', mode === 'key' ? 'q'.repeat(87) : key)
      reconnect.packet({
        type: 'checkpoint',
        id,
        bytes: mode === 'offset' ? 4 : 0,
        paused: false,
        sum: btoa((mode === 'digest' ? 'a' : '\0').repeat(32)),
      })
      rows.push([
        was,
        files.at(-1)!.status,
        files.at(-1)!.bytes,
        reconnect.messages.some((m) => typeof m !== 'string'),
      ])
    }
    return rows
  })
  expect(results).toEqual(Array(3).fill(['reconnecting', 'failed', 0, false]))
})

test('reconnect timeout and removal discard incomplete approved files and never reopen the picker', async ({
  page,
}) => {
  const p = await fixture(page)
  await p.evaluate(async ({ owner, attach, files, offer }) => {
    for (const id of ['A', 'B']) {
      const link = attach(id, id.repeat(87))
      link.packet(offer)
      await owner.accept(files.at(-1)!.id)
      owner.detach(id)
    }
    owner.forget('A')
  })
  expect(await p.evaluate(({ files }) => files.map((f) => f.status))).toEqual(['failed', 'reconnecting'])
  await page.clock.fastForward(121000)
  expect(await p.evaluate(({ files }) => files.map((f) => [f.status, !!f.blob]))).toEqual([
    ['failed', false],
    ['failed', false],
  ])
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('a one-sided ICE interruption recovers on the same authenticated channel', async ({ page }) => {
  const p = await peers(page)
  const linked = await p.evaluateHandle(async ({ connect, payload }) => {
    const { a, b } = await connect()
    a.owner.send('B', new File(Array(5).fill(payload), 'patch.zip'))
    return { a, b, payload }
  })
  await expect.poll(() => linked.evaluate(({ b }) => b.files[0]?.status)).toBe('pending')
  await linked.evaluate(({ b }) => b.owner.accept(b.files[0].id))
  await expect.poll(() => linked.evaluate(({ b }) => b.files[0].bytes)).toBeGreaterThan(0)
  await linked.evaluate(({ b }) => b.owner.detach('A'))
  await expect.poll(() => linked.evaluate(({ b }) => b.files[0].status)).toBe('reconnecting')
  await linked.evaluate(({ b }) => b.owner.attach('A', b.channel, false, 'A'.repeat(87)))
  await expect
    .poll(() => linked.evaluate(({ a, b }) => [a.files[0].status, b.files[0].status]), { timeout: 9000 })
    .toEqual(['complete', 'complete'])
  expect(
    await linked.evaluate(async ({ b, payload }) => {
      const bytes = new Uint8Array(await b.files[0].blob!.arrayBuffer())
      return bytes.length === 5 * payload.length && bytes.every((v, i) => v === payload[i % payload.length])
    }),
  ).toBe(true)
})

test('device budget pauses both endpoints, then resumes with small frames at exact ACK boundaries', async ({
  page,
}) => {
  const linked = await peers(page)
  await linked.evaluate(({ a, payload }) => {
    a.owner['priority'] = () => ({ active: true, congested: false, paused: true, maxBps: 0 })
    a.owner.send('B', new File([payload], 'budget.bin'))
  })
  await expect.poll(() => linked.evaluate(({ b }) => b.files[0]?.status)).toBe('pending')
  await linked.evaluate(({ b }) => b.owner.accept(b.files[0].id))
  await expect
    .poll(() => linked.evaluate(({ a, b }) => [a.files[0]?.status, b.files[0]?.status, b.sizes.length]))
    .toEqual(['paused', 'paused', 0])
  await linked.evaluate(({ a }) => {
    a.owner['priority'] = () => ({ active: false, congested: false, chunkBytes: 2048, maxBps: 4_000_000 })
  })
  await expect
    .poll(() => linked.evaluate(({ a, b }) => [a.files[0]?.status, b.files[0]?.status]))
    .toEqual(['complete', 'complete'])
  expect(
    await linked.evaluate(async ({ b, payload }) => {
      const data = new Uint8Array(await b.files[0].blob!.arrayBuffer())
      return [Math.max(...b.sizes), data.length === payload.length && data.every((n, i) => n === payload[i])]
    }),
  ).toEqual([2078, true])
})

test('game traffic can shrink and restore file frames mid-block without shifting any checkpoint', async ({
  page,
}) => {
  const linked = await peers(page)
  await linked.evaluate(({ a, payload }) => {
    // Change the budget inside a block as a game starts, becomes busy and
    // quiets down. The UI progress snapshot is intentionally throttled.
    a.owner['priority'] = () => {
      const sent = a.owner['jobs'].values().next().value?.info.bytes ?? 0
      const chunkBytes = sent < 20_000 ? 4096 : sent < 79_000 ? 2048 : undefined
      return { active: !!chunkBytes, congested: false, chunkBytes, maxBps: 8_000_000 }
    }
    a.owner.send('B', new File([payload], 'playing.bin'))
  })
  await expect.poll(() => linked.evaluate(({ b }) => b.files[0]?.status)).toBe('pending')
  await linked.evaluate(({ b }) => b.owner.accept(b.files[0].id))
  await expect
    .poll(() => linked.evaluate(({ a, b }) => [a.files[0]?.status, b.files[0]?.status]))
    .toEqual(['complete', 'complete'])
  const observed = await linked.evaluate(async ({ b, payload }) => {
    const data = new Uint8Array(await b.files[0].blob!.arrayBuffer())
    return {
      sizes: b.sizes,
      offsets: b.offsets,
      total: payload.length,
      identical: data.length === payload.length && data.every((n, i) => n === payload[i]),
    }
  })
  const block = 16384 - 30
  const sizes: number[] = [],
    offsets: number[] = []
  for (let start = 0; start < observed.total; start += block) {
    const end = Math.min(observed.total, start + block)
    let offset = start
    while (offset < end) {
      offsets.push(offset)
      const limit = offset < 20_000 ? 4096 : offset < 79_000 ? 2048 : block
      const next = Math.min(end, offset + limit)
      sizes.push(next - offset + 30)
      offset = next
    }
  }
  expect(observed).toEqual({ sizes, offsets, total: 300005, identical: true })
})

test('only the last authenticated channel can checkpoint a delayed disk write and finish it', async ({
  page,
}) => {
  const p = await fixture(page)
  const result = await p.evaluate(async ({ owner, files, attach, offer }) => {
    const key = 'k'.repeat(87)
    const original = attach('B', key)
    original.packet(offer)
    const id = files[0].id
    await owner.accept(id)
    const job = owner['jobs'].get(id)!
    const destination = job.destination!
    const write = destination.write
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    destination.write = async (bytes) => {
      await gate
      return write(bytes)
    }
    original.chunk(offer.id, 0, offer.size)
    const middle = attach('B', key)
    middle.packet({ type: 'resync', id: offer.id })
    const current = attach('B', key)
    current.packet({ type: 'ready', id: offer.id }) // wrong direction
    current.packet({ type: 'resync', id: offer.id })
    original.packet({ type: 'cancel', id: offer.id })
    middle.chunk(offer.id, 0, offer.size)
    const types = (channel: typeof current) => channel.messages.map((m) => JSON.parse(m).type)
    const before = [job.cursor, job.info.bytes, job.info.status, types(current)]
    release()
    await job.writes
    const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(32 + offer.size)))
    const sum = btoa(String.fromCharCode(...expected))
    const checkpoint = JSON.parse(current.messages.at(-1)!)
    const verified = checkpoint.id === offer.id && checkpoint.sum === sum
    const resume = { type: 'resume', id: offer.id, bytes: offer.size, sum, paused: false }
    middle.packet(resume)
    const stale = job.info.status
    current.packet(resume)
    current.packet({ type: 'end', id: offer.id, sum })
    await job.writes
    const after = [job.info.status, job.info.bytes, job.info.blob?.size, types(middle), types(current)]
    owner.close()
    return { before, stale, verified, offset: checkpoint.bytes, after }
  })
  expect(result).toEqual({
    before: [8, 0, 'reconnecting', ['ready']],
    stale: 'reconnecting',
    verified: true,
    offset: 8,
    after: ['complete', 8, 8, ['ready'], ['ready', 'checkpoint', 'ack']],
  })
  await expect.poll(() => cachedFiles(page)).toEqual([])
})

test('wrong-direction requests consume the command budget but cannot suppress cancellation or revive it', async ({
  page,
}) => {
  const app = await fixture(page)
  const result = await app.evaluate(async ({ owner, files, attach, offer }) => {
    const key = 'd'.repeat(87)
    const source = attach('B', key)
    source.packet(offer)
    await owner.accept(files[0].id)
    const { id } = offer
    for (let n = 0; n < 24; n++) source.packet({ type: 'ready', id })
    source.packet({ type: 'resync', id })
    const before = files[0].status
    source.packet({ type: 'cancel', id })
    const next = attach('B', key)
    next.packet({ type: 'ready', id })
    next.packet({ type: 'resync', id })
    next.packet({ type: 'resume', id, bytes: 0, paused: false })
    next.packet({ type: 'end', id, sum: '' })
    const after = files[0].status
    owner.close()
    return { before, after, responses: next.messages.map((m) => JSON.parse(m).type) }
  })
  expect(result).toEqual({ before: 'transferring', after: 'cancelled', responses: ['cancel'] })
  await expect.poll(() => cachedFiles(page)).toEqual([])
})
