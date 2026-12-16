import { useEffect, useState, useRef } from 'react'
import {
  ArrowRight,
  Camera,
  CircleAlert,
  Clipboard,
  FileImage,
  LoaderCircle,
  Link2,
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
          <button
            className="icon"
            type="button"
            title="显示二维码"
            aria-expanded={show}
            onClick={() => set(!show)}
          >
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
      {label}窗口剩余 {seconds} 秒。请尽快发送，保持窗口打开。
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
      <p className="invite-failure row">
        <CircleAlert />
        {issue.advice}
      </p>
      <details className="invite-details">
        <summary>连接详情</summary>
        <p>本次连接使用的公网地址类型</p>
        <p>{issue.candidates}</p>
        <CopyButton
          label="复制诊断信息"
          notice={notice}
          text={[issue.title, issue.candidates, issue.advice].join('\n')}
        />
        <small>不会复制 IP 地址、邀请码或密码。</small>
      </details>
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
          <Step n={1}>把连接请求发给房主</Step>
          <p>房主在「邀请队友」里粘贴请求，点「确认连接」后发回确认码。</p>
          <Code text={s.guestRequest} label="连接请求" notice={notice} />
          {s.answerDeadline && <AnswerTime label="确认" deadline={s.answerDeadline} />}
          <Step n={2}>粘贴房主发回的确认码</Step>
          <ConfirmConnection room={room} notice={notice} busy={busy} setBusy={setBusy} />
        </>
      ) : (
        s.answer && (
          <>
            <p>复制下方应答发给房主，请对方粘贴后点「确认连接」。</p>
            {!allowLocal && (!s.hostHasPublicCandidate || s.answerStatus !== 'public') && (
              <p>一方的网络受限，织界会自动尝试从另一方连接。</p>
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
          <p>请房主在「邀请队友」里切换到「手动交换」，把新邀请发给你。</p>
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
export function AddressHint({ value }: { value: string }) {
  const scope = endpointScope(value)
  if (scope === 'local')
    return <p className="diagnostic-error">这份邀请只能在本机使用，请改用「手动交换」。</p>
  if (scope === 'private')
    return <p className="diagnostic-error">这份邀请通常只有连着同一个路由器的队友能用。</p>
  if (scope === 'public' || scope === 'domain')
    return <small className="invite-note">邀请服务只帮你们进房，语音、聊天和游戏数据不经过它。</small>
  return null
}

const inviteHints: Record<Exclude<InviteStatus, 'public'>, string> = {
  off: '联机辅助已关闭，异地队友可能连不上。',
  private: '目前只找到了本地网络，异地队友可能连不上。',
  timeout: '检查网络超时，可以换个网络再试。',
  unreachable: '联机辅助暂时不可用，请检查网络。',
  'no-mapping': '当前网络可能限制联机，可以换个网络再试。',
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <h4 className="invite-step row">
      <span>{n}</span>
      {children}
    </h4>
  )
}

export function Invite({
  room,
  lan,
  server,
  publicSignals,
  initialTab,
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
  initialTab?: 'auto' | 'manual'
  allowLocal: boolean
  broadcast: boolean
  enableStun: () => void
  networkSettings: () => void
  close: () => void
  notice: Notice
}) {
  const s = room.state
  const [busy, setBusy] = useState(false)
  const addresses = lan.addresses.filter((value) => endpointScope(value) === 'private')
  const autoAvailable = allowLocal ? !!lan.local && addresses.length > 0 : internetEndpoint(server)
  const preferred = autoAvailable && (allowLocal ? broadcast : !s.error)
  const [tab, setTab] = useState(
    initialTab ?? (!s.invite && s.hostResponse === undefined && preferred ? 'auto' : 'manual'),
  )
  const [target, setTarget] = useState('')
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
  const address = allowLocal ? (addresses.includes(target) ? target : addresses[0]) : server
  const credential = allowLocal ? s.lanCode : s.code
  const link = !allowLocal && s.link && joinLink(server, s.code)
  return (
    <Modal title="邀请队友" close={close}>
      {autoAvailable ? (
        <div className="tabs">
          <button
            aria-pressed={tab === 'auto'}
            className={tab === 'auto' ? 'on' : ''}
            onClick={() => setTab('auto')}
          >
            {allowLocal ? '附近邀请' : '自动邀请'}
          </button>
          <button
            aria-pressed={tab === 'manual'}
            className={tab === 'manual' ? 'on' : ''}
            onClick={() => setTab('manual')}
          >
            手动交换
          </button>
        </div>
      ) : (
        <small>手动交换 · 每位队友需要一份单独的邀请</small>
      )}
      {tab === 'manual' && s.hostResponse === '' ? (
        <p className="row" aria-live="polite">
          <LoaderCircle className="spin" />
          正在生成确认码…
        </p>
      ) : tab === 'manual' && s.hostResponse ? (
        <>
          <Step n={3}>把确认码发回给这位队友</Step>
          <p>请队友粘贴后点「确认连接」。关闭窗口后，仍可从「邀请队友」查看。</p>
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
          <Step n={1}>
            把邀请发给一位队友
            <button className="icon" disabled={busy} title="重新生成邀请" onClick={generate}>
              <RefreshCw size={16} />
            </button>
          </Step>
          {s.invite ? (
            <Code text={s.invite} label="邀请" notice={notice} />
          ) : (
            <button className="btn full" disabled={busy} onClick={generate}>
              {busy ? (
                <>
                  <LoaderCircle className="spin" />
                  正在生成邀请…
                </>
              ) : (
                '生成新邀请'
              )}
            </button>
          )}
          <small>10 分钟内有效。重新生成后，上一份未用的邀请会失效。</small>
          <Step n={2}>粘贴队友发回的{allowLocal ? '应答' : '应答或连接请求'}</Step>
          <ConfirmConnection
            key={s.invite}
            room={room}
            notice={notice}
            busy={busy}
            setBusy={setBusy}
            close={close}
          />
          {!allowLocal &&
            s.invite &&
            s.inviteStatus &&
            (s.inviteStatus !== 'public' ? (
              <div className="invite-trouble" aria-live="polite">
                <span className="row">
                  <CircleAlert size={16} />
                  {inviteHints[s.inviteStatus]}
                </span>
                <div className="row">
                  <button
                    className="link"
                    disabled={busy}
                    onClick={() => {
                      if (s.inviteStatus === 'off') enableStun()
                      void generate()
                    }}
                  >
                    {s.inviteStatus === 'off' ? '开启辅助并重新生成' : '再试一次'}
                  </button>
                  <button className="link" disabled={busy} onClick={networkSettings}>
                    检查网络
                  </button>
                </div>
              </div>
            ) : (
              <details className="invite-details">
                <summary>连接详情</summary>
                <p>可用的公网地址类型　{s.inviteFamilies?.join(' / ') || '已获取'}</p>
                {s.inviteFamilies?.length === 2 && <p>双方都支持时先试 IPv6，连不上会自动尝试 IPv4。</p>}
              </details>
            ))}
        </>
      ) : autoAvailable && address && credential ? (
        <>
          {publicSignals && <NumberCard number={s.number} error={s.numberError} notice={notice} />}
          {allowLocal ? (
            <label className="field">
              连接地址
              <select value={address} onChange={(e) => setTarget(e.target.value)}>
                {addresses.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <h4 className="row invite-share">
              <Link2 size={16} />
              {s.number && '也可以'}
              {link ? '分享链接' : '发送完整邀请'}
            </h4>
          )}
          <Code
            text={link || address + '#' + credential}
            label={link ? '邀请链接' : '邀请'}
            notice={notice}
          />
          {allowLocal ? (
            <AddressHint value={address} />
          ) : (
            <>
              <small className="invite-note">
                {link
                  ? '网页能读取邀请。只在可信页面打开，也可以粘贴到大厅。'
                  : '让队友把整段邀请粘贴到大厅，或扫描二维码。'}
              </small>
              <small className="invite-endpoint">
                邀请服务　<b dir="ltr">{new URL(address).host}</b>
                {address.startsWith('ws:') && (
                  <span className="diagnostic-error">未加密，连接信息可能被截获或篡改。</span>
                )}
              </small>
            </>
          )}
        </>
      ) : (
        <p className="row invite-loading" aria-live="polite">
          {s.signalError || s.error ? <CircleAlert /> : <LoaderCircle className="spin" />}
          {s.signalError ||
            s.error ||
            (allowLocal
              ? '暂时找不到同一网络的队友，可以试试「手动交换」。'
              : '正在准备邀请，也可以试试「手动交换」。')}
        </p>
      )}
      <div className="invite-trust row">
        <ShieldCheck size={16} />
        <span>只邀请信任的队友，对方可能看到你的 IP 地址。{s.locked && '密码请单独发送。'}</span>
      </div>
      <button
        className="link invite-revoke"
        title="已发出的邀请和房间号将失效，已进房的队友不受影响"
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
