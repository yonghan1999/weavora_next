import type { Network } from './contract'

// Only the configured account service may supply a TURN endpoint. Never
// install URLs, usernames or passwords carried by an invitation or by a peer.
export async function relayServers(load: Network['turn']): Promise<RTCIceServer[]> {
  if (!load) return []
  let timer: number | undefined
  try {
    const servers = await Promise.race([
      load(),
      new Promise<[]>((resolve) => {
        timer = window.setTimeout(() => resolve([]), 3500)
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
        const match = /^turns?:(?:[\w.-]+|\[[\da-f:]+\])(?::(\d{1,5}))?(?:\?transport=(?:tcp|udp))?$/i.exec(
          url,
        )
        return match && (!match[1] || (Number(match[1]) > 0 && Number(match[1]) <= 65535))
      })
      if (safe.length) ice.push({ urls: safe, username, credential })
      remaining -= safe.length
      if (!remaining) break
    }
    return ice
  } catch {
    // Expiry, no TURN service and offline mode all leave direct ICE available.
    return []
  } finally {
    clearTimeout(timer)
  }
}
