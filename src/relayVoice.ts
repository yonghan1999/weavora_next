// Relay the same processed mono track used for direct WebRTC. Each encrypted
// payload carries a big-endian sequence number and one 20 ms raw Opus packet.
const codec = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }
const frameUs = 20_000
const frameSeconds = frameUs / 1e6
const frameSamples = codec.sampleRate * frameSeconds
const header = 4
const maxBytes = 1100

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

  constructor(
    private track: MediaStreamTrack,
    private send: (data: Uint8Array) => void,
    private report: (msg: string) => void,
  ) {}

  private unavailable() {
    if (this.warned || this.closed) return
    this.warned = true
    this.report('语音中转不可用，请更新 WebView2 或浏览器。聊天和游戏仍可使用。')
  }

  private get live() {
    return this.track.enabled && !this.track.muted && this.track.readyState === 'live'
  }

  start() {
    if (this.closed || this.reader) return
    try {
      const Processor = (window as Window & { MediaStreamTrackProcessor?: TrackProcessor })
        .MediaStreamTrackProcessor
      if (!Processor || typeof AudioEncoder === 'undefined') return this.unavailable()
      const processor = new Processor({ track: this.track, maxBufferSize: 2 })
      this.reader = processor.readable.getReader()
      void this.encode(this.reader)
    } catch {
      this.unavailable()
    }
  }

  private async encode(reader: ReadableStreamDefaultReader<AudioData>) {
    let encoder: AudioEncoder | undefined
    const fail = () => {
      if (reader !== this.reader) return
      this.stop()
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
          if (!encoder) {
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
            encoder.configure({ ...codec, bitrate: 32000, opus: { frameDuration: frameUs } })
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
    if (this.closed) throw new DOMException('房间已关闭', 'InvalidStateError')
    const ctx = (this.context ??= new AudioContext({
      latencyHint: 'interactive',
      sampleRate: codec.sampleRate,
    }))
    if (ctx.state === 'suspended') void ctx.resume().catch(() => this.unavailable())
    const output = ctx.createMediaStreamDestination()
    output.channelCount = 1
    const track = output.stream.getAudioTracks()[0]
    const queue = new Map<number, Uint8Array>()
    let timer: number | undefined
    let decoder: AudioDecoder | undefined
    let last = -1
    let lastTime = -1
    let playAt = 0
    let closed = false

    const play = (audio: AudioData) => {
      try {
        const now = ctx.currentTime
        if (closed || audio.numberOfFrames !== frameSamples || playAt > now + 0.12) return
        const buffer = ctx.createBuffer(1, audio.numberOfFrames, codec.sampleRate)
        audio.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.connect(output)
        // Keep one lost frame's time slot. Resync after silence or a stall.
        playAt += Math.min((audio.timestamp - lastTime) / 1e6, 2 * frameSeconds)
        if (lastTime < 0 || playAt < now) playAt = now + 0.03
        lastTime = audio.timestamp
        source.start(playAt)
      } finally {
        audio.close()
      }
    }

    try {
      decoder = new AudioDecoder({ output: play, error: () => this.unavailable() })
      decoder.configure(codec)
    } catch {
      this.unavailable()
    }

    // Hold at most two packets for reordering. Missing or late packets never
    // block subsequent speech, and the timer releases the tail when muted.
    const flush = (through: number) => {
      for (const seq of [...queue.keys()].sort((a, b) => a - b)) {
        if (seq > through) break
        const data = queue.get(seq)!
        queue.delete(seq)
        last = seq
        if (decoder?.state !== 'configured' || decoder.decodeQueueSize >= 6) continue
        decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: seq * frameUs, data }))
      }
    }

    const push = (data: Uint8Array) => {
      if (closed || decoder?.state !== 'configured' || data.length <= header || data.length > maxBytes) return
      const seq = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0)
      if (seq <= last || queue.has(seq)) return
      queue.set(seq, data.subarray(header))
      flush(Math.max(...queue.keys()) - 2)
      clearTimeout(timer)
      timer = window.setTimeout(() => flush(Infinity), 45)
    }

    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      queue.clear()
      if (decoder && decoder.state !== 'closed') decoder.close()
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
