import { t } from '../i18n'
import { permittedNode, publicNode } from '../network/directory'

export type NumberRequest = { id: string; check: string }

const curve = { name: 'ECDH', namedCurve: 'P-256' }
const encoder = new TextEncoder()
const roomPattern = /^[1-9]\d{8}$/
const codePattern = /^[\w-]{22}$/
const unavailable = '暂时用不了房间号，请稍后重试或改用邀请'
const invalid = '无法验证这次申请，请重新输入房间号'
const expired = '房间号已失效或房主离线'
const timeout = '等待房主确认超时，请重新申请'
const approvalMs = 60_000

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function decode(text: unknown, size: number) {
  if (typeof text !== 'string' || text.length !== Math.ceil((size * 4) / 3)) throw Error()
  const bytes = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
  if (bytes.length !== size || encode(bytes) !== text) throw Error()
  return bytes
}

type Identity = { key: string; privateKey: CryptoKey }
type Approval = { key: CryptoKey; check: string }

// A fresh key pair per publication and per join. Both sides bind the exact
// node, room number, request and ordered public keys to the approval.
async function derive(
  own: Identity,
  remote: string,
  host: boolean,
  number: string,
  url: string,
  id: string,
): Promise<Approval> {
  const raw = decode(remote, 65)
  if (raw[0] !== 4 || own.key === remote) throw Error()
  const peer = await crypto.subtle.importKey('raw', raw, curve, false, [])
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, own.privateKey, 256)
  const source = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey', 'deriveBits'])
  const keys = host ? [own.key, remote] : [remote, own.key]
  const salt = encoder.encode(JSON.stringify(['weavora/number/1', url, number, id, ...keys]))
  const params = (purpose: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(purpose) })
  const key = await crypto.subtle.deriveKey(
    params('invite'),
    source,
    { name: 'AES-GCM', length: 256 },
    false,
    [host ? 'encrypt' : 'decrypt'],
  )
  const digest = await crypto.subtle.deriveBits(params('check'), source, 32)
  const check = String(new DataView(digest).getUint32(0) % 1_000_000).padStart(6, '0')
  return { key, check }
}

async function seal(key: CryptoKey, code: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(code))
  return encode(new Uint8Array([...iv, ...new Uint8Array(data)]))
}

async function open(key: CryptoKey, data: unknown) {
  const packed = decode(data, 12 + 22 + 16)
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12) }, key, packed.slice(12))
  const code = new TextDecoder().decode(raw)
  if (!codePattern.test(code)) throw Error()
  return code
}

type Packet = Record<string, unknown>

// The server sends WebSocket Ping frames, answered by the browser. Both the
// initial handshake and the application-level session have finite deadlines.
function connect(
  center: string,
  hello: (key: string) => Packet,
  receive: (msg: Packet, own: Identity) => void,
  failed: (message: string) => void,
  signalTicket?: (url: string) => Promise<string>,
) {
  let socket: WebSocket | undefined
  let stopped = false
  let timer = window.setTimeout(() => fail(unavailable), 10_000)
  function deadline(ms: number, message: string) {
    clearTimeout(timer)
    timer = window.setTimeout(() => fail(message), ms)
  }
  function stop() {
    stopped = true
    clearTimeout(timer)
    socket?.close()
    socket = undefined
  }
  function fail(message: string) {
    if (stopped) return
    stop()
    failed(message)
  }
  function send(packet: Packet) {
    if (socket?.readyState !== WebSocket.OPEN) return fail(unavailable)
    socket.send(JSON.stringify(packet))
  }
  async function start() {
    if (!publicNode(center, '/numbers')) throw Error()
    const pair = await crypto.subtle.generateKey(curve, false, ['deriveBits'])
    const key = encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
    if (stopped) return
    const ticket = await signalTicket?.(center)
    if (stopped) return
    const first = hello(key)
    const ws = (socket = new WebSocket(center))
    ws.onopen = () => {
      if (stopped) return
      if (ticket) ws.send(ticket)
      send(first)
    }
    ws.onclose = ws.onerror = () => fail(unavailable)
    ws.onmessage = ({ data }) => {
      if (stopped) return
      try {
        if (typeof data !== 'string' || data.length > 2048) throw Error()
        const msg: Packet = JSON.parse(data)
        if (msg.type === 'error') {
          switch (msg.reason) {
            case 'busy':
              return fail('申请太频繁，请稍后再试')
            case 'expired':
              return fail(expired)
            case 'timeout':
              return fail(first.type === 'request' ? timeout : unavailable)
            case 'offline':
              return fail('邀请服务暂时无法使用房间号')
            default:
              return fail(invalid)
          }
        }
        receive(msg, { key, privateKey: pair.privateKey })
      } catch {
        fail(invalid)
      }
    }
  }
  void start().catch(() => fail(unavailable))
  return { stop, send, deadline, fail }
}

function requestId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{16,64}$/.test(value)
}

export function publishNumber(
  center: string,
  url: string,
  code: string,
  update: (number: string, requests: NumberRequest[], error?: string) => void,
  signalTicket?: (url: string) => Promise<string>,
) {
  let number = ''
  type Entry = { timer: number; expires: number; approval?: Approval; sending?: boolean }
  const pending = new Map<string, Entry>()
  const seen = new Set<string>()
  function refresh() {
    const requests: NumberRequest[] = []
    for (const [id, entry] of pending) {
      if (entry.approval && !entry.sending) requests.push({ id, check: entry.approval.check })
    }
    update(number, requests)
  }
  function clear() {
    for (const entry of pending.values()) clearTimeout(entry.timer)
    pending.clear()
    seen.clear()
  }
  function remove(id: string) {
    clearTimeout(pending.get(id)?.timer)
    if (pending.delete(id)) refresh()
  }
  function receive({ type, key, id, number: issued }: Packet, own: Identity) {
    if (!number) {
      if (type !== 'published' || typeof issued !== 'string' || !roomPattern.test(issued)) throw Error()
      number = issued
      channel.deadline(6 * 60 * 60_000, expired)
      return refresh()
    }
    if (!requestId(id)) throw Error()
    if (type === 'left') return remove(id)
    if (type !== 'request' || typeof key !== 'string') throw Error()
    // Never replace a displayed request or reuse its id for a later click.
    if (seen.has(id)) return
    // 12 attempts/minute for a six-hour publication is at most 4,320 key/id pairs.
    if (pending.size >= 4 || key.length !== 87 || seen.has(key) || seen.size >= 2 * 4320)
      return channel.send({ type: 'reject', id })
    seen.add(key)
    seen.add(id)
    const entry: Entry = {
      expires: Date.now() + approvalMs,
      timer: window.setTimeout(() => remove(id), approvalMs),
    }
    pending.set(id, entry)
    void derive(own, key, true, number, url, id).then(
      (approval) => {
        if (pending.get(id) !== entry) return
        // Cryptographic checks can finish out of order. Append each newly
        // verified request behind those already displayed to the host.
        pending.delete(id)
        entry.approval = approval
        pending.set(id, entry)
        refresh()
      },
      () => {
        if (pending.get(id) !== entry) return
        remove(id)
        channel.send({ type: 'reject', id })
      },
    )
  }
  const channel = connect(
    center,
    (key) => {
      if (!permittedNode(center, url) || typeof code !== 'string' || !codePattern.test(code)) throw Error()
      return { type: 'publish', url, key }
    },
    receive,
    (error) => {
      clear()
      update('', [], error)
    },
    signalTicket,
  )
  return {
    stop() {
      channel.stop()
      clear()
    },
    reply(id: string, allow: boolean) {
      const entry = pending.get(id)
      if (!entry?.approval || entry.sending) return
      if (allow !== true || entry.expires <= Date.now()) {
        remove(id)
        return channel.send({ type: 'reject', id })
      }
      entry.sending = true
      refresh()
      void seal(entry.approval.key, code).then(
        (data) => {
          if (pending.get(id) !== entry) return
          if (Date.now() < entry.expires) channel.send({ type: 'accept', id, data })
          remove(id)
        },
        () => channel.fail(invalid),
      )
    },
  }
}

export function requestNumber(
  center: string,
  number: string,
  progress: (check: string, url: string) => void,
  signal: AbortSignal,
  signalTicket?: (url: string) => Promise<string>,
): Promise<{ url: string; code: string }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    if (typeof number !== 'string' || !roomPattern.test(number)) throw Error(t('请输入九位房间号'))
    let approval: Promise<Approval> | undefined
    let id = ''
    let url = ''
    let done = false
    function stop() {
      done = true
      signal.removeEventListener('abort', abort)
      channel.stop()
    }
    function abort() {
      stop()
      reject(signal.reason)
    }
    function fail(message: string) {
      stop()
      reject(Error(t(message)))
    }
    function receive(msg: Packet, own: Identity) {
      if (!requestId(msg.id)) throw Error()
      if (!approval) {
        if (msg.type !== 'waiting' || typeof msg.key !== 'string' || !publicNode(msg.url)) throw Error()
        if (signalTicket && msg.url !== new URL('/ws', center).href) return fail(invalid)
        if (!permittedNode(center, msg.url)) return fail('房主的邀请服务未加密，请房主换用加密服务重新建房。')
        id = msg.id
        url = msg.url
        channel.deadline(approvalMs, timeout)
        approval = derive(own, msg.key, false, number, url, id)
        void approval
          .then(({ check }) => {
            if (!done) progress(check, url)
          })
          .catch(() => fail(invalid))
        return
      }
      if (msg.id !== id) throw Error()
      if (msg.type === 'reject') return fail('房主已拒绝申请')
      if (msg.type !== 'accept') throw Error()
      // Accept is the final frame. A server close can arrive before Web Crypto
      // finishes, but the caller must still be able to cancel during decryption.
      channel.stop()
      void approval
        .then(({ key }) => open(key, msg.data))
        .then(
          (code) => {
            stop()
            resolve({ url, code })
          },
          () => fail(invalid),
        )
    }
    const channel = connect(center, (key) => ({ type: 'request', number, key }), receive, fail, signalTicket)
    signal.addEventListener('abort', abort, { once: true })
  })
}
