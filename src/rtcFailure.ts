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
      title: '没收到房主的回复',
      candidates: '房主　等待应答　·　队友　' + label(guest.families),
      advice: '确认房主还在房间里。请房主再发一份邀请，或试试「手动交换」。',
    }
  let candidates = '房主　' + label(host.families) + '　·　队友　' + label(guest.families)
  if (link.channelOpened)
    return {
      title: '还没通过入房验证',
      candidates,
      advice: '确认房间还在开放，核对房间密码后再试一次。',
    }
  if (link.iceConnected || link.pc.sctp?.transport?.state === 'failed')
    return {
      title: '没能建立安全连接',
      candidates: candidates + '\n网络已连通，加密连接失败。请检查 WebView2 版本。',
      advice: '请双方更新织界和系统组件，再用新的邀请加入。',
    }
  const manualGuest = manual && !hosting && !link.guestFirst
  const title = manualGuest ? '等房主连接超时了' : '没能和队友连上'
  let advice: string
  if (!host.families.length || !guest.families.length) {
    const side = host.families.length ? '队友' : guest.families.length ? '房主' : '双方'
    advice = '请' + side + '先检查网络，或切换到手机热点后再试。'
  } else if (!host.families.some((family) => guest.families.includes(family))) {
    candidates += '\n双方没有共同的网络协议。'
    advice = '你们的网络类型不匹配。试着让一方切换到手机热点，再用新邀请加入。'
  } else if (host.multiplePorts || guest.multiplePorts) {
    const side = host.multiplePorts && guest.multiplePorts ? '双方' : host.multiplePorts ? '房主' : '队友'
    candidates += '\n' + side + '的同一个公网 IPv4 有多个映射端口，可能受 NAT 或多网卡影响。'
    advice = '请' + (side === '双方' ? '其中一人' : side) + '换个网络，比如手机热点，再用新邀请加入。'
  } else {
    advice = '试着让一方切换到手机热点，再用新的邀请加入。'
  }
  if (manual && !link.guestFirst && host.families.includes('IPv4') && guest.families.includes('IPv4'))
    advice += '如果换人建房就能连，队友也可以在加入时选「由我发起连接」。'
  if (hosting && link.guestFirst) advice = '先确认队友已粘贴确认码并点了「确认连接」。' + advice
  if (manualGuest) advice = '先确认房主已粘贴应答并点了「确认连接」。' + advice
  return { title, candidates, advice }
}
