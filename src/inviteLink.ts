import { shortIpCenter } from './directory'
import { inviteCode, needsInviteCode, partyTag, readInviteCode } from './inviteCode'
import { t } from './i18n'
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
  if (!match || needsInviteCode(server)) return
  const link = 'https://' + match[1] + '/#' + code
  if (parseJoinLink(link)) return link
}

// Carry the host's chosen node even when the guest would pick another one.
export function signalInvite(server: string, code: string) {
  const full = server + '#' + code
  return needsInviteCode(server) ? inviteCode(partyTag, full) : full
}

// The join dialog and the room engine use the same checks. Never infer
// plaintext from an HTTPS link or from an arbitrary path.
export function parseSignalInvite(input: string, allowLocal = false) {
  const text = input.trim()
  if (!text.startsWith(partyTag)) return parseSignalText(text, allowLocal)
  if (allowLocal) return t('请先在大厅切回在线联机，再打开邀请链接')
  const decoded = readInviteCode(partyTag, text)
  if (decoded) {
    const target = parseSignalText(decoded, false)
    if (typeof target !== 'string' && signalInvite(target.url, target.code) === text) return target
  }
  return t('邀请地址无效，请房主重新发送')
}

function parseSignalText(text: string, allowLocal: boolean) {
  if (/^https?:/i.test(text)) {
    if (allowLocal) return t('请先在大厅切回在线联机，再打开邀请链接')
    return parseJoinLink(text) ?? t('链接无效，请粘贴房主发来的完整邀请链接')
  }
  const short = /^([^/#]+)#([\w-]{22})$/.exec(text)
  if (short && !allowLocal) {
    const url = shortIpCenter(short[1])
    if (url) return { url, code: short[2], host: short[1] }
  }
  const match = /^(wss?:\/\/[^#]+)#([\w-]{22})$/i.exec(text)
  if (!match)
    return allowLocal ? t('请粘贴同一网络下的邀请或手动邀请') : t('请输入九位房间号或粘贴房主发来的完整邀请')
  let url: string
  try {
    url = endpoint(match[1])
  } catch {
    return t('邀请地址无效，请房主重新发送')
  }
  const scope = endpointScope(url)
  if (!scope) return t('邀请地址无效，请房主重新发送')
  if (allowLocal && (scope === 'public' || scope === 'domain'))
    return t('请先在大厅切回在线联机，再使用这份邀请')
  if (!allowLocal) {
    if (scope === 'local') return t('这份邀请只能在房主的电脑上使用，请让房主改发手动邀请。')
    if (scope === 'private') return t('这份邀请只能在同一网络下使用。请房主切回在线联机，重新发送邀请。')
  }
  return { url, code: match[2], host: new URL(url).host }
}
