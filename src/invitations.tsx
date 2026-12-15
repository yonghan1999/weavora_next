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
import type { InviteStatus, RoomEngine, RoomState } from './contract'
import { type LAN } from './platform'
import { endpointScope } from './stun'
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
export function Waiting({ s, close, notice }: { s: RoomState; close: () => void; notice: Notice }) {
  return (
    <Modal title={s.answer ? '把应答发回给房主' : '正在加入房间'} close={close}>
      {s.answer && (
        <>
          <p>房主粘贴应答后，你将自动进入房间。请保留这个窗口。</p>
          <Code text={s.answer} label="应答" notice={notice} />
        </>
      )}
      <p className="row">
        <LoaderCircle className="spin" />
        {s.error || (s.answer ? '等待房主确认…' : s.progress)}
      </p>
      <button className="btn full" onClick={close}>
        取消加入
      </button>
    </Modal>
  )
}
export function AddressHint({ value }: { value: string }) {
  const scope = endpointScope(value)
  if (scope === 'local')
    return <p className="diagnostic-error">这是本机回环地址，其他电脑无法使用。请改用手动交换。</p>
  if (scope === 'private')
    return (
      <p className="diagnostic-error">
        这是内网地址，仅适用于同一局域网或互通的专网。跨网请用「手动交换」或双方能访问的信令服务。
      </p>
    )
  if (scope === 'public')
    return <p>该地址使用公网 IP，队友仍需能访问此 TCP 端口。若连接失败，请改用手动交换。</p>
  if (scope === 'domain') return <p>队友需要能访问信令服务。语音、消息和游戏数据仍由成员直连传输。</p>
  return null
}

const inviteHints: Record<InviteStatus, string> = {
  public: '邀请已包含公网候选地址。双方交换后会尝试直连，严格 NAT 仍可能阻止连接。',
  off: 'STUN 已关闭，邀请中没有公网地址。同一局域网仍可使用。',
  private: 'STUN 只返回了非公网地址，跨网可能失败。请尝试其他节点或网络。',
  timeout: '等待公网地址超时，跨网可能失败。请检查 UDP 网络或更换节点。',
  unreachable: 'STUN 请求出错，未获得公网地址。请检测节点或检查网络权限。',
  'no-mapping': '本次未获得公网地址，跨网可能失败。请检测节点或尝试其他网络。',
}

export function Invite({
  room,
  lan,
  server,
  broadcast,
  enableStun,
  networkSettings,
  close,
  notice,
}: {
  room: RoomEngine
  lan: LAN
  server: string
  broadcast: boolean
  enableStun: () => void
  networkSettings: () => void
  close: () => void
  notice: Notice
}) {
  const s = room.state
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  // A private listener is only a useful default for a room explicitly
  // advertised on the LAN. Never swap a lost WSS route for a LAN credential.
  const route = s.code ? server : s.lanCode ? lan.addresses[0] : ''
  const [target, setTarget] = useState(route || '')
  const preferred = s.code ? ['domain', 'public'].includes(endpointScope(server) ?? '') : broadcast
  const [tab, setTab] = useState(!s.invite && route && preferred ? 'auto' : 'manual')
  useEffect(() => {
    if (tab === 'auto' && !target && route) setTarget(route)
  }, [tab, target, route])
  async function generate() {
    setBusy(true)
    setAnswer('')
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
    if (tab === 'manual' && !s.invite && !started.current) {
      started.current = true
      generate()
    }
  }, [tab])
  const address = target || route
  const credential = address === server ? s.code : address && lan.addresses.includes(address) ? s.lanCode : ''
  return (
    <Modal title="邀请队友" close={close}>
      <div className="tabs">
        <button className={tab === 'manual' ? 'on' : ''} onClick={() => setTab('manual')}>
          手动交换
        </button>
        <button className={tab === 'auto' ? 'on' : ''} onClick={() => setTab('auto')}>
          一键直连
        </button>
      </div>
      {tab === 'manual' ? (
        <>
          {s.invite && s.inviteStatus && (
            <div aria-live="polite">
              <p className={s.inviteStatus === 'public' ? '' : 'diagnostic-error'}>
                {inviteHints[s.inviteStatus]}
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
            1　将邀请发给一位好友{' '}
            <button className="icon" disabled={busy} title="重新生成邀请" onClick={generate}>
              <RefreshCw />
            </button>
          </h4>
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
          <small>邀请 10 分钟内有效。每邀请一位新队友需要重新生成。</small>
          <h4>2　粘贴好友发回的应答</h4>
          <div className="code row">
            <Clipboard />
            <input
              placeholder="在这里粘贴应答"
              maxLength={64000}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
            <button
              className="btn primary"
              disabled={busy || !answer.trim() || !s.invite}
              onClick={async () => {
                try {
                  setBusy(true)
                  await room.accept(answer)
                  close()
                } catch (e) {
                  notice(err(e))
                } finally {
                  setBusy(false)
                }
              }}
            >
              确认连接
              <ArrowRight />
            </button>
          </div>
        </>
      ) : address && credential ? (
        <>
          <label className="field">
            连接地址
            <select value={address} onChange={(e) => setTarget(e.target.value)}>
              {s.code && <option value={server}>信令服务 · {server}</option>}
              {s.lanCode &&
                lan.addresses.map((a) => (
                  <option key={a} value={a}>
                    {endpointScope(a) === 'public' ? '公网候选' : '内网'} · {a}
                  </option>
                ))}
            </select>
          </label>
          <AddressHint value={address} />
          <Code text={address + '#' + credential} label="邀请" notice={notice} />
          {s.code && address === server && (
            <>
              <h4>已配置相同信令服务的好友也可用短码</h4>
              <Code text={s.code} label="短码" notice={notice} />
            </>
          )}
        </>
      ) : (
        <>
          <p>此连接地址暂不可用。可以切换到「手动交换」，或在创建房间前配置信令服务。</p>
          {target && route && route !== target && (
            <button className="link" onClick={() => setTarget(route)}>
              查看其他可用地址
            </button>
          )}
        </>
      )}
      <div className="row hint">
        <ShieldCheck />
        仅分享给信任的人。P2P 可能向对方暴露公网 IP。
      </div>
      <button
        className="link"
        onClick={() => {
          room.revoke()
          setAnswer('')
          notice('已撤销此前的邀请')
        }}
      >
        撤销全部邀请
      </button>
    </Modal>
  )
}
