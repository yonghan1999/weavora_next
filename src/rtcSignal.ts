import { t } from './i18n'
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
    throw Error(t('服务地址格式无效，请填写 ws:// 或 wss:// 开头的 IP 或域名地址'))
  }
}

interface Events {
  ready(link: boolean): void
  peer(id: string): void
  message(id: string, packet: string): void
  drop(id: string): void
  error(text: string, rejected?: boolean): void
}

// No chat, voice, roster, profile or game payload enters this transport.
export class Signal {
  private socket?: WebSocket
  private timer?: number
  private stopped = false
  private owner?: string
  private attempts = 0
  private box: ReturnType<typeof mailbox>
  constructor(
    readonly url: string,
    readonly code: string,
    private host: boolean,
    private events: Events,
  ) {
    this.box = mailbox(code)
    void this.connect()
  }
  private retry(message: string, rejected = false) {
    if (this.stopped) return
    clearTimeout(this.timer)
    this.socket?.close()
    this.socket = undefined
    this.timer = window.setTimeout(() => void this.connect(), Math.min(++this.attempts, 10) * 1000)
    this.events.error(message, rejected)
  }
  private async connect() {
    let box: Awaited<ReturnType<typeof mailbox>>
    let ws: WebSocket
    try {
      box = await this.box
      if (this.stopped) return
      ws = this.socket = new WebSocket(this.url)
    } catch {
      this.retry(t('连不上邀请服务，请检查服务地址和安全设置'))
      return
    }
    this.timer = window.setTimeout(() => this.retry(t('连接邀请服务超时')), 10000)
    ws.onopen = () => {
      if (ws !== this.socket) return
      ws.send(JSON.stringify({ type: this.host ? 'create' : 'join', room: box.room, owner: this.owner }))
    }
    ws.onclose = () => {
      if (ws === this.socket) this.retry(t('邀请服务已断开'))
    }
    ws.onmessage = async ({ data }) => {
      if (ws !== this.socket || typeof data !== 'string' || data.length > 131072) return
      try {
        const { type, id, room, owner, link, message, data: payload } = JSON.parse(data)
        if (type === 'error') {
          const error =
            message === '房间已满，请稍后再试'
              ? t('邀请服务正忙，请稍后再试')
              : t('找不到房间，邀请可能已失效或房主离线')
          this.retry(this.host ? t('邀请服务暂不可用') : error, !this.host)
        } else if (type === (this.host ? 'created' : 'joined') && room === box.room) {
          if (this.host && typeof owner === 'string') this.owner = owner
          clearTimeout(this.timer)
          this.attempts = 0
          this.events.ready(link === true)
        } else if (typeof id === 'string' && id.length <= 64) {
          if (type === 'peer' && this.host) this.events.peer(id)
          if (type === 'left' && this.host) this.events.drop(id)
          if (type === 'signal') {
            const packet = await box.open(payload)
            if (ws === this.socket) this.events.message(id, packet)
          }
        }
      } catch {
        /* Discard malformed or unauthenticated signaling. */
      }
    }
  }
  async send(id: string, packet: string) {
    const ws = this.socket
    const data = await (await this.box).seal(packet)
    if (ws && ws === this.socket && ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: 'signal', id, data }))
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.socket?.close()
    this.socket = undefined
  }
}
