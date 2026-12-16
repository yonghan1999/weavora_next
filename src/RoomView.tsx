import { useEffect, useRef, useState } from 'react'
import {
  AudioLines,
  ChevronDown,
  Copy,
  Crown,
  Gamepad2,
  HeadphoneOff,
  Headphones,
  LockKeyhole,
  LogOut,
  MessageSquare,
  Ticket,
  Mic,
  MicOff,
  Send,
  Settings as Gear,
  Signal,
  Smile,
  UserPlus,
  Users,
  Volume2,
  Waypoints,
} from 'lucide-react'
import { type RoomEngine, type Member } from './contract'
import { type Voice } from './audio'
import { ChatHeader } from './ScreenPanel'
import { GameProbe } from './GameProbe'
import { FileButton, FileActivity } from './FilePanel'
import { Avatar, copy, Modal, type Notice, type Patch, Range, type Settings } from './shared'

function Person({
  m,
  via,
  self,
  host,
  voice,
  show,
}: {
  m: Member
  via?: string
  self: boolean
  host: boolean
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
          {self && <small>我</small>}
          {host && <Crown className="gold" size={15} aria-label="房主" />}
        </div>
        {m.status !== 'connected' ? (
          <small>{m.status === 'connecting' ? '连接中…' : '重新连接…'}</small>
        ) : (
          <>
            {m.game && <small>{m.ip}</small>}
            {via ? (
              <small className="relay-status">
                通过 <span title={via}>{via}</span> 中转
              </small>
            ) : (
              !m.game && <small>{self || m.ping === undefined ? '已加入' : m.ping + ' ms'}</small>
            )}
          </>
        )}
      </div>
      {m.deaf && <HeadphoneOff size={15} />}
      {m.muted ? <MicOff size={16} /> : speaking ? <AudioLines className="green" /> : <Mic size={16} />}
    </button>
  )
}
const faces = Array.from('😀😅😂🥳😘😎🤔🫠🙃😭😡🤯😴💀👀👏👍👎🙏🤝💪❤️✨🎉🎮🎯🔥🚀🍗🏆'.replace('️', ''))
function Chat({
  room,
  notice,
  invite,
}: {
  room: RoomEngine
  notice: Notice
  invite: (mode?: 'number') => void
}) {
  const s = room.state
  const [text, set] = useState(''),
    [emoji, pick] = useState(false),
    [unread, count] = useState(0)
  const panel = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    pinned = useRef(true)
  const last = s.messages.at(-1)
  useEffect(() => {
    if (!last) return
    if (!pinned.current || document.hidden) count((n) => n + 1)
    if (pinned.current || last.from === s.me) bottom()
  }, [last?.id])
  useEffect(() => {
    document.title = unread ? '(' + unread + ') 织界 Lite' : '织界 Lite'
    return () => {
      document.title = '织界 Lite'
    }
  }, [unread])
  function bottom() {
    if (panel.current) panel.current.scrollTop = panel.current.scrollHeight
    pinned.current = true
    if (!document.hidden) count(0)
  }
  function send() {
    if (text.trim() && s.phase === 'connected') {
      room.send(text)
      set('')
      pick(false)
      input.current?.focus()
    }
  }
  return (
    <section className="chat">
      <ChatHeader room={room} notice={notice} />
      <div
        className="messages"
        ref={panel}
        onClick={() => pick(false)}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40
          if (pinned.current && !document.hidden) count(0)
        }}
      >
        <div className="welcome">
          <MessageSquare />
          <h2>欢迎来到 {s.name}</h2>
          <p>
            {s.members.length > 1
              ? '点击队友头像可调节音量，双方开启游戏联机后还能测试连接。'
              : !s.host
                ? '房间里只剩你一人，可以继续查看聊天记录。'
                : s.number
                  ? '把房间号发给队友，收到申请后一起核对六位数字。'
                  : '可以先开麦聊天，游戏联机按需开启。'}
          </p>
          <small>离开房间后，本机的聊天记录会自动清除。</small>
          {s.host === s.me && s.members.length === 1 && (
            <button className="link" onClick={() => invite(s.number ? 'number' : undefined)}>
              {s.number ? (
                <>
                  <Ticket />
                  查看房间号
                </>
              ) : (
                <>
                  <UserPlus />
                  {s.messages.length ? '邀请新队友' : '邀请第一位队友'}
                </>
              )}
            </button>
          )}
        </div>
        {s.messages.map((m) =>
          m.from ? (
            <div className="message" key={m.id}>
              <Avatar user={m} />
              <div>
                <div className="row">
                  <b>{m.name}</b>
                  {m.from === s.host && <Crown size={14} className="gold" />}
                  <small>
                    {new Date(m.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                  </small>
                </div>
                <div className="msgtext">{m.text}</div>
              </div>
              <button title="复制消息" className="icon" onClick={() => copy(m.text, notice)}>
                <Copy />
              </button>
            </div>
          ) : (
            <div className="system" key={m.id}>
              {m.text}
            </div>
          ),
        )}
      </div>
      <FileActivity room={room} notice={notice} />
      <div className="composer row">
        {!!unread && (
          <button className="unread" onClick={bottom}>
            {unread} 条新消息 <ChevronDown />
          </button>
        )}
        {emoji && (
          <div className="emoji">
            {faces.map((x) => (
              <button
                key={x}
                onClick={() => {
                  if (text.length + x.length <= 2000) set(text + x)
                  pick(false)
                  input.current?.focus()
                }}
              >
                {x}
              </button>
            ))}
          </div>
        )}
        <FileButton room={room} notice={notice} />
        <button className="icon" title="表情" onClick={() => pick(!emoji)}>
          <Smile size={21} />
        </button>
        <textarea
          ref={input}
          rows={1}
          placeholder="发消息给队友…"
          maxLength={2000}
          value={text}
          onFocus={() => pick(false)}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send()
            }
          }}
        />
        <button
          className="send"
          title="发送"
          disabled={!text.trim() || s.phase !== 'connected'}
          onClick={send}
        >
          <Send />
        </button>
      </div>
    </section>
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
  loading: boolean
  leave: () => void
}
export function RoomView({ room, voice, p, patch, notice, invite, settings, game, loading, leave }: Props) {
  const s = room.state,
    host = s.host === s.me,
    hostless = s.phase === 'connected' && !s.host,
    me = s.members.find((m) => m.id === s.me)
  const [selected, show] = useState('')
  const [volumes, adjust] = useState<Record<string, number>>({})
  const m = s.members.find((m) => m.id === selected)
  const relayName = (peer: Member) => s.members.find((item) => item.id === peer.via)?.name || '队友'
  const connected = s.members.filter((m) => m.id !== s.me && m.status === 'connected').length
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
                  {connected ? '房主离线，仍可和队友联机' : '房主离线，暂无队友在线'}
                </small>
                <small className="row">暂时无法邀请或管理成员</small>
              </div>
            ) : (
              <small className="row">
                <Signal size={15} className={connected ? 'green' : ''} />
                {connected
                  ? connected + ' 位队友在线'
                  : s.members.length > 1
                    ? '正在建立连接'
                    : '等待队友加入'}
              </small>
            )}
            {!!s.relayPairs && (
              <small className="row relay-status">
                <Waypoints size={15} />
                正在为 {s.relayPairs} 对队友中转
              </small>
            )}
          </div>
          {host && (
            <button className="btn primary" onClick={() => invite()}>
              <UserPlus />
              邀请队友
            </button>
          )}
          <h5 className="row">
            <Users size={15} />
            房间成员
            <span className="grow" />
            {s.members.length} / {s.max}
          </h5>
          <div className="roster">
            {s.members.map((m) => (
              <Person
                key={m.id}
                m={m}
                via={m.path === 'relay' ? relayName(m) : undefined}
                host={m.id === s.host}
                self={m.id === s.me}
                voice={voice}
                show={() => show(m.id)}
              />
            ))}
          </div>
          {(s.error || s.progress) && <small className="warning">{s.error || s.progress}</small>}
        </aside>
        <Chat room={room} notice={notice} invite={invite} />
      </div>
      <footer className="row">
        <button className="row myprofile" onClick={() => settings(0)}>
          <Avatar user={p} size={38} />
          <div>
            <b>{p.name}</b>
            <small>
              {p.muted
                ? '已静音'
                : me?.muted
                  ? '麦克风未就绪'
                  : p.ptt
                    ? '按住 ' + p.hotkey.replace('Key', '') + ' 说话'
                    : '自由说话'}
            </small>
          </div>
        </button>
        <button
          className={'sound ' + (p.muted ? 'off' : '')}
          title={p.muted ? '打开麦克风' : '关闭麦克风'}
          onClick={() => patch({ muted: !p.muted })}
        >
          {p.muted ? <MicOff /> : <Mic />}
        </button>
        <button
          className={'sound ' + (p.deaf ? 'off' : '')}
          title={p.deaf ? '打开耳机' : '关闭耳机'}
          onClick={() => patch({ deaf: !p.deaf })}
        >
          {p.deaf ? <HeadphoneOff /> : <Headphones />}
        </button>
        <Volume2 className="dim" />
        <input
          className="volume"
          type="range"
          aria-label="音量"
          value={p.volume}
          onChange={(e) => patch({ volume: +e.target.value })}
        />
        <button title="音频设置" className="icon" onClick={() => settings(1)}>
          <Gear />
        </button>
        <div className="grow" />
        {me?.game && (
          <button className="link" title="复制游戏地址" onClick={() => copy(me.ip, notice)}>
            {me.ip}
            <Copy size={14} />
          </button>
        )}
        <button className={'btn ' + (me?.game ? 'enabled' : '')} onClick={game}>
          <Gamepad2 />
          {loading ? '取消连接' : me?.game ? '关闭联机' : '游戏联机'}
        </button>
        <button className="btn danger" onClick={leave}>
          <LogOut />
          离开房间
        </button>
      </footer>
      {m && (
        <Modal title="成员信息" close={() => show('')}>
          <h3 className="row">
            <Avatar user={m} />
            {m.name}
          </h3>
          {m.id !== s.me && m.status === 'connected' && (
            <details className="game-details">
              <summary>
                连接详情
                {m.path === 'relay'
                  ? ' · 通过 ' + relayName(m) + ' 中转'
                  : m.ping !== undefined && ' · ' + m.ping + ' ms'}
              </summary>
              {m.path === 'relay' ? (
                <>
                  {m.relayPing !== undefined && <p>中转往返延迟　{m.relayPing} ms</p>}
                  <p>直连恢复后会自动切回。</p>
                </>
              ) : (
                <>
                  {m.path && <p>连接方式　{m.path === 'nat' ? 'P2P 直连（NAT 穿透）' : 'P2P 直连'}</p>}
                  {m.family && <p>网络协议　{m.family}</p>}
                  <p>
                    网络延迟　{m.ping !== undefined ? m.ping + ' ms' : '—'}　　丢包　
                    {m.loss !== undefined ? m.loss + '%' : '—'}
                  </p>
                </>
              )}
            </details>
          )}
          {m.game ? (
            <p>
              游戏地址　
              <button className="link" onClick={() => copy(m.ip, notice)}>
                {m.ip}
                <Copy size={14} />
              </button>
              <br />
              <small>在游戏中输入开服队友的地址。请用房间邀请带队友进织界。</small>
            </p>
          ) : (
            <p>游戏联机　未开启</p>
          )}
          {m.id !== s.me &&
            m.game &&
            m.status === 'connected' &&
            (me?.game && s.phase === 'connected' ? (
              <GameProbe key={m.id + m.ip + me.ip} local={me.ip} peer={m.ip} />
            ) : (
              <small>双方都开启游戏联机后，就能在这里测试连接。</small>
            ))}
          {m.id !== s.me && (
            <Range
              label="成员音量"
              value={volumes[m.id] ?? 100}
              onChange={(v) => {
                adjust({ ...volumes, [m.id]: v })
                voice.setVolume(m.id, v)
              }}
            />
          )}
          {host && m.id !== s.me && (
            <button
              className="btn danger full"
              onClick={() => {
                room.kick(m.id)
                show('')
              }}
            >
              移出房间并撤销邀请
            </button>
          )}
        </Modal>
      )}
    </>
  )
}
