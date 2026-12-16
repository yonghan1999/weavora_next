import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import {
  ArrowRight,
  Cable,
  ChevronRight,
  Compass,
  Gamepad2,
  ShieldAlert,
  Ticket,
  LogIn,
  Mic,
  Plus,
  Radar,
  RefreshCw,
  ScanLine,
  Settings as Gear,
  ShieldCheck,
  Waypoints,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { Voice } from './audio'
import { cleanFileCache } from './fileStorage'
import { Room, deviceId } from './rtc'
import { Preferences } from './Preferences'
import { parseJoinLink, parseSignalInvite } from './inviteLink'
import { NumberApproval, NumberJoin, numberDigits, roomNumber } from './NumberInvite'
import { InternetPanel } from './InternetPanel'
import { defaultStun, servers, diagnose } from './stun'
import type { ConnectionIssue } from './contract'
import { ConnectionProblem, Invite, Scan, Waiting, AddressHint } from './invitations'
import { RoomView } from './RoomView'
import { emptyLAN, GameLink, type LAN, native, post } from './platform'
import { Avatar, err, Modal, ProfileField, readSettings, type Settings, Title, Toggle } from './shared'
import './style.css'

void cleanFileCache()

type Panel =
  | 'create'
  | 'join'
  | 'number'
  | 'invite'
  | 'manualInvite'
  | 'numberInvite'
  | 'scan'
  | 'settings'
  | 'inviteNetwork'
  | 'leave'
  | 'game'
  | ''
type Session = { room: Room; voice: Voice; broadcast: boolean }
function App() {
  const [p, save] = useState(readSettings),
    [first, setFirst] = useState(!p.name)
  const [panel, open] = useState<Panel>(''),
    [page, tab] = useState(0)
  const [problem, setProblem] = useState<ConnectionIssue>()
  const [toast, setToast] = useState(''),
    timer = useRef<number>(0)
  const [lan, setLan] = useState(emptyLAN),
    [online, network] = useState(navigator.onLine)
  const [joinText, setJoin] = useState(''),
    [guestFirst, setGuestFirst] = useState(false),
    [password, pwd] = useState('')
  const [incoming, setIncoming] = useState('')
  const [joinMuted, setJoinMuted] = useState(false)
  const effective = joinMuted ? { ...p, muted: true } : p
  const manual = joinText.trim().startsWith('WV1.')
  const manualWAN = !p.lanMode && manual
  const muteOnJoin = !p.lanMode && !manual
  const number = roomNumber(joinText)
  const partialNumber = panel === 'join' && !p.lanMode && /^[1-9]\d{0,7}$/.test(numberDigits(joinText))
  const target =
    panel === 'join' && joinText.trim() && !manual && !number
      ? parseSignalInvite(joinText, p.lanMode)
      : undefined
  const invalidInvite = typeof target === 'string' || (!!number && (p.lanMode || !p.center))
  const publicSignals = !p.lanMode && (p.signalMode === 'auto' || p.signalMode === 'node')
  const server = p.lanMode || p.signalMode === 'off' ? '' : p.signalMode === 'auto' ? p.center : p.server
  const [name, setName] = useState(''),
    [max, setMax] = useState(4),
    [broadcast, publish] = useState(false)
  const current = useRef<Session | null>(null),
    leaving = useRef<Promise<void> | undefined>(undefined),
    quitting = useRef(false),
    [, redraw] = useState(0)
  const game = useRef<GameLink | null>(null),
    [loading, busy] = useState(false)
  const session = current.current,
    s = session?.room.state,
    me = s?.members.find((m) => m.id === s.me)
  const hosting = s && s.host === s.me
  const inviting = panel === 'invite' || panel === 'manualInvite' || panel === 'numberInvite'
  const inside = session && s?.phase === 'connected'
  const setting = (i: number) => {
    tab(i)
    open('settings')
  }
  const close = () => {
    open('')
    pwd('')
  }
  function notice(message: string) {
    setToast(message)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToast(''), 4200)
  }
  function patch(v: Partial<Settings>) {
    if ('muted' in v) setJoinMuted(false)
    const next = { ...p, ...v }
    if (v.voiceQuality !== undefined) session?.room.setVoiceQuality(v.voiceQuality)
    if (v.stun !== undefined) session?.room.setStun(servers(v.stun))
    if ('name' in v || 'avatar' in v) session?.room.profile(next)
    save(next)
    try {
      localStorage.setItem('weavora', JSON.stringify(next))
    } catch {
      notice('偏好保存失败，请检查本地存储权限')
    }
    if ('deaf' in v) session?.room.flags({ deaf: next.deaf })
    void session?.voice.configure(v)
  }
  function leave(immediate = false) {
    const old = current.current
    current.current = null
    setJoinMuted(false)
    setProblem(undefined)
    game.current?.close()
    game.current = null
    busy(false)
    if (old) leaving.current = old.room.leave(immediate).catch((e) => notice(err(e)))
    old?.voice.close()
    close()
    redraw((v) => v + 1)
    return leaving.current
  }
  async function quit() {
    if (!native || quitting.current) return
    quitting.current = true
    // Keep WebView2 alive until the departing host has handed over the room.
    try {
      await leave()
      await post('desktop/close')
    } catch (e) {
      quitting.current = false
      notice(err(e))
    }
  }
  function begin(host: boolean, approved?: string) {
    if (current.current || quitting.current) return
    if (!host && number && !approved) {
      if (!invalidInvite) open('number')
      return
    }
    let voice: Voice | undefined
    try {
      // Cross-network automatic invitations never inherit an open microphone.
      if (!host && invalidInvite) return
      if (approved && p.lanMode) return
      const mute = !host && muteOnJoin
      voice = new Voice(mute ? { ...p, muted: true } : p, notice, (muted) => {
        const active = current.current
        if (active?.voice === voice) active?.room.flags({ muted })
      })
      const room: Room = new Room(
        p,
        {
          stun: p.lanMode ? [] : servers(p.stun),
          server,
          center: p.center,
          directory: publicSignals ? (p.signalMode === 'node' ? 'node' : 'auto') : undefined,
          lan: discovery ? lan.local : '',
          allowLocal: p.lanMode,
          track: voice.track,
          voiceQuality: p.voiceQuality,
        },
        () => {
          if (current.current?.room === room) redraw((v) => v + 1)
        },
        (id, track) => voice?.remote(id, track),
        (id, bytes) => game.current?.receive(id, bytes),
      )
      current.current = { room, voice, broadcast: host && broadcast }
      setJoinMuted(mute)
      room.flags({ muted: true, deaf: p.deaf })
      if (host) room.create(name, max, password)
      else
        void room.join(approved || joinText, password, guestFirst && manualWAN).catch((e) => {
          if (current.current?.room === room) notice(err(e))
        })
      setJoin('')
      close()
    } catch (e) {
      voice?.close()
      current.current = null
      notice(err(e))
    }
  }
  useEffect(() => {
    if (!native) return
    // The native event contains no secret. Drain the authenticated queue on
    // startup too, since protocol activation can precede the WebView loading.
    const receive = () => {
      void post<string | undefined>('desktop/invite')
        .then((text) => {
          if (text) setIncoming(text)
        })
        .catch(() => notice('未能读取邀请，请在大厅粘贴链接'))
    }
    window.addEventListener('weavora-invite', receive)
    window.addEventListener('weavora-close', quit)
    receive()
    return () => {
      window.removeEventListener('weavora-invite', receive)
      window.removeEventListener('weavora-close', quit)
    }
  }, [])
  useEffect(() => {
    if (!incoming || first) return
    setIncoming('')
    if (!parseJoinLink(incoming)) return notice('邀请链接无效，请让房主重新发送')
    if (current.current) return notice('你已在房间或正在加入。切换房间前请先退出当前会话。')
    if (panel === 'join' && joinText === incoming) return
    if (panel && !(panel === 'join' && !joinText)) return notice('请先完成当前操作，再打开邀请链接')
    setProblem(undefined)
    pwd('')
    join(incoming)
  }, [incoming, first])
  useEffect(() => {
    if (s?.phase === 'closed') {
      if (s.error && !s.issue) notice(s.error)
      leave()
    }
    // Keep failed connection details visible even after the guest room is gone.
    if (s?.issue) setProblem(s.issue)
  }, [s?.phase, s?.issue])
  useEffect(() => {
    if (inside) void session.voice.open()
  }, [inside])
  useEffect(() => {
    function update() {
      network(navigator.onLine)
    }
    window.addEventListener('offline', update)
    window.addEventListener('online', update)
    const unload = () => void leave(true)
    window.addEventListener('pagehide', unload)
    void deviceId().catch((e) => notice(err(e)))
    return () => {
      window.removeEventListener('offline', update)
      window.removeEventListener('online', update)
      window.removeEventListener('pagehide', unload)
    }
  }, [])
  useEffect(() => {
    // Give players a chance to select LAN-only mode before contacting a node.
    if (p.lanMode || !p.stun || !online || !inside) return
    const probe = new AbortController()
    void diagnose(servers(p.stun), probe.signal)
    return () => probe.abort()
  }, [p.lanMode, p.stun, online, inside])
  const discovery = native && p.lanMode && !first
  function refresh() {
    return post<LAN>('lan/state')
      .then(setLan)
      .catch(() => setLan({ ...emptyLAN, warning: '无法搜索附近的房间，请检查网络权限' }))
  }
  useEffect(() => {
    if (discovery)
      return () => {
        void post('lan/stop').catch((e) => notice(err(e)))
      }
  }, [discovery])
  useEffect(() => {
    if (!discovery) {
      setLan(emptyLAN)
      return
    }
    void refresh()
    if (!session) {
      const t = setInterval(refresh, 3600)
      return () => clearInterval(t)
    }
  }, [discovery, !!session])
  useEffect(() => {
    if (!discovery) return
    void post(
      'lan/publish',
      hosting && session?.broadcast && s.lanCode ? { name: s.name, invite: s.lanCode } : {},
    ).catch((e) => notice(err(e)))
  }, [s?.lanCode, discovery, hosting])
  useEffect(() => {
    if (!native) return
    post('desktop/settings', {
      startup: p.startup,
      tray: p.tray,
      hotkeys: !!inside,
      ptt: inside && p.ptt ? p.hotkey : '',
    }).catch((e) => notice(err(e)))
  }, [p.startup, p.tray, p.hotkey, p.ptt, !!inside])
  useEffect(() => {
    if (!inside) return
    function key(action: string) {
      if (action === 'mute') patch({ muted: !effective.muted })
      if (action === 'deafen') patch({ deaf: !p.deaf })
      if (action === 'up' || action === 'down') session?.voice.press(action === 'down')
    }
    function hot(e: Event) {
      key((e as CustomEvent<string>).detail)
    }
    function down(e: KeyboardEvent) {
      if (e.repeat) return
      if (e.code === p.hotkey) key('down')
      if (e.ctrlKey && e.shiftKey) {
        if (e.code === 'KeyM') key('mute')
        if (e.code === 'KeyD') key('deafen')
      }
    }
    function up(e: KeyboardEvent) {
      if (e.code === p.hotkey) key('up')
    }
    function blur() {
      key('up')
    }
    if (native) window.addEventListener('weavora-hotkey', hot)
    else {
      window.addEventListener('keydown', down)
      window.addEventListener('keyup', up)
      window.addEventListener('blur', blur)
    }
    return () => {
      window.removeEventListener('weavora-hotkey', hot)
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [inside, p, joinMuted])
  function toggleGame() {
    if (!session || !me) return
    if (game.current) {
      game.current.close()
      game.current = null
      busy(false)
      session.room.flags({ game: false })
      return
    }
    if (panel !== 'game') {
      open('game')
      return
    }
    close()
    busy(true)
    game.current = new GameLink(session.room, me.ip, (ok, error) => {
      if (current.current !== session) return
      busy(false)
      session.room.flags({ game: ok })
      if (!ok) game.current = null
      if (error) notice(error)
    })
  }
  function editInvite(text: string) {
    if (text.trim() !== joinText.trim()) pwd('')
    setGuestFirst(false)
    setJoin(text)
  }
  function join(text: string) {
    if (text.length > 64000) return notice('邀请过长')
    editInvite(text)
    open('join')
  }
  function create() {
    setName(p.name + '的房间')
    setMax(4)
    publish(false)
    open('create')
  }
  return (
    <main className={p.theme + (first ? ' first' : '')}>
      <Title notice={notice} quit={quit}>
        {!first && (
          <>
            {!inside && (
              <>
                <button
                  className={online ? 'network row' : 'network row offline'}
                  title="网络设置"
                  onClick={() => setting(2)}
                >
                  {online ? <Wifi size={16} /> : <WifiOff size={16} />}
                  {online ? '已联网' : '已离线'}
                </button>
                <i className="divider" />
                <button className="user" onClick={() => setting(0)}>
                  <Avatar user={p} size={28} />
                  <b>{p.name}</b>
                </button>
              </>
            )}
            <button title="设置" onClick={() => setting(0)}>
              <Gear />
            </button>
          </>
        )}
      </Title>
      {first ? (
        <div className="onboard">
          <div className="cover">
            <div>
              <span>WEAVORA　/　LITE</span>
              <h1>
                声入其境，
                <br />
                一起开黑。
              </h1>
            </div>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!p.name.trim() || /[\u202a-\u202e\u2066-\u2069]/.test(p.name))
                return notice('请填写有效昵称')
              patch({ name: p.name.trim() })
              setFirst(false)
            }}
          >
            <h1>欢迎来到织界</h1>
            <p>设置一个昵称，队友就能认出你。</p>
            <ProfileField value={p} patch={(v) => save({ ...p, ...v })} notice={notice} />
            <button className="btn primary full large" disabled={!p.name.trim()}>
              进入大厅
              <ArrowRight />
            </button>
            <small className="row">
              <ShieldCheck size={15} />
              无需注册，个人偏好仅保存在本机
            </small>
          </form>
        </div>
      ) : inside ? (
        <RoomView
          room={session.room}
          voice={session.voice}
          p={effective}
          patch={patch}
          notice={notice}
          invite={(mode) => open(mode === 'number' ? 'numberInvite' : 'invite')}
          settings={setting}
          leave={() => open('leave')}
          game={toggleGame}
          loading={loading}
        />
      ) : (
        <div className="home">
          <div className="hero">
            <span className="eyebrow row">
              <Compass size={16} /> 房间大厅
            </span>
            <h1>和队友一起开黑</h1>
            <div className="row">
              <button className="btn primary large" onClick={create}>
                <Plus />
                创建房间
              </button>
              <button className="btn glass large" onClick={() => join(joinText)}>
                <LogIn />
                加入房间
              </button>
            </div>
          </div>
          <form
            className="paste row"
            onSubmit={(e) => {
              e.preventDefault()
              join(joinText)
            }}
          >
            <Ticket size={20} />
            <input
              aria-label={p.lanMode ? '完整邀请' : '房间号或邀请'}
              value={joinText}
              onChange={(e) => setJoin(e.target.value)}
              placeholder={p.lanMode ? '粘贴完整邀请' : '输入九位房间号或粘贴完整邀请'}
              maxLength={64000}
            />
            <button
              type="button"
              className="link scan"
              title="扫描邀请"
              aria-label="扫描邀请"
              onClick={() => open('scan')}
            >
              <ScanLine size={18} />
              <span>扫码</span>
            </button>
            <i className="divider" />
            <button className="link">
              加入 <ArrowRight />
            </button>
          </form>
          {!p.lanMode ? (
            <InternetPanel stun={p.stun} sound={() => setting(1)} settings={() => setting(2)} />
          ) : (
            <section className="lan">
              <div className="row">
                <Cable />
                <h3>附近的房间</h3>
                <div className="grow" />
                <button className="link" onClick={() => patch({ lanMode: false, stun: defaultStun })}>
                  切回在线联机
                </button>
                {discovery ? (
                  <button
                    className="icon"
                    title="刷新"
                    onClick={async () => {
                      await refresh()
                      notice('已刷新附近的房间')
                    }}
                  >
                    <RefreshCw size={16} />
                  </button>
                ) : (
                  <button className="link" onClick={() => setting(2)}>
                    网络设置
                    <ChevronRight size={15} />
                  </button>
                )}
              </div>
              {lan.rooms?.length ? (
                <div className="list">
                  {lan.rooms.map((r) => (
                    <button className="row" key={r.address} onClick={() => join(r.address + '#' + r.invite)}>
                      <Gamepad2 />
                      <b>{r.name}</b>
                      <div className="grow" />
                      加入
                      <ChevronRight />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="empty">
                  <span>
                    <Radar size={27} />
                  </span>
                  <div>
                    <strong>
                      {lan.warning ||
                        (!native
                          ? '请使用 Windows 客户端查找附近的房间'
                          : !discovery
                            ? '已关闭附近房间搜索'
                            : '暂未发现附近的房间')}
                    </strong>
                    <p>{discovery ? '同一网络内公开的房间会显示在这里' : '你可以粘贴邀请信息直接加入房间'}</p>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {(panel === 'settings' || panel === 'inviteNetwork') && (
        <Preferences
          settings={effective}
          patch={patch}
          notice={notice}
          close={panel === 'inviteNetwork' ? () => open('manualInvite') : close}
          initial={panel === 'inviteNetwork' ? 2 : page}
          voice={session?.voice}
          ip={me?.game ? me.ip : ''}
        />
      )}
      {panel === 'scan' && <Scan close={close} done={join} notice={notice} />}
      {(panel === 'create' || panel === 'join') && (
        <Modal title={panel === 'create' ? '创建房间' : '加入房间'} close={close}>
          <form
            className={panel === 'join' ? 'join-form' : 'create-form'}
            onSubmit={(e) => {
              e.preventDefault()
              begin(panel === 'create')
            }}
          >
            {panel === 'create' ? (
              <>
                <div className="create-fields">
                  <label className="field">
                    房间名称
                    <input
                      autoFocus
                      required
                      value={name}
                      maxLength={48}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    人数上限
                    <select value={max} onChange={(e) => setMax(+e.target.value)}>
                      {Array.from({ length: 11 }, (_, i) => (
                        <option key={i} value={i + 2}>
                          {i + 2} 人{i === 2 ? '（推荐）' : i > 2 ? ' · 实验性' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {discovery && lan.local && (
                  <Toggle label="让同一网络的玩家看到房间" value={broadcast} onChange={publish} />
                )}
                {broadcast && (
                  <small>同一网络里的人都能看到房间名和邀请，可能包括 VPN 用户。建议设置密码。</small>
                )}
              </>
            ) : (
              <>
                <div className="row join-title">
                  <label htmlFor="join-info">{p.lanMode ? '邀请信息' : '房间号或邀请'}</label>
                  <button type="button" className="link" onClick={() => open('scan')}>
                    <ScanLine size={16} />
                    扫描邀请
                  </button>
                </div>
                <textarea
                  id="join-info"
                  rows={2}
                  autoFocus
                  required
                  placeholder={p.lanMode ? '粘贴房主发来的邀请' : '九位房间号或房主发来的邀请'}
                  maxLength={64000}
                  value={joinText}
                  onChange={(e) => editInvite(e.target.value)}
                />
                {number ? (
                  <div className="invite-origin">
                    {p.lanMode ? (
                      <small className="diagnostic-error">请在大厅切回在线联机，再用房间号加入。</small>
                    ) : p.center ? (
                      <>
                        <div className="row join-source">
                          邀请服务<b dir="ltr">{new URL(p.center).host}</b>
                        </div>
                        <small>申请后，请和房主核对六位校验码。</small>
                        {p.center.startsWith('ws:') && (
                          <small className="diagnostic-error">连接未加密，邀请信息可能被窃取或篡改。</small>
                        )}
                      </>
                    ) : (
                      <small className="diagnostic-error">请先在网络设置中检查中心服务器地址。</small>
                    )}
                  </div>
                ) : partialNumber ? (
                  <small aria-live="polite">还差 {9 - numberDigits(joinText).length} 位数字</small>
                ) : typeof target === 'string' ? (
                  <p className="diagnostic-error">{target}</p>
                ) : (
                  target && (
                    <>
                      <div className="invite-origin">
                        <div className="row join-source">
                          本次邀请来自<b dir="ltr">{target.host}</b>
                        </div>
                        {!p.lanMode && target.url.startsWith('ws:') && (
                          <small className="diagnostic-error">连接未加密，邀请信息可能被窃取或篡改。</small>
                        )}
                        {!p.lanMode && <small>请核对地址，确认后仅本次使用该服务。</small>}
                      </div>
                      <AddressHint value={target.url} />
                    </>
                  )
                )}

                {manualWAN && (
                  <>
                    <Toggle label="由我发起连接" value={guestFirst} onChange={setGuestFirst} />
                    <small>只有你建房时才能连上？试试这个选项。房主需要再发一次确认码。</small>
                  </>
                )}
              </>
            )}
            <label className="field">
              房间密码（可选）
              <input
                type="password"
                autoComplete="off"
                placeholder={panel === 'create' ? '留空则无需密码' : '有密码时填写'}
                value={password}
                onChange={(e) => pwd(e.target.value)}
                maxLength={128}
              />
            </label>
            {panel === 'create' && !p.lanMode && !server && (
              <small>你已选择手动邀请。建房后需要和队友互发邀请码。</small>
            )}
            {panel === 'create' &&
              (server.startsWith('ws:') || (publicSignals && p.center.startsWith('ws:'))) && (
                <p className="diagnostic-error">
                  邀请服务连接未加密，邀请信息可能被窃取或篡改。{publicSignals && '请核对校验码。'}
                </p>
              )}
            {p.lanMode ? (
              <small>仅限同一网络。要邀请异地队友，请在大厅切回在线联机。</small>
            ) : (
              !p.stun && (
                <p className="diagnostic-error">
                  联机辅助已关闭，可能连不上异地队友。{' '}
                  <button type="button" className="link" onClick={() => patch({ stun: defaultStun })}>
                    开启联机辅助
                  </button>
                </p>
              )
            )}
            <div className="room-privacy">
              {(panel === 'create' || (!!joinText.trim() && !invalidInvite)) &&
                ((panel === 'join' && muteOnJoin) || p.muted ? (
                  <div className="row hint">
                    <ShieldCheck size={16} />
                    进房时麦克风和游戏联机均关闭。
                  </div>
                ) : (
                  <div className="row hint mic-notice">
                    <Mic size={16} />
                    {p.ptt ? '进房后按住快捷键即可说话。' : '进房后会自动开麦。'}
                  </div>
                ))}
              <div className="row hint">
                <ShieldAlert size={16} />
                只和信任的人组队，队友可能看到你的 IP 地址。
              </div>
              <div className="row hint">
                <Waypoints size={16} />
                队友间直连失败时，可能会用你的带宽自动中转。
              </div>
              {!p.lanMode && (p.stun || (panel === 'create' && server) || (panel === 'join' && !manual)) && (
                <details>
                  <summary>连接与隐私</summary>
                  {panel === 'create' && publicSignals && (
                    <p>
                      织界会向中心服务器申请房间号，并通过邀请服务帮队友加入。可在网络设置中改为手动邀请。
                    </p>
                  )}
                  {panel === 'create' && !publicSignals && server && (
                    <p>本次使用自定义邀请服务　{new URL(server).host}</p>
                  )}
                  {panel === 'join' && !manual && (
                    <p>使用房间号或链接时，织界会联系对应的邀请服务，帮助你找到房主。</p>
                  )}
                  {p.stun && (
                    <p>
                      {p.stun === defaultStun
                        ? '默认使用小米、芒果 TV 和哔哩哔哩提供的联机辅助'
                        : '已启用自选的联机辅助服务'}
                      。服务方能看到你的 IP 地址，可在网络设置中关闭此功能。
                    </p>
                  )}
                </details>
              )}
            </div>
            <button
              className="primary btn full large"
              disabled={panel === 'create' ? !name.trim() : !joinText.trim() || invalidInvite}
            >
              {panel === 'create' ? '创建并进入' : '确认加入'}
              <ArrowRight />
            </button>
          </form>
        </Modal>
      )}
      {panel === 'number' && number && (
        <NumberJoin
          center={p.center}
          number={number}
          close={close}
          retry={() => {
            pwd('')
            open('join')
          }}
          join={(invite) => begin(false, invite)}
        />
      )}
      {session && s && (s.phase === 'joining' || s.phase === 'waiting') && (
        <Waiting
          room={session.room}
          s={s}
          allowLocal={p.lanMode}
          close={() => void leave()}
          notice={notice}
          manual={() => {
            leave()
            join('')
          }}
        />
      )}
      {problem && !panel && (
        <ConnectionProblem
          issue={problem}
          notice={notice}
          host={!!inside}
          close={() => setProblem(undefined)}
          settings={() => {
            setProblem(undefined)
            setting(2)
          }}
          retry={() => {
            setProblem(undefined)
            if (inside) open('invite')
            else join('')
          }}
        />
      )}
      {inviting && hosting && session && (
        <Invite
          room={session.room}
          lan={s.manualOnly ? emptyLAN : lan}
          initialTab={panel === 'manualInvite' ? 'manual' : panel === 'numberInvite' ? 'auto' : undefined}
          server={s.manualOnly ? '' : s.signalUrl || server}
          publicSignals={s.publicSignals ?? publicSignals}
          allowLocal={p.lanMode}
          broadcast={session.broadcast}
          enableStun={() => patch({ stun: defaultStun })}
          networkSettings={() => open('inviteNetwork')}
          notice={notice}
          close={close}
        />
      )}
      {inside && hosting && s.requests?.[0] && (!panel || inviting) && (
        <NumberApproval
          key={s.requests[0].id}
          request={s.requests[0]}
          full={s.members.length >= s.max}
          reply={(allow) => session.room.decide(s.requests![0].id, allow)}
        />
      )}
      {panel === 'leave' && s && (
        <Modal title="离开房间？" close={close}>
          {hosting && (
            <p>
              {s.members.length === 1
                ? '你是最后一位成员，离开后房间会关闭。'
                : s.members.some((member) => member.id !== s.me && member.status === 'connected')
                  ? '在线队友会自动接任房主。想回来时，请向新房主索取邀请。'
                  : '当前没有在线队友可以接任房主。'}
            </p>
          )}
          <p>你的语音和游戏联机会断开，本机的聊天记录会清除。</p>
          <div className="row actions">
            <button className="btn" onClick={close}>
              取消
            </button>
            <button className="btn danger" onClick={() => void leave()}>
              确认离开
            </button>
          </div>
        </Modal>
      )}
      {panel === 'game' && (
        <Modal title="游戏联机" close={close}>
          <div className="invite-origin">
            <span>我的游戏地址</span>
            <b>{me?.ip}</b>
            <small>双方开启后，在游戏里输入开服队友的游戏地址。只聊天或开麦无需开启。</small>
          </div>
          <p>
            开启后，已开启联机的队友可能访问你电脑上开放的游戏和其他网络服务。请只和信任的人联机，并保持防火墙开启。
          </p>
          {native ? (
            <>
              <p>需要 Windows 管理员授权，离开房间后自动关闭联机。</p>
              <details className="game-details">
                <summary>查看技术细节</summary>
                <p>
                  织界使用 Wintun 为本房间创建临时虚拟网卡。游戏地址是你的虚拟
                  IP，部分游戏还需要填写端口。联机测试只在虚拟 IP 的 UDP 45320 端口响应队友。
                </p>
              </details>
              <button className="btn primary full" onClick={toggleGame}>
                授权并开启联机
              </button>
            </>
          ) : (
            <p>请在 Windows 电脑版中开启游戏联机。</p>
          )}
        </Modal>
      )}
      {toast && <Toast text={toast} />}
    </main>
  )
}
function Toast({ text }: { text: string }) {
  const [target, set] = useState<Element>(document.body)
  useEffect(() => {
    const track = () => set(document.querySelector('dialog[open]') || document.body)
    track()
    const observer = new MutationObserver(track)
    observer.observe(document.body, { subtree: true, childList: true })
    return () => observer.disconnect()
  }, [])
  return createPortal(
    <div role="status" className="toast">
      {text}
    </div>,
    target,
  )
}
createRoot(document.getElementById('root')!).render(<App />)
