import { t } from '../i18n'
import { mailbox } from './rtcIdentity'

export function endpoint(input: string) {
  try {
    // URL.search and URL.hash omit empty delimiters that would still
    // appear in href and corrupt the invitation fragment.
    if (!/^wss?:\/\/[^/?#\\\s][^?#\\\s]*$/i.test(input)) throw Error()
    const url = new URL(input)
    if (input.split('/')[2].includes('@') || url.username || url.password || url.port === '0') throw Error()
    if (url.pathname === '/') url.pathname = '/ws'
    return url.href
  } catch {
    throw Error(t('地址有误，请核对完整邀请或登录地址。'))
  }
}

interface Events {
  signalTicket?: (url: string) => Promise<string>
  observe?(
    event:
      | 'signal.connect'
      | 'signal.ready'
      | 'signal.closed'
      | 'signal.rejected'
      | 'signal.retry'
      | 'signal.invalid'
      | 'signal.sent'
      | 'signal.stale'
      | 'turn.timeout',
  ): void
  retryGrace?(): number
  disconnected?(): void
  guestTurn?: boolean
  ready(link: boolean): void
  peer(id: string): void
  message(id: string, packet: string): void
  drop(id: string): void
  error(text: string, rejected?: boolean): void
}

interface TurnRequest {
  result: Promise<RTCIceServer[]>
  finish(servers?: RTCIceServer[]): void
}

function turnReply({ iceServers, expiresAt }: { iceServers?: unknown; expiresAt?: unknown }): RTCIceServer[] {
  return typeof expiresAt === 'number' &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > Date.now() &&
    Array.isArray(iceServers)
    ? iceServers
    : []
}

const meshChallenge = /^[A-Z2-7]{26}$/

// The guest's admission socket is already gone. Only the original center
// sees this short-lived socket and the credentials it returns. The room
// coordinator receives an opaque challenge over the authenticated link.
export async function requestMeshTurn(
  url: string,
  code: string,
  askHost: (challenge: string) => boolean,
  cancellation: AbortSignal,
  timeout: () => void,
  signalTicket?: Events['signalTicket'],
): Promise<RTCIceServer[]> {
  const { room } = await mailbox(code)
  if (cancellation.aborted) return []
  const ticket = await signalTicket?.(url)
  if (cancellation.aborted) return []
  const ws = new WebSocket(url)
  return new Promise((resolve) => {
    let challenge: string | undefined
    const timer = window.setTimeout(() => {
      timeout()
      cancel()
    }, 3000)
    function cancel() {
      finish([])
    }
    function finish(servers: RTCIceServer[]) {
      clearTimeout(timer)
      cancellation.removeEventListener('abort', cancel)
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      ws.close()
      resolve(servers)
    }
    cancellation.addEventListener('abort', cancel)
    ws.onclose = ws.onerror = cancel
    ws.onopen = () => {
      try {
        if (ticket) ws.send(ticket)
        ws.send(JSON.stringify({ type: 'meshTurn', room }))
      } catch {
        cancel()
      }
    }
    ws.onmessage = ({ data }) => {
      try {
        if (typeof data !== 'string' || data.length > 16384) return cancel()
        const reply = JSON.parse(data)
        if (
          !challenge &&
          reply.type === 'meshChallenge' &&
          typeof reply.id === 'string' &&
          meshChallenge.test(reply.id)
        ) {
          challenge = reply.id
          if (!askHost(reply.id)) cancel()
          return
        }
        if (challenge && reply.type === 'turn' && reply.id === challenge) return finish(turnReply(reply))
      } catch {
        // Reject malformed responses and failed delivery to the active host.
      }
      cancel()
    }
  })
}

// No chat, voice, roster, profile or game payload enters this transport.
export class Signal {
  private socket?: WebSocket
  private timer?: number
  private stopped = false
  private owner?: string
  private attempts = 0
  private box: ReturnType<typeof mailbox>
  private turnEnabled = false
  private meshTurnEnabled = false
  private turnPeers = new Map<string, TurnRequest | undefined>()
  constructor(
    readonly url: string,
    readonly code: string,
    private host: boolean,
    private events: Events,
  ) {
    this.box = mailbox(code)
    void this.connect()
  }
  get canTurn() {
    return this.turnEnabled && this.socket?.readyState === WebSocket.OPEN
  }
  get canMeshTurn() {
    return this.canTurn && this.meshTurnEnabled
  }
  approveMesh(id: string) {
    if (!this.host || !this.canMeshTurn || !meshChallenge.test(id)) return
    this.socket?.send(JSON.stringify({ type: 'meshApprove', id }))
  }
  // A guest ID is scoped to one socket and can request at most one allocation
  // credential. Forget it even on timeout so a late reply cannot be reused.
  turn(id: string): Promise<RTCIceServer[]> {
    const ws = this.socket
    if (!ws || !this.canTurn || !this.turnPeers.has(id)) return Promise.resolve([])
    const pending = this.turnPeers.get(id)
    if (pending) return pending.result
    let finish!: TurnRequest['finish']
    const result = new Promise<RTCIceServer[]>((resolve) => {
      const timer = window.setTimeout(() => {
        this.events.observe?.('turn.timeout')
        finish()
      }, 3000)
      finish = (servers = []) => {
        clearTimeout(timer)
        this.turnPeers.delete(id)
        resolve(servers)
      }
    })
    this.turnPeers.set(id, { result, finish })
    try {
      ws.send(JSON.stringify({ type: 'turn', id }))
    } catch {
      finish()
    }
    return result
  }
  private disconnect() {
    if (this.socket) this.events.observe?.('signal.closed')
    this.events.disconnected?.()
    clearTimeout(this.timer)
    this.turnEnabled = false
    this.meshTurnEnabled = false
    for (const pending of this.turnPeers.values()) pending?.finish()
    this.turnPeers.clear()
    const ws = this.socket
    this.socket = undefined
    ws?.close()
  }
  private retry(message: string, rejected = false) {
    if (this.stopped) return
    this.events.observe?.(rejected ? 'signal.rejected' : 'signal.retry')
    this.disconnect()
    const grace = !rejected && this.events.retryGrace?.()
    if (grace) {
      this.timer = window.setTimeout(() => {
        this.events.error(message, rejected)
        if (!this.stopped) void this.connect()
      }, grace)
      return
    }
    this.timer = window.setTimeout(() => void this.connect(), Math.min(++this.attempts, 10) * 1000)
    this.events.error(message, rejected)
  }
  private async connect() {
    let box: Awaited<ReturnType<typeof mailbox>>
    let ws: WebSocket
    let ticket: string | undefined
    try {
      ;[box, ticket] = await Promise.all([this.box, this.events.signalTicket?.(this.url)])
      if (this.stopped) return
      this.events.observe?.('signal.connect')
      ws = this.socket = new WebSocket(this.url)
    } catch {
      this.retry(t('暂时无法连接，请检查网络后重试。'))
      return
    }
    this.timer = window.setTimeout(() => this.retry(t('连接邀请服务超时')), 10000)
    ws.onopen = () => {
      if (ws !== this.socket) return
      if (ticket) ws.send(ticket)
      ws.send(
        JSON.stringify({
          type: this.host ? 'create' : 'join',
          room: box.room,
          owner: this.owner,
          guestTurn: this.events.guestTurn || undefined,
        }),
      )
    }
    ws.onclose = () => {
      if (ws === this.socket) this.retry(t('邀请服务已断开'))
    }
    let attached = false
    ws.onmessage = async ({ data }) => {
      if (ws !== this.socket || typeof data !== 'string' || data.length > 131072) return
      try {
        const frame = JSON.parse(data)
        const { type, id, room, owner, link, message, data: payload } = frame
        const validId = typeof id === 'string' && id.length > 0 && id.length <= 64
        if (type === 'error') {
          const error =
            message === '房间已满，请稍后再试'
              ? t('邀请服务正忙，请稍后再试')
              : t('找不到房间，邀请可能已失效或房主离线')
          this.retry(this.host ? t('邀请服务暂不可用') : error, !this.host)
        } else if (!attached && type === (this.host ? 'created' : 'joined') && room === box.room) {
          attached = true
          this.turnEnabled =
            this.events.guestTurn === true && frame.guestTurn === true && (this.host || validId)
          this.meshTurnEnabled = this.turnEnabled && frame.meshTurn === true
          if (this.turnEnabled && !this.host) this.turnPeers.set(id, undefined)
          if (this.host && typeof owner === 'string') this.owner = owner
          clearTimeout(this.timer)
          this.attempts = 0
          this.events.observe?.('signal.ready')
          this.events.ready(link === true)
        } else if (attached && validId) {
          if (type === 'turn') this.turnPeers.get(id)?.finish(turnReply(frame))
          if (type === 'peer' && this.host) {
            if (this.turnEnabled && this.turnPeers.size < 16 && !this.turnPeers.has(id))
              this.turnPeers.set(id, undefined)
            this.events.peer(id)
          }
          if (type === 'left' && this.host) {
            this.turnPeers.get(id)?.finish()
            this.turnPeers.delete(id)
            this.events.drop(id)
          }
          if (type === 'signal') {
            const packet = await box.open(payload)
            if (ws === this.socket) this.events.message(id, packet)
          }
        }
      } catch {
        if (ws === this.socket) this.events.observe?.('signal.invalid')
      }
    }
  }
  async send(id: string, packet: string) {
    const ws = this.socket
    const data = await (await this.box).seal(packet)
    if (ws && ws === this.socket && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'signal', id, data }))
      this.events.observe?.('signal.sent')
    } else this.events.observe?.('signal.stale')
  }
  stop() {
    this.stopped = true
    this.disconnect()
  }
}
