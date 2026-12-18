import {
  AssistedCopy,
  eligibleSize,
  offerFor,
  prefixHash,
  type AssistOffer,
  type AssistContext,
  type Route,
} from './fileAssist'
import type { FilePressure } from './filePressure'
import { FilePacer, header, chunkSize, ackSize } from './filePacer'
import { t } from './i18n'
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
  status:
    | 'queued'
    | 'pending'
    | 'choosing'
    | 'transferring'
    | 'paused'
    | 'reconnecting'
    | 'complete'
    | 'rejected'
    | 'cancelled'
    | 'failed'
  pausedHere?: boolean
  rate?: number
  error?: string
  blob?: Blob
  finishedAt?: number
  downloadRequestedAt?: number
  assist?: AssistOffer
  assisting?: boolean
  assistedBytes?: number
  budgetPaused?: boolean
}

const maxCards = 16
const receiveWindow = 64 * chunkSize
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
  pacer?: FilePacer
  cursor: number
  hash: Uint8Array<ArrayBuffer>
  writes: Promise<void>
  finishing?: boolean
  lastUpdate: number
  key?: string
  epoch: number
  checkpoints: Map<number, Uint8Array<ArrayBuffer>>
  throttled?: boolean
  consent?: boolean
  copy?: AssistedCopy
  seed?: Job
  assistLimit?: number
  storedBlocks?: number
  granting?: boolean
  assistTimer?: number
  remotePaused?: boolean
  pauseAt?: number
  sample?: { time: number; offset: number }
}

function active(job: Job) {
  return ['queued', 'pending', 'choosing', 'transferring', 'paused', 'reconnecting'].includes(job.info.status)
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

// A rolling checksum over the ordered wire frames. Both ends keep
// a bounded window of 32-byte digests, regardless of file size.
async function nextHash(job: Job, bytes: Uint8Array<ArrayBuffer>) {
  return prefixHash(job.hash, bytes)
}

function checksum(hash: Uint8Array) {
  return btoa(String.fromCharCode(...hash))
}

function pause(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

export class FileTransfers {
  private metered = new Set<string>()
  private devices = new Map<string, string>()
  private channels = new Map<string, RTCDataChannel>()
  private jobs = new Map<string, Job>()
  private closed = false
  private serving = false

  constructor(
    private changed: (files: FileTransfer[]) => void,
    private priority: (peer: string) => FilePressure = () => ({ active: false, congested: false }),
    private context?: () => AssistContext,
  ) {}

  private route(id: string): Route | undefined {
    const ctx = this.context?.(),
      key = this.devices.get(id),
      channel = this.channels.get(id)
    if (ctx && ctx.direct(id) && key && channel?.readyState === 'open' && !this.metered.has(id))
      return { ctx: { ...ctx }, key, channel }
  }
  canAssist(peer: string) {
    return !!this.route(peer)
  }
  private copy(source: string, other: string, group: string) {
    return new AssistedCopy(
      {
        route: (id) => this.route(id),
        post: (id, p) => this.post(id, p),
        pressure: (id) => (this.busy('send') ? { active: false, congested: true } : this.priority(id)),
      },
      source,
      other,
      group,
    )
  }
  private assistant(peer: string, group: string) {
    for (const job of this.jobs.values()) {
      const offer = job.info.assist
      if (job.consent && offer?.group === group && offer.other === peer && job.info.direction === 'receive')
        return job
    }
  }
  private releaseAssist(job: Job) {
    clearTimeout(job.assistTimer)
    job.copy?.stop()
    job.copy = undefined
    job.consent = job.granting = job.info.assisting = false
  }
  revoke(id: string) {
    const job = this.jobs.get(id)
    if (!job?.consent || job.info.direction !== 'receive') return
    this.control(job, 'assistStop')
    if (job.info.assist?.seed) this.releaseAssist(job)
    else {
      if (job.info.assist)
        this.post(job.info.assist.other, { type: 'assistRevoke', id: job.info.assist.group })
      job.copy?.stop()
      job.info.assisting = false
    }
    this.emit()
  }
  private async startAssisted(job: Job) {
    const { info, seed, copy, file } = job
    const epoch = job.epoch
    this.pauseChanged(job)
    const checkpoints = new Map<number, Uint8Array<ArrayBuffer>>()
    if (seed?.consent && seed.info.status === 'complete' && file && copy?.live()) {
      const granted = await copy.issue(file, [seed.wire, job.wire], checkpoints).catch(() => false)
      if (!active(job) || epoch !== job.epoch) return
      if (granted) {
        job.assistLimit = info.size
        job.checkpoints = new Map([...job.checkpoints, ...checkpoints])
        info.assisting = true
        this.progress(job, true)
        return
      }
    }
    this.releaseAssist(job)
    if (!this.control(job, 'assistPlain')) return this.fail(job, t(disconnected))
    this.begin(job)
  }
  private grant(job: Job, body: string, signature: string) {
    const { info, copy } = job,
      offer = info.assist
    if (
      !offer ||
      !job.consent ||
      job.granting ||
      !copy ||
      info.direction !== 'receive' ||
      (offer.seed ? info.status !== 'complete' : !active(job))
    )
      return
    job.granting = true
    const epoch = job.epoch
    job.writes = job.writes
      .then(async () => {
        const verified = await copy
          .authorize(offer, job.wire, info.name, info.size, body, signature)
          .catch(() => false)
        if (epoch !== job.epoch || this.closed) return
        if (offer.seed) {
          if (!verified || !info.blob || !job.consent) return this.revoke(info.id)
          return copy.seed(info.blob, () => this.revoke(info.id))
        }
        if (verified) {
          await copy.collect(
            () => job.epoch === epoch && info.status === 'transferring',
            (index) => {
              this.control(job, 'assistSaved', { index })
              this.progress(job)
            },
            async (part) => {
              if (!active(job) || job.epoch !== epoch) return
              const hash = await nextHash(job, part)
              if (!active(job) || job.epoch !== epoch) return
              await job.destination!.write(part)
              job.hash = hash
              job.cursor = info.bytes += part.length
              info.assistedBytes = info.bytes
              if (active(job)) this.progress(job, true)
            },
          )
        }
        if (epoch !== job.epoch || !active(job)) return
        this.releaseAssist(job)
        if (!this.control(job, 'assistPrefix', { bytes: info.bytes, sum: checksum(job.hash) }))
          return this.fail(job, t(disconnected))
        this.progress(job, true)
      })
      .catch(() => this.fail(job, t(storageError)))
  }
  metrics(peer: string) {
    for (const job of this.jobs.values())
      if (job.file && job.info.peer === peer && job.pacer)
        return { fileInFlight: Math.max(0, job.info.bytes - job.cursor), fileAckMs: job.pacer.lastAckMs }
  }
  // Only an admitted, authenticated per-peer channel can carry file data.
  // A teammate forwarding game or voice packets cannot initiate transfers.
  busyWith(peer: string) {
    return this.busy('send', peer) || this.busy('receive', peer)
  }

  // A signed direct upgrade can resume already approved data from the
  // committed offset, but must not interrupt a pending decision or picker.
  canMove(peer: string, deviceKey?: string) {
    for (const job of this.jobs.values()) {
      if (job.info.peer !== peer || !active(job)) continue
      if (
        !job.key ||
        job.key !== deviceKey ||
        job.info.status === 'pending' ||
        job.info.status === 'choosing'
      )
        return false
    }
    return true
  }

  attach(peer: string, channel: RTCDataChannel, turn = false, deviceKey?: string) {
    if (this.closed || this.channels.get(peer) === channel) return
    this.detach(peer)
    this.channels.set(peer, channel)
    if (turn) this.metered.add(peer)
    // This key comes only from the signed, admitted Link. Never take an
    // identity or a destination filename from a resume packet.
    if (deviceKey && /^[\w-]{87}$/.test(deviceKey)) this.devices.set(peer, deviceKey)
    for (const job of this.jobs.values()) {
      if (
        job.info.peer === peer &&
        ['reconnecting', 'queued'].includes(job.info.status) &&
        job.key !== this.devices.get(peer)
      )
        this.finish(job, 'failed', t(disconnected))
    }
    const recover = () => {
      if (this.channels.get(peer) !== channel) return
      for (const job of this.jobs.values()) {
        if (job.info.peer !== peer || job.info.status !== 'reconnecting') continue
        this.control(job, job.file ? 'resync' : 'ready')
      }
    }
    if (channel.readyState === 'open') recover()
    else channel.addEventListener('open', recover, { once: true })
    const commands = new Budget(24)
    // Repeated offer/cancel pairs must not flood the UI. Always process
    // cancellation and acknowledgements of transfers already in flight.
    const offers = new Budget(8)
    channel.binaryType = 'arraybuffer'
    channel.onclose = channel.onerror = () => {
      if (this.channels.get(peer) === channel) this.detach(peer)
    }
    channel.onmessage = ({ data }) => {
      if (this.channels.get(peer) !== channel) return
      if (data instanceof ArrayBuffer) {
        if (data.byteLength >= 28 && new Uint8Array(data, 0, 1)[0] === 0) {
          const group = String.fromCharCode(...new Uint8Array(data, 1, 22))
          this.assistant(peer, group)?.copy?.receive(data)
          return
        }
        return this.chunk(peer, data)
      }
      if (typeof data !== 'string' || data.length > 4096) return
      let packet
      try {
        packet = JSON.parse(data)
      } catch {
        return
      }
      if (typeof packet?.id !== 'string' || !/^[\w-]{22}$/.test(packet.id)) return
      const { id, type, name, size, sum, bytes } = packet
      if (data.length > 1024 && type !== 'assistGrant') return
      if (type === 'assistRevoke') {
        const target = this.assistant(peer, id)
        if (target?.info.assist?.seed) this.revoke(target.info.id)
        return
      }
      if (type === 'assistPull' || type === 'assistHave' || type === 'assistStored') {
        const target = this.assistant(peer, id)
        if (!target || !commands.take(1, 10)) return
        if (
          type === 'assistPull' &&
          target.info.assist?.seed &&
          target.copy &&
          !this.serving &&
          !this.busy('send')
        ) {
          this.serving = true
          void target.copy
            .supply(packet.index)
            .catch(() => this.revoke(target.info.id))
            .finally(() => {
              this.serving = false
            })
        }
        if (type === 'assistHave' && !target.info.assist?.seed) target.copy?.have(packet.mask)
        if (type === 'assistStored' && target.info.assist?.seed) target.copy?.stored(packet.index)
        return
      }
      const job = this.lookup(peer, id)
      if (type === 'offer') {
        if (job || !valid(name, size) || !offers.take(1, 2)) return
        if (this.busy('receive', peer) || !this.space()) {
          this.post(peer, { type: 'busy', id })
          return
        }
        const offer = offerFor(packet.assist, size)
        const eligible =
          offer &&
          offer.other !== peer &&
          this.route(peer) &&
          this.route(offer.other) &&
          !this.assistant(offer.other, offer.group)
        this.add(peer, id, name, size, undefined, eligible ? offer : undefined)
        return
      }
      if (!job) return
      const { direction, status } = job.info
      if (type === 'assistGrant') return this.grant(job, packet.body, packet.signature)
      if (type === 'assistStop' && job.info.assist && commands.take(1, 5)) {
        if (job.info.assist.seed) this.releaseAssist(job)
        else if (job.seed?.consent) {
          this.control(job.seed, 'assistStop')
          this.releaseAssist(job.seed)
        }
        this.emit()
        return
      }
      if (type === 'assistPlain' && direction === 'receive' && job.consent && !job.granting) {
        this.releaseAssist(job)
        this.emit()
        return
      }
      if (
        type === 'assistSaved' &&
        direction === 'send' &&
        job.info.assisting &&
        packet.index === (job.storedBlocks ?? 0) &&
        packet.index < 16
      ) {
        job.storedBlocks = packet.index + 1
        this.progress(job)
        return
      }
      if (type === 'assistPrefix' && job.info.assisting && direction === 'send' && active(job)) {
        const hash = job.checkpoints.get(bytes)
        if (!hash || checksum(hash) !== sum) return this.fail(job, t(invalid))
        job.assistLimit = undefined
        job.cursor = job.info.bytes = job.info.assistedBytes = bytes
        job.hash = hash
        job.checkpoints.clear()
        job.checkpoints.set(bytes, hash)
        this.releaseAssist(job)
        return this.begin(job)
      }
      // ICE can briefly disconnect on just one end. A receiver announces
      // readiness, then waits for the sender's ordered barrier before
      // reporting its checkpoint. This also handles an early, lost resync.
      if (type === 'resync' || type === 'ready') {
        if (
          !job.key ||
          job.key !== this.devices.get(peer) ||
          !commands.take(1, 5) ||
          (type === 'ready') !== (direction === 'send')
        )
          return
        if (status === 'complete' && direction === 'receive') this.control(job, 'ack')
        else if (status === 'cancelled' || status === 'failed') this.control(job, 'cancel')
        else if (status === 'transferring' || status === 'paused' || status === 'reconnecting') {
          this.suspend(job)
          if (direction === 'send') this.control(job, 'resync')
          else this.checkpoint(job, channel)
        }
        return
      }
      if (!active(job)) return
      if (type === 'checkpoint' || type === 'resume') {
        if (status === 'reconnecting') this.recover(job, type, bytes, sum, packet.paused)
        return
      }
      if (type === 'pause' || type === 'continue') {
        if (
          (status === 'transferring' || status === 'paused') &&
          !job.finishing &&
          job.remotePaused !== (type === 'pause')
        ) {
          if (!commands.take(1, 5)) return this.fail(job, t(invalid))
          job.remotePaused = type === 'pause'
          this.pauseChanged(job)
        }
        return
      }
      if (type === 'cancel') this.finish(job, 'cancelled')
      else if (type === 'fail') this.finish(job, 'failed', t('对方未能完成传输'))
      else if (direction === 'send') {
        if (type === 'ack' && job.finishing) this.finish(job, 'complete')
        else if (
          type === 'progress' &&
          (status === 'transferring' || status === 'paused') &&
          Number.isSafeInteger(bytes) &&
          bytes > job.cursor &&
          bytes <= job.info.bytes &&
          job.checkpoints.has(bytes)
        ) {
          job.cursor = bytes
          job.pacer?.acknowledged(performance.now(), bytes)
          for (const n of job.checkpoints.keys()) if (n < bytes) job.checkpoints.delete(n)
        } else if (status === 'pending') {
          if (type === 'reject') this.finish(job, 'rejected')
          if (type === 'busy') this.finish(job, 'failed', t('对方正在传输其他文件，请稍后重试'))
          if (type === 'accept') {
            job.checkpoints.set(job.info.bytes, job.hash)
            job.consent = !!job.info.assist && packet.assist === true
            if (job.seed && job.consent) void this.startAssisted(job).catch(() => this.fail(job, t(invalid)))
            else this.begin(job)
          }
        }
      } else if (type === 'end' && status !== 'reconnecting') {
        if (
          (status !== 'transferring' && status !== 'paused') ||
          job.finishing ||
          job.cursor !== job.info.size ||
          typeof sum !== 'string'
        )
          return this.fail(job, t(invalid))
        job.finishing = true
        job.writes = job.writes.then(() => this.verify(job, sum)).catch(() => this.fail(job, t(storageError)))
      }
    }
  }

  detach(peer: string) {
    const channel = this.channels.get(peer)
    if (!channel) return
    channel.onmessage = channel.onclose = channel.onerror = null
    this.channels.delete(peer)
    this.metered.delete(peer)
    this.devices.delete(peer)
    for (const job of this.jobs.values()) {
      const info = job.info
      if (info.assist && (info.peer === peer || info.assist.other === peer)) {
        job.copy?.stop()
        if (info.assist.seed && job.consent) this.releaseAssist(job)
      }
      if (info.peer !== peer || !active(job) || info.status === 'reconnecting') continue
      if (job.key && info.status === 'queued') continue
      // Retain only an accepted stream for this room and authenticated key.
      // Pending approvals and file pickers must be opened again.
      if (!job.key || !['transferring', 'paused'].includes(info.status)) {
        this.finish(job, 'failed', t(disconnected))
        continue
      }
      this.suspend(job)
    }
  }

  private suspend(job: Job) {
    if (job.info.status === 'reconnecting') return
    ++job.epoch
    this.releaseAssist(job)
    job.throttled = false
    job.info.status = 'reconnecting'
    job.info.rate = undefined
    job.sample = undefined
    this.progress(job, true)
  }

  forget(peer: string) {
    this.detach(peer)
    for (const job of this.jobs.values()) {
      if (job.info.peer === peer && active(job)) this.finish(job, 'failed', t(disconnected))
    }
  }

  // Only report committed-to-writer offsets. Earlier messages may have
  // been delivered to JavaScript just before the old channel failed.
  private checkpoint(job: Job, channel: RTCDataChannel) {
    void job.writes.then(() => {
      if (this.channels.get(job.info.peer) !== channel) return
      if (job.info.status === 'complete') this.control(job, 'ack')
      else if (job.info.status === 'reconnecting' && job.destination && job.cursor === job.info.bytes) {
        this.control(job, 'checkpoint', {
          bytes: job.info.bytes,
          sum: checksum(job.hash),
          paused: !!job.info.pausedHere,
        })
      }
    })
  }

  private recover(job: Job, type: 'checkpoint' | 'resume', bytes: number, sum: string, paused: boolean) {
    const { info } = job
    if (
      !job.key ||
      job.key !== this.devices.get(info.peer) ||
      typeof paused !== 'boolean' ||
      !Number.isSafeInteger(bytes)
    )
      return this.fail(job, t(invalid))
    if (info.direction === 'send') {
      // A sender keeps at most one receive window of chaining digests. A
      // malicious offset can neither skip untransmitted bytes nor rewind
      // behind a previous durable acknowledgement.
      const hash = job.checkpoints.get(bytes)
      if (
        type !== 'checkpoint' ||
        !hash ||
        bytes < job.cursor ||
        bytes > (job.assistLimit ?? info.bytes) ||
        checksum(hash) !== sum
      )
        return this.fail(job, t(invalid))
      job.hash = hash
      job.assistLimit = undefined
      info.bytes = job.cursor = bytes
      job.checkpoints.clear()
      job.checkpoints.set(bytes, hash)
      job.finishing = false
      if (!this.control(job, 'resume', { bytes, sum, paused: !!info.pausedHere }))
        return this.fail(job, t(disconnected))
    } else if (
      type !== 'resume' ||
      !job.destination ||
      job.finishing ||
      job.cursor !== bytes ||
      info.bytes !== bytes ||
      checksum(job.hash) !== sum
    )
      return this.fail(job, t(invalid))
    job.remotePaused = paused
    this.begin(job)
  }

  private begin(job: Job) {
    this.pauseChanged(job)
    if (!job.file) return
    const epoch = ++job.epoch
    void this.upload(job, epoch).catch(() => {
      if (job.epoch === epoch) this.fail(job, t('无法读取或发送文件，请重试'))
    })
  }

  private pauseChanged(job: Job) {
    const { info } = job
    const wasPaused = info.status === 'paused'
    info.budgetPaused = job.throttled
    const paused = info.pausedHere || job.remotePaused || job.throttled
    info.status = paused ? 'paused' : 'transferring'
    job.pauseAt = paused ? (job.pauseAt ?? info.bytes) : undefined
    info.rate = undefined
    job.sample = undefined
    if (
      !paused &&
      wasPaused &&
      job.destination &&
      info.bytes &&
      !this.control(job, 'progress', { bytes: info.bytes })
    )
      return this.fail(job, t(disconnected))
    this.progress(job, true)
  }

  pause(id: string) {
    this.setPause(id, true)
  }
  resume(id: string) {
    this.setPause(id, false)
  }

  private setPause(id: string, paused: boolean) {
    const job = this.jobs.get(id)
    if (
      !job ||
      !['transferring', 'paused'].includes(job.info.status) ||
      job.finishing ||
      !!job.info.pausedHere === paused
    )
      return
    if (!job.throttled && !this.control(job, paused ? 'pause' : 'continue'))
      return this.fail(job, t(disconnected))
    job.info.pausedHere = paused
    this.pauseChanged(job)
  }

  send(peer: string, file: File) {
    this.sendMany(peer, [file])
  }

  // Pair recipients in selection order. Each grant is scoped to one pair,
  // so a helper never learns the rest of the distribution list or serves
  // more than one peer. An unpaired recipient gets an ordinary transfer.
  sendGroup(recipients: string[], file: File) {
    if (
      recipients.length < 2 ||
      recipients.length > 7 ||
      new Set(recipients).size !== recipients.length ||
      !eligibleSize(file.size) ||
      recipients.some((id) => !this.route(id))
    )
      throw Error(t('文件互助需要 2 到 7 名直连队友和一份 256 KiB 到 4 MiB 的文件。'))
    if (!valid(file.name, file.size)) throw Error(t('文件名无效，请重命名后再发送'))
    if (this.busy('send')) throw Error(t('请等待上一个文件发送完成'))
    if (!this.space(recipients.length)) throw Error(t('请先清理已完成的文件'))
    for (let i = 0; i < recipients.length; i += 2) {
      const seed = recipients[i],
        target = recipients[i + 1]
      if (!target) {
        this.add(seed, nonce(), file.name, file.size, file)
        break
      }
      const group = nonce()
      const first = this.add(seed, nonce(), file.name, file.size, file, { group, seed: true, other: target })
      const second = this.add(target, nonce(), file.name, file.size, file, {
        group,
        seed: false,
        other: seed,
      })
      second.copy = this.copy(seed, target, group)
      second.seed = first
    }
    this.next()
  }

  sendMany(peer: string, files: File[]) {
    if (this.channels.get(peer)?.readyState !== 'open') throw Error(t('文件连接尚未就绪，请稍后重试'))
    if (!files.length || files.some((f) => !valid(f.name, f.size)))
      throw Error(t('文件名无效，请重命名后再发送'))
    if (this.busy('send')) throw Error(t('请等待上一个文件发送完成'))
    if (files.length > maxCards) throw Error(t('一次最多选择 {count} 个文件', { count: maxCards }))
    if (!this.space(files.length)) throw Error(t('请先清理已完成的文件'))
    for (const file of files) this.add(peer, nonce(), file.name, file.size, file)
    this.next()
  }

  // One upload at a time and a fresh, explicit receiver decision per file.
  private next() {
    if (this.closed) return
    let queued: Job | undefined
    for (const job of this.jobs.values()) {
      if (job.info.direction !== 'send' || !active(job)) continue
      if (job.info.status !== 'queued') return
      queued ??= job
    }
    if (!queued) return
    if (queued.key && this.devices.get(queued.info.peer) !== queued.key)
      return this.finish(queued, 'failed', t(disconnected))
    queued.info.status = 'pending'
    const { name, size } = queued.info
    if (!this.control(queued, 'offer', { name, size, assist: queued.info.assist }))
      this.finish(queued, 'failed', t(disconnected))
    else this.progress(queued, true)
  }

  async accept(id: string, assist = false) {
    const job = this.incoming(id)
    if (!job) return
    job.info.status = 'choosing'
    this.emit()
    try {
      const { peer, assist: offer } = job.info
      if (assist && offer && !this.assistant(offer.other, offer.group)) {
        job.copy = this.copy(peer, offer.other, offer.group)
        job.consent = job.copy.live()
      }
      const destination = await openDestination(
        id,
        job.info.name,
        () => active(job),
        !!job.consent && !!offer?.seed,
      )
      if (!destination) return
      if (!active(job)) return destination.discard()
      job.destination = destination
    } catch (error) {
      if (!active(job)) return
      if (error instanceof DOMException && error.name === 'AbortError') {
        this.releaseAssist(job)
        job.info.status = 'pending'
        this.emit()
        return
      }
      return this.fail(job, t(storageError))
    }
    job.info.assisting = job.consent = !!job.consent && !!job.copy?.live()
    if (!this.control(job, 'accept', { assist: job.consent }))
      return this.finish(job, 'failed', t(disconnected))
    this.begin(job)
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
    if (job.consent && job.info.direction === 'receive') this.revoke(id)
    if (job.info.status !== 'queued') this.control(job, 'cancel')
    this.finish(job, 'cancelled')
  }

  // Browsers cannot confirm whether a download was saved. Keep the verified
  // bytes available for retry even after the chat reminder goes away.
  downloadRequested(id: string) {
    const job = this.jobs.get(id)
    if (!job?.info.blob || job.info.status !== 'complete') return
    job.info.downloadRequestedAt = performance.now()
    this.emit()
  }

  dismiss(id: string) {
    const job = this.jobs.get(id)
    if (!job || active(job)) return
    this.revoke(id)
    void job.destination?.discard()
    this.jobs.delete(id)
    this.emit()
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const job of this.jobs.values()) {
      this.releaseAssist(job)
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

  private space(count = 1) {
    const needed = this.jobs.size + count - maxCards
    if (needed <= 0) return true
    const removable = [...this.jobs.values()].filter((j) => !active(j) && !j.info.blob)
    if (removable.length < needed) return false
    for (const job of removable.slice(0, needed)) this.jobs.delete(job.info.id)
    return true
  }

  private add(peer: string, wire: string, name: string, size: number, file?: File, assist?: AssistOffer) {
    // Receiver's local ID is independent of the counterparty's chosen nonce.
    const info: FileTransfer = {
      id: nonce(),
      peer,
      direction: file ? 'send' : 'receive',
      name,
      size,
      bytes: 0,
      assist,
      status: file ? 'queued' : 'pending',
    }
    const job: Job = {
      info,
      wire,
      file,
      lastUpdate: 0,
      epoch: 0,
      key: this.devices.get(peer),
      checkpoints: new Map(),
      cursor: 0,
      hash: new Uint8Array(32),
      writes: Promise.resolve(),
    }
    this.jobs.set(info.id, job)
    if (!file) this.progress(job, true)
    return job
  }

  private emit() {
    this.changed([...this.jobs.values()].map((j) => ({ ...j.info })))
  }

  private progress(job: Job, force = false) {
    clearTimeout(job.timer)
    const { status, bytes } = job.info
    const pending = status === 'pending'
    const waiting = status === 'reconnecting'
    job.timer = window.setTimeout(
      () =>
        this.fail(
          job,
          pending
            ? t('等待接收超时')
            : waiting
              ? t('等待重连超时，请重新发送')
              : t('文件传输超时，请重新发送'),
        ),
      pending || waiting ? 120_000 : status === 'paused' ? 900_000 : 45_000,
    )
    const now = performance.now()
    if (status === 'transferring') {
      const sample = (job.sample ??= { time: now, offset: bytes })
      if (now - sample.time >= 350) {
        const speed = (1000 * (bytes - sample.offset)) / (now - sample.time)
        job.info.rate = job.info.rate ? job.info.rate * 0.65 + speed * 0.35 : speed
        job.sample = { time: now, offset: bytes }
      }
    }
    if (force || now - job.lastUpdate >= 100) {
      job.lastUpdate = now
      this.emit()
    }
  }

  private finish(job: Job, status: FileTransfer['status'], error?: string) {
    clearTimeout(job.timer)
    if (job.seed) {
      if (job.seed.consent) this.control(job.seed, 'assistStop')
      this.releaseAssist(job.seed)
      job.seed = undefined
    }
    if (job.info.assist?.seed && status === 'complete' && job.consent) {
      if (job.info.direction === 'receive')
        job.assistTimer = window.setTimeout(() => this.revoke(job.info.id), 120_000)
    } else this.releaseAssist(job)
    job.file = undefined
    ++job.epoch
    job.checkpoints.clear()
    job.info.rate = undefined
    if (!job.info.blob) {
      void job.destination?.discard()
      job.destination = undefined
    }
    job.info.status = status
    job.info.finishedAt = performance.now()
    job.info.error = error
    this.emit()
    if (job.info.direction === 'send') queueMicrotask(() => this.next())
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

  private async upload(job: Job, epoch: number) {
    const { info, file } = job
    const channel = this.channels.get(info.peer)!
    const current = () => job.epoch === epoch && active(job) && this.channels.get(info.peer) === channel
    const key = new TextEncoder().encode(job.wire)
    let next = 0
    const pacer = (job.pacer = new FilePacer(receiveWindow))
    let batch = new Uint8Array()
    const ready = () => {
      const pressure = this.priority(info.peer)
      const limit =
        pressure.chunkBytes ?? (pressure.active || pressure.congested ? bufferLimit / 2 : bufferLimit)
      return (
        !pressure.paused &&
        pressure.maxBps !== 0 &&
        info.status !== 'paused' &&
        channel.bufferedAmount <= limit &&
        info.bytes - job.cursor < pacer.window(pressure)
      )
    }
    while (current() && info.bytes < info.size) {
      const started = performance.now()
      while (current() && !ready()) {
        const now = performance.now()
        const allowance = this.priority(info.peer)
        const throttled = !!allowance.paused || allowance.maxBps === 0
        if (throttled !== !!job.throttled) {
          job.throttled = throttled
          if (!info.pausedHere && !this.control(job, throttled ? 'pause' : 'continue'))
            return this.fail(job, t(disconnected))
          this.pauseChanged(job)
        }
        const paused = info.status === 'paused' || throttled
        if (paused || now - started >= 80) pacer.blocked(now, paused)
        await pause(paused ? 100 : 5)
      }
      if (!current()) return
      // Amortize disk reads without reserving channel capacity. A restart
      // discards this local batch and reads from the verified offset.
      if (!batch.length) {
        const end = Math.min(info.size, (Math.floor(info.bytes / chunkSize) + 8) * chunkSize)
        batch = new Uint8Array(await file!.slice(info.bytes, end).arrayBuffer())
        if (!current()) return
        if (batch.length !== end - info.bytes) throw Error()
      }
      // Keep the original acknowledgement boundaries so resume checkpoints
      // remain exact when the device budget changes in mid-transfer.
      const size = Math.max(1024, Math.min(this.priority(info.peer).chunkBytes ?? chunkSize, chunkSize))
      const part = batch.subarray(0, Math.min(size, chunkSize - (info.bytes % chunkSize)))
      const hash = await nextHash(job, part)
      const wait = next - performance.now()
      if (wait >= 1) await pause(Math.floor(wait))
      if (!current()) return
      if (!ready() || part.length > (this.priority(info.peer).chunkBytes ?? chunkSize)) continue
      const frame = new Uint8Array(header + part.byteLength)
      frame.set(key)
      new DataView(frame.buffer).setBigUint64(key.length, BigInt(info.bytes))
      frame.set(part, header)
      if (channel.readyState !== 'open') return this.detach(info.peer)
      channel.send(frame)
      batch = batch.subarray(part.length)
      const now = performance.now()
      const rate = pacer.rate(
        now,
        job.cursor,
        info.bytes - job.cursor + part.byteLength,
        this.priority(info.peer),
        this.metered.has(info.peer),
      )
      const step = (frame.length * 1000) / rate
      // Correct timer rounding without accumulating burst credit during a stall.
      next = Math.max(next, now - Math.min(3, step * 3)) + step
      job.hash = hash
      info.bytes += part.byteLength
      job.checkpoints.set(info.bytes, hash)
      this.progress(job, info.bytes === info.size)
    }
    if (!current()) return
    job.finishing = true
    if (!this.control(job, 'end', { sum: checksum(job.hash) })) this.fail(job, t(disconnected))
  }

  private chunk(peer: string, data: ArrayBuffer) {
    if (data.byteLength < header) return
    const wire = String.fromCharCode(...new Uint8Array(data, 0, 22))
    const job = this.lookup(peer, wire)
    if (!job || job.info.direction !== 'receive' || !active(job)) return
    const { info, destination } = job
    // The old channel can still flush buffered messages after a transitory
    // disconnect. The sender will retransmit from the verified position.
    if (info.status === 'reconnecting') return
    const length = data.byteLength - header
    if (
      !destination ||
      (job.consent && !info.assist?.seed) ||
      (info.status !== 'transferring' && info.status !== 'paused') ||
      (job.pauseAt !== undefined && job.cursor + length - job.pauseAt > receiveWindow) ||
      job.finishing ||
      !length ||
      length > Math.min(chunkSize - (job.cursor % chunkSize), info.size - job.cursor) ||
      (length < 1024 && job.cursor + length !== info.size && (job.cursor + length) % chunkSize !== 0) ||
      new DataView(data).getBigUint64(22) !== BigInt(job.cursor) ||
      job.cursor - info.bytes + length > receiveWindow
    )
      return this.fail(job, t(invalid))
    // WebRTC message callbacks do not wait for writes. Bound the queue even
    // for a peer that ignores progress acknowledgements, and serialize disk IO.
    job.cursor += length
    job.writes = job.writes
      .then(async () => {
        if (!active(job)) return
        const part = new Uint8Array(data, header)
        const [, hash] = await Promise.all([destination.write(part), nextHash(job, part)])
        if (!active(job)) return
        job.hash = hash
        info.bytes += length
        if (info.status !== 'transferring') return
        this.progress(job, info.bytes === info.size)
        if (info.bytes % ackSize === 0 && !this.control(job, 'progress', { bytes: info.bytes }))
          this.fail(job, t(disconnected))
      })
      .catch(() => this.fail(job, t(storageError)))
  }

  private async verify(job: Job, expected: string) {
    if (!active(job)) return
    if (job.info.bytes !== job.info.size || checksum(job.hash) !== expected) return this.fail(job, t(invalid))
    const blob = await job.destination!.commit()
    if (!active(job)) return
    job.info.blob = blob
    this.control(job, 'ack')
    this.finish(job, 'complete')
  }
}
