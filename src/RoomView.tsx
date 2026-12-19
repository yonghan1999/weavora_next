import { useEffect, useState } from 'react'
import {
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
  Settings as Gear,
  Signal,
  UserPlus,
  Users,
  Volume2,
  Waypoints,
} from 'lucide-react'
import { ConnectionReport } from './ConnectionReport'
import { type RoomEngine, type Member } from './contract'
import { type Voice } from './audio'
import { Chat } from './Chat'
import { MemberFriendAction, type useFriends } from './Friends'
import { type RoomLease } from './roomLease'
import { type Role, roleName } from './account'
import { t } from './i18n'
import { GameProbe } from './GameProbe'
import { native } from './platform'
import { Avatar, copy, Modal, type Notice, type Patch, Range, type Settings } from './shared'

function Person({
  m,
  via,
  self,
  role,
  voice,
  show,
}: {
  m: Member
  via?: string
  self: boolean
  role?: Role | 'host'
  voice: Voice
  show: () => void
}) {
  const [speaking, set] = useState(false)
  useEffect(() => {
    const t = setInterval(() => set(voice.speaking(self ? undefined : m.id)), 125)
    return () => clearInterval(t)
  }, [voice, self, m.id])
  return (
    <button className={'person ' + (speaking ? 'speaking' : '')} onClick={show}>
      <Avatar user={m} />
      <div className="grow">
        <div className="row">
          <b>{m.name}</b>
          {self && <small>{t('我')}</small>}
          {(role === 'owner' || role === 'host') && (
            <Crown className="gold" size={15} aria-label={role === 'owner' ? roleName(role) : t('房主')} />
          )}
          {role === 'admin' && <small className="green">{roleName(role)}</small>}
        </div>
        {m.status !== 'connected' ? (
          <small>{m.status === 'connecting' ? t('连接中…') : t('重新连接…')}</small>
        ) : (
          <>
            {m.game && <small>{m.ip}</small>}
            {m.silenced && <small>{t('已禁言')}</small>}
            {via ? (
              <small className="relay-status">
                {t('通过')} <span title={via}>{via}</span> {t('中转')}
              </small>
            ) : (
              !m.game && <small>{self || m.ping === undefined ? t('已加入') : m.ping + ' ms'}</small>
            )}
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
  const m = s.members.find((m) => m.id === selected)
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
  const relayName = (peer: Member) =>
    [peer.via, peer.viaSecond]
      .filter(Boolean)
      .map((id) => s.members.find((item) => item.id === id)?.name || t('队友'))
      .join(' → ')
  // Direct connection stats may arrive late. Reset the measurement only
  // when the actual path changes, not when the first stats become available.
  const probePath =
    m?.path === 'relay' ? [m.path, m.via, m.viaSecond].join('/') : m?.path === 'turn' ? 'turn' : 'direct'
  const silenced = !!(me?.silenced || lease?.mine?.muted)
  const connected = s.members.filter((m) => m.id !== s.me && m.status === 'connected').length
  const gamePeer = me?.game && s.members.some((m) => m.id !== s.me && m.game && m.status === 'connected')
  return (
    <>
      <div className="room">
        <aside>
          <div className="roomname">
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
            <ConnectionReport source={room} notice={notice} />
            {!!s.relayPairs && (
              <small className="row relay-status">
                <Waypoints size={15} />
                {t('正在为 {n} 对队友中转', { n: s.relayPairs })}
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
              {!!lease.details.pending.length && <span className="pill">{lease.details.pending.length}</span>}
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
                via={m.path === 'relay' ? relayName(m) : m.path === 'turn' ? t('服务器') : undefined}
                role={lease ? role(m) : m.id === s.host ? 'host' : undefined}
                self={m.id === s.me}
                voice={voice}
                show={() => show(m.id)}
              />
            ))}
          </div>
          {(s.error || lease?.warning || s.progress) && (
            <small className="warning">{s.error || lease?.warning || s.progress}</small>
          )}
        </aside>
        <Chat
          room={room}
          notice={notice}
          invite={invite}
          lease={lease}
          history={p.history}
          alerts={p.alerts}
        />
      </div>
      <footer className="row">
        <button className="row myprofile" onClick={() => settings(0)}>
          <Avatar user={p} size={38} />
          <div>
            <b>{p.name}</b>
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
        {native ? (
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
            {m.name}
          </h3>
          {m.id !== s.me && m.status === 'connected' && (
            <details className="game-details">
              <summary>
                {t('连接详情')}
                {m.path === 'relay'
                  ? ' · ' + t('通过 {name} 中转', { name: relayName(m) })
                  : m.path === 'turn'
                    ? ' · ' + t('服务器中转')
                    : (m.path === 'direct' || m.path === 'nat') && ' · ' + t('已直连')}
                {m.path !== 'relay' && m.ping !== undefined && ' · ' + m.ping + ' ms'}
              </summary>
              {m.path === 'turn' ? (
                <p>{t('正通过服务器中转。直连恢复后会自动切回。')}</p>
              ) : m.path === 'relay' ? (
                <>
                  {m.relayPing !== undefined && <p>{t('中转往返延迟　{n} ms', { n: m.relayPing })}</p>}
                  {m.relayPing !== undefined && m.loss !== undefined && (
                    <p>
                      {t('丢包')}
                      {'　'}
                      {m.loss}%
                    </p>
                  )}
                  <p>{t('直连恢复后会自动切回。')}</p>
                </>
              ) : (
                <>
                  {m.path && (
                    <p>
                      {t('连接方式')}
                      {'　'}
                      {m.path === 'nat' ? t('P2P 直连（NAT 穿透）') : t('P2P 直连')}
                    </p>
                  )}
                  {m.family && (
                    <p>
                      {t('网络协议')}
                      {'　'}
                      {m.family}
                    </p>
                  )}
                  <p>
                    {t('网络延迟')}
                    {'　'}
                    {m.ping !== undefined ? m.ping + ' ms' : '—'}
                    {'　　'}
                    {t('丢包')}
                    {'　'}
                    {m.loss !== undefined ? m.loss + '%' : '—'}
                  </p>
                </>
              )}
            </details>
          )}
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
              <GameProbe key={[m.id, m.ip, me.ip, probePath].join(':')} local={me.ip} peer={m.ip} />
            ) : (
              <small>{t('双方都开启游戏联机后，就能在这里测试连接。')}</small>
            ))}
          {m.id !== s.me && (
            <Range
              label={t('成员音量')}
              value={volumes[m.id] ?? 100}
              onChange={(v) => {
                adjust({ ...volumes, [m.id]: v })
                voice.setVolume(m.id, v)
              }}
            />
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
