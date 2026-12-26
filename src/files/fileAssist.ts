import { deviceKey, nonce, signFileManifest, verifyFileManifest } from '../rtc/rtcIdentity'
import { openBlockCache } from './fileStorage'
import type { FilePressure } from './filePressure'

// Deliberately bounded experiment: one complete seed and one other recipient.
// The original sender retains the normal, ordered checkpoint/resume protocol.
export const blockSize = 256 * 1024
const header = 28
const ttl = 120_000
const token = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{22}$/.test(id)
export const eligibleSize = (n: number) => Number.isSafeInteger(n) && n >= blockSize && n <= 16 * blockSize
export type AssistOffer = { group: string; other: string; seed: boolean }
export type AssistContext = {
  room: string
  me: string
  epoch: number
  direct: (id: string) => boolean
  spare: boolean
}
export type Route = { ctx: AssistContext; key: string; channel: RTCDataChannel }
export type AssistIO = {
  route: (id: string) => Route | undefined
  post: (id: string, packet: object) => boolean
  pressure: (id: string) => FilePressure
}
interface Grant {
  group: string
  room: string
  source: string
  seed: string
  target: string
  keys: string[]
  wires: string[]
  expires: number
  size: number
  name: string
  block: number
  hashes: string[]
  sum: string
}
export function offerFor(value: unknown, size: number) {
  if (
    value &&
    typeof value === 'object' &&
    'group' in value &&
    'other' in value &&
    'seed' in value &&
    eligibleSize(size) &&
    token(value.group) &&
    token(value.other) &&
    typeof value.seed === 'boolean'
  )
    return { group: value.group, other: value.other, seed: value.seed }
}
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))
const digest = async (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', data))))
export async function prefixHash(hash: Uint8Array<ArrayBuffer>, bytes: Uint8Array<ArrayBuffer>) {
  const frame = new Uint8Array(hash.length + bytes.length)
  frame.set(hash)
  frame.set(bytes, hash.length)
  return new Uint8Array(await crypto.subtle.digest('SHA-256', frame))
}

// Pin both authenticated channels and the local membership generation. No
// assisted operation is allowed to survive a channel or roster replacement.
export class AssistedCopy {
  private stopped = false
  private manifest?: Grant
  private seedFile?: Blob
  private sent = new Set<number>()
  private sending = false
  private pending?: {
    index: number
    bytes: Uint8Array<ArrayBuffer>
    offset: number
    resolve: (data?: Uint8Array<ArrayBuffer>) => void
  }
  private readonly first?: Route
  private readonly second?: Route
  constructor(
    private io: AssistIO,
    readonly source: string,
    readonly other: string,
    readonly group: string,
  ) {
    this.first = io.route(source)
    this.second = io.route(other)
  }
  private current(id: string, prior?: Route) {
    const route = this.io.route(id)
    return (
      !!prior &&
      !!route &&
      route.channel === prior.channel &&
      route.key === prior.key &&
      route.ctx.room === prior.ctx.room &&
      route.ctx.epoch === prior.ctx.epoch &&
      route.ctx.me === prior.ctx.me
    )
  }
  live() {
    return (
      !this.stopped &&
      (!this.manifest || this.manifest.expires > Date.now()) &&
      this.current(this.source, this.first) &&
      this.current(this.other, this.second)
    )
  }
  stop() {
    this.stopped = true
    this.pending?.resolve()
    this.pending = undefined
    this.seedFile = undefined
  }
  // Called on the original sender only, after BOTH explicit consents. Never
  // disclose an authorization, fingerprint or bitmap to another room member.
  async issue(file: File, wires: string[], checkpoints: Map<number, Uint8Array<ArrayBuffer>>) {
    if (!eligibleSize(file.size) || !this.live()) return false
    const { room, me } = this.first!.ctx
    const bytes = await file.arrayBuffer()
    if (bytes.byteLength !== file.size) return false
    const hashes: string[] = []
    let hash = new Uint8Array(32)
    for (let start = 0; start < file.size; start += blockSize) {
      const part = bytes.slice(start, start + blockSize)
      hashes.push(await digest(part))
      hash = await prefixHash(hash, new Uint8Array(part))
      checkpoints.set(start + part.byteLength, hash)
    }
    const manifest: Grant = {
      group: this.group,
      room,
      source: me,
      seed: this.source,
      target: this.other,
      keys: [await deviceKey(), this.first!.key, this.second!.key],
      wires,
      expires: Date.now() + ttl,
      size: file.size,
      name: file.name,
      block: blockSize,
      hashes,
      sum: await digest(bytes),
    }
    if (new Set(manifest.keys).size !== 3) return false
    const body = JSON.stringify(manifest),
      signature = await signFileManifest(body)
    if (!this.live()) return false
    this.manifest = manifest
    return [this.source, this.other].every((id, i) =>
      this.io.post(id, { type: 'assistGrant', id: wires[i], body, signature }),
    )
  }
  async authorize(
    offer: AssistOffer,
    wire: string,
    name: string,
    size: number,
    body: unknown,
    signature: unknown,
  ) {
    if (
      !this.live() ||
      !eligibleSize(size) ||
      typeof body !== 'string' ||
      typeof signature !== 'string' ||
      body.length > 3400
    )
      return false
    const g: Grant = JSON.parse(body)
    const { room, me } = this.first!.ctx
    const i = offer.seed ? 0 : 1
    if (
      g.room !== room ||
      g.source !== this.source ||
      g.group !== this.group ||
      g.seed !== (offer.seed ? me : this.other) ||
      g.target !== (offer.seed ? this.other : me) ||
      g.name !== name ||
      g.size !== size ||
      g.block !== blockSize ||
      !Number.isSafeInteger(g.expires) ||
      g.expires <= Date.now() ||
      g.expires > Date.now() + ttl + 5000 ||
      !Array.isArray(g.wires) ||
      g.wires.length !== 2 ||
      !g.wires.every(token) ||
      g.wires[i] !== wire ||
      !Array.isArray(g.keys) ||
      g.keys.length !== 3 ||
      new Set(g.keys).size !== 3 ||
      g.keys[0] !== this.first!.key ||
      g.keys[2 - i] !== this.second!.key ||
      g.keys[i + 1] !== (await deviceKey()) ||
      !Array.isArray(g.hashes) ||
      g.hashes.length !== Math.ceil(size / blockSize) ||
      ![...g.hashes, g.sum].every((hash) => typeof hash === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(hash)) ||
      !(await verifyFileManifest(this.first!.key, body, signature))
    )
      return false
    this.manifest = g
    return this.live()
  }
  seed(file: Blob, expired: () => void) {
    if (!this.live() || !this.manifest) return expired()
    this.seedFile = file
    this.io.post(this.other, {
      type: 'assistHave',
      id: this.group,
      mask: 2 ** this.manifest.hashes.length - 1,
    })
  }
  private acknowledged = -1
  stored(index: unknown) {
    if (index === this.acknowledged + 1 && this.sent.has(index)) this.acknowledged = index
  }
  async supply(index: unknown) {
    const g = this.manifest,
      file = this.seedFile
    if (
      !file ||
      !g ||
      !Number.isInteger(index) ||
      index !== this.acknowledged + 1 ||
      index >= g.hashes.length ||
      this.sending ||
      this.sent.has(index) ||
      !this.live()
    )
      return
    this.sending = true
    this.sent.add(index)
    try {
      const data = await file.slice(index * blockSize, (index + 1) * blockSize).arrayBuffer()
      if ((await digest(data)) !== g.hashes[index]) return
      const channel = this.second!.channel
      const group = new TextEncoder().encode(this.group)
      let offset = 0
      while (offset < data.byteLength && this.live()) {
        const p = this.io.pressure(this.other)
        if (
          !this.io.route(this.other)?.ctx.spare ||
          p.paused ||
          p.congested ||
          (p.maxBps ?? Infinity) < 512_000
        )
          return
        const size = Math.min(4096, p.chunkBytes ?? 4096, data.byteLength - offset)
        if (channel.bufferedAmount > 16384) {
          await wait(10)
          continue
        }
        const frame = new Uint8Array(header + size)
        // Zero cannot begin an ordinary base64url wire nonce.
        frame.set(group, 1)
        frame[23] = index
        new DataView(frame.buffer).setUint32(24, offset)
        frame.set(new Uint8Array(data, offset, size), header)
        channel.send(frame)
        offset += size
        if (offset < data.byteLength)
          await wait(Math.ceil((8000 * frame.length) / Math.min(4_000_000, p.maxBps ?? Infinity)))
      }
    } finally {
      this.sending = false
    }
  }
  receive(data: ArrayBuffer) {
    const request = this.pending
    if (!request || !this.live() || data.byteLength <= header || data.byteLength > header + 4096) return
    const view = new DataView(data)
    if (
      view.getUint8(23) !== request.index ||
      view.getUint32(24) !== request.offset ||
      request.offset + data.byteLength - header > request.bytes.length
    )
      return
    request.bytes.set(new Uint8Array(data, header), request.offset)
    request.offset += data.byteLength - header
    if (request.offset === request.bytes.length) request.resolve(request.bytes)
  }
  private async pull(index: number) {
    const size = Math.min(blockSize, this.manifest!.size - blockSize * index)
    let timer: number | undefined
    try {
      return await new Promise<Uint8Array<ArrayBuffer> | undefined>((resolve) => {
        this.pending = { index, bytes: new Uint8Array(size), offset: 0, resolve }
        timer = window.setTimeout(() => resolve(undefined), 5000)
        if (!this.io.post(this.other, { type: 'assistPull', id: this.group, index })) resolve(undefined)
      })
    } finally {
      clearTimeout(timer)
      this.pending = undefined
    }
  }
  private available = 0
  have(mask: unknown) {
    if (typeof mask === 'number' && Number.isInteger(mask) && mask > 0 && mask <= 65535) this.available = mask
  }
  async collect(
    accepted: () => boolean,
    stored: (index: number) => void,
    commit: (part: Uint8Array<ArrayBuffer>) => Promise<void>,
  ) {
    const g = this.manifest
    if (!g || !this.live()) return
    const cache = await openBlockCache(nonce(), blockSize).catch(() => undefined)
    if (!cache) return
    try {
      for (let i = 0; !this.available && i < 50 && this.live() && accepted(); i++) await wait(30)
      for (let index = 0; index < g.hashes.length && this.live() && accepted(); index++) {
        if (!(this.available & (1 << index))) break
        const bytes = await this.pull(index)
        if (!bytes || !this.live() || !accepted() || (await digest(bytes.buffer)) !== g.hashes[index]) break
        if (
          !(await cache.store(index, bytes).then(
            () => true,
            () => false,
          ))
        )
          break
        if (!this.live() || !accepted()) break
        stored(index)
        this.io.post(this.other, { type: 'assistStored', id: this.group, index })
      }
      // Only promote the contiguous, independently re-read prefix. The source
      // will authenticate its exact offset and rolling digest a second time.
      const { bitmap, content } = await cache.snapshot()
      if (content.size === g.size && (await digest(await content.arrayBuffer())) !== g.sum) return
      for (let i = 0; i < g.hashes.length && bitmap[i]; i++) {
        const bytes = await content.slice(i * blockSize, (i + 1) * blockSize).arrayBuffer()
        if ((await digest(bytes)) !== g.hashes[i]) break
        await commit(new Uint8Array(bytes))
      }
    } finally {
      await cache.discard()
    }
  }
}
