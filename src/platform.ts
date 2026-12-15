import type { RoomEngine } from './contract'

const key = location.hash.match(/^#native=([a-f0-9]{64})$/)?.[1]
if (key) history.replaceState(null, '', '/')
export const native = Boolean(key)
export async function post<T = void>(path: string, data?: unknown, signal?: AbortSignal): Promise<T> {
  if (!native) throw Error('请使用 Windows 客户端')
  const res = await fetch('/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(data ?? {}),
    signal,
  })
  if (!res.ok) throw Error((await res.text()).trim() || '本机操作失败')
  if (res.status !== 204) return res.json()
  return undefined as T
}
export type LAN = {
  local: string
  addresses: string[]
  rooms: { address: string; invite: string; name: string }[]
  warning: string
}
export const emptyLAN: LAN = { local: '', addresses: [], rooms: [], warning: '' }

export class GameLink {
  private ws: WebSocket
  constructor(
    private room: RoomEngine,
    ip: string,
    ready: (ok: boolean, error?: string) => void,
  ) {
    const ws = (this.ws = new WebSocket(
      'ws://' + location.host + '/game?ip=' + encodeURIComponent(ip),
      'wv-' + key,
    ))
    ws.binaryType = 'arraybuffer'
    let reason = ''
    ws.onmessage = ({ data }) => {
      if (typeof data === 'string') {
        if (data === 'ready') ready(true)
        else reason = data
        return
      }
      const packet = new Uint8Array(data)
      if (packet.length < 20 || packet.length > 1500) return
      const dst = packet.slice(16, 20)
      const flood = dst[3] === 255 || (dst[0] >= 224 && dst[0] <= 239)
      for (const m of room.state.members) {
        if (m.game && m.status === 'connected' && m.id !== room.state.me && (flood || m.ip === dst.join('.')))
          room.game(m.id, packet)
      }
    }
    ws.onclose = () => ready(false, reason || '游戏联机已断开，请重试')
  }
  receive(id: string, data: Uint8Array) {
    const peer = this.room.state.members.find((m) => m.id === id)
    if (
      !peer?.game ||
      peer.status !== 'connected' ||
      data.length < 20 ||
      data.length > 1500 ||
      this.ws.readyState !== 1 ||
      this.ws.bufferedAmount > 262144
    )
      return
    const message = new Uint8Array(data.length + 4)
    message.set(peer.ip.split('.').map(Number))
    message.set(data, 4)
    this.ws.send(message)
  }
  close() {
    this.ws.onclose = null
    this.ws.onmessage = null
    this.ws.close()
  }
}
