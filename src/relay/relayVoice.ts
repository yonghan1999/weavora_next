import { notifyVoice } from '../media/voiceHealth'
import { t } from '../i18n'

// Relay the same processed mono track used for direct WebRTC. Each encrypted
// payload carries a big-endian sequence number and one 20 ms raw Opus packet.
const codec = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }
const frameUs = 20_000
const frameSeconds = frameUs / 1e6
const frameSamples = codec.sampleRate * frameSeconds
const header = 4
const maxBytes = 1100
// 140 B Opus + 4 B sequence + 20 B AEAD + 23 B routing, at 50 packets/s
// in each direction, is 18,700 B/s against the relay's 20 KiB/s pair budget.
const bitrate = 56_000
const playoutLead = 0.05
const fade = 0.002
// RFC 6716 §3.2.1: one mono, 20 ms fullband frame with zero payload.
// Ask the decoder for loss concealment without replaying any audio packet.
const lostFrame = Uint8Array.of(0xf8)

// Chromium and WebView2 expose audio track processing on the main thread.
type TrackProcessor = new (init: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<AudioData>
}

export class RelayVoice {
  private sequence = 0
  private reader?: ReadableStreamDefaultReader<AudioData>
  private context?: AudioContext
  private receivers = new Set<() => void>()
  private closed = false
  private warned = false
  private ceiling = bitrate
  setLimit(bps: number) {
    this.ceiling = Math.min(bitrate, Math.max(16_000, bps))
  }

  constructor(
    private track: MediaStreamTrack,
    private send: (data: Uint8Array) => void,
    private report: (msg: string) => void,
    private encoderFailed?: () => void,
  ) {}

  private unavailable() {
    if (this.warned || this.closed) return
    this.warned = true
    this.report(t('语音暂时不可用，请更新织界和系统组件。聊天和游戏仍可使用。'))
  }

  private get live() {
    return this.track.enabled && !this.track.muted && this.track.readyState === 'live'
  }

  start() {
    if (this.closed || this.reader) return
    try {
      const Processor = (window as Window & { MediaStreamTrackProcessor?: TrackProcessor })
        .MediaStreamTrackProcessor
      if (!Processor || typeof AudioEncoder === 'undefined') throw Error()
      const processor = new Processor({ track: this.track, maxBufferSize: 2 })
      this.reader = processor.readable.getReader()
      void this.encode(this.reader)
    } catch {
      this.encoderFailed?.()
      this.unavailable()
    }
  }

  private async encode(reader: ReadableStreamDefaultReader<AudioData>) {
    let encoder: AudioEncoder | undefined
    let rate = 0
    const fail = () => {
      if (reader !== this.reader) return
      this.stop()
      this.encoderFailed?.()
      this.unavailable()
    }
    try {
      while (this.reader === reader) {
        const { value, done } = await reader.read()
        if (done) break
        try {
          if (this.reader !== reader) break
          // Don't carry even a partial Opus frame across a mute, private mic
          // check, or push-to-talk release. Never clone or enable Voice.track.
          if (!this.live) {
            encoder?.close()
            encoder = undefined
            continue
          }
          if (encoder && rate !== this.ceiling) {
            encoder.close()
            encoder = undefined
          }
          if (!encoder) {
            rate = this.ceiling
            // A new talkspurt must not be mistaken for an isolated packet
            // loss, even after a brief mute or a quick PTT release.
            if (this.sequence) this.sequence += 2
            encoder = new AudioEncoder({
              error: fail,
              output: (chunk) => {
                if (reader !== this.reader || !this.live || chunk.byteLength + header > maxBytes) return
                const packet = new Uint8Array(header + chunk.byteLength)
                new DataView(packet.buffer).setUint32(0, this.sequence++)
                chunk.copyTo(packet.subarray(header))
                this.send(packet)
              },
            })
            encoder.configure({
              ...codec,
              bitrate: rate,
              bitrateMode: 'constant',
              opus: { frameDuration: frameUs },
            })
          }
          if (encoder.encodeQueueSize < 4) encoder.encode(value)
        } finally {
          value.close()
        }
      }
    } catch {
      fail()
    } finally {
      if (encoder && encoder.state !== 'closed') encoder.close()
      if (this.reader === reader) this.reader = undefined
      reader.releaseLock()
    }
  }

  stop() {
    const reader = this.reader
    this.reader = undefined
    void reader?.cancel().catch(() => {})
  }

  receiver() {
    if (this.closed) throw new DOMException(t('房间已关闭'), 'InvalidStateError')
    const ctx = (this.context ??= new AudioContext({
      latencyHint: 'interactive',
      sampleRate: codec.sampleRate,
    }))
    if (ctx.state === 'suspended') void ctx.resume().catch(() => failed())
    const output = ctx.createMediaStreamDestination()
    output.channelCount = 1
    const track = output.stream.getAudioTracks()[0]
    const envelope = ctx.createGain()
    envelope.connect(output)
    const gain = envelope.gain
    const queue = new Map<number, { data: Uint8Array; arrived: number }>()
    let timer: number | undefined
    let decoder: AudioDecoder | undefined
    let last = -1
    // Chromium may return continuous, rounded timestamps across missing
    // packets. Keep the wire sequence for each submitted 20 ms output.
    const decoding: { seq: number; arrived: number; concealed: boolean }[] = []
    let played = -1
    let nextAt = 0
    let closed = false

    const play = (audio: AudioData) => {
      try {
        const now = ctx.currentTime
        const frame = decoding.shift()
        if (closed || !frame || audio.numberOfFrames !== frameSamples || nextAt > now + 0.12) return
        const { seq, arrived, concealed } = frame
        // Browser timers and decoder callbacks can stall while minimized.
        // Never drain stale speech on resume or synthesize after a stop.
        if (performance.now() - arrived > 120) return
        const contiguous = seq === played + 1 && nextAt > now + fade
        if (concealed && !contiguous) return
        const buffer = ctx.createBuffer(1, audio.numberOfFrames, codec.sampleRate)
        audio.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.connect(envelope)
        if (contiguous) {
          // Cancel the provisional fade before it starts. Consecutive Opus
          // frames retain their original, sample-continuous waveform.
          gain.cancelScheduledValues(nextAt - fade)
        } else {
          // A longer burst loss, pause or stalled decoder starts a new run.
          nextAt = Math.max(now + playoutLead, nextAt)
          gain.setValueAtTime(0, nextAt)
          gain.linearRampToValueAtTime(1, nextAt + fade)
        }
        source.start(nextAt)
        nextAt += frameSeconds
        // Avoid an abrupt edge if the sender stops without another packet.
        gain.setValueAtTime(1, nextAt - fade)
        gain.linearRampToValueAtTime(0, nextAt)
        played = seq
        if (!concealed && ctx.state === 'running') notifyVoice(track, 'progress')
      } finally {
        audio.close()
      }
    }

    const failed = () => {
      if (closed) return
      this.unavailable()
      notifyVoice(track, 'failed')
    }
    try {
      decoder = new AudioDecoder({ output: play, error: failed })
      decoder.configure(codec)
    } catch {
      queueMicrotask(failed)
    }

    // Let the audio clock absorb arrival jitter. Decode consecutive packets
    // immediately. Only wait for reordering when a sequence is missing.
    const flush = (deadline = false) => {
      try {
        const order = [...queue.keys()].sort((a, b) => a - b)
        for (const seq of order) {
          if (!deadline && seq !== last + 1 && order.length <= 2) break
          const { data, arrived } = queue.get(seq)!
          queue.delete(seq)
          const isolated = last >= 0 && seq === last + 2
          last = seq
          if (decoder?.state !== 'configured' || decoding.length >= 6) continue
          // Only bridge a single hole with authenticated audio on both sides,
          // while the missing slot is still ahead of the speaker clock.
          if (isolated && nextAt > ctx.currentTime + fade && decoding.length < 5) {
            decoding.push({ seq: seq - 1, arrived, concealed: true })
            decoder.decode(
              new EncodedAudioChunk({ type: 'key', timestamp: (seq - 1) * frameUs, data: lostFrame }),
            )
          }
          decoding.push({ seq, arrived, concealed: false })
          decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: seq * frameUs, data }))
        }
        if (!queue.size) {
          clearTimeout(timer)
          timer = undefined
        } else if (timer === undefined) {
          // Newer arrivals never extend the oldest packet's deadline.
          timer = window.setTimeout(() => flush(true), frameUs / 1000)
        }
      } catch {
        queue.clear()
        failed()
      }
    }

    const push = (data: Uint8Array) => {
      if (closed || decoder?.state !== 'configured' || data.length <= header || data.length > maxBytes) return
      const seq = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0)
      if (seq <= last || queue.has(seq)) return
      queue.set(seq, { data: data.subarray(header), arrived: performance.now() })
      flush()
    }

    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      queue.clear()
      if (decoder && decoder.state !== 'closed') decoder.close()
      envelope.disconnect()
      track.stop()
      this.receivers.delete(close)
      if (!this.receivers.size) {
        void ctx.close()
        this.context = undefined
      }
    }
    this.receivers.add(close)
    return { track, push, close }
  }

  close() {
    this.closed = true
    this.stop()
    for (const close of this.receivers) close()
  }
}
