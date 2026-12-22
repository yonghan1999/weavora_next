import { signRelayKey, verifyRelayKey } from '../rtc/rtcIdentity'

type Kind = 'control' | 'game' | 'voice'
const encoder = new TextEncoder()
const curve = { name: 'ECDH', namedCurve: 'P-256' }
const maxPlaintext = 65536
const overhead = 4 + 16 // uint32 sequence and AES-GCM tag

class Channel {
  private sent = 0
  private highest = 0
  private readonly received: Uint32Array

  constructor(
    private readonly id: number,
    window: number,
  ) {
    this.received = new Uint32Array(window)
  }

  // Each direction has a separate key. Within a direction, split the nonce
  // space by channel and reserve a sequence before yielding to Web Crypto.
  next() {
    if (this.sent >= 0xffffffff) throw Error()
    return ++this.sent
  }

  params(seq: number) {
    const iv = new Uint8Array(12)
    iv[0] = this.id
    new DataView(iv.buffer).setUint32(8, seq)
    return { name: 'AES-GCM', iv }
  }

  // Check and commit together *after* authentication. A forged high counter
  // cannot evict real frames, and racing duplicates cannot both be delivered.
  receive(seq: number) {
    const index = seq % this.received.length
    if (this.highest - seq >= this.received.length || this.received[index] === seq) throw Error()
    this.highest = Math.max(this.highest, seq)
    this.received[index] = seq
  }
}

// One attempt per instance. An answer authenticates the entire signed offer.
// A responder must still wait for an encrypted confirmation before switching
// routes, since an unexpired offer can be replayed into a fresh instance.
export class RelayCrypto {
  private readonly scope: string
  private started = false
  private pending?: { offer: string; privateKey: CryptoKey }
  private keys?: { send: CryptoKey; receive: CryptoKey }
  private readonly channels = {
    control: new Channel(1, 1),
    game: new Channel(2, 256),
    voice: new Channel(3, 256),
  }

  constructor(
    room: string,
    private readonly me: string,
    private readonly peer: string,
    private readonly peerKey: string,
  ) {
    if (me === peer) throw Error()
    this.scope = JSON.stringify([room, ...[me, peer].sort()])
  }

  async offer() {
    if (this.started || this.me > this.peer) throw Error()
    this.started = true
    const pair = await crypto.subtle.generateKey(curve, false, ['deriveBits'])
    const offer = await signRelayKey(this.scope, this.peerKey, pair.publicKey)
    this.pending = { offer, privateKey: pair.privateKey }
    return offer
  }

  async answer(offer: string) {
    if (this.started || this.me < this.peer) throw Error()
    this.started = true
    const remote = await verifyRelayKey(this.scope, this.peerKey, offer)
    const pair = await crypto.subtle.generateKey(curve, false, ['deriveBits'])
    const answer = await signRelayKey(this.scope + offer, this.peerKey, pair.publicKey)
    await this.derive(pair.privateKey, remote, offer, answer)
    return answer
  }

  async accept(answer: string) {
    const pending = this.pending
    if (!pending) throw Error()
    const remote = await verifyRelayKey(this.scope + pending.offer, this.peerKey, answer)
    if (pending !== this.pending) throw Error()
    this.pending = undefined
    await this.derive(pending.privateKey, remote, pending.offer, answer)
  }

  private async derive(privateKey: CryptoKey, remote: CryptoKey, offer: string, answer: string) {
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: remote }, privateKey, 256)
    const source = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
    const salt = encoder.encode(JSON.stringify(['weavora/relay/1', this.scope, offer, answer]))
    const derive = (sender: string, usage: KeyUsage) =>
      crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(sender) },
        source,
        { name: 'AES-GCM', length: 256 },
        false,
        [usage],
      )
    const send = await derive(this.me, 'encrypt')
    const receive = await derive(this.peer, 'decrypt')
    this.keys = { send, receive }
  }

  async seal(kind: Kind, data: Uint8Array) {
    if (!this.keys || data.length > maxPlaintext) throw Error()
    const channel = this.channels[kind]
    const seq = channel.next()
    const body = await crypto.subtle.encrypt(channel.params(seq), this.keys.send, new Uint8Array(data))
    const frame = new Uint8Array(data.length + overhead)
    new DataView(frame.buffer).setUint32(0, seq)
    frame.set(new Uint8Array(body), 4)
    return frame
  }

  async open(kind: Kind, data: Uint8Array) {
    if (!this.keys || data.length < overhead || data.length > maxPlaintext + overhead) throw Error()
    const channel = this.channels[kind]
    const seq = new DataView(data.buffer, data.byteOffset, data.length).getUint32(0)
    if (!seq) throw Error()
    const plain = await crypto.subtle.decrypt(channel.params(seq), this.keys.receive, data.slice(4))
    channel.receive(seq)
    return new Uint8Array(plain)
  }
}
