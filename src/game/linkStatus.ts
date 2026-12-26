import type { Member, RoomState } from '../contract'
import { t } from '../i18n'

// Windows permission and startup failures are local. A teammate's game flag
// only says their link is on, never which game they play or whether they joined.
export type GameState = 'authorizing' | 'connecting' | { failure: string } | 'disconnected'

export function teammateLink(peer: Member) {
  if (peer.status === 'reconnecting') return { label: t('正在恢复'), tone: 'gold' }
  if (peer.status === 'connecting') return { label: t('连接中…'), tone: '' }
  return peer.game ? { label: t('联机中'), tone: 'green' } : { label: t('未开启联机'), tone: '' }
}

export function gameLinkStatus(
  room: Pick<RoomState, 'members' | 'phase' | 'me' | 'host'>,
  loading: boolean,
  gameState?: GameState,
) {
  const self = room.members.find((m) => m.id === room.me)
  const peers = room.members.filter((m) => m.id !== room.me)
  const ready = peers.filter((m) => m.status === 'connected' && m.game)
  const active = room.phase === 'connected' && self?.game
  const summary = () => {
    if (loading)
      return gameState === 'authorizing'
        ? {
            label: t('等待系统授权'),
            tone: '',
            advice: t('请查看 Windows 授权提示。只和信任的队友联机。'),
          }
        : { label: t('连接中…'), tone: '', advice: t('正在开启游戏联机，请稍候。') }
    if (!active) {
      if (typeof gameState === 'object')
        return {
          label: t('联机异常'),
          tone: 'gold',
          advice: t(gameState.failure) + ' ' + t('请按提示处理后重新开启联机，无需退出语音。'),
        }
      return {
        label: gameState === 'disconnected' ? t('已断开联机') : t('未开启联机'),
        tone: '',
        advice: t('进房只加入语音。想一起玩时，请各自开启游戏联机。'),
      }
    }
    if (ready.length)
      return {
        label:
          ready.length === peers.length
            ? t('已连接')
            : t('已连接 {ready}/{total}', { ready: ready.length, total: peers.length }),
        tone: 'green',
        advice:
          ready.length === peers.length
            ? t('已连接表示双方开启了联机。能否搜到房间和加入对局，请在游戏里确认。')
            : t('部分队友还未连上，请查看各自的状态。能否搜到房间和加入对局，请在游戏里确认。'),
      }
    if (!room.host && !peers.length)
      return {
        label: t('等待恢复'),
        tone: 'gold',
        advice: t('主持人已离线。请稍候，无需重复开启联机。若一直没有恢复，请联系队友重新组队。'),
      }
    if (peers.some((m) => m.status === 'reconnecting'))
      return {
        label: t('正在恢复'),
        tone: 'gold',
        advice: t('正在恢复与队友的连接。若一直没有恢复，请重新进房。'),
      }
    if (peers.some((m) => m.status === 'connecting'))
      return { label: t('连接中…'), tone: '', advice: t('正在连接队友，请稍候…') }
    return {
      label: t('等待队友联机'),
      tone: '',
      advice: peers.length ? t('你已开启联机，请让一起玩的队友也开启。') : t('你已开启联机，请等队友进房。'),
    }
  }
  return { self, peers, ready, ...summary() }
}
