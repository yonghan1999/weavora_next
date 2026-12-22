import type { RelayMiss } from './rtcTurn'
import { t } from '../i18n'
import type { ConnectionIssue } from '../contract'
import type { Link } from './rtcLink'

export function relayFailure(): ConnectionIssue {
  return {
    title: t('没能和队友连上'),
    candidates: t('尝试了多种方式，仍然没能连上。'),
    advice: t('请双方确认能上网，换个网络再用新邀请重试。'),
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
  const candidates = t('连接没有完成。')
  if (!hosting && link.round && link.round > 1 && !link.answerAccepted)
    return {
      title: t('没收到房主的回复'),
      candidates,
      advice: t('请检查双方能否上网，让房主重新发一份邀请。'),
    }
  if (link.channelOpened)
    return {
      title: t('还没通过入房验证'),
      candidates,
      advice: t('确认房间还在开放，核对房间密码后再试一次。'),
    }
  if (link.iceConnected || link.pc.sctp?.transport?.state === 'failed')
    return {
      title: t('没能建立安全连接'),
      candidates,
      advice: t('请双方更新织界和系统组件，再用新的邀请加入。'),
    }
  const manualGuest = manual && !hosting && !link.guestFirst
  const title = manualGuest ? t('等房主连接超时了') : t('没能和队友连上')
  let advice = t('可以让一方换个网络，再用新邀请试试。')
  if (!host.families.length || !guest.families.length) {
    const side = host.families.length ? t('队友') : guest.families.length ? t('房主') : t('双方')
    advice = t('请{side}确认能上网，再用新邀请重试。', { side })
  } else if (host.multiplePorts !== guest.multiplePorts) {
    const side = host.multiplePorts ? t('房主') : t('队友')
    advice = t('如果方便，请{side}换个网络，再用新邀请试试。', { side })
  }
  if (!manual && !hosting && link.round === 3 && !link.turn) {
    if (relayMiss === 'endpoint') advice = t('这份邀请暂时无法使用，请房主重新发一份。')
    else if (relayMiss === 'credentials') advice = t('请检查电脑时间是否正确，稍后再用新邀请重试。')
    else if (relayMiss === 'filtered') advice = t('连接信息未通过检查。请更新织界，再让房主发送新邀请。')
    else advice = t('请双方确认能上网，换个网络再用新邀请重试。')
  }
  if (manual && !link.guestFirst && host.families.includes('IPv4') && guest.families.includes('IPv4'))
    advice += t('如果换人建房就能连，队友也可以在加入时选「由我发起连接」。')
  if (hosting && link.guestFirst) advice = t('先确认队友已粘贴确认码并点了「确认连接」。') + advice
  if (manualGuest) advice = t('先确认房主已粘贴应答并点了「确认连接」。') + advice
  return { title, candidates, advice }
}
