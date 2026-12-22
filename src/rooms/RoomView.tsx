import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  AudioLines,
  CircleHelp,
  Copy,
  Crown,
  Gamepad2,
  HeadphoneOff,
  Headphones,
  LockKeyhole,
  LogOut,
  Mic,
  MicOff,
  Music2,
  Settings as Gear,
  Signal,
  UserPlus,
  Users,
  Volume2,
} from 'lucide-react'
import { type RoomEngine, type Member } from '../contract'
import { callNames } from '../playerNames'
import { type Voice } from '../media/audio'
import { Chat } from '../chat/Chat'
import { MemberFriendAction, type useFriends } from '../account/Friends'
import { type RoomLease } from './roomLease'
import { type Role, roleName } from '../account/account'
import { t } from '../i18n'
import { GameProbe, gameProbeKey } from '../game/GameProbe'
import { native } from '../platform'
import { RoomLink } from '../invites/RoomLink'
import { Avatar, copy, Modal, type Notice, type Patch, Range, type Settings } from '../shared'
import './rooms.css'

function useSpeakers(room: RoomEngine, voice: Voice) {
  const [speakers, set] = useState(new Set<string>())
  useEffect(() => {
    function update() {
      const { members, me } = room.state
      const ids = members
        .filter(
          (m) =>
            !m.muted &&
            !m.silenced &&
            m.status === 'connected' &&
            voice.speaking(m.id === me ? undefined : m.id),
        )
        .map((m) => m.id)
      set((previous) =>
        previous.size === ids.length && ids.every((id) => previous.has(id)) ? previous : new Set(ids),
      )
    }
    update()
    const timer = setInterval(update, 125)
    return () => clearInterval(timer)
  }, [room, voice])
  return speakers
}

function voiceStatus(m: Member, speaking: boolean) {
  if (m.status !== 'connected') return m.status === 'connecting' ? t('连接中…') : t('重新连接…')
  if (m.silenced) return t('已禁言')
  if (speaking) return t('正在说话')
  if (m.deaf) return t('耳机已关')
  return m.muted ? t('已静音') : t('已开麦')
}

function Person({
  m,
  tag,
  self,
  role,
  speaking,
  show,
}: {
  m: Member
  tag?: string
  self: boolean
  role?: Role | 'host'
  speaking: boolean
  show: () => void
}) {
  return (
    <button className={'person ' + (speaking ? 'speaking' : '')} onClick={show}>
      <Avatar user={m} />
      <div className="grow">
        <div className="row">
          <b title={m.name} dir="auto">
            {m.name}
          </b>
          {self && <small>{t('我')}</small>}
          {(role === 'owner' || role === 'host') && (
            <Crown className="gold" size={15} aria-label={role === 'owner' ? roleName(role) : t('房主')} />
          )}
          {role === 'admin' && <small className="green">{roleName(role)}</small>}
        </div>
        {tag && <span className="friendTag">{tag}</span>}
        {m.status !== 'connected' ? (
          <small>{m.status === 'connecting' ? t('连接中…') : t('重新连接…')}</small>
        ) : (
          <>
            {m.game && <small>{t('联机中')}</small>}
            {m.silenced && <small>{t('已禁言')}</small>}
            {!m.game && !m.silenced && <small>{voiceStatus(m, speaking)}</small>}
          </>
        )}
      </div>
      {m.deaf && <HeadphoneOff size={15} />}
      {m.muted ? <MicOff size={16} /> : speaking ? <AudioLines className="green" /> : <Mic size={16} />}
    </button>
  )
}
interface Props {
  room: RoomEngine
  voice: Voice
  p: Settings
  patch: Patch
  notice: Notice
  invite: (mode?: 'number') => void
  settings: (tab: number) => void
  game: () => void
  back?: () => void
  gameDetails: () => void
  loading: boolean
  lease?: RoomLease
  social?: ReturnType<typeof useFriends>
  openChat?: (id: string) => void
  manage?: () => void
  leave: () => void
}
export function RoomView({
  room,
  voice,
  p,
  patch,
  notice,
  invite,
  settings,
  game,
  gameDetails,
  back,
  loading,
  leave,
  lease,
  manage,
  social,
  openChat,
}: Props) {
  const s = room.state,
    host = s.host === s.me,
    hostless = !lease && s.phase === 'connected' && !s.host,
    me = s.members.find((m) => m.id === s.me)
  const [selected, show] = useState('')
  const [volumes, adjust] = useState<Record<string, number>>({})
  const speakers = useSpeakers(room, voice)
  function setLevel(id: string, value: number) {
    adjust((previous) => ({ ...previous, [id]: value }))
    voice.setVolume(id, value)
  }
  const m = s.members.find((m) => m.id === selected)
  const names = callNames(s)
  const contact =
    m && m.id !== s.me && m.accountId && m.accountId !== lease?.userId
      ? lease?.details.members.find((person) => person.id === m.accountId)
      : undefined
  const role = (member: Member) => lease?.details.members.find((m) => m.id === member.accountId)?.role
  const selectedRole = m && role(m)
  // A verified guest can arrive before the approval refresh succeeds.
  // Fetch the authoritative roster once when opening a missing profile.
  const missingAccount = m && m.id !== s.me && !selectedRole ? m.accountId : undefined
  useEffect(() => {
    if (lease && missingAccount) void lease.refresh()
  }, [lease, missingAccount])
  const silenced = !!(me?.silenced || lease?.mine?.muted)
  const connected = s.members.filter((m) => m.id !== s.me && m.status === 'connected').length
  const gamePeer = me?.game && s.members.some((m) => m.id !== s.me && m.game && m.status === 'connected')
  return (
    <>
      <div className={'room' + (back ? ' party-stage' : '')} data-room-theme={lease?.details.room.theme}>
        <aside>
          <div className="roomname">
            {back && (
              <button className="link back-to-squad" onClick={back}>
                <ArrowLeft size={15} aria-hidden="true" />
                {t('返回小队')}
              </button>
            )}
            <div className="row">
              {s.locked && <LockKeyhole size={17} />}
              <h2 title={s.name}>{s.name}</h2>
            </div>
            {hostless ? (
              <div role="status">
                <small className="row">
                  <Signal size={15} className={connected ? 'green' : ''} />
                  {connected ? t('房主离线，仍可和队友联机') : t('房主离线，暂无队友在线')}
                </small>
                <small className="row">{t('暂时无法邀请或管理成员')}</small>
              </div>
            ) : (
              <small className="row">
                <Signal size={15} className={connected ? 'green' : ''} />
                {connected
                  ? t('{n} 位队友在线', { n: connected })
                  : s.members.length > 1
                    ? t('正在建立连接')
                    : t('等待队友加入')}
              </small>
            )}
          </div>
          {(lease ? lease.manager : host) && (
            <button className="btn primary" onClick={() => invite()}>
              <UserPlus />
              {t('邀请队友')}
            </button>
          )}
          {lease && (
            <button className="btn club-manage" onClick={manage}>
              <Users size={16} />
              {lease.manager ? t('管理房间') : t('房间信息')}
              {!!lease.details.room.pendingCount && (
                <span className="pill">{lease.details.room.pendingCount}</span>
              )}
            </button>
          )}
          <h5 className="row">
            <Users size={15} />
            {t('房间成员')}
            <span className="grow" />
            {s.members.length} / {s.max}
          </h5>
          <div className="roster">
            {s.members.map((m) => (
              <Person
                key={m.id}
                m={m}
                tag={names.tag(m)}
                role={lease ? role(m) : m.id === s.host ? 'host' : undefined}
                self={m.id === s.me}
                speaking={speakers.has(m.id)}
                show={() => show(m.id)}
              />
            ))}
          </div>
          {(s.error || lease?.warning || s.progress) && (
            <small className="warning">{s.error || lease?.warning || s.progress}</small>
          )}
        </aside>
        <Chat
          announcement={lease?.details.room.notice}
          lounge={
            <div className="voice-lounge">
              <div className="row">
                <AudioLines size={20} />
                <b>{t('小队语音')}</b>
                <span className="grow" />
                <button className="link" onClick={() => settings(4)}>
                  <Music2 size={15} />
                  {t('开场音效')}
                </button>
              </div>
              <div className="voice-grid">
                {s.members.map((peer) => {
                  const speaking = speakers.has(peer.id)
                  const self = peer.id === s.me
                  const tag = names.tag(peer)
                  return (
                    <div key={peer.id} className={'voice-seat' + (speaking ? ' talking' : '')}>
                      <button
                        onClick={() => show(peer.id)}
                        title={t('查看 {name} 的资料', { name: names.label(peer) })}
                      >
                        <Avatar user={peer} size={56} />
                        <b dir="auto">{peer.name}</b>
                        {tag && <span className="friendTag">{tag}</span>}
                        <small className={'row' + (speaking ? ' green' : '')}>
                          {self && t('我')}
                          {speaking ? (
                            <AudioLines size={15} />
                          ) : peer.muted || peer.silenced ? (
                            <MicOff size={15} />
                          ) : (
                            <Mic size={15} />
                          )}
                          {voiceStatus(peer, speaking)}
                          {peer.game && <Gamepad2 size={15} aria-label={t('游戏联机')} />}
                        </small>
                      </button>
                      {self ? (
                        <button className="btn" onClick={() => settings(1)}>
                          <Gear size={15} />
                          {t('语音设置')}
                        </button>
                      ) : (
                        <label className="row">
                          <Volume2 size={15} />
                          <input
                            type="range"
                            aria-label={t('{name} 的音量', { name: names.label(peer) })}
                            value={volumes[peer.id] ?? 100}
                            onChange={(e) => setLevel(peer.id, Number(e.target.value))}
                          />
                          <small>{volumes[peer.id] ?? 100}%</small>
                        </label>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          }
          room={room}
          notice={notice}
          invite={invite}
          lease={lease}
          history={p.history}
          alerts={p.alerts}
        />
      </div>
      <footer className={'row' + (back ? ' party-footer' : '')}>
        <button className="row myprofile" title={t('个人资料')} onClick={() => settings(0)}>
          <Avatar user={p} size={38} />
          <div>
            {!back && <b>{p.name}</b>}
            <small>
              {silenced
                ? t('已禁言')
                : p.muted
                  ? t('已静音')
                  : me?.muted
                    ? t('麦克风未就绪')
                    : p.ptt
                      ? t('按住 {key} 说话', { key: p.hotkey.replace('Key', '') })
                      : t('自由说话')}
            </small>
          </div>
        </button>
        <button
          className={'sound ' + (p.muted ? 'off' : '')}
          disabled={silenced}
          title={silenced ? t('已禁言') : p.muted ? t('打开麦克风') : t('关闭麦克风')}
          onClick={() => patch({ muted: !p.muted })}
        >
          {p.muted ? <MicOff /> : <Mic />}
        </button>
        <button
          className={'sound ' + (p.deaf ? 'off' : '')}
          title={p.deaf ? t('打开耳机') : t('关闭耳机')}
          onClick={() => patch({ deaf: !p.deaf })}
        >
          {p.deaf ? <HeadphoneOff /> : <Headphones />}
        </button>
        <Volume2 className="dim" />
        <input
          className="volume"
          type="range"
          aria-label={t('音量')}
          value={p.volume}
          onChange={(e) => patch({ volume: +e.target.value })}
        />
        <button title={t('音频设置')} className="icon" onClick={() => settings(1)}>
          <Gear />
        </button>
        <div className="grow" />
        {back ? (
          <RoomLink room={room} loading={loading} toggle={game} details={gameDetails} />
        ) : native ? (
          <>
            {me?.game || loading ? (
              <div className="game-summary">
                <small role="status" className={gamePeer ? 'green' : ''}>
                  {loading ? t('连接中…') : gamePeer ? t('已连接') : t('等待队友联机')}
                </small>
                {me?.game && (
                  <button className="link" title={t('复制游戏地址')} onClick={() => copy(me.ip, notice)}>
                    {me.ip}
                    <Copy size={14} />
                  </button>
                )}
              </div>
            ) : (
              <small className="game-summary" id="game-consent">
                {t('请只和信任的队友联机。')}
                <br />
                {t('队友可能访问本机开放的服务。')}
                <br />
                {t('联机期间在本机识别支持的游戏。')}
              </small>
            )}
            <button className="icon" title={t('联机详情')} onClick={gameDetails}>
              <CircleHelp />
            </button>
            <button
              className={'btn ' + (loading ? '' : me?.game ? 'enabled' : 'primary')}
              aria-describedby={me?.game || loading ? undefined : 'game-consent'}
              onClick={game}
            >
              <Gamepad2 />
              {loading ? t('取消连接') : me?.game ? t('断开连接') : t('开始连接')}
            </button>
          </>
        ) : (
          <button className="btn" onClick={gameDetails}>
            <Gamepad2 />
            {t('游戏联机')}
          </button>
        )}
        <button className="btn danger" onClick={leave}>
          <LogOut />
          {t('离开房间')}
        </button>
      </footer>
      {m && (
        <Modal title={t('成员信息')} close={() => show('')}>
          <h3 className="row">
            <Avatar user={m} />
            <bdi>{names.label(m)}</bdi>
          </h3>
          {m.id !== s.me && m.status === 'connected' && <p>{t('已连接')}</p>}
          {m.game ? (
            <p>
              {t('游戏地址')}　
              <button className="link" onClick={() => copy(m.ip, notice)}>
                {m.ip}
                <Copy size={14} />
              </button>
              <br />
              <small>{t('仅在游戏要求输入地址时，复制开服队友的游戏地址。')}</small>
            </p>
          ) : (
            <p>{t('游戏联机　未开启')}</p>
          )}
          {m.id !== s.me &&
            m.game &&
            m.status === 'connected' &&
            (me?.game && s.phase === 'connected' ? (
              <GameProbe key={gameProbeKey(me.ip, m)} local={me.ip} peer={m.ip} />
            ) : (
              <small>{t('双方都开启游戏联机后，就能在这里测试连接。')}</small>
            ))}
          {m.id !== s.me && (
            <Range label={t('成员音量')} value={volumes[m.id] ?? 100} onChange={(v) => setLevel(m.id, v)} />
          )}
          {selectedRole && (
            <p>
              {roleName(selectedRole)}
              {m.id === s.host && selectedRole !== 'owner' && ' · ' + t('本次联机主持人')}
            </p>
          )}
          {contact && social && openChat && (
            <MemberFriendAction
              user={contact}
              social={social}
              notice={notice}
              openChat={(id) => {
                show('')
                openChat(id)
              }}
            />
          )}
          {!lease && host && m.id !== s.me && (
            <button
              className="btn danger full"
              onClick={() => {
                room.kick(m.id)
                show('')
              }}
            >
              {t('移出房间并撤销邀请')}
            </button>
          )}
        </Modal>
      )}
    </>
  )
}
