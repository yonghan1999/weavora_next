import type { ConnectionIssue } from './contract'
import type { Link } from './rtcLink'

// Only describe the signed candidates of this attempt. No addresses, SDP,
// credentials or device identifiers are needed for troubleshooting.
export function explainFailure(link: Link, hosting: boolean, manual: boolean): ConnectionIssue {
  const host = hosting ? link.localCandidates : link.remoteCandidates
  const guest = hosting ? link.remoteCandidates : link.localCandidates
  const label = (families: string[]) => families.join(' / ') || '无公网候选'
  if (!hosting && link.round && link.round > 1 && !link.answerAccepted)
    return {
      title: '未收到房主的换向应答',
      candidates: '房主　等待应答　·　队友　' + label(guest.families),
      advice: '请确认房主仍在线，双方都能访问信令服务，或请房主改用手动邀请。',
    }
  const candidates = '房主　' + label(host.families) + '　·　队友　' + label(guest.families)
  if (link.channelOpened)
    return {
      title: '直连已建立，未完成入房验证',
      candidates,
      advice: '请确认房间仍在开放，检查房间密码并重新邀请。',
    }
  if (link.iceConnected || link.pc.sctp?.transport?.state === 'failed')
    return {
      title: '网络已连通，加密通道未建立',
      candidates,
      advice: '请双方更新客户端和 WebView2，重新生成邀请。无需更换 STUN 节点。',
    }
  const manualGuest = manual && !hosting && !link.guestFirst
  const title = manualGuest ? '等待房主直连超时' : '未建立双向 UDP 连接'
  let advice: string
  if (!host.families.length || !guest.families.length) {
    advice =
      (host.families.length ? '队友' : '房主') +
      '没有公网候选，单向尝试未成功。请这一侧检测 STUN 或更换网络，再重新邀请。'
  } else if (!host.families.some((family) => guest.families.includes(family))) {
    advice = '双方没有相同类型的公网候选。请尝试让两边都使用支持 IPv4 或都支持 IPv6 的网络，再重新邀请。'
  } else if (host.multiplePorts || guest.multiplePorts) {
    const side = host.multiplePorts && guest.multiplePorts ? '双方' : host.multiplePorts ? '房主' : '队友'
    advice =
      side +
      '本次同一公网 IPv4 出现多个映射端口，可能受 NAT 或多网卡影响。请尝试更换一侧网络，或双方使用 IPv6 后重新邀请。'
  } else {
    advice =
      '双方都有公网候选，但 NAT 或防火墙仍可能限制直连。' +
      (manual ? '重新邀请后请尽快确认应答。' : '') +
      '试着让一方换到手机热点，或双方使用 IPv6。'
  }
  if (manual && !link.guestFirst && host.families.includes('IPv4') && guest.families.includes('IPv4'))
    advice += '如果换人建房就能连，请让队友粘贴新邀请后勾选「由我发起连接」，房主保持不变。'
  if (hosting && link.guestFirst) advice = '请确认队友已粘贴本次确认码并点击「确认连接」。' + advice
  if (manualGuest) advice = '请确认房主已粘贴本次应答并点击「确认连接」。' + advice
  return { title, candidates, advice }
}
