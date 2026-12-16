import { endpoint } from './rtcSignal'
import { endpointScope, internetEndpoint } from './stun'

// The landing page maps only to the standard WebSocket path.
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

// The join dialog and the room engine use the same checks. A credential
// without its node cannot identify a room in a multi-node directory.
export function parseSignalInvite(input: string, allowLocal = false) {
  const text = input.trim()
  if (/^https?:/i.test(text)) {
    if (allowLocal) return '请先在大厅切回跨网联机，再打开邀请链接'
    return parseJoinLink(text) ?? '请粘贴包含公网服务地址和邀请凭据的完整 HTTPS 链接'
  }
  const match = /^(wss?:\/\/[^#]+)#([\w-]{22})$/i.exec(text)
  if (!match)
    return allowLocal ? '请粘贴完整的局域网邀请或手动邀请' : '请输入九位房间号或粘贴房主发来的完整邀请'
  let url: string
  try {
    url = endpoint(match[1], true)
  } catch {
    return '邀请中的信令地址无效，请房主重新发送'
  }
  const scope = endpointScope(url)
  if (!scope) return '邀请中的信令地址无效，请房主重新发送'
  if (allowLocal && (scope === 'public' || scope === 'domain'))
    return '请先在大厅切回跨网联机，再使用公网邀请'
  if (!allowLocal) {
    if (scope === 'local') return '这是本机回环地址，其他电脑无法使用。请改用手动交换。'
    if (scope === 'private') return '这是内网地址，跨网无法使用。请房主发送手动邀请或公网信令邀请。'
    if (!url.startsWith('wss://')) return '跨网邀请需要加密的 WSS 地址，请房主重新发送邀请'
  }
  return { url, code: match[2], host: new URL(url).host }
}
