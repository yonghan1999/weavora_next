import { t } from '../i18n'
// Sign the *compressed* SDP so malformed, unsigned data cannot reach the
// inflater. Non-extractable ECDSA identity persists only in the local profile.
import { deflateSync, inflateSync } from 'fflate'
import { candidateSummary, hasPublicCandidate } from '../network/stun'

const curve = { name: 'ECDSA', namedCurve: 'P-256' }
const signing = { name: 'ECDSA', hash: 'SHA-256' }
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function encode(bytes: Uint8Array) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function decode(text: string) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}

export const nonce = () => encode(crypto.getRandomValues(new Uint8Array(16)))
const hash = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
let identity: Promise<{ pair: CryptoKeyPair; key: string }> | undefined

async function readIdentity() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('weavora-identity', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('keys')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    // Check and insert under one read/write lock, including across tabs.
    const fresh = await crypto.subtle.generateKey(curve, false, ['sign', 'verify'])
    const pair = await new Promise<CryptoKeyPair>((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite')
      const store = tx.objectStore('keys')
      const req = store.get('device')
      req.onsuccess = () => {
        if (!req.result) store.add(fresh, 'device')
      }
      tx.oncomplete = () => resolve(req.result || fresh)
      tx.onabort = () => reject(tx.error)
    })
    const key = encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
    return { key, pair }
  } finally {
    db.close()
  }
}
function device() {
  if (!crypto.subtle) throw Error(t('请通过桌面客户端或本机安全页面打开织界'))
  return (identity ??= readIdentity().catch(() => {
    identity = undefined
    throw Error(t('无法保存设备密钥，请允许本地存储后重试'))
  }))
}
export async function deviceKey() {
  return (await device()).key
}
export async function deviceId() {
  return encode((await hash(await deviceKey())).slice(0, 16))
}

// A distinct signing domain from compressed SDP. Bind both device identities,
// including the intended recipient, without trusting a key supplied in the proof.
const relayLifetime = 5 * 60_000
function relayBody(scope: string, from: string, to: string, payload: string) {
  return encoder.encode('weavora/relay/1/' + JSON.stringify([scope, from, to, payload]))
}
export async function signRelayKey(scope: string, recipient: string, publicKey: CryptoKey) {
  const { pair, key } = await device()
  const ephemeral = encode(new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)))
  const payload = `${Date.now() + relayLifetime}.${ephemeral}`
  const body = relayBody(scope, key, recipient, payload)
  const signature = await crypto.subtle.sign(signing, pair.privateKey, body)
  return payload + '.' + encode(new Uint8Array(signature))
}
export async function verifyRelayKey(scope: string, sender: string, proof: string) {
  if (typeof proof !== 'string' || proof.length > 1024 || !/^[\w-]{87}$/.test(sender)) throw Error()
  const match = /^(\d{13})\.([\w-]{87})\.([\w-]{86})$/.exec(proof)
  if (!match) throw Error()
  const [, expires, ephemeral, signature] = match
  const remaining = Number(expires) - Date.now()
  if (remaining <= 0 || remaining > 2 * relayLifetime) throw Error()
  const peer = await crypto.subtle.importKey('raw', decode(sender), curve, false, ['verify'])
  const body = relayBody(scope, sender, await deviceKey(), expires + '.' + ephemeral)
  const sig = decode(signature)
  if (encode(sig) !== signature || !(await crypto.subtle.verify(signing, peer, sig, body))) throw Error()
  return crypto.subtle.importKey('raw', decode(ephemeral), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
}

export interface Description {
  mode: 'manual' | 'signal' | 'mesh'
  local: boolean
  type: 'offer' | 'answer'
  sdp: string
  ipv6: string | null // null explicitly selects the primary transport only
  call: string
  from: string
  to: string
  room: string
  expires: number
  previousMember?: string // same-device temporary guest returning under a fresh session ID
  salt?: string
  // Every automatic WAN message signs its round. Retries bind both calls.
  noDiscovery?: true
  warmPeers?: number
  round?: 1 | 2 | 3
  turn?: true
  // Only a mesh offer can request TURN alongside a live teammate route.
  turnPurpose?: 'sharing' | 'degraded'
  // A background upgrade and its supplements belong to one admitted TURN call.
  probeFor?: string
  icePending?: true
  previous?: string
  confirmBy?: number // shared copy/paste deadline on the guest's request
}
export interface Verified extends Description {
  key: string
}

// Sign supplemental ICE addresses in a separate domain. The original SDP
// commits to the exact transport, including ICE credentials and fingerprint.
// Neither key is taken from the supplement itself.
function iceBody(d: Description, sender: string, recipient: string, payload: string) {
  const mesh = d.mode === 'mesh' && d.round === undefined
  const signal = d.mode === 'signal' && !!d.round
  if ((!mesh && !signal) || d.local || d.turn) throw Error()
  if (d.probeFor && (!mesh || !d.icePending)) throw Error()
  return encoder.encode(
    (d.probeFor ? 'weavora/probe-ice/1/' : mesh ? 'weavora/mesh-ice/1/' : 'weavora/ice/1/') +
      JSON.stringify([
        sender,
        recipient,
        ...(d.probeFor ? [d.probeFor, !!d.icePending] : []),
        d.type,
        d.from,
        d.to,
        d.room,
        d.call,
        d.round,
        d.expires,
        d.sdp,
        payload,
      ]),
  )
}
export async function signIce(d: Description, recipient: string, payload: string) {
  const { pair, key } = await device()
  const body = iceBody(d, key, recipient, payload)
  const signature = new Uint8Array(await crypto.subtle.sign(signing, pair.privateKey, body))
  return 'ice:' + d.call + '.' + encode(signature) + '.' + payload
}
export async function verifyIce(d: Verified, packet: string) {
  if (packet.length > 8192 || d.expires <= Date.now() || !packet.startsWith('ice:' + d.call + '.'))
    throw Error()
  const match = /^ice:[\w-]{22}\.([\w-]{86})\.(.+)$/.exec(packet)
  if (!match) throw Error()
  const [, encoded, payload] = match
  const signature = decode(encoded)
  const peer = await crypto.subtle.importKey('raw', decode(d.key), curve, false, ['verify'])
  const body = iceBody(d, d.key, await deviceKey(), payload)
  if (encode(signature) !== encoded || !(await crypto.subtle.verify(signing, peer, signature, body)))
    throw Error()
  return payload
}

// Experimental concurrent credential preparation. A mailbox secret alone
// must not allow another invite holder to spend a verified endpoint's grant.
type TurnBinding = Pick<Description, 'room' | 'call' | 'from' | 'to' | 'expires'>
function intentBody(binding: TurnBinding, attempt: string, recipient: string) {
  const { room, call, from, to, expires } = binding
  return encoder.encode(
    'weavora/turn-intent/1/' + JSON.stringify([room, call, from, to, expires, attempt, recipient]),
  )
}
export async function turnIntent(binding: TurnBinding, recipient: string) {
  const { pair } = await device()
  const attempt = nonce()
  const sig = await crypto.subtle.sign(signing, pair.privateKey, intentBody(binding, attempt, recipient))
  return 'prepare:' + attempt + '.' + encode(new Uint8Array(sig))
}
export async function verifyTurnIntent(binding: TurnBinding, sender: string, packet: string) {
  const match = /^prepare:([\w-]{22})\.([\w-]{86})$/.exec(packet)
  if (!match || binding.expires <= Date.now()) return false
  const peer = await crypto.subtle.importKey('raw', decode(sender), curve, false, ['verify'])
  const signature = decode(match[2])
  return (
    encode(signature) === match[2] &&
    crypto.subtle.verify(signing, peer, signature, intentBody(binding, match[1], await deviceKey()))
  )
}

// File manifests never share a signing domain with signaling or relay keys.
export async function signFileManifest(body: string) {
  const { pair } = await device()
  const message = encoder.encode('weavora/file-manifest/1/' + body)
  return encode(new Uint8Array(await crypto.subtle.sign(signing, pair.privateKey, message)))
}
export async function verifyFileManifest(sender: string, body: string, signature: string) {
  if (!/^[\w-]{86}$/.test(signature)) return false
  const key = await crypto.subtle.importKey('raw', decode(sender), curve, false, ['verify'])
  const sig = decode(signature)
  return (
    encode(sig) === signature &&
    crypto.subtle.verify(signing, key, sig, encoder.encode('weavora/file-manifest/1/' + body))
  )
}

export async function sign(description: Description) {
  const { pair, key } = await device()
  const body = deflateSync(encoder.encode(JSON.stringify(description)))
  const signature = new Uint8Array(await crypto.subtle.sign(signing, pair.privateKey, new Uint8Array(body)))
  const packed = new Uint8Array(65 + 64 + body.length)
  packed.set(decode(key))
  packed.set(signature, 65)
  packed.set(body, 129)
  return 'WV1.' + encode(packed)
}

function token(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value)
}

function validate(data: Description) {
  const offer = data.type === 'offer'
  const retry = data.round === 2 || data.round === 3
  const initial = data.mode === 'signal' && offer && !retry
  const request = data.mode === 'manual' && offer && data.to !== ''
  if (
    !['manual', 'signal', 'mesh'].includes(data.mode) ||
    typeof data.local !== 'boolean' ||
    (!offer && data.type !== 'answer') ||
    ![data.call, data.from, data.room].every(token) ||
    (data.previousMember !== undefined &&
      (data.mode === 'mesh' ||
        (offer && !request && !retry) ||
        (!offer && retry) ||
        !token(data.previousMember) ||
        data.previousMember === data.from ||
        data.previousMember === data.to)) ||
    (!offer || data.mode === 'mesh' || request || retry ? !token(data.to) : data.to !== '') ||
    (data.mode === 'signal' && !data.local ? data.round !== 1 && !retry : data.round !== undefined) ||
    (data.turn !== undefined &&
      (data.turn !== true ||
        data.local ||
        data.ipv6 !== null ||
        (data.mode !== 'mesh' && data.round !== 3) ||
        typeof data.sdp !== 'string' ||
        !candidateSummary(data.sdp, true).families.length)) ||
    (data.turnPurpose !== undefined &&
      (data.mode !== 'mesh' ||
        !offer ||
        !data.turn ||
        (data.turnPurpose !== 'sharing' && data.turnPurpose !== 'degraded'))) ||
    (retry ? !token(data.previous) || data.previous === data.call : data.previous !== undefined) ||
    (data.probeFor !== undefined &&
      (data.mode !== 'mesh' ||
        data.local ||
        data.turn ||
        !token(data.probeFor) ||
        data.probeFor === data.call)) ||
    (data.icePending !== undefined && (data.icePending !== true || !data.probeFor)) ||
    (data.noDiscovery !== undefined &&
      (data.noDiscovery !== true ||
        data.mode !== 'signal' ||
        data.local ||
        data.turn ||
        (data.round !== 1 && data.round !== 2))) ||
    (data.warmPeers !== undefined &&
      (!initial ||
        data.round !== 1 ||
        !Number.isInteger(data.warmPeers) ||
        data.warmPeers < 1 ||
        data.warmPeers > 10)) ||
    (initial ? !token(data.salt) : data.salt !== undefined) ||
    (request
      ? data.local || !Number.isSafeInteger(data.confirmBy) || data.confirmBy! > data.expires
      : data.confirmBy !== undefined) ||
    !Number.isSafeInteger(data.expires) ||
    typeof data.sdp !== 'string' ||
    (data.icePending && /^a=end-of-candidates\r?$/m.test(data.sdp)) ||
    !data.sdp.includes('a=fingerprint:sha-256 ') ||
    (data.ipv6 !== null &&
      (data.local ||
        typeof data.ipv6 !== 'string' ||
        !data.ipv6.includes('a=fingerprint:sha-256 ') ||
        candidateSummary(data.sdp).families.length !== 2 ||
        !hasPublicCandidate(data.ipv6, false, 'IPv6')))
  )
    throw Error()
}

export async function verify(input: string): Promise<Verified> {
  let data: Description
  let key: string
  try {
    if (input.length > 64000 || !input.startsWith('WV1.')) throw Error()
    const packed = decode(input.slice(4))
    const pub = packed.subarray(0, 65)
    key = encode(pub)
    const publicKey = await crypto.subtle.importKey('raw', pub, curve, false, ['verify'])
    const body = packed.subarray(129)
    if (!(await crypto.subtle.verify(signing, publicKey, packed.subarray(65, 129), body))) throw Error()
    const bytes = inflateSync(body, { out: new Uint8Array(65537) })
    if (bytes.length > 65536) throw Error()
    data = JSON.parse(decoder.decode(bytes))
    validate(data)
  } catch {
    throw Error(t('邀请或应答无效，请完整复制并确认来源'))
  }
  if (data.expires < Date.now() || data.expires > Date.now() + 15 * 60_000)
    throw Error(t('邀请已过期或设备时钟不一致，请重新获取邀请'))
  return { ...data, key }
}

// A shareable capability commits to a device key and a fresh 128-bit salt.
// The rendezvous server sees a separate hashed room index, never this code.
export async function codeFor(salt: string, key?: string) {
  return encode((await hash('weavora/code/1/' + (key ?? (await deviceKey())) + '/' + salt)).slice(0, 16))
}
export async function mailbox(code: string) {
  const raw = await hash('weavora/room/1/' + code)
  const room = encode(raw).replace(/[-_]/g, '').slice(0, 12).toUpperCase()
  const key = await crypto.subtle.importKey('raw', decode(code), 'AES-GCM', false, ['encrypt', 'decrypt'])
  return {
    room,
    async seal(text: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text))
      const bytes = new Uint8Array(12 + ciphertext.byteLength)
      bytes.set(iv)
      bytes.set(new Uint8Array(ciphertext), 12)
      return encode(bytes)
    },
    async open(message: string) {
      if (typeof message !== 'string' || message.length > 100000) throw Error(t('邀请信息过长'))
      const data = decode(message)
      return decoder.decode(
        await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, key, data.subarray(12)),
      )
    },
  }
}
