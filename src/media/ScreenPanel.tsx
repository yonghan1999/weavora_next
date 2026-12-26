import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  AppWindow,
  ArrowDownLeft,
  Eye,
  Fullscreen,
  Maximize2,
  Minimize2,
  MonitorPlay,
  MonitorUp,
  ScreenShareOff,
  ShieldCheck,
  Shrink,
  Volume2,
  VolumeX,
} from 'lucide-react'
import type { Member, ScreenRoom } from '../contract'
import { callNames } from '../playerNames'
import { defaultScreenQuality, screenQualities, type ScreenQuality } from './screenContract'
import { Avatar, err, Modal, type Notice } from '../shared'
import { t } from '../i18n'
import './screenPanel.css'

type Props = { room: ScreenRoom; notice: Notice }

function Quality({
  value,
  change,
  disabled,
}: {
  value: ScreenQuality
  change: (quality: ScreenQuality) => void
  disabled?: boolean
}) {
  return (
    <label className="screen-quality row">
      {t('共享画质')}
      <select
        aria-label={t('共享画质')}
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value as ScreenQuality)}
      >
        {Object.entries(screenQualities).map(([key, q]) => (
          <option key={key} value={key}>
            {t('{height}p · {fps} 帧', q)}
            {key === defaultScreenQuality && t('（默认）')}
          </option>
        ))}
      </select>
    </label>
  )
}

function Audience({ room, notice, close }: Props & { close: () => void }) {
  const { members, me } = room.state
  const { label } = callNames(room.state)
  const others = members.filter((m) => m.id !== me)
  const connected = others.filter((m) => m.status === 'connected')
  const [chosen, select] = useState(
    connected.length === 1 && connected[0].path !== 'relay' ? [connected[0].id] : [],
  )
  const [pending, prepare] = useState(false)
  const [error, setError] = useState('')
  const [quality, setQuality] = useState<ScreenQuality>(defaultScreenQuality)
  const [audio, shareAudio] = useState(false)
  const ids = connected.filter((m) => chosen.includes(m.id)).map((m) => m.id)
  const missing = ids.filter((id) => !room.canShare(id))
  // Establish supplementary channels on explicit selection. Opening the
  // system picker must retain a fresh user gesture, even after an idle expiry.
  async function connect(targets: string[]) {
    prepare(true)
    setError('')
    try {
      await Promise.all(targets.map((id) => room.ensureSharing(id)))
      if (targets.some((id) => !room.canShare(id))) throw Error(t('共享连接尚未就绪，请稍后重试'))
    } catch (e) {
      setError(err(e))
      select((current) => current.filter((id) => !targets.includes(id) || room.canShare(id)))
    } finally {
      prepare(false)
    }
  }
  function choose(id: string, checked: boolean) {
    setError('')
    select(checked ? [...ids, id] : ids.filter((i) => i !== id))
    if (checked && !room.canShare(id)) void connect([id])
  }
  return (
    <Modal title={t('共享屏幕')} close={close}>
      <b>{t('允许哪些队友观看？')}</b>
      <p>{t('只有勾选的队友能看。新加入的队友不会自动获得权限。')}</p>
      <div className="screen-peers">
        {!others.length && <p>{t('先邀请一位队友加入房间吧。')}</p>}
        {others.map((m) => (
          <label className="row" key={m.id}>
            <Avatar user={m} size={30} />
            <span className="grow">{label(m)}</span>
            <small>
              {m.status !== 'connected'
                ? t('连接中')
                : m.path === 'relay' && !room.canShare(m.id)
                  ? t('勾选后连接服务器')
                  : m.path === 'turn' || m.path === 'relay'
                    ? t('已自动降低画质')
                    : m.ip}
            </small>
            <input
              type="checkbox"
              aria-label={label(m)}
              disabled={pending || !connected.includes(m)}
              checked={ids.includes(m.id)}
              onChange={(e) => choose(m.id, e.target.checked)}
            />
          </label>
        ))}
      </div>
      <Quality value={quality} change={setQuality} />
      <small>{t('画面卡顿时，可以在预览里调低画质。')}</small>
      <label className="row screen-audio">
        <input type="checkbox" checked={audio} onChange={(e) => shareAudio(e.target.checked)} />
        {t('共享系统声音')}
      </label>
      {audio && (
        <small>{t('请在系统窗口里也勾选声音。可能包含通知和通话声，静音麦克风不会关闭共享声音。')}</small>
      )}
      <p>{t('最小化到托盘仍会共享。')}</p>
      {error && (
        <p className="screen-connection-error" role="alert">
          {error}
        </p>
      )}
      <button
        className="btn primary full"
        disabled={pending || !ids.length}
        onClick={() => {
          const stale = ids.filter((id) => !room.canShare(id))
          if (stale.length) return void connect(stale)
          void room.screens.start(ids, quality, audio).catch((e) => notice(err(e)))
          close()
        }}
      >
        <MonitorUp /> {pending ? t('正在准备共享…') : missing.length ? t('重新连接队友') : t('选择共享内容')}
      </button>
    </Modal>
  )
}

// Open a script-free document, then render from the existing room. No second
// client, bridge token, network connection or microphone is needed in this window.
function useViewerWindow(holder: RefObject<Window | null>, title: string, notice: Notice, close: () => void) {
  const [container, setContainer] = useState<HTMLElement>()
  const [opening, busy] = useState(false)
  const cleanup = useRef<() => void>(() => {})
  useEffect(() => () => cleanup.current(), [])
  useEffect(() => {
    if (container) {
      container.ownerDocument.title = title
      container.ownerDocument.documentElement.lang = document.documentElement.lang
    }
  }, [container, title])

  function popOut() {
    if (holder.current) return holder.current.focus()
    const popup = window.open('/screen.html', '_blank', 'popup,width=1120,height=684,resizable=yes')
    if (!popup) return notice(t('无法打开独立窗口，请允许弹出窗口或使用全屏。'))
    holder.current = popup
    busy(true)
    const deadline = Date.now() + 8000
    let attached = false
    function ended() {
      if (holder.current !== popup) return
      cleanup.current()
      busy(false)
      setContainer(undefined)
      if (attached) close()
      else notice(t('无法打开独立窗口，请允许弹出窗口或使用全屏。'))
    }
    // WebView2 may create its second controller asynchronously. Wait for
    // the intended document, not the temporary about:blank.
    const timer = window.setInterval(() => {
      if (popup.closed || (!attached && Date.now() > deadline)) return ended()
      if (attached) return
      try {
        const doc = popup.document
        const root = doc.getElementById('screen-viewer')
        if (!root || popup.location.href !== location.origin + '/screen.html') return
        for (const css of document.querySelectorAll('style,link[rel="stylesheet"]')) {
          doc.head.appendChild(css.cloneNode(true))
        }
        root.className = document.querySelector('main')?.className ?? ''
        popup.addEventListener('pagehide', ended, { once: true })
        attached = true
        setContainer(root)
        busy(false)
      } catch {
        ended()
      }
    }, 100)
    cleanup.current = () => {
      clearInterval(timer)
      holder.current = null
      if (!popup.closed) popup.close()
    }
  }

  return {
    container,
    opening,
    popOut,
    dock: () => {
      cleanup.current()
      setContainer(undefined)
    },
  }
}

function Picture({ track }: { track: MediaStreamTrack }) {
  const ref = useRef<HTMLVideoElement>(null)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const video = ref.current!
    setReady(false)
    video.srcObject = new MediaStream([track])
    return () => {
      video.srcObject = null
    }
  }, [track])
  return (
    <>
      <video muted autoPlay playsInline ref={ref} onPlaying={() => setReady(true)} />
      {!ready && <span role="status">{t('正在连接画面…')}</span>}
    </>
  )
}

function Viewer({
  room,
  notice,
  title,
  picture,
  close,
  popup,
  stopButton,
}: Props & {
  title: string
  picture: MediaStreamTrack
  close: () => void
  popup: RefObject<Window | null>
  stopButton: ReactNode
}) {
  const { screen, members } = room.state
  const { label } = callNames(room.state)
  const watching = screen?.watching?.track === picture ? screen.watching : undefined
  const { container, opening, popOut, dock } = useViewerWindow(popup, title, notice, close)
  const stage = useRef<HTMLDivElement>(null)
  const [large, expand] = useState(false)
  const [full, setFull] = useState(false)
  const [idle, setIdle] = useState(false)
  const timeout = useRef<number | undefined>(undefined)
  function wake() {
    setIdle(false)
    window.clearTimeout(timeout.current)
    timeout.current = window.setTimeout(() => setIdle(true), 2500)
  }

  useEffect(() => {
    const el = stage.current!
    const doc = el.ownerDocument
    function changed() {
      setFull(doc.fullscreenElement === el)
      wake()
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && doc.fullscreenElement === el) {
        e.preventDefault()
        e.stopPropagation()
        void doc.exitFullscreen().catch(() => {})
      }
    }
    changed()
    doc.addEventListener('fullscreenchange', changed)
    doc.addEventListener('keydown', escape, true)
    return () => {
      window.clearTimeout(timeout.current)
      doc.removeEventListener('fullscreenchange', changed)
      doc.removeEventListener('keydown', escape, true)
      if (doc.fullscreenElement === el) void doc.exitFullscreen().catch(() => {})
    }
  }, [container])

  async function toggle() {
    const el = stage.current!
    const doc = el.ownerDocument
    try {
      if (doc.fullscreenElement === el) await doc.exitFullscreen()
      else await el.requestFullscreen()
    } catch {
      notice(t('无法切换全屏，请检查浏览器权限或更新系统组件。'))
    }
  }

  const display = (
    <div
      className={'screen-view' + (large ? ' expanded' : '') + (idle ? ' idle' : '')}
      ref={stage}
      onPointerMove={wake}
      onFocus={wake}
    >
      <div className="screen-picture" onDoubleClick={toggle}>
        <Picture track={picture} />
      </div>
      <div className="row screen-tools">
        {!full && !container && (
          <button className="btn screen-size" onClick={() => expand(!large)}>
            {large ? <Minimize2 /> : <Maximize2 />}
            {large ? t('还原') : t('放大')}
          </button>
        )}
        <button className="btn" onClick={toggle}>
          {full ? <Shrink /> : <Fullscreen />}
          {full ? t('退出全屏') : t('全屏')}
        </button>
        {watching && !full && (
          <button className="btn" onClick={container ? dock : popOut} disabled={opening}>
            {container ? <ArrowDownLeft /> : <AppWindow />}
            {container ? t('返回主窗口') : t('独立窗口')}
          </button>
        )}
        {watching?.audio && (
          <button
            className="btn"
            title={watching.muted ? t('播放共享声音') : t('静音共享声音')}
            aria-label={watching.muted ? t('播放共享声音') : t('静音共享声音')}
            onClick={() => room.screens.muteSound(!watching.muted)}
          >
            {watching.muted ? <VolumeX /> : <Volume2 />}
          </button>
        )}
        {!watching && screen && !full && (
          <Quality
            value={screen.quality}
            disabled={screen.adjusting}
            change={(quality) => void room.screens.setQuality(quality).catch((e) => notice(err(e)))}
          />
        )}
        <div className="grow" />
        {!watching && screen?.localAudio && (
          <button
            className="btn"
            title={t('停止共享声音')}
            aria-label={t('停止共享声音')}
            onClick={() => room.screens.stopSound()}
          >
            <VolumeX />
          </button>
        )}
        {screen?.local && stopButton}
        {watching && (
          <button className="btn" onClick={close}>
            {t('退出观看')}
          </button>
        )}
      </div>
      {!watching && screen && !full && (
        <div className="screen-peers">
          {members
            .filter((m) => screen.audience.includes(m.id))
            .map((m) => (
              <div key={m.id} className="row">
                <Avatar user={m} size={26} />
                <span className="grow">{label(m)}</span>
                {screen.viewers.includes(m.id) ? (
                  <small className="green">{t('正在观看')}</small>
                ) : (
                  <small>{t('可以观看')}</small>
                )}
              </div>
            ))}
        </div>
      )}
    </div>
  )
  return container ? (
    createPortal(display, container)
  ) : (
    <Modal wide title={title} close={close}>
      {display}
    </Modal>
  )
}

export function ChatHeader({ room, notice, children }: Props & { children?: ReactNode }) {
  const { members, screen } = room.state
  const { label } = callNames(room.state)
  const [panel, open] = useState<'choose' | 'sources' | 'preview'>()
  const popup = useRef<Window | null>(null)
  const stop = () => room.screens.stop()
  const close = () => open(undefined)
  const watching = screen?.watching
  const source = watching && members.find((m) => m.id === watching.peer)
  const preview = panel === 'preview' ? screen?.local : undefined
  const sources = members.filter((m) => screen?.available.includes(m.id))
  const watch = (m: Member) => {
    close()
    try {
      room.screens.watch(m.id)
    } catch (e) {
      notice(err(e))
    }
  }
  useEffect(() => {
    if ((panel === 'preview' && !screen?.local) || (panel === 'sources' && !sources.length)) open(undefined)
  }, [panel, screen?.local, sources.length])
  useEffect(() => {
    if (screen?.error) notice(screen.error)
  }, [screen?.error])
  const stopButton = (
    <button className="btn danger" onClick={stop}>
      <ScreenShareOff size={17} />
      {screen?.picking ? t('取消共享') : t('停止共享')}
    </button>
  )
  return (
    <>
      <div className="chathead row">
        {children ?? t('房间聊天')}
        <div className="grow" />
        <div className="row screen-controls">
          {!!sources.length && (
            <button
              className="btn enabled"
              onClick={() =>
                popup.current
                  ? popup.current.focus()
                  : sources.length === 1
                    ? watch(sources[0])
                    : open('sources')
              }
              title={t('{names} 正在共享', { names: sources.map(label).join(t('、')) })}
            >
              <MonitorPlay size={17} />
              {t('观看屏幕')}
              {sources.length > 1 && ' · ' + sources.length}
            </button>
          )}
          {screen?.local && (
            <button className="btn" title={t('预览共享画面')} onClick={() => open('preview')}>
              {screen.localAudio ? (
                <Volume2 size={17} aria-label={t('正在共享系统声音')} />
              ) : (
                <Eye size={17} />
              )}
              {t('预览 · {count} 人观看', { count: screen.viewers.length })}
            </button>
          )}
          {screen?.picking || screen?.local ? (
            stopButton
          ) : (
            <button className="btn" onClick={() => open('choose')}>
              <MonitorUp size={17} />
              {t('共享屏幕')}
            </button>
          )}
        </div>
        <small className="row">
          <ShieldCheck size={15} />
          {t('聊天已加密')}
        </small>
      </div>
      {panel === 'choose' && <Audience room={room} notice={notice} close={close} />}
      {panel === 'sources' && (
        <Modal title={t('选择观看的屏幕')} close={close}>
          <div className="screen-peers">
            {sources.map((m) => (
              <button className="row" key={m.id} onClick={() => watch(m)}>
                <Avatar user={m} size={30} />
                <span className="grow">{label(m)}</span>
                <small>{m.ip}</small>
                <MonitorPlay />
              </button>
            ))}
          </div>
        </Modal>
      )}
      {watching && (
        <Viewer
          key={watching.peer}
          room={room}
          notice={notice}
          popup={popup}
          title={t('正在观看 · {name}', {
            name: source ? label(source) : t('队友'),
          })}
          picture={watching.track}
          stopButton={stopButton}
          close={() => room.screens.unwatch()}
        />
      )}
      {preview && (
        <Viewer
          key={preview.id}
          room={room}
          notice={notice}
          popup={popup}
          title={t('我的共享画面')}
          picture={preview}
          stopButton={stopButton}
          close={close}
        />
      )}
    </>
  )
}
