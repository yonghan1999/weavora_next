import { internetEndpoint } from './stun'

// HTTPS invitations are deliberately narrower than legacy WebSocket invitations.
// Only the same authority's /ws is allowed. A URL path or query must never get
// interpreted as a redirect, server override, or invitation credential.
export function parseJoinLink(input: string) {
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z\d.-]+)(?::(\d{1,5}))?\/?#([\w-]{22})$/i.exec(input.trim())
  if (!match || match[1].length > 253 || (match[2] && Number(match[2]) === 0)) return
  try {
    const { host, hostname } = new URL(input.trim())
    if (
      !hostname.startsWith('[') &&
      hostname.split('.').some((s) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(s))
    )
      return
    const url = 'wss://' + host + '/ws'
    if (internetEndpoint(url)) return { url, code: match[3], host }
  } catch {
    // Invalid address or out-of-range port.
  }
}

export function joinLink(server: string, code: string) {
  const match = /^wss:\/\/([^/?#]+)(?:\/ws|\/)?$/.exec(server)
  if (!match) return
  const link = 'https://' + match[1] + '/#' + code
  if (parseJoinLink(link)) return link
}
