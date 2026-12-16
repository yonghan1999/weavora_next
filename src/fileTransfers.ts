import { openDestination, type Destination } from './fileStorage'
import { nonce } from './rtcIdentity'
import { Budget } from './relaySwitch'

export interface FileTransfer {
  id: string
  peer: string
  direction: 'send' | 'receive'
  name: string
  size: number
  bytes: number
  status: 'pending' | 'choosing' | 'transferring' | 'complete' | 'rejected' | 'cancelled' | 'failed'
  error?: string
  blob?: Blob
}

const uploadRate = 1024 * 1024
const maxCards = 16
const header = 22 + 8 // ASCII wire nonce + big-endian uint64 byte offset
const chunkSize = 16 * 1024 - header
const receiveWindow = 16 * chunkSize
const bufferLimit = 64 * 1024
const disconnected = '文件连接已断开，请重新发送'
const storageError = '无法写入文件，请检查磁盘空间和保存权限后重试'
const invalid = '文件校验失败，请重新发送'

type Job = {
  info: FileTransfer
  wire: string
  timer?: number
  file?: File
  destination?: Destination
  // On receive, cursor includes frames queued for disk. On send it counts
  // only the bytes the receiver confirmed writing.
  cursor: number
  hash: Uint8Array<ArrayBuffer>
  writes: Promise<void>
  finishing?: boolean
  lastUpdate: number
}

function active(job: Job) {
  return job.info.status === 'pending' || job.info.status === 'choosing' || job.info.status === 'transferring'
}

// Refuse ambiguous names on both ends. Never reinterpret a path as a basename
// or change a file's extension after the recipient has seen the offer.
function valid(name: unknown, size: unknown) {
  if (typeof name !== 'string' || name.length > 255 || typeof size !== 'number') return false
  const normalized = name.normalize('NFKC')
  return (
    Number.isSafeInteger(size) &&
    size >= 0 &&
    !!normalized &&
    !/[\p{C}\p{Zl}\p{Zp}<>:"/\\|?*]|^\s|[.\s]$/u.test(normalized) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com\d|lpt\d)\s*(\.|$)/i.test(normalized)
  )
}

// A rolling checksum over the fixed-size, ordered frames. Both ends keep
// just the previous 32-byte digest, regardless of file size.
async function updateHash(job: Job, bytes: Uint8Array<ArrayBuffer>) {
  const block = new Uint8Array(32 + bytes.length)
  block.set(job.hash)
  block.set(bytes, 32)
  job.hash = new Uint8Array(await crypto.subtle.digest('SHA-256', block))
}

function checksum(job: Job) {
  return btoa(String.fromCharCode(...job.hash))
}

function pause(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

export class FileTransfers {
  private channels = new Map<string, RTCDataChannel>()
  private jobs = new Map<string, Job>()
  private closed = false

  constructor(private changed: (files: FileTransfer[]) => void) {}

  // Called only after admission. Neither broadcast nor relay traffic can
  // initiate file transfers. Every control and binary frame is peer-scoped.
  attach(peer: string, channel: RTCDataChannel) {
    if (this.closed || this.channels.get(peer) === channel) return
    this.detach(peer)
    this.channels.set(peer, channel)
    // Repeated offer/cancel pairs must not flood the UI. Always process
    // cancellation and acknowledgements of transfers already in flight.
    const offers = new Budget(8)
    channel.binaryType = 'arraybuffer'
    channel.onclose = channel.onerror = () => {
      if (this.channels.get(peer) === channel) this.detach(peer)
    }
    channel.onmessage = ({ data }) => {
      if (this.channels.get(peer) !== channel) return
      if (data instanceof ArrayBuffer) return this.chunk(peer, data)
      if (typeof data !== 'string' || data.length > 1024) return
      let packet
      try {
        packet = JSON.parse(data)
      } catch {
        return
      }
      if (typeof packet?.id !== 'string' || !/^[\w-]{22}$/.test(packet.id)) return
      const { id, type, name, size, sum, bytes } = packet
      const job = this.lookup(peer, id)
      if (type === 'offer') {
        if (job || !valid(name, size) || !offers.take(1, 2)) return
        if (this.busy('receive', peer) || !this.space()) {
          this.post(peer, { type: 'busy', id })
          return
        }
        this.add(peer, id, name, size)
        return
      }
      if (!job || !active(job)) return
      const { direction, status } = job.info
      if (type === 'cancel') this.finish(job, 'cancelled')
      else if (type === 'fail') this.finish(job, 'failed', '对方未能完成传输')
      else if (direction === 'send') {
        if (type === 'ack' && job.finishing) this.finish(job, 'complete')
        else if (
          type === 'progress' &&
          status === 'transferring' &&
          Number.isSafeInteger(bytes) &&
          bytes > job.cursor &&
          bytes <= job.info.bytes &&
          (bytes === job.info.size || bytes % chunkSize === 0)
        ) {
          job.cursor = bytes
        } else if (status === 'pending') {
          if (type === 'reject') this.finish(job, 'rejected')
          if (type === 'busy') this.finish(job, 'failed', '对方正在传输其他文件，请稍后重试')
          if (type === 'accept') {
            job.info.status = 'transferring'
            this.progress(job, true)
            void this.upload(job).catch(() => this.fail(job, '无法读取或发送文件，请重试'))
          }
        }
      } else if (type === 'end') {
        if (
          status !== 'transferring' ||
          job.finishing ||
          job.cursor !== job.info.size ||
          typeof sum !== 'string'
        )
          return this.fail(job, invalid)
        job.finishing = true
        void job.writes.then(() => this.verify(job, sum)).catch(() => this.fail(job, storageError))
      }
    }
  }

  detach(peer: string) {
    const channel = this.channels.get(peer)
    if (!channel) return
    channel.onmessage = channel.onclose = channel.onerror = null
    this.channels.delete(peer)
    for (const job of this.jobs.values())
      if (job.info.peer === peer && active(job)) this.finish(job, 'failed', disconnected)
  }

  send(peer: string, file: File) {
    if (this.channels.get(peer)?.readyState !== 'open') throw Error('请等待与队友建立直连')
    if (!valid(file.name, file.size)) throw Error('文件名无效，请重命名后再发送')
    if (this.busy('send')) throw Error('请等待上一个文件发送完成')
    if (!this.space()) throw Error('请先清理已完成的文件')
    const job = this.add(peer, nonce(), file.name, file.size, file)
    if (!this.control(job, 'offer', { name: file.name, size: file.size }))
      this.finish(job, 'failed', disconnected)
  }

  async accept(id: string) {
    const job = this.incoming(id)
    if (!job) return
    job.info.status = 'choosing'
    this.emit()
    try {
      const destination = await openDestination(id, job.info.name, () => active(job))
      if (!destination) return
      if (!active(job)) return destination.discard()
      job.destination = destination
    } catch (error) {
      if (!active(job)) return
      if (error instanceof DOMException && error.name === 'AbortError') {
        job.info.status = 'pending'
        this.emit()
        return
      }
      return this.fail(job, storageError)
    }
    if (!this.control(job, 'accept')) return this.finish(job, 'failed', disconnected)
    job.info.status = 'transferring'
    this.progress(job, true)
  }

  reject(id: string) {
    const job = this.incoming(id)
    if (!job) return
    this.control(job, 'reject')
    this.finish(job, 'rejected')
  }

  cancel(id: string) {
    const job = this.jobs.get(id)
    if (!job || !active(job)) return
    this.control(job, 'cancel')
    this.finish(job, 'cancelled')
  }

  dismiss(id: string) {
    const job = this.jobs.get(id)
    if (!job || active(job)) return
    void job.destination?.discard()
    this.jobs.delete(id)
    this.emit()
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const job of this.jobs.values()) {
      if (active(job)) this.control(job, 'cancel')
      clearTimeout(job.timer)
      job.info.status = 'cancelled'
      void job.destination?.discard()
      job.file = undefined
    }
    this.jobs.clear()
    for (const peer of this.channels.keys()) this.detach(peer)
    this.emit()
  }

  private lookup(peer: string, wire: string) {
    for (const job of this.jobs.values()) if (job.info.peer === peer && job.wire === wire) return job
  }

  private incoming(id: string) {
    const job = this.jobs.get(id)
    if (job?.info.direction === 'receive' && job.info.status === 'pending') return job
  }

  private busy(direction: FileTransfer['direction'], peer?: string) {
    return [...this.jobs.values()].some(
      (j) => active(j) && j.info.direction === direction && (!peer || j.info.peer === peer),
    )
  }

  private space() {
    if (this.jobs.size < maxCards) return true
    for (const [id, job] of this.jobs) if (!active(job) && !job.info.blob) return this.jobs.delete(id)
    return false
  }

  private add(peer: string, wire: string, name: string, size: number, file?: File) {
    // Receiver's local ID is independent of the counterparty's chosen nonce.
    const info: FileTransfer = {
      id: nonce(),
      peer,
      direction: file ? 'send' : 'receive',
      name,
      size,
      bytes: 0,
      status: 'pending',
    }
    const job: Job = {
      info,
      wire,
      file,
      lastUpdate: 0,
      cursor: 0,
      hash: new Uint8Array(32),
      writes: Promise.resolve(),
    }
    this.jobs.set(info.id, job)
    this.progress(job, true)
    return job
  }

  private emit() {
    this.changed([...this.jobs.values()].map((j) => ({ ...j.info })))
  }

  private progress(job: Job, force = false) {
    clearTimeout(job.timer)
    const pending = job.info.status === 'pending'
    job.timer = window.setTimeout(
      () => this.fail(job, pending ? '等待接收超时' : '文件传输超时，请重新发送'),
      pending ? 120_000 : 45_000,
    )
    const now = performance.now()
    if (force || now - job.lastUpdate >= 100) {
      job.lastUpdate = now
      this.emit()
    }
  }

  private finish(job: Job, status: FileTransfer['status'], error?: string) {
    clearTimeout(job.timer)
    job.file = undefined
    if (!job.info.blob) {
      void job.destination?.discard()
      job.destination = undefined
    }
    job.info.status = status
    job.info.error = error
    this.emit()
  }

  private fail(job: Job, error: string) {
    if (!active(job)) return
    this.control(job, 'fail')
    this.finish(job, 'failed', error)
  }

  private post(peer: string, packet: object) {
    const channel = this.channels.get(peer)
    if (channel?.readyState !== 'open' || channel.bufferedAmount > bufferLimit * 2) return false
    try {
      channel.send(JSON.stringify(packet))
      return true
    } catch {
      return false
    }
  }

  private control(job: Job, type: string, fields?: object) {
    return this.post(job.info.peer, { type, id: job.wire, ...fields })
  }

  private async upload(job: Job) {
    const { info, file } = job
    const channel = this.channels.get(info.peer)!
    const key = new TextEncoder().encode(job.wire)
    let next = 0
    while (active(job) && info.bytes < info.size) {
      const part = await file!.slice(info.bytes, info.bytes + chunkSize).arrayBuffer()
      if (part.byteLength !== Math.min(chunkSize, info.size - info.bytes)) throw Error()
      await updateHash(job, new Uint8Array(part))
      // Don't let bulk traffic fill the same SCTP association used by
      // gameplay and control messages, even after a stalled browser timer.
      const wait = next - performance.now()
      if (wait > 0) await pause(Math.ceil(wait))
      while (
        active(job) &&
        (channel.bufferedAmount > bufferLimit || info.bytes - job.cursor >= receiveWindow)
      )
        await pause(30)
      if (!active(job)) return
      const frame = new Uint8Array(header + part.byteLength)
      frame.set(key)
      new DataView(frame.buffer).setBigUint64(key.length, BigInt(info.bytes))
      frame.set(new Uint8Array(part), header)
      if (channel.readyState !== 'open') return this.fail(job, disconnected)
      channel.send(frame)
      next = performance.now() + (frame.length * 1000) / uploadRate
      info.bytes += part.byteLength
      this.progress(job, info.bytes === info.size)
    }
    if (!active(job)) return
    const sum = checksum(job)
    job.finishing = true
    if (!this.control(job, 'end', { sum })) this.fail(job, disconnected)
  }

  private chunk(peer: string, data: ArrayBuffer) {
    if (data.byteLength < header) return
    const wire = String.fromCharCode(...new Uint8Array(data, 0, 22))
    const job = this.lookup(peer, wire)
    if (!job || job.info.direction !== 'receive' || !active(job)) return
    const { info, destination } = job
    const length = data.byteLength - header
    if (
      !destination ||
      info.status !== 'transferring' ||
      job.finishing ||
      !length ||
      length !== Math.min(chunkSize, info.size - job.cursor) ||
      new DataView(data).getBigUint64(22) !== BigInt(job.cursor) ||
      job.cursor - info.bytes + length > receiveWindow
    )
      return this.fail(job, invalid)
    // WebRTC message callbacks do not wait for writes. Bound the queue even
    // for a peer that ignores progress acknowledgements, and serialize disk IO.
    job.cursor += length
    job.writes = job.writes
      .then(async () => {
        if (!active(job)) return
        const part = new Uint8Array(data, header)
        await Promise.all([destination.write(part), updateHash(job, part)])
        if (!active(job)) return
        info.bytes += length
        this.progress(job, info.bytes === info.size)
        if (info.bytes % (4 * chunkSize) === 0 && !this.control(job, 'progress', { bytes: info.bytes }))
          this.fail(job, disconnected)
      })
      .catch(() => this.fail(job, storageError))
  }

  private async verify(job: Job, expected: string) {
    if (!active(job)) return
    if (job.info.bytes !== job.info.size || checksum(job) !== expected) return this.fail(job, invalid)
    const blob = await job.destination!.commit()
    if (!active(job)) return
    job.info.blob = blob
    this.control(job, 'ack')
    this.finish(job, 'complete')
  }
}
