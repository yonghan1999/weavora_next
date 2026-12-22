import { Check, CircleHelp, Copy, Gamepad2, LoaderCircle } from 'lucide-react'
import type { RoomEngine } from '../contract'
import { native } from '../platform'
import { callNames } from '../playerNames'
import { copy, type Notice } from '../shared'
import { GameProbe, gameProbeKey } from '../game/GameProbe'
import { t } from '../i18n'

type Props = {
  room: RoomEngine
  loading: boolean
  toggle: () => void
  details: () => void
  compact?: boolean
}

// The call and the LAN use the same authenticated room. Only the local
// bridge is turned on here, after a player's click and Windows consent.
export function RoomLink({ room, loading, toggle, details, compact }: Props) {
  const { me, members, phase } = room.state
  const active = members.find((m) => m.id === me)?.game
  const peer = members.some((m) => m.id !== me && m.game && m.status === 'connected')
  const ready = phase === 'connected'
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
      {active && (
        <small role="status" className={peer ? 'green' : ''}>
          {peer ? <Check size={14} aria-hidden="true" /> : null}
          {peer ? t('已连接') : t('等待队友联机')}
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

export function GameAddresses({ room, notice }: { room: RoomEngine; notice: Notice }) {
  const { members, me, phase } = room.state
  const self = members.find((m) => m.id === me)
  const names = callNames(room.state)
  if (!self?.game) return null
  return (
    <div className="game-addresses">
      {[self, ...members.filter((m) => m.id !== me && m.game && m.status === 'connected')].map((peer) => (
        <div key={peer.id} className="game-target">
          <div className="row">
            <b className="grow" dir="auto">
              {peer === self ? t('我的游戏地址') : names.label(peer)}
            </b>
            <button className="link" title={t('复制游戏地址')} onClick={() => void copy(peer.ip, notice)}>
              {peer.ip}
              <Copy size={15} aria-hidden="true" />
            </button>
          </div>
          {peer !== self && phase === 'connected' && (
            <GameProbe key={gameProbeKey(self.ip, peer)} local={self.ip} peer={peer.ip} />
          )}
        </div>
      ))}
    </div>
  )
}
