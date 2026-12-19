import { t } from './i18n'
import desktop from './locales/desktop'
import type { RoomEngine } from './contract'
import { war3Announcement, war3Query } from './war3'

const key = location.hash.match(/^#native=([a-f0-9]{64})$/)?.[1]
if (key) history.replaceState(null, '', '/')
export const native = Boolean(key)
// Windows can use a different language than the current UI. Match only
// known local diagnostics, never a returned room name, address or invite.
const localErrors = new Map<string, string>()
for (const [zh, en] of Object.entries(desktop)) {
  localErrors.set(zh, zh)
  localErrors.set(en, zh)
}
function localError(message: string, fallback: string) {
  // Go joins several settings errors with newlines. Wrapped driver errors
  // append OS-specific text, which may include local paths or addresses.
  const lines = message.trim().split(/\r?\n/)
  const keys = lines.map((line) => localErrors.get(line.split('：', 1)[0]))
  const known = keys.filter((key): key is string => !!key)
  return known.length ? known.map((key) => t(key)).join('\n') : t(fallback)
}

export async function post<T = void>(path: string, data?: unknown, signal?: AbortSignal): Promise<T> {
  if (!native) throw Error(t('请使用 Windows 客户端'))
  let res: Response
  try {
    res = await fetch('/' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(data ?? {}),
      signal,
    })
    if (res.ok && res.status !== 204) return await res.json()
  } catch (e) {
    if (signal?.aborted) throw e
    throw Error(t('本机操作失败'))
  }
  if (!res.ok) throw Error(localError(await res.text().catch(() => ''), '本机操作失败'))
  return undefined as T
}
// The native helper is a local ICE discovery endpoint. Its listening port
// must never be copied into the invitation or stored as a public STUN node.
export async function localIPv6(signal: AbortSignal) {
  return (await post<{ url: string } | undefined>('network/ipv6', {}, signal))?.url
}
export type LAN = {
  local: string
  addresses: string[]
  rooms: { address: string; invite: string; name: string }[]
  warning: string
}
export const emptyLAN: LAN = { local: '', addresses: [], rooms: [], warning: '' }
export type SearchResult = 'found' | 'finished' | 'timeout' | 'stopped'

export class GameLink {
  private ws: WebSocket
  private search?: { observe: (from: string, data: Uint8Array) => void; stop: () => void }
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
      if (packet.length === 10 && packet[0] === 0x57) {
        const member = room.state.members.find(
          (m) => m.id !== room.state.me && m.ip.endsWith('.' + packet[1]),
        )
        if (member) {
          const view = new DataView(packet.buffer)
          room.bridgeCount(member.id, 'injectOK', view.getUint32(2))
          room.bridgeCount(member.id, 'injectRejected', view.getUint32(6))
        }
        return
      }
      if (packet.length < 20 || packet.length > 1500) return
      const dst = packet.slice(16, 20)
      const flood = dst[3] === 255 || (dst[0] >= 224 && dst[0] <= 239)
      for (const m of room.state.members) {
        if (
          m.game &&
          m.status === 'connected' &&
          m.id !== room.state.me &&
          (flood || m.ip === dst.join('.'))
        ) {
          room.bridgeCount(m.id, 'bridgeRead')
          room.game(m.id, packet)
        }
      }
    }
    ws.onclose = () => {
      this.search?.stop()
      ready(false, localError(reason, '游戏联机已断开，请重试'))
    }
  }
  findWar3(id: string, report: (result: SearchResult) => void) {
    this.search?.stop()
    const { me, members } = this.room.state
    const local = members.find((m) => m.id === me)?.ip
    const peer = members.find((m) => m.id === id)?.ip
    const query = local && peer && war3Query(local, peer)
    if (!local || !peer || !query || me === id) {
      report('stopped')
      return
    }
    const deadline = performance.now() + 60_000
    let found = false
    const stop = () => {
      window.clearInterval(timer)
      if (this.search?.stop === stop) this.search = undefined
    }
    const tick = () => {
      const s = this.room.state
      const enabled = (player: string, ip: string) =>
        s.members.some((m) => m.id === player && m.ip === ip && m.game && m.status === 'connected')
      if (
        this.ws.readyState !== 1 ||
        s.phase !== 'connected' ||
        s.me !== me ||
        !enabled(me, local) ||
        !enabled(id, peer)
      ) {
        stop()
        report('stopped')
      } else if (performance.now() >= deadline) {
        stop()
        report(found ? 'finished' : 'timeout')
      } else this.room.game(id, query)
    }
    const timer = window.setInterval(tick, 3000)
    this.search = {
      stop,
      observe: (from, data) => {
        if (!found && from === id && war3Announcement(data, query)) {
          found = true
          report('found')
        }
      },
    }
    tick()
    return stop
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
      return this.room.bridgeCount(id, 'bridgeRejected')
    const message = new Uint8Array(data.length + 4)
    message.set(peer.ip.split('.').map(Number))
    message.set(data, 4)
    try {
      this.ws.send(message)
      this.room.bridgeCount(id, 'bridgeSent')
    } catch {
      return this.room.bridgeCount(id, 'bridgeRejected')
    }
    this.search?.observe(id, data)
  }
  close() {
    this.search?.stop()
    this.ws.onclose = null
    this.ws.onmessage = null
    this.ws.close()
  }
}
