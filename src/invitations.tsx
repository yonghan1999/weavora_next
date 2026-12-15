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
import type { RoomEngine, RoomState } from './contract'
import { type LAN } from './platform'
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
export function Invite({
  room,
  lan,
  server,
  close,
  notice,
}: {
  room: RoomEngine
  lan: LAN
  server: string
  close: () => void
  notice: Notice
}) {
  const s = room.state
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState('')
  const route = s.code ? server : lan.addresses[0]
  const [tab, setTab] = useState(route && (s.code || s.lanCode) && !s.invite ? 'auto' : 'manual')
  async function generate() {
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
    if (tab === 'manual' && !s.invite && !started.current) {
      started.current = true
      generate()
    }
  }, [tab])
  const address =
    (target === server && s.code) || (s.lanCode && lan.addresses.includes(target)) ? target : route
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
      ) : address && (s.lanCode || s.code) ? (
        <>
          <label className="field">
            连接地址
            <select value={address} onChange={(e) => setTarget(e.target.value)}>
              {s.code && <option value={server}>{server}</option>}
              {s.lanCode && lan.addresses.map((a) => <option key={a}>{a}</option>)}
            </select>
          </label>
          <p>好友粘贴完整邀请即可加入。直连地址需要双方网络互通。</p>
          <Code
            text={address + '#' + (address === server && s.code ? s.code : s.lanCode)}
            label="邀请"
            notice={notice}
          />
          {s.code && address === server && (
            <>
              <h4>已配置相同信令服务的好友也可用短码</h4>
              <Code text={s.code} label="短码" notice={notice} />
            </>
          )}
        </>
      ) : (
        <p>
          暂无可用的直连地址。请使用 Windows 客户端，或在创建房间前配置可选的信令服务。也可直接使用手动交换。
        </p>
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
          setTarget('')
          notice('已撤销此前的邀请')
        }}
      >
        撤销全部邀请
      </button>
    </Modal>
  )
}
