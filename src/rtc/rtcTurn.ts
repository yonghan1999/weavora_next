import type { Network } from '../contract'
import type { Signal } from './rtcSignal'
import { internetEndpoint } from '../network/stun'

export type RelayMiss = 'endpoint' | 'credentials' | 'filtered'

// Only an explicitly configured TLS service may direct a temporary room
// to a different host. A plain WS session (even a configured one) or an
// invitation from another center is pinned to the public signaling host.
// Credentials come from the live socket, never a peer's SDP or invite.
export function guestRelayServers(
  signal: Pick<Signal, 'url' | 'canTurn' | 'turn'>,
  id: string,
  configured: ReadonlySet<string>,
  missed?: (reason: RelayMiss) => void,
): Promise<RTCIceServer[]> {
  if (!signal.canTurn) return Promise.resolve([])
  return temporaryRelayServers(signal.url, configured, () => signal.turn(id), missed)
}

// Both entry and member-to-member TURN must honor the same local trust
// settings. A host approval never supplies a relay URL or credentials.
export function temporaryRelayServers(
  url: string,
  configured: ReadonlySet<string>,
  load: () => Promise<RTCIceServer[]>,
  missed?: (reason: RelayMiss) => void,
  observe?: Parameters<typeof relayServers>[2],
): Promise<RTCIceServer[]> {
  if (!internetEndpoint(url)) {
    missed?.('endpoint')
    return Promise.resolve([])
  }
  const trusted = url.startsWith('wss://') && configured.has(url)
  let received = false
  return relayServers(
    async () => {
      const servers = await load()
      received = servers.length > 0
      return servers
    },
    trusted ? undefined : new URL(url).hostname,
    observe,
  ).then((ice) => {
    if (!ice.length) missed?.(received ? 'filtered' : 'credentials')
    return ice
  })
}

export async function relayServers(
  load: Network['turn'],
  pinnedHost?: string,
  observe?: (reason: 'turn.timeout' | 'turn.failed' | 'turn.filtered') => void,
): Promise<RTCIceServer[]> {
  if (!load) return []
  let timer: number | undefined
  try {
    const servers = await Promise.race([
      load(),
      new Promise<[]>((resolve) => {
        timer = window.setTimeout(() => {
          observe?.('turn.timeout')
          resolve([])
        }, 3500)
      }),
    ])
    if (!Array.isArray(servers)) return []
    const ice: RTCIceServer[] = []
    let remaining = 8
    for (const { urls, username, credential } of servers.slice(0, 8)) {
      if (
        typeof username !== 'string' ||
        !username ||
        username.length > 512 ||
        typeof credential !== 'string' ||
        !credential ||
        credential.length > 512
      )
        continue
      const safe = (Array.isArray(urls) ? urls : [urls]).slice(0, remaining).filter((url) => {
        if (typeof url !== 'string' || url.length > 320) return false
        const match = /^turns?:([\w.-]+|\[[\da-f:]+\])(?::(\d{1,5}))?(?:\?transport=(?:tcp|udp))?$/i.exec(url)
        if (!match || (pinnedHost && match[1].toLowerCase() !== pinnedHost)) return false
        return !match[2] || (Number(match[2]) > 0 && Number(match[2]) <= 65535)
      })
      if (safe.length) ice.push({ urls: safe, username, credential })
      remaining -= safe.length
      if (!remaining) break
    }
    if (!ice.length && servers.length) observe?.('turn.filtered')
    return ice
  } catch {
    observe?.('turn.failed')
    // Expiry, no TURN service and offline mode all leave direct ICE available.
    return []
  } finally {
    clearTimeout(timer)
  }
}
