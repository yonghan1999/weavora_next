import { useEffect, useState, useRef } from 'react'
import {
  ArrowRight,
  Camera,
  Clipboard,
  FileImage,
  LoaderCircle,
  RefreshCw,
  ScanLine,
  ShieldCheck,
} from 'lucide-react'
import type { ConnectionIssue, InviteStatus, RoomEngine, RoomState } from './contract'
import { joinLink } from './inviteLink'
import { NumberCard } from './NumberInvite'
import { type LAN } from './platform'
import { endpointScope, internetEndpoint } from './stun'
import { Modal, type Notice, CopyButton, err } from './shared'

export function Scan({
  done,
  close,
  notice,
}: {
  done: (code: string) => void
  close: () => void
  notice: Notice
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [active, set] = useState(false)
  const live = useRef(true)
  useEffect(() => {
    return () => {
      live.current = false
      ;(video.current?.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop())
    }
  }, [])
  const stream = useRef<MediaStream | null>(null)
  useEffect(() => () => stream.current?.getTracks().forEach((t) => t.stop()), [])
  async function decode(source: CanvasImageSource, w: number, h: number) {
    const { default: jsQR } = await import('jsqr')
    const c = document.createElement('canvas'),
      scale = Math.min(1, 1800 / Math.max(w, h))
    c.width = w * scale
    c.height = h * scale
    const ctx = c.getContext('2d')!
    ctx.drawImage(source, 0, 0, c.width, c.height)
    const code = jsQR(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height)
    if (code && live.current) {
      done(code.data)
      return true
    }
    return false
  }
  async function camera() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 } },
      })
      if (!live.current) {
        s.getTracks().forEach((t) => t.stop())
        return
      }
      stream.current = s
      const el = video.current!
      el.srcObject = s
      await el.play()
      set(true)
      async function read() {
        if (!live.current) return
        if (el.videoWidth && (await decode(el, el.videoWidth, el.videoHeight))) return
        setTimeout(read, 350)
      }
      await read()
    } catch {
      notice('无法打开摄像头，请检查权限或选择图片')
    }
  }
  return (
    <Modal title="扫描邀请二维码" close={close}>
      <video ref={video} playsInline muted hidden={!active} />
      {!active && (
        <button className="btn primary full" onClick={camera}>
          <Camera />
          打开摄像头
        </button>
      )}
      <label className="btn full">
        <FileImage />
        从图片识别
        <input
          type="file"
          hidden
          accept="image/*"
          onChange={async (e) => {
            const f = e.target.files?.[0]
            if (!f) return
            e.target.value = ''
            try {
              const b = await createImageBitmap(f)
              const ok = await decode(b, b.width, b.height)
              b.close()
              if (!ok) notice('未识别到二维码，请选择清晰的原图')
            } catch {
              notice('图片读取失败')
            }
          }}
        />
      </label>
    </Modal>
  )
}
function QR({ text, notice }: { text: string; notice: Notice }) {
  const [image, set] = useState('')
  useEffect(() => {
    let cancel = false
    set('')
    import('qrcode')
      .then((q) => q.toDataURL(text, { errorCorrectionLevel: 'L', width: 900, margin: 4 }))
      .then((src) => {
        if (!cancel) set(src)
      })
      .catch(() => notice('内容过长，请直接复制邀请'))
    return () => {
      cancel = true
    }
  }, [text])
  return image ? <img className="qr" src={image} alt="邀请二维码" /> : null
}
export function Code({ text, label, notice }: { text: string; label: string; notice: Notice }) {
  const [show, set] = useState(false)
  return (
    <>
      <div className="code row">
        <input aria-label={label} readOnly value={text} onFocus={(e) => e.target.select()} />
        {text.length <= 2950 && (
          <button className="icon" type="button" title="显示二维码" onClick={() => set(!show)}>
            <ScanLine />
          </button>
        )}
        <CopyButton text={text} label={'复制' + label} notice={notice} />
      </div>
      {show && <QR text={text} notice={notice} />}
    </>
  )
}
function AnswerTime({ deadline, label = '应答' }: { deadline: number; label?: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  return (
    <small>
      {label}窗口剩余 {seconds} 秒。网络映射可能提前失效，请尽快发送。
    </small>
  )
}

export function ConnectionProblem({
  issue,
  notice,
  host,
  close,
  settings,
  retry,
}: {
  issue: ConnectionIssue
  notice: Notice
  host: boolean
  close: () => void
  settings: () => void
  retry: () => void
}) {
  return (
    <Modal title={issue.title} close={close}>
      <h4>本次交换的公网候选</h4>
      <p>{issue.candidates}</p>
      <p>{issue.advice}</p>
      <CopyButton
        label="复制脱敏诊断"
        notice={notice}
        text={[issue.title, issue.candidates, issue.advice].join('\n')}
      />
      <div className="row actions">
        <button className="link" onClick={settings}>
          网络设置
        </button>
        <button className="btn primary" onClick={retry}>
          <RefreshCw /> {host ? '重新邀请' : '粘贴新邀请'}
        </button>
      </div>
    </Modal>
  )
}

function ConfirmConnection({
  room,
  notice,
  busy,
  setBusy,
  close,
}: {
  room: RoomEngine
  notice: Notice
  busy: boolean
  setBusy: (value: boolean) => void
  close?: () => void
}) {
  const [code, setCode] = useState('')
  const guest = !!room.state.guestRequest
  const disabled = busy || (!guest && !room.state.invite)
  return (
    <form
      className="code row"
      onSubmit={async (e) => {
        e.preventDefault()
        if (disabled || !code.trim()) return
        try {
          setBusy(true)
          await room.accept(code.trim())
          if (!room.state.hostResponse) close?.()
        } catch (e) {
          notice(err(e))
        } finally {
          setBusy(false)
        }
      }}
    >
      <Clipboard />
      <input
        aria-label={guest ? '房主确认码' : '应答或连接请求'}
        placeholder={guest ? '在这里粘贴房主确认码' : '在这里粘贴应答'}
        autoComplete="off"
        disabled={disabled}
        maxLength={64000}
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <button className="btn primary" disabled={disabled || !code.trim()}>
        确认连接
        {busy && code ? <LoaderCircle className="spin" /> : <ArrowRight />}
      </button>
    </form>
  )
}

export function Waiting({
  room,
  s,
  allowLocal,
  manual,
  close,
  notice,
}: {
  room: RoomEngine
  s: RoomState
  allowLocal: boolean
  manual: () => void
  close: () => void
  notice: Notice
}) {
  const [busy, setBusy] = useState(false)
  const title = s.guestRequest ? '由我发起连接' : s.answer ? '把应答发回给房主' : '正在加入房间'
  return (
    <Modal title={title} close={close}>
      {s.guestRequest ? (
        <>
          <h4>1　把连接请求发给房主</h4>
          <p>请房主在「邀请队友」的应答框中粘贴请求，点击「确认连接」，再把确认码发回给你。</p>
          <Code text={s.guestRequest} label="连接请求" notice={notice} />
          {s.answerDeadline && <AnswerTime label="确认" deadline={s.answerDeadline} />}
          <h4>2　粘贴房主发回的确认码</h4>
          <ConfirmConnection room={room} notice={notice} busy={busy} setBusy={setBusy} />
        </>
      ) : (
        s.answer && (
          <>
            <p>把应答发给房主，让对方粘贴并点击「确认连接」。请保持此窗口打开。</p>
            {!allowLocal && !s.hostHasPublicCandidate && (
              <p>房主没有公网候选，将尝试通过你的公网候选建立连接。</p>
            )}
            {!allowLocal && s.answerStatus !== 'public' && (
              <p>你没有公网候选，将尝试主动连接房主的公网地址。</p>
            )}
            <Code text={s.answer} label="应答" notice={notice} />
            {s.answerDeadline && <AnswerTime deadline={s.answerDeadline} />}
          </>
        )
      )}
      <p className="row">
        <LoaderCircle className="spin" />
        {s.error || s.progress}
      </p>
      {!allowLocal && s.phase === 'joining' && s.error && (
        <>
          <p>正在重新连接信令服务。也可以请房主切换到「手动交换」，发送以 WV1. 开头的邀请。</p>
          <button className="btn full" onClick={manual}>
            改用手动邀请
          </button>
        </>
      )}
      <button className="btn full" onClick={close}>
        取消加入
      </button>
    </Modal>
  )
}
export function AddressHint({ value, allowLocal }: { value: string; allowLocal: boolean }) {
  const scope = endpointScope(value)
  if (allowLocal && internetEndpoint(value))
    return <p className="diagnostic-error">当前仅限本地，请先切回跨网联机再使用公网邀请。</p>
  if (scope === 'local')
    return <p className="diagnostic-error">这是本机回环地址，其他电脑无法使用。请改用手动交换。</p>
  if (scope === 'private')
    return (
      <p className="diagnostic-error">
        {allowLocal
          ? '这是内网地址，仅适用于同一局域网或互通的专网。'
          : '这是内网地址，跨网无法使用。请房主发送以 WV1. 开头的邀请或公网信令邀请。'}
      </p>
    )
  if (!allowLocal && /^ws:\/\//i.test(value.trim()))
    return <p className="diagnostic-error">跨网邀请需要加密的 WSS 地址，请房主重新发送邀请。</p>
  if (scope === 'public')
    return <p>该地址使用公网 IP，队友仍需能访问此 TCP 端口。若连接失败，请改用手动交换。</p>
  if (scope === 'domain') return <p>队友需要能访问信令服务。语音、消息和游戏数据仍由成员直连传输。</p>
  return null
}

const inviteHints: Record<InviteStatus, string> = {
  public: '邀请已包含公网候选地址。双方交换后会尝试直连，严格 NAT 仍可能阻止连接。',
  off: 'STUN 已关闭，邀请中没有公网地址。',
  private: 'STUN 只返回了非公网地址。请尝试其他节点或网络。',
  timeout: '等待公网地址超时。请检查 UDP 网络或更换节点。',
  unreachable: 'STUN 请求出错，未获得公网地址。请检测节点或检查网络权限。',
  'no-mapping': '本次未获得公网地址。请检测节点或尝试其他网络。',
}

function inviteHint(status: InviteStatus, families: RoomState['inviteFamilies']) {
  if (status !== 'public' || !families?.length) return inviteHints[status]
  if (families.includes('IPv4') && families.includes('IPv6'))
    return '已准备 IPv4 和 IPv6 公网候选。双方都支持这两种协议时，优先尝试 IPv6，连不上会自动尝试 IPv4。队友只支持 IPv4 时，直接尝试 IPv4。'
  return `这份邀请仅含 ${families[0]} 公网候选。交换后会尝试直连，能否连通取决于双方网络。`
}

export function Invite({
  room,
  lan,
  server,
  publicSignals,
  manual,
  allowLocal,
  broadcast,
  enableStun,
  networkSettings,
  close,
  notice,
}: {
  room: RoomEngine
  lan: LAN
  server: string
  publicSignals: boolean
  manual: boolean
  allowLocal: boolean
  broadcast: boolean
  enableStun: () => void
  networkSettings: () => void
  close: () => void
  notice: Notice
}) {
  const s = room.state
  const [busy, setBusy] = useState(false)
  const autoAvailable = allowLocal ? !!lan.local : internetEndpoint(server)
  const preferred = autoAvailable && (allowLocal ? broadcast : !s.error)
  const [tab, setTab] = useState(
    !manual && !s.invite && s.hostResponse === undefined && preferred ? 'auto' : 'manual',
  )
  const [target, setTarget] = useState('')
  const reverse = !allowLocal && s.invite && s.inviteStatus !== 'public'
  const awaitingGuest = useRef(false)
  useEffect(() => {
    if (s.hostResponse) awaitingGuest.current = true
    else if (awaitingGuest.current) close()
  }, [s.hostResponse])
  async function generate() {
    awaitingGuest.current = false
    setBusy(true)
    try {
      await room.offer()
    } catch (e) {
      notice(err(e))
    } finally {
      setBusy(false)
    }
  }
  const started = useRef(false)
  useEffect(() => {
    if (tab === 'manual' && !s.invite && s.hostResponse === undefined && !started.current) {
      started.current = true
      generate()
    }
  }, [tab])
  const address = allowLocal ? (lan.addresses.includes(target) ? target : lan.addresses[0]) : server
  const credential = allowLocal ? s.lanCode : s.code
  const link = !allowLocal && s.link && joinLink(server, s.code)
  return (
    <Modal title="邀请队友" close={close}>
      {autoAvailable ? (
        <div className="tabs">
          <button className={tab === 'manual' ? 'on' : ''} onClick={() => setTab('manual')}>
            手动交换
          </button>
          <button className={tab === 'auto' ? 'on' : ''} onClick={() => setTab('auto')}>
            {allowLocal ? '局域网直连' : '自动邀请'}
          </button>
        </div>
      ) : (
        <>
          <h3>{allowLocal ? '本地直连' : '跨网邀请'} · 手动交换</h3>
          {!allowLocal && <small>下次建房前可在「高级网络设置」配置织界信令服务，直接发送邀请链接。</small>}
        </>
      )}
      {tab === 'manual' && s.hostResponse === '' ? (
        <p className="row" aria-live="polite">
          <LoaderCircle className="spin" />
          正在生成确认码…
        </p>
      ) : tab === 'manual' && s.hostResponse ? (
        <>
          <h4>3　把确认码发回给这位队友</h4>
          <p>请队友粘贴确认码并点击「确认连接」。等待期间可以关闭此窗口，点「邀请队友」可再次查看。</p>
          <Code text={s.hostResponse} label="确认码" notice={notice} />
          {s.answerDeadline && <AnswerTime label="确认" deadline={s.answerDeadline} />}
          <p className="row">
            <LoaderCircle className="spin" />
            {s.progress}
          </p>
          <button className="link" title="重新生成邀请" disabled={busy} onClick={generate}>
            <RefreshCw />
            作废确认码并重新生成邀请
          </button>
        </>
      ) : tab === 'manual' ? (
        <>
          {!allowLocal && s.invite && s.inviteStatus && (
            <div aria-live="polite">
              <p className={s.inviteStatus === 'public' ? '' : 'diagnostic-error'}>
                {inviteHint(s.inviteStatus, s.inviteFamilies)}
              </p>
              {s.inviteStatus !== 'public' && (
                <div className="row">
                  <button
                    className="link"
                    disabled={busy}
                    onClick={() => {
                      if (s.inviteStatus === 'off') enableStun()
                      void generate()
                    }}
                  >
                    {s.inviteStatus === 'off' ? '启用国内节点并重新生成' : '重新收集并生成邀请'}
                  </button>
                  <button className="link" disabled={busy} onClick={networkSettings}>
                    检测或更换节点
                  </button>
                </div>
              )}
            </div>
          )}
          <h4>
            1　{reverse ? '尝试反向邀请' : '将邀请发给一位好友'}{' '}
            <button className="icon" disabled={busy} title="重新生成邀请" onClick={generate}>
              <RefreshCw />
            </button>
          </h4>
          {reverse && <p>仅当队友有可达的公网候选时，房主才能通过这份邀请主动连接队友。</p>}
          {s.invite ? (
            <Code text={s.invite} label="邀请" notice={notice} />
          ) : (
            <button className="btn full" disabled={busy} onClick={generate}>
              {busy ? (
                <>
                  <LoaderCircle className="spin" />
                  正在收集连接地址…
                </>
              ) : (
                '生成新邀请'
              )}
            </button>
          )}
          <small>每人一份，10 分钟有效。重新生成会撤销上一份未用邀请。</small>
          <h4>2　粘贴队友发来的{allowLocal ? '应答' : '应答或连接请求'}并确认</h4>
          <ConfirmConnection
            key={s.invite}
            room={room}
            notice={notice}
            busy={busy}
            setBusy={setBusy}
            close={close}
          />
        </>
      ) : autoAvailable && address && credential ? (
        <>
          {publicSignals && <NumberCard number={s.number} error={s.numberError} notice={notice} />}
          {!allowLocal && <small>本次信令节点　{new URL(address).host}</small>}
          {allowLocal && (
            <label className="field">
              连接地址
              <select value={address} onChange={(e) => setTarget(e.target.value)}>
                {lan.addresses.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
          )}
          {link ? (
            <>
              <h4>发送一条链接，好友确认后自动直连</h4>
              <Code text={link} label="邀请链接" notice={notice} />
              <small>网页可读取链接凭据，请只用可信服务。便携版可直接粘贴。密码请单独发送。</small>
              <details className="legacy-invite">
                <summary>使用旧版客户端的好友</summary>
                <Code text={address + '#' + credential} label="完整邀请" notice={notice} />
                {publicSignals && (
                  <>
                    <small>已配置同一信令服务时可用短码</small>
                    <Code text={s.code} label="短码" notice={notice} />
                  </>
                )}
              </details>
            </>
          ) : (
            <>
              {publicSignals && <p>此节点使用完整邀请。让队友直接粘贴到大厅，无需打开第三方网页。</p>}
              <AddressHint value={address} allowLocal={allowLocal} />
              <Code text={address + '#' + credential} label="邀请" notice={notice} />
            </>
          )}
          {!allowLocal && !(publicSignals && link) && (
            <>
              <h4>已配置相同信令服务的好友也可用短码</h4>
              <Code text={s.code} label="短码" notice={notice} />
            </>
          )}
        </>
      ) : (
        <p>
          {s.signalError ||
            s.error ||
            (allowLocal
              ? '暂未获得局域网地址，可切换到「手动交换」。'
              : '正在连接信令服务… 也可切换到「手动交换」。')}
        </p>
      )}
      <div className="row hint">
        <ShieldCheck />
        仅分享给信任的人。P2P 可能向对方暴露公网 IP。
      </div>
      <button
        className="link"
        disabled={busy}
        onClick={() => {
          awaitingGuest.current = false
          room.revoke()
          notice('已撤销此前的邀请')
        }}
      >
        撤销全部邀请
      </button>
    </Modal>
  )
}
