import { useEffect, useRef, useState } from 'react'
import {
  Eye,
  Hash,
  Maximize2,
  Minimize2,
  MonitorPlay,
  MonitorUp,
  ScreenShareOff,
  ShieldCheck,
} from 'lucide-react'
import type { Member, RoomEngine } from './contract'
import { defaultScreenQuality, screenQualities, type ScreenQuality } from './screenShare'
import { Avatar, err, Modal, type Notice } from './shared'
import './screenPanel.css'

type Props = { room: RoomEngine; notice: Notice }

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
      共享画质
      <select
        aria-label="共享画质"
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value as ScreenQuality)}
      >
        {Object.entries(screenQualities).map(([key, q]) => (
          <option key={key} value={key}>
            {q.height}p · {q.fps} 帧{key === defaultScreenQuality && '（默认）'}
          </option>
        ))}
      </select>
    </label>
  )
}

function Audience({ room, notice, close }: Props & { close: () => void }) {
  const { members, me } = room.state
  const others = members.filter((m) => m.id !== me)
  const direct = others.filter((m) => m.status === 'connected' && m.path !== 'relay')
  const [chosen, select] = useState(direct.length === 1 ? [direct[0].id] : [])
  const [quality, setQuality] = useState<ScreenQuality>(defaultScreenQuality)
  const ids = direct.filter((m) => chosen.includes(m.id)).map((m) => m.id)
  return (
    <Modal title="共享屏幕" close={close}>
      <b>允许哪些队友观看？</b>
      <p>只有勾选的直连队友能看。新加入的队友不会自动获得权限。</p>
      <div className="screen-peers">
        {!others.length && <p>先邀请一位队友加入房间吧。</p>}
        {others.map((m) => (
          <label className="row" key={m.id}>
            <Avatar user={m} size={30} />
            <span className="grow">{m.name}</span>
            <small>{m.status !== 'connected' ? '连接中' : m.path === 'relay' ? '经队友转发' : m.ip}</small>
            <input
              type="checkbox"
              aria-label={m.name}
              disabled={!direct.includes(m)}
              checked={ids.includes(m.id)}
              onChange={(e) => select(e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))}
            />
          </label>
        ))}
      </div>
      <Quality value={quality} change={setQuality} />
      <small>画面卡顿时，可以在预览里调低画质。</small>
      <p>仅共享画面，不含系统声音。最小化到托盘仍会共享。</p>
      <button
        className="btn primary full"
        disabled={!ids.length}
        onClick={() => {
          void room.screens.start(ids, quality).catch((e) => notice(err(e)))
          close()
        }}
      >
        <MonitorUp /> 选择共享内容
      </button>
    </Modal>
  )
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
    <div className="screen-picture">
      <video muted autoPlay playsInline ref={ref} onPlaying={() => setReady(true)} />
      {!ready && <span role="status">正在连接画面…</span>}
    </div>
  )
}

export function ChatHeader({ room, notice }: Props) {
  const { members, screen } = room.state
  const [panel, open] = useState<'choose' | 'sources' | 'preview'>()
  const [large, expand] = useState(false)
  const stop = () => room.screens.stop()
  const close = () => open(undefined)
  const watching = screen?.watching
  const preview = panel === 'preview' ? screen?.local : undefined
  const picture = watching?.track ?? preview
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
      {screen?.picking ? '取消共享' : '停止共享'}
    </button>
  )
  return (
    <>
      <div className="chathead row">
        <Hash />
        房间聊天
        <div className="grow" />
        <div className="row screen-controls">
          {!!sources.length && (
            <button
              className="btn enabled"
              onClick={() => (sources.length === 1 ? watch(sources[0]) : open('sources'))}
              title={sources.map((m) => m.name).join('、') + ' 正在共享'}
            >
              <MonitorPlay size={17} />
              观看屏幕{sources.length > 1 && ' · ' + sources.length}
            </button>
          )}
          {screen?.local && (
            <button className="btn" title="预览共享画面" onClick={() => open('preview')}>
              <Eye size={17} />
              预览 · {screen.viewers.length} 人观看
            </button>
          )}
          {screen?.picking || screen?.local ? (
            stopButton
          ) : (
            <button className="btn" onClick={() => open('choose')}>
              <MonitorUp size={17} />
              共享屏幕
            </button>
          )}
        </div>
        <small className="row">
          <ShieldCheck size={15} />
          聊天已加密
        </small>
      </div>
      {panel === 'choose' && <Audience room={room} notice={notice} close={close} />}
      {panel === 'sources' && (
        <Modal title="选择观看的屏幕" close={close}>
          <div className="screen-peers">
            {sources.map((m) => (
              <button className="row" key={m.id} onClick={() => watch(m)}>
                <Avatar user={m} size={30} />
                <span className="grow">{m.name}</span>
                <small>{m.ip}</small>
                <MonitorPlay />
              </button>
            ))}
          </div>
        </Modal>
      )}
      {picture && (
        <Modal
          wide
          title={
            watching
              ? '正在观看 · ' + (members.find((m) => m.id === watching.peer)?.name ?? '队友')
              : '我的共享画面'
          }
          close={watching ? () => room.screens.unwatch() : close}
        >
          <div className={'screen-view' + (large ? ' expanded' : '')}>
            <Picture track={picture} />
            <div className="row screen-tools">
              <button className="btn" onClick={() => expand(!large)}>
                {large ? <Minimize2 /> : <Maximize2 />}
                {large ? '还原' : '放大'}
              </button>
              {preview && screen && (
                <Quality
                  value={screen.quality}
                  disabled={screen.adjusting}
                  change={(quality) => void room.screens.setQuality(quality).catch((e) => notice(err(e)))}
                />
              )}
              <div className="grow" />
              {screen?.local && stopButton}
              {watching && (
                <button className="btn" onClick={() => room.screens.unwatch()}>
                  退出观看
                </button>
              )}
            </div>
            {preview && (
              <div className="screen-peers">
                {members
                  .filter((m) => screen?.audience.includes(m.id))
                  .map((m) => (
                    <div key={m.id} className="row">
                      <Avatar user={m} size={26} />
                      <span className="grow">{m.name}</span>
                      {screen?.viewers.includes(m.id) ? (
                        <small className="green">正在观看</small>
                      ) : (
                        <small>可以观看</small>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
