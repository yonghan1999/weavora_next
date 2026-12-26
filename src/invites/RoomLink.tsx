import { Check, CircleHelp, Copy, Gamepad2, LoaderCircle } from 'lucide-react'
import type { RoomData } from '../contract'
import { native, type DiscoveryState } from '../platform'
import { gameLinkStatus, teammateLink, type GameState } from '../game/linkStatus'
import { callNames } from '../playerNames'
import { copy, type Notice } from '../shared'
import { GameProbe, gameProbeKey } from '../game/GameProbe'
import { t } from '../i18n'

type Props = {
  room: RoomData<'members' | 'me' | 'host' | 'phase' | 'transfers'>
  loading: boolean
  gameState?: GameState
  toggle: () => void
  details: () => void
  compact?: boolean
}

// The call and the LAN use the same authenticated room. Only the local
// bridge is turned on here, after a player's click and Windows consent.
export function RoomLink({ room, loading, gameState, toggle, details, compact }: Props) {
  const status = gameLinkStatus(room.state, loading, gameState)
  const active = status.self?.game
  const ready = room.state.phase === 'connected'
  const label = loading ? t('取消连接') : active ? t('关闭联机') : t('开启联机')
  const hint = t('只与信任的队友联机。开启后队友可能访问本机开放的服务。')
  if (!native)
    return (
      <button className="btn room-web-help" type="button" onClick={details}>
        <Gamepad2 aria-hidden="true" size={18} />
        {t('游戏联机')}
      </button>
    )
  return (
    <div className={'room-link' + (compact ? ' room-link-dock' : '')}>
      {(active || loading || gameState) && (
        <small role="status" title={status.advice} className={status.tone}>
          {active && status.ready.length > 0 && <Check size={14} aria-hidden="true" />}
          {status.label}
        </small>
      )}
      <div className="row">
        <button
          type="button"
          onClick={toggle}
          disabled={!ready}
          title={active ? t('关闭联机不会离开语音。') : loading ? label : hint}
          aria-pressed={!!active}
          className={'btn room-link-toggle ' + (active ? 'enabled' : loading ? '' : 'primary')}
        >
          {loading ? <LoaderCircle size={18} className="spin" /> : <Gamepad2 size={18} aria-hidden="true" />}
          <span>{label}</span>
        </button>
        <button
          type="button"
          className="icon"
          title={t('联机详情')}
          aria-label={t('联机详情')}
          onClick={details}
        >
          <CircleHelp size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export function GameAddresses({
  room,
  notice,
  loading,
  gameState,
  discovery,
}: Pick<Props, 'room' | 'loading' | 'gameState'> & {
  notice: Notice
  discovery?: (id: string) => DiscoveryState
}) {
  const { self, peers, label, tone, advice } = gameLinkStatus(room.state, loading, gameState)
  const names = callNames(room.state)
  if (!native || !self || room.state.phase !== 'connected') return null
  return (
    <div className="game-addresses">
      <div role="status" className="game-link-advice">
        <b className={tone}>{label}</b>
        <p>{advice}</p>
      </div>
      {[self, ...peers].map((peer) => {
        const local = peer === self
        const linked = self.game && peer.status === 'connected' && peer.game
        if (local && !linked) return null
        const status = teammateLink(peer)
        return (
          <div key={peer.id} className="game-target">
            <div className="row">
              <b className="grow" dir="auto">
                {local ? t('我的游戏地址') : names.label(peer)}
              </b>
              {linked ? (
                <button className="link" title={t('复制游戏地址')} onClick={() => void copy(peer.ip, notice)}>
                  {peer.ip}
                  <Copy size={15} aria-hidden="true" />
                </button>
              ) : (
                <small className={status.tone}>{status.label}</small>
              )}
            </div>
            {!local && linked && (
              <GameProbe
                key={gameProbeKey(self.ip, peer)}
                local={self.ip}
                peer={peer.ip}
                peerId={peer.id}
                discovery={discovery}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}
