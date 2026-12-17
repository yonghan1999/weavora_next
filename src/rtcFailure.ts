import type { RelayMiss } from './rtcTurn'
import { t } from './i18n'
import type { ConnectionIssue } from './contract'
import type { Link } from './rtcLink'

export function relayFailure(): ConnectionIssue {
  return {
    title: t('直连和服务器中转都没能接通'),
    candidates: t('已尝试双向直连和服务器中转。'),
    advice: t('请用新邀请重试。若仍然失败，请让主站管理员检查中转服务和防火墙。'),
  }
}

// Only describe the signed candidates of this attempt. No addresses, SDP,
// credentials or device identifiers are needed for troubleshooting.
export function explainFailure(
  link: Link,
  hosting: boolean,
  manual: boolean,
  relayMiss?: RelayMiss,
): ConnectionIssue {
  const host = hosting ? link.localCandidates : link.remoteCandidates
  const guest = hosting ? link.remoteCandidates : link.localCandidates
  const label = (families: string[]) => families.join(' / ') || t('无公网候选')
  if (!hosting && link.round && link.round > 1 && !link.answerAccepted)
    return {
      title: t('没收到房主的回复'),
      candidates: t('房主　等待应答　·　队友　{guest}', { guest: label(guest.families) }),
      advice: t('确认房主还在房间里。请房主再发一份邀请，或试试「手动交换」。'),
    }
  let candidates = t('房主　{host}　·　队友　{guest}', {
    host: label(host.families),
    guest: label(guest.families),
  })
  if (link.channelOpened)
    return {
      title: t('还没通过入房验证'),
      candidates,
      advice: t('确认房间还在开放，核对房间密码后再试一次。'),
    }
  if (link.iceConnected || link.pc.sctp?.transport?.state === 'failed')
    return {
      title: t('没能建立安全连接'),
      candidates: candidates + '\n' + t('网络已连通，加密连接失败。请检查 WebView2 版本。'),
      advice: t('请双方更新织界和系统组件，再用新的邀请加入。'),
    }
  const manualGuest = manual && !hosting && !link.guestFirst
  const title = manualGuest ? t('等房主连接超时了') : t('没能和队友连上')
  let advice = t('可以让一方换个网络，再用新邀请试试。')
  if (!host.families.length || !guest.families.length) {
    const side = host.families.length ? t('队友') : guest.families.length ? t('房主') : t('双方')
    advice = t('请{side}确认能上网，再用新邀请重试。', { side })
  } else if (!host.families.some((family) => guest.families.includes(family))) {
    candidates += '\n' + t('这次双方提供的公网地址类型不同。')
  } else if (host.multiplePorts || guest.multiplePorts) {
    const both = host.multiplePorts && guest.multiplePorts
    const side = both ? t('双方') : host.multiplePorts ? t('房主') : t('队友')
    candidates += '\n' + t('{side}的同一个公网 IPv4 有多个映射端口，可能受 NAT 或多网卡影响。', { side })
    if (!both) advice = t('如果方便，请{side}换个网络，再用新邀请试试。', { side })
  } else {
    advice = t('请用新邀请重试。还连不上，可以让一方换个网络。')
  }
  if (!manual && !hosting && link.round === 3 && !link.turn) {
    if (relayMiss === 'endpoint') advice += t('当前邀请地址不支持临时中转，请房主通过公网主站重新邀请。')
    else if (relayMiss === 'credentials')
      advice += t('未取得有效的临时中转凭据。请检查双方系统时间、主站签发限额和邀请服务连接。')
    else if (relayMiss === 'filtered')
      advice += t(
        '收到的中转配置未通过检查。请管理员核对中转地址和凭据。明文邀请要求中转与邀请服务使用相同的主机名或 IP。',
      )
    else advice += t('这次没有可用的服务器中转。请确认双方都已更新客户端，且邀请服务已开启临时组队中转。')
  }
  if (manual && !link.guestFirst && host.families.includes('IPv4') && guest.families.includes('IPv4'))
    advice += t('如果换人建房就能连，队友也可以在加入时选「由我发起连接」。')
  if (hosting && link.guestFirst) advice = t('先确认队友已粘贴确认码并点了「确认连接」。') + advice
  if (manualGuest) advice = t('先确认房主已粘贴应答并点了「确认连接」。') + advice
  return { title, candidates, advice }
}
